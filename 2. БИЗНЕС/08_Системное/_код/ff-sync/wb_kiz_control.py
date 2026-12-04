"""Private per-order WB evidence and warehouse checks for serialized units."""
import fcntl
import json
import os
import re
from collections import defaultdict
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from db import connect, db_path


def values(item):
    raw = (item or {}).get("value")
    if isinstance(raw, str):
        return [raw] if raw else []
    return [v for v in raw if isinstance(v, str) and v] if isinstance(raw, list) else []


def identity(code):
    """AI 01 + AI 21, up to GS. Serial numbers are case sensitive."""
    match = re.fullmatch(r"(01[0-9]{14}21[^\x1d]+)(?:\x1d.*)?", code, re.DOTALL)
    return match[1] if match else ""


def audit(row, stage, *, item=None, sent=None, local=None, attempt=None, status=None):
    """Exact submitted and remotely observed values stay in the private data volume."""
    folder = Path(db_path()).parent / "wb-kiz-audit"
    folder.mkdir(mode=0o700, exist_ok=True)
    order_id = int(row["ext_id"])
    path = folder / ("%d-%d.jsonl" % (int(row["cabinet_id"]), order_id))
    event = {"at": datetime.now(timezone.utc).isoformat(), "stage": stage,
             "cabinet": row["cabinet_id"], "order": order_id, "article": row["article"],
             "supply": row["supply_ext"], "attempt": attempt}
    if item is not None:
        event.update(decision=item.get("decision"), wb_value=item.get("value"))
    if sent is not None:
        event["sent"] = sent
    if local is not None:
        event["local_codes"] = local
    if status is not None:
        event["http"] = status
    data = (json.dumps(event, ensure_ascii=False) + "\n").encode()
    fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "ab") as stream:
        fcntl.flock(fd, fcntl.LOCK_EX)
        stream.write(data)
        stream.flush()
        os.fsync(fd)


def pending_path(row):
    directory = Path(db_path()).parent / "wb-kiz-audit" / "unconfirmed"
    directory.mkdir(mode=0o700, exist_ok=True)
    return directory / ("%d-%d.json" % (int(row["cabinet_id"]), int(row["ext_id"])))


def outstanding(row):
    try:
        return set(json.loads(pending_path(row).read_text()))
    except FileNotFoundError:
        return set()


def reserve(row, codes, previous):
    # Caller holds the cabinet lock. Write before PUT so a process exit cannot free a unit.
    path = pending_path(row)
    temporary = path.with_suffix(".tmp")
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump(sorted(previous | {identity(code) for code in codes}), f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temporary, path)


def release(row):
    pending_path(row).unlink(missing_ok=True)


def marking_required(row):
    with closing(connect()) as db:
        return bool(db.execute(
            "SELECT 1 FROM catalog_cache WHERE cabinet_id=? AND marketplace='wb' AND need_kiz=1 "
            "AND ((?<>'' AND ext_barcode=?) OR (?<>'' AND ext_article=?)) LIMIT 1",
            (row["cabinet_id"], row["barcode"], row["barcode"], row["article"], row["article"]),
        ).fetchone())


class Checks:
    """One cabinet snapshot; exact variant barcodes and case-sensitive unit identities."""
    def __init__(self, cabinet, incoming, normalize):
        self.by_gtin = defaultdict(set)
        self.catalog = defaultdict(list)
        self.owners = defaultdict(set)
        self.pending = defaultdict(set)
        wanted = {identity(normalize(v)) for v in incoming}
        self.active = set()
        with closing(connect()) as db:
            for r in db.execute("SELECT ext_article, ext_key, ext_barcode, gtin FROM catalog_cache "
                                "WHERE cabinet_id=? AND marketplace='wb'", (cabinet,)):
                self.catalog[r["ext_article"]].append(r)
                if r["gtin"]:
                    self.by_gtin[r["gtin"]].add(r["ext_article"])
            for r in db.execute("SELECT ext_id FROM shipments WHERE cabinet_id=? AND kind='fbs' "
                                "AND (status_group IN ('assembling','ready') OR "
                                "(status_group='new' AND coalesce(supply_ext,'')!=''))", (cabinet,)):
                self.active.add(str(r[0]))
            # Historical assignments and scans saved by the synchronizer. Live reads below
            # supersede stale rows when a code has since been replaced in the seller account.
            for r in db.execute("SELECT s.ext_id,m.code FROM shipments s JOIN shipment_marks m "
                                "ON m.shipment_id=s.id WHERE s.cabinet_id=? AND s.kind='fbs' "
                                "AND coalesce(s.status_group,'') != 'cancelled'", (cabinet,)):
                key = identity(normalize(r[1]))
                if key and key in wanted:
                    self.owners[key].add(str(r[0]))
        directory = Path(db_path()).parent / "wb-kiz-audit" / "unconfirmed"
        for path in directory.glob("%d-*.json" % int(cabinet)):
            owner = path.stem.split("-", 1)[1]
            for key in json.loads(path.read_text()):
                if key in wanted:
                    self.pending[key].add(owner)

    def verify_owners(self, cab, observed, read_many, sgtin, normalize):
        candidates = set(self.active)
        for owners in (*self.owners.values(), *self.pending.values()):
            candidates.update(owners)
        missing = candidates - observed.keys()
        if missing:
            fresh = read_many(cab, sorted(missing))
            # Historical closed orders can be absent from WB; keep their local ownership.
            if (self.active & missing) - fresh.keys():
                return "WB не вернул все задания на сборке. Обнови проверку КиЗ."
            for ext, order in fresh.items():
                observed[ext] = values(sgtin(order))
        # An empty WB read can lag behind a confirmed PUT. Only a positive replacement
        # supersedes a saved assignment; cancelled orders were excluded above.
        current = {ext for ext, marks in observed.items() if marks}
        for owners in self.owners.values():
            owners.difference_update(current)
        for ext, marks in observed.items():
            for mark in marks:
                key = identity(normalize(mark))
                if key:
                    self.owners[key].add(ext)
        return ""

    def expected_gtins(self, row):
        hits = self.catalog[row["article"]]
        variants = {r["ext_key"] for r in hits if r["ext_barcode"] == row["barcode"]}
        return {r["gtin"] for r in hits if r["gtin"] and (not variants or r["ext_key"] in variants)}

    def issue(self, row, codes):
        ext, article = str(row["ext_id"]), row["article"]
        expected = self.expected_gtins(row)
        seen = set()
        for code in codes:
            unit = identity(code)
            if not unit:
                return "WB вернул нераспознанный КиЗ. Проверь маркировку в кабинете WB."
            gtin = unit[2:16]
            known = self.by_gtin.get(gtin, set())
            if (expected and gtin not in expected) or (known and article not in known):
                source = ", ".join(sorted(known)) if known else "GTIN " + gtin
                return "Открыт артикул %s. КиЗ относится к %s. Проверь упаковку." % (article, source)
            if unit in seen:
                return "Один экземпляр отсканирован дважды. Проверь упаковки."
            seen.add(unit)
            others = sorted((self.owners[unit] | self.pending[unit]) - {ext})
            if others:
                return "Этот КиЗ уже указан или отправлялся в задании %s. Сверь упаковки." % ", ".join(others)
        return ""
