"""Reconcile completed Telphin days with native amoCRM notes, using provider IDs."""
import argparse
import datetime as dt
import json
import re
import sys
import time
from collections import Counter, defaultdict

import httpx
from sqlalchemy import select, text

from app.calltrack.models import CallEvent
from app.calltrack.pool import MSK
from app.calltrack.telphin import ingest
from app.config import get_settings
from app.database import get_engine, get_session_factory
from app.models import KvState
from app.oauth_amocrm import api_base
from app.tokens import get_valid_access_token

API = "https://apiproxy.telphin.ru"
UTC = dt.timezone.utc
IDENTIFIER = re.compile(r"(?<![a-f0-9])([a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?![a-f0-9])", re.I)


def call_keys(value):
    return {m.group(1).lower().replace("-", "") for m in IDENTIFIER.finditer(str(value or ""))}


def midnight(day):
    return dt.datetime.combine(day, dt.time.min, MSK)


def moment(value):
    return dt.datetime.fromisoformat(value).replace(tzinfo=UTC)


def json_get(client, path, params=None):
    for attempt in range(4):
        # Leave room for the live bridge in the same provider/CRM account.
        time.sleep(0.35)
        response = client.get(path, params=params)
        if response.status_code not in (429, 502, 503, 504) or attempt == 3:
            response.raise_for_status()
            return response.json() if response.status_code != 204 else {}
        retry = response.headers.get("Retry-After", "")
        if retry and (not retry.isdigit() or int(retry) > 90):
            response.raise_for_status()
        time.sleep(max(2 ** attempt, int(retry) if retry else 0))


def history(client, owner, start, end):
    result = {}
    for page in range(1, 1001):
        params = {"start_datetime": (start - dt.timedelta(days=1)).astimezone(UTC).strftime("%Y-%m-%d %H:%M:%S"),
                  "end_datetime": (end + dt.timedelta(days=1)).astimezone(UTC).strftime("%Y-%m-%d %H:%M:%S"),
                  "page": page, "per_page": 100}
        data = json_get(client, f"/api/ver1.0/client/{owner}/call_history/", params)
        if int(data["page"]) != page:
            raise ValueError("Unexpected Telphin page")
        rows = data["call_history"]
        for row in rows:
            if row["flow"] == "in" and start <= moment(row["init_time_gmt"]) < end:
                key = str(row["call_uuid"]).lower()
                if not re.fullmatch("[a-f0-9]{32}", key):
                    raise ValueError("Unrecognized provider call ID")
                result[key] = row
        if len(rows) < int(data["per_page"]):
            return result
    raise ValueError("Incomplete Telphin history")


def native_notes(client, start, end):
    by_uid = {}
    for entity in ("leads", "contacts"):
        for page in range(1, 1001):
            data = json_get(client, f"/api/v4/{entity}/notes", {
                "filter[note_type][]": "call_in", "filter[updated_at][from]": int(start.timestamp()),
                "page": page, "limit": 250, "order[id]": "asc"})
            for row in data.get("_embedded", {}).get("notes", []):
                p = row.get("params") or {}
                if not (start.timestamp() <= row["created_at"] < end.timestamp()
                        and row["note_type"] == "call_in"
                        and re.search("телфин|telphin", str(p.get("source")), re.I)):
                    continue
                uid = p.get("uniq") or f"unidentified:{entity}:{row['id']}"
                note = by_uid.setdefault(uid, {"leads": set(), "contacts": set(), "time": row["created_at"]})
                note[entity].add(int(row["entity_id"]))
            if not data.get("_links", {}).get("next"):
                break
        else:
            raise ValueError("Incomplete amoCRM notes")
    return by_uid


def match_notes(records, notes):
    owners = defaultdict(set)
    for uuid, record in records.items():
        owners[uuid].add(uuid)
        for leg in record.get("cdr") or []:
            for key in call_keys(leg.get("record_uuid")) | call_keys(leg.get("call_uuid")):
                owners[key].add(uuid)
    matched = defaultdict(list)
    orphan = []
    for uid, note in notes.items():
        candidates = set().union(*(owners[k] for k in call_keys(uid)))
        if len(candidates) == 1:
            matched[candidates.pop()].append(note)
        else:
            orphan.append(note)
    return matched, orphan


class LeadLookup:
    def __init__(self, client):
        self.client = client
        self.cards = {}
        self.contacts = {}

    def card(self, lead_id):
        if lead_id not in self.cards:
            self.cards[lead_id] = json_get(self.client, f"/api/v4/leads/{lead_id}")
        return self.cards[lead_id]

    def at_call(self, notes, at):
        direct = {lead for n in notes for lead in n["leads"]}
        if direct:
            return (next(iter(direct)), "lead_note") if len(direct) == 1 else (None, "multiple_lead_notes")
        contacts = {contact for n in notes for contact in n["contacts"]}
        if len(contacts) != 1:
            return None, "no_unique_contact" if notes else "no_crm_note"
        contact = contacts.pop()
        if contact not in self.contacts:
            data = json_get(self.client, f"/api/v4/contacts/{contact}", {"with": "leads"})
            self.contacts[contact] = [int(item["id"]) for item in data.get("_embedded", {}).get("leads", [])]
        eligible = []
        for lead_id in self.contacts[contact]:
            card = self.card(lead_id)
            if (0 < (card.get("created_at") or 0) <= at + get_settings().ct_call_window_minutes * 60
                    and (not card.get("closed_at") or card["closed_at"] >= at)):
                eligible.append(lead_id)
        return (eligible[0], "unique_deal_at_call") if len(eligible) == 1 else (None, "no_unique_deal_at_call")


def save_state(db, key, value):
    row = db.get(KvState, key)
    if row is None:
        row = KvState(key=key)
        db.add(row)
    row.value = json.dumps(value, ensure_ascii=False)
    row.updated_at = dt.datetime.now(UTC)


def goal_reports(db, first, last):
    """Metrika reports by visit date; the upload cohort below uses the time of the call."""
    s = get_settings()
    if not s.ct_metrika_enabled or not s.ct_metrika_token:
        return {}
    counter = s.ct_metrika_counter_id
    reports = defaultdict(Counter)
    with httpx.Client(base_url="https://api-metrika.yandex.net", timeout=30,
                      headers={"Authorization": "OAuth " + s.ct_metrika_token}) as client:
        base = f"/management/v1/counter/{counter}"
        goals = json_get(client, base + "/goals")["goals"]
        ids = [g["id"] for g in goals if any(c.get("url") == s.ct_metrika_goal for c in g.get("conditions", []))]
        if len(ids) != 1:
            raise ValueError("Cannot resolve the configured Metrika goal")
        metric = "ym:s:goal" + str(ids[0])
        stats = json_get(client, "/stat/v1/data", {"ids": counter, "date1": str(first), "date2": str(last),
                         "dimensions": "ym:s:date", "metrics": metric + "reaches," + metric + "visits",
                         "accuracy": "full", "limit": 10000})
        if stats.get("sampled"):
            raise ValueError("Sampled Metrika report")
        for row in stats["data"]:
            day = dt.date.fromisoformat(row["dimensions"][0]["name"])
            reports[day].update(reaches=int(row["metrics"][0]), target_visits=int(row["metrics"][1]))
        uploadings = json_get(client, base + "/offline_conversions/uploadings", {"type": "BASIC", "limit": 10000})
        remote = {u["id"]: u for u in uploadings["uploadings"]}
    rows = db.execute(text("""SELECT value FROM kv_state WHERE key LIKE :prefix
            AND (value::jsonb->>'time')::bigint >= :lo AND (value::jsonb->>'time')::bigint < :hi"""),
            {"prefix": f"ct_metrika:{counter}:{s.ct_metrika_goal}:%", "lo": int(midnight(first).timestamp()),
             "hi": int(midnight(last + dt.timedelta(days=1)).timestamp())})
    for value, in rows:
        state = json.loads(value)
        day = dt.datetime.fromtimestamp(state["time"], MSK).date()
        upload = remote.get(state.get("upload_id"), {})
        if upload.get("status") == "PROCESSED":
            reports[day]["processed"] += 1
            if upload.get("linked_quantity") is None:
                reports[day]["linkage_unknown"] += 1
            else:
                reports[day]["linked"] += int(upload["linked_quantity"])
        elif state.get("status") != "skipped":
            reports[day]["pending_or_unverified"] += 1
    return {first + dt.timedelta(days=i): dict(reports[first + dt.timedelta(days=i)])
            for i in range((last - first).days + 1)}


def stage_link(call, lookup, notes):
    if call.status not in {"cdr_review", "no_lead", "error"}:
        return None
    if (call.result or {}).get("cdr_link"):
        return "previously_checked"
    at = int(call.started_at.timestamp())
    lead_id, evidence = lookup.at_call(notes, at)
    if not lead_id or (call.lead_id and call.lead_id != lead_id):
        return evidence if not lead_id else "conflicting_lead"
    card = lookup.card(lead_id)
    if not card.get("id"):
        return "missing_card"
    repeat = card["created_at"] < at - 120
    call.lead_id = lead_id
    call.status = "retry"
    call.result = {**(call.result or {}), "cdr_link": evidence, "repeat_note_pending": repeat,
                   "apply_failures": 0, "reconcile_attempts": 0}
    return evidence


def run_period(db, records, crm, first, last, apply):
    start, end = midnight(first), midnight(last + dt.timedelta(days=1))
    matched, extra = match_notes(records, native_notes(crm, start - dt.timedelta(hours=1), end + dt.timedelta(hours=1)))
    lookup = LeadLookup(crm)
    counts = defaultdict(Counter)
    call_sources = defaultdict(Counter)
    lead_sources = defaultdict(Counter)
    missing = defaultdict(list)
    tech_id = None
    from app import amo_v4
    field = amo_v4.select_field(name=get_settings().ct_tech_source_field, access_token=crm.headers["Authorization"][7:])
    if field:
        tech_id = field.get("field_id")
    for note in extra:
        day = dt.datetime.fromtimestamp(note["time"], MSK).date()
        if first <= day <= last:
            counts[day]["crm_only_or_ambiguous"] += 1
    for uuid, row in sorted(records.items(), key=lambda item: item[1]["init_time_gmt"]):
        at = moment(row["init_time_gmt"])
        day = at.astimezone(MSK).date()
        if not first <= day <= last:
            continue
        stat = counts[day]
        stat["operator"] += 1
        stat["connected" if row["result"] == "bridged" else "not_connected"] += 1
        stat["crm_note"] += bool(matched[uuid])
        call = db.scalar(select(CallEvent).where(CallEvent.call_id == uuid))
        if call is None and apply:
            call = ingest(db, {"call_id": uuid, "called": row.get("did_number"), "caller": row.get("from_username"),
                               "started_at": at.isoformat(), "incoming": True}, from_history=True)
        if call is None:
            stat["missing_in_bridge"] += 1
            continue
        native = (call.raw or {}).get("EventType") == "dial-in"
        stat["native_webhook"] += native
        if not native:
            missing[day].append({"call": call.id, "operator_result": row["result"], "crm_note": bool(matched[uuid])})
        if apply and call.status in {"cdr_review", "no_lead", "error"}:
            # Session autoflush is disabled. Persist the newly frozen visit before refreshing.
            db.flush()
            db.refresh(call, with_for_update=True)
            stage_link(call, lookup, matched[uuid])
            db.commit()
        stat["with_lead"] += bool(call.lead_id)
        stat["with_visit"] += bool(call.visit_id)
        stat["accounted"] += 1
        snap = (call.result or {}).get("attribution_snapshot") or {}
        source = snap.get("tech_source") or (snap.get("tracking") or {}).get("utm_source") or "Не определён"
        if source == "sms_numb":
            source = "SMS Calltouch"
        call_sources[day][source] += 1
        if call.lead_id and tech_id:
            card = lookup.card(call.lead_id)
            actual = next((f["values"][0].get("value") for f in card.get("custom_fields_values") or []
                           if f["field_id"] == tech_id and f.get("values")), None)
            lead_sources[day][actual or "Не заполнен"] += 1
    existing = db.scalars(select(CallEvent).where(CallEvent.started_at >= start, CallEvent.started_at < end,
                                                   CallEvent.status != "archived_test")).all()
    for call in existing:
        if call.call_id.lower() not in records:
            counts[call.started_at.astimezone(MSK).date()]["bridge_only"] += 1
    try:
        metrics = goal_reports(db, first, last)
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        print("Metrika report unavailable:", type(exc).__name__, flush=True)
        metrics = {}
    day = first
    while day <= last:
        report = {"date": day.isoformat(), "counts": dict(counts[day]), "call_sources": dict(call_sources[day]),
                  "lead_sources": dict(lead_sources[day]), "without_webhook": missing[day],
                  "metrika": metrics.get(day)}
        if apply:
            save_state(db, "ct_cdr_day:" + day.isoformat(), report)
        print(day.isoformat(), json.dumps(dict(counts[day]), sort_keys=True), flush=True)
        day += dt.timedelta(days=1)
    if apply:
        db.commit()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--from-day", type=dt.date.fromisoformat)
    parser.add_argument("--through", type=dt.date.fromisoformat)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--input-history", action="store_true",
                        help="Read a completed operator export on stdin instead of reading API credentials")
    args = parser.parse_args()
    payload = json.load(sys.stdin)
    yesterday = dt.datetime.now(MSK).date() - dt.timedelta(days=1)
    with get_engine().connect() as lock:
        if not lock.scalar(text("SELECT pg_try_advisory_lock(95530803, -1)")):
            raise SystemExit("A journal reconciliation is running")
        try:
            with get_session_factory()() as db, httpx.Client(base_url=API, timeout=30) as provider:
                state = db.get(KvState, "ct_cdr_check")
                last = args.through or yesterday
                # Refresh the two previous days to include delayed CRM notes and goal linkage.
                overlap = last - dt.timedelta(days=2)
                first = args.from_day or (min(overlap, dt.date.fromisoformat(json.loads(state.value)["through"])) if state else overlap)
                if first > last or last > yesterday:
                    raise ValueError("Expected completed Moscow days")
                if args.input_history:
                    if (payload["from_day"] != str(first) or payload["through"] != str(last)
                            or payload.get("complete") is not True):
                        raise ValueError("Journal period or completeness mismatch")
                    records = {r["call_uuid"].lower(): r for r in payload["records"]}
                    if len(records) != len(payload["records"]):
                        raise ValueError("Duplicate operator ID")
                else:
                    auth = provider.post("/oauth/token", data={"grant_type": "client_credentials",
                                         "client_id": payload["client_id"], "client_secret": payload["client_secret"]})
                    auth.raise_for_status()
                    provider.headers["Authorization"] = "Bearer " + auth.json()["access_token"]
                    owner = int(json_get(provider, "/api/ver1.0/user/")["client_id"])
                    records = history(provider, owner, midnight(first) - dt.timedelta(hours=1),
                                      midnight(last + dt.timedelta(days=1)) + dt.timedelta(hours=1))
                token = get_valid_access_token(db)
                with httpx.Client(base_url=api_base(get_settings()), headers={"Authorization": "Bearer " + token},
                                  timeout=30) as crm:
                    run_period(db, records, crm, first, last, args.apply)
                if args.apply and not args.from_day:
                    save_state(db, "ct_cdr_check", {"through": last.isoformat()})
                    db.commit()
        finally:
            lock.execute(text("SELECT pg_advisory_unlock(95530803, -1)"))


if __name__ == "__main__":
    main()

