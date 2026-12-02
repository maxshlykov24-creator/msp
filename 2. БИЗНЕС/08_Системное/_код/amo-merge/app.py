"""One-account background worker for native contact and lead merges."""
import argparse
import contextlib
import fcntl
import json
import os
import re
import sqlite3
import time
from collections import defaultdict
from pathlib import Path

from amocrm import AmoCRM, ApiError, merge_form

ENTITIES = ("contacts", "leads")
ROOT = Path(__file__).resolve().parent


def read_config(path):
    cfg = json.loads(path.read_text())
    if type(cfg["account_id"]) is not int or cfg["account_id"] <= 0:
        raise ValueError("Неверный ID аккаунта")
    if type(cfg["interval_seconds"]) is not int or cfg["interval_seconds"] < 10:
        raise ValueError("Интервал должен быть не меньше 10 секунд")
    for entity in ENTITIES:
        rule = cfg[entity]
        if rule["keep"] not in ("oldest", "newest") or type(rule["enabled"]) is not bool:
            raise ValueError(f"Некорректное правило {entity}")
        fields = rule["equal_fields"]
        if not isinstance(fields, list) or (entity == "contacts" and not fields) or not all(
            isinstance(f, str) and re.fullmatch(r"(?:PHONE|EMAIL|name|cf:[1-9][0-9]*)", f)
            for f in fields
        ):
            raise ValueError("Нужны непустые поля сравнения")
        if not isinstance(rule["name_prefix"], str) or not isinstance(rule["exclude_values"], list):
            raise ValueError("Неверный фильтр")
        if not all(isinstance(v, str) for v in rule["exclude_values"]):
            raise ValueError("Исключения должны быть строками")
        if entity == "leads":
            if not isinstance(rule["stages"], list) or not rule["stages"] or not all(
                isinstance(s, list) and len(s) == 2 and all(type(i) is int and i > 0 for i in s)
                for s in rule["stages"]
            ):
                raise ValueError("Нужны разрешённые пары [воронка, этап]")
    return cfg


def normalize(field, value):
    if not isinstance(value, (str, int)) or isinstance(value, bool):
        return ""
    text = " ".join(str(value).strip().split())
    if field == "PHONE":
        if not re.fullmatch(r"\+?[0-9() .-]+", text):
            return ""
        digits = re.sub(r"\D", "", text)
        if len(digits) == 11 and digits.startswith("8"):
            digits = "7" + digits[1:]
        return digits if 10 <= len(digits) <= 15 and len(set(digits)) > 2 else ""
    if field == "EMAIL":
        return text.casefold() if re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", text) else ""
    return text if field.startswith("cf:") else text.casefold()


def field_key(card, field, exclusions):
    raw = []
    if field == "name":
        raw = [card.get("name")]
    else:
        for cf in card.get("custom_fields_values") or []:
            if cf.get("field_code") == field or f"cf:{cf['field_id']}" == field:
                raw.extend(v.get("value") for v in cf["values"])
    values = {normalize(field, v) for v in raw}
    if not values or "" in values or len(values) != 1:
        return None
    value = values.pop()
    return None if value in {normalize(field, s) for s in exclusions} else value


def main_contact(card):
    ids = [row["id"] for row in card.get("_embedded", {}).get("contacts", []) if row.get("is_main")]
    return ids[0] if len(ids) == 1 else None


def match_key(entity, card, rule):
    if not card or card.get("is_deleted") or not card.get("name", "").startswith(rule["name_prefix"]):
        return None
    key = []
    if entity == "leads":
        if [card["pipeline_id"], card["status_id"]] not in rule["stages"] or not main_contact(card):
            return None
        key.append(main_contact(card))
    for f in rule["equal_fields"]:
        value = field_key(card, f, rule["exclude_values"])
        if value is None:
            return None
        key.append(value)
    return tuple(key)


def linked(card, kind):
    return {i["id"] for i in card.get("_embedded", {}).get(kind, [])}


def needed_links(entity, main, other):
    kinds = ("companies", "leads" if entity == "contacts" else "contacts")
    return {kind: sorted(linked(main, kind) | linked(other, kind)) for kind in kinds}


def verify(crm, entry):
    entity, keep, drop, since, previous, links, expected_main = entry
    main = crm.card(entity, keep)
    if not main or crm.card(entity, drop) is not None:
        return False
    if expected_main and main_contact(main) != expected_main:
        return False
    if any(not set(ids).issubset(linked(main, kind)) for kind, ids in json.loads(links).items()):
        return False
    return bool(crm.merge_events(entity, keep, drop, since) - set(json.loads(previous)))


class AwaitingConfirmation(RuntimeError):
    pass


def recover(crm, db):
    for entry in db.execute("SELECT kind,keep_id,drop_id,since,events,links,main_id FROM merges WHERE state='pending'").fetchall():
        if not verify(crm, entry):
            raise AwaitingConfirmation(f"Ожидание подтверждения: {entry[0]} {entry[1]} <- {entry[2]}")
        mark_done(db, *entry[:3])


def mark_done(db, entity, keep, drop):
    with db:
        db.execute("UPDATE merges SET state='verified' WHERE kind=? AND keep_id=? AND drop_id=?",
                   (entity, keep, drop))
    print(f"verified {entity} {keep} <- {drop}", flush=True)


def process(crm, db, entity, rule, apply):
    groups = defaultdict(dict)
    for card in crm.cards(entity, rule["name_prefix"]):
        key = match_key(entity, card, rule)
        if key is not None:
            groups[key][card["id"]] = card
    for key, cards in groups.items():
        if len(cards) != 2:
            if len(cards) > 2:
                print(f"skip {entity}: неоднозначная группа ({len(cards)})", flush=True)
            continue
        ordered = sorted(cards.values(), key=lambda c: (c["created_at"], c["id"]),
                         reverse=rule["keep"] == "newest")
        keep, drop = [c["id"] for c in ordered]
        main, other = (crm.card(entity, i) for i in (keep, drop))
        if any(match_key(entity, c, rule) != key for c in (main, other)):
            continue
        expected = needed_links(entity, main, other)
        if len(expected["companies"]) > 1:
            print(f"skip {entity} {keep} {drop}: разные компании", flush=True)
            continue
        if not apply:
            print(f"candidate {entity} {keep} <- {drop}", flush=True)
            continue
        if db.execute("SELECT 1 FROM merges WHERE kind=? AND keep_id=? AND drop_id=?",
                      (entity, keep, drop)).fetchone():
            continue
        fields = merge_form(crm.compare(entity, keep, drop), keep, drop)
        since = int(time.time()) - 60
        previous = sorted(crm.merge_events(entity, keep, drop, since))
        if any(new != old for new, old in ((crm.card(entity, keep), main), (crm.card(entity, drop), other))):
            print(f"skip {entity} {keep} {drop}: карточка изменилась", flush=True)
            continue
        entry = (entity, keep, drop, since, json.dumps(previous), json.dumps(expected), main_contact(main))
        with db:
            db.execute("INSERT INTO merges VALUES(?,?,?,?,?,?,?,'pending')", entry)
        crm.save(entity, fields)
        for delay in (0, 1, 2, 4):
            time.sleep(delay)
            if verify(crm, entry):
                mark_done(db, entity, keep, drop)
                break
        else:
            raise AwaitingConfirmation(f"Склейка {entity} {keep} <- {drop} не подтверждена")


@contextlib.contextmanager
def journal(directory, account):
    directory = directory / str(account)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / "worker.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with contextlib.closing(sqlite3.connect(directory / "journal.sqlite3")) as db:
            db.execute("CREATE TABLE IF NOT EXISTS merges(kind TEXT,keep_id INTEGER,drop_id INTEGER,"
                       "since INTEGER,events TEXT,links TEXT,main_id INTEGER,state TEXT,"
                       "PRIMARY KEY(kind,keep_id,drop_id))")
            yield db


def main():
    parser = argparse.ArgumentParser(description="Серверное объединение в одном аккаунте amoCRM")
    parser.add_argument("command", choices=["preview", "run", "watch"])
    parser.add_argument("--config", type=Path, default=ROOT / "rules.json")
    parser.add_argument("--credentials-file", type=Path)
    parser.add_argument("--state-dir", type=Path, default=Path.home() / ".local/state/msproduct-amo-merge")
    args = parser.parse_args()
    if args.credentials_file:
        for line in args.credentials_file.read_text().splitlines():
            k, _, v = line.partition("=")
            if k.strip() in {"AMOCRM_SUBDOMAIN", "AMOCRM_LONG_LIVED_TOKEN"}:
                os.environ.setdefault(k.strip(), v.strip().strip("'").strip('"'))
    cfg = read_config(args.config)
    account = cfg["account_id"]
    crm = AmoCRM(account)
    if args.command == "preview":
        for entity in ENTITIES:
            if cfg[entity]["enabled"]:
                process(crm, None, entity, cfg[entity], False)
        return
    with journal(args.state_dir, account) as db:
        while True:
            cfg = read_config(args.config)
            if cfg["account_id"] != account:
                raise RuntimeError("Аккаунт изменился во время работы")
            try:
                recover(crm, db)
                for entity in ENTITIES:
                    if cfg[entity]["enabled"]:
                        process(crm, db, entity, cfg[entity], True)
            except (OSError, ApiError, AwaitingConfirmation) as exc:
                if args.command != "watch" or (isinstance(exc, ApiError) and
                                               exc.status != 429 and exc.status < 500):
                    raise
                print(f"Следующая сверка через {cfg['interval_seconds']} с. {exc}", flush=True)
            if args.command == "run":
                return
            time.sleep(cfg["interval_seconds"])


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, KeyError, sqlite3.Error) as exc:
        raise SystemExit(str(exc))
