"""Private per-order WB evidence and warehouse checks for serialized units."""
import fcntl
import hashlib
import json
import os
import re
from collections import defaultdict
from contextlib import closing, contextmanager, ExitStack
from datetime import datetime, timezone
from pathlib import Path

from db import connect, db_path, run_lock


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
    append_event(path, event)
    sync_directory(folder)


def append_event(path, event):
    data = (json.dumps(event, ensure_ascii=False) + "\n").encode()
    fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "ab") as stream:
        fcntl.flock(fd, fcntl.LOCK_EX)
        stream.write(data)
        stream.flush()
        os.fsync(fd)


def private_dir(name):
    root = Path(db_path()).parent / "wb-kiz-audit"
    root.mkdir(mode=0o700, exist_ok=True)
    directory = root / name
    directory.mkdir(mode=0o700, exist_ok=True)
    return directory


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_state(path, data):
    temporary = path.with_suffix(".tmp")
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump(data, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temporary, path)
    sync_directory(path.parent)


def dispatch_log(supply):
    return private_dir("dispatch") / ("%d-%d.jsonl" % (supply["cabinet_id"], supply["id"]))


def dispatch_event(supply, rows, attempt, stage, **details):
    path = dispatch_log(supply)
    append_event(path, {"at": datetime.now(timezone.utc).isoformat(), "supply": supply["ext_id"],
                        "orders": [r["ext_id"] for r in rows], "attempt": attempt, "stage": stage, **details})
    sync_directory(path.parent)


def last_dispatch(supply):
    path = dispatch_log(supply)
    if not path.exists():
        return {}
    with path.open() as f:
        last = None
        for line in f:
            if line.strip():
                last = line
        return json.loads(last) if last else {}


def pending_path(row):
    directory = private_dir("unconfirmed")
    if row["marketplace"] == "ozon":
        return directory / ("ozon-%d-%d.json" % (row["cabinet_id"], row["id"]))
    return directory / ("%d-%d.json" % (int(row["cabinet_id"]), int(row["ext_id"])))


def reservation(row):
    path = pending_path(row)
    try:
        saved = json.loads(path.read_text())
    except FileNotFoundError:
        return None
    if isinstance(saved, dict):
        return saved
    # Older reservations kept only a union of serials. Recover the exact last
    # submitted set from the order journal, never infer it from WB's response.
    expected = []
    journal = path.parent.parent / (path.stem + ".jsonl")
    if journal.exists():
        for line in journal.read_text().splitlines():
            event = json.loads(line)
            if event.get("stage") == "submit":
                expected = event.get("sent") or []
    if not {identity(v) for v in expected} <= set(saved):
        expected = []
    return {"held": saved, "expected": expected}


def outstanding(row):
    return set((reservation(row) or {}).get("held", []))


def matches(saved, codes):
    return bool(saved and saved["expected"]) and sorted(saved["expected"]) == sorted(codes)


def reserve(row, codes, previous, products=None):
    held = sorted(previous | {identity(code) for code in codes})
    # WB journal already holds exact bytes; leave its lock file readable by the previous image.
    if row["marketplace"] == "wb":
        write_state(pending_path(row), held)
        return
    write_state(pending_path(row), {
        "held": held,
        "expected": codes, "products": products, "cabinet": row["cabinet_id"],
        "order": row["ext_id"], "marketplace": row["marketplace"],
    })


def confirmed_ozon(row, products=None):
    path = private_dir("ozon-confirmed") / pending_path(row).name
    if products is not None:
        write_state(path, products)
        return products
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return None


def release(row):
    path = pending_path(row)
    if path.exists():
        path.unlink()
        sync_directory(path.parent)


@contextmanager
def lock_units(codes):
    # A bounded pool of stable file locks is shared across cabinets and marketplaces.
    buckets = {hashlib.sha256(identity(v).encode()).hexdigest()[:2] for v in codes if identity(v)}
    with ExitStack() as stack:
        for bucket in sorted(buckets):
            stack.enter_context(run_lock(name="mark-unit-" + bucket))
        yield


def other_assignments(row, codes, normalize):
    units = {identity(normalize(v)) for v in codes} - {""}
    if not units:
        return ""
    conflicts = set()
    prefixes = sorted({v[:16] for v in units})
    holes = ",".join("?" for _ in prefixes)
    with closing(connect()) as db:
        rows = db.execute(
            "SELECT s.ext_id,s.marketplace,m.code,s.cabinet_id FROM shipment_marks m "
            "JOIN shipments s ON s.id=m.shipment_id WHERE s.id!=? "
            "AND coalesce(s.work_state,'')!='replaced' "
            "AND coalesce(s.status_group,'')!='cancelled' AND "
            "(substr(m.code,1,16) IN (" + holes + ") OR substr(m.code,1,3)=']d2')",
            [row["id"], *prefixes])
        for ext, market, code, cab_id in rows:
            # Same-cabinet WB ownership is checked against live meta in Checks.
            if row["marketplace"] == "wb" and cab_id == row["cabinet_id"]:
                continue
            if identity(normalize(code)) in units:
                conflicts.add((market, str(ext), cab_id))
    for path in private_dir("unconfirmed").glob("*.json"):
        parts = path.stem.split("-")
        ozon = parts[0] == "ozon"
        source = parts[1] if ozon else parts[0]
        if path == pending_path(row):
            continue
        try:
            state = json.loads(path.read_text())
        except FileNotFoundError:
            continue
        held = state["held"] if isinstance(state, dict) else state
        if units.intersection(held):
            owner = state["order"] if isinstance(state, dict) else parts[-1]
            conflicts.add(("ozon" if ozon else "wb", str(owner), int(source)))
    if conflicts:
        labels = ", ".join("%s %s" % (mp.upper(), ext) for mp, ext, _ in sorted(conflicts))
        where = "другом кабинете" if all(c != row["cabinet_id"] for _, _, c in conflicts) else "другом заказе"
        return "Тот же КиЗ есть в %s: %s. Сверь упаковку и документы возврата." % (where, labels)
    return ""


def review_conflicts(normalize):
    """Warehouse-wide review by unit; the HTTP response never contains label data."""
    by_unit = defaultdict(dict)
    with closing(connect()) as db:
        for r in db.execute("SELECT s.id,s.cabinet_id,s.marketplace,s.ext_id,s.article,s.shipped_at,m.code "
                            "FROM shipment_marks m JOIN shipments s ON s.id=m.shipment_id "
                            "WHERE coalesce(s.status_group,'')!='cancelled' ORDER BY s.id"):
            key = identity(normalize(r["code"]))
            if key:
                by_unit[key][r["id"]] = (r["cabinet_id"], r["marketplace"], r["ext_id"], r["article"], r["shipped_at"])
    groups = []
    for orders in by_unit.values():
        if len({r[0] for r in orders.values()}) > 1:
            groups.append([{"marketplace": mp, "order": ext, "article": art, "date": date}
                           for _, mp, ext, art, date in orders.values()])
    return groups


def catalog_gtins(row):
    with closing(connect()) as db:
        hits = db.execute("SELECT ext_key,ext_barcode,gtin FROM catalog_cache WHERE cabinet_id=? "
                          "AND marketplace='wb' AND ext_article=?", (row["cabinet_id"],row["article"])).fetchall()
    return variant_gtins(row, hits)


def variant_gtins(row, hits):
    variants = {r["ext_key"] for r in hits if r["ext_barcode"] == row["barcode"]}
    return {r["gtin"] for r in hits if r["gtin"] and (not variants or r["ext_key"] in variants)}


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
            try:
                saved = json.loads(path.read_text())
            except FileNotFoundError:
                continue
            for key in (saved["held"] if isinstance(saved, dict) else saved):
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
        return variant_gtins(row, self.catalog[row["article"]])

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
