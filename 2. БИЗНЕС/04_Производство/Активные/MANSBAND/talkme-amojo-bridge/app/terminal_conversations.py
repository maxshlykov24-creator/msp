"""Close amoCRM talks only after verifying all deals belonging to their contact."""
import httpx

from sqlalchemy import select

from app import message_templates as templates
from app.pipeline_guard import migration_blocked

FINAL = {142, 143}
GRACE = 48 * 3600
ACTIVATION = "terminal-talk-cutover-v1"
BACKLOG = "terminal-talk-backlog-v1-"
EVENT = "terminal-talk-event-v1-"


def groups(values, size=120):
    values = list(values)
    for start in range(0, len(values), size):
        yield values[start:start + size]


def read_ids(client, kind, ids, **params):
    field = "talk_id" if kind == "talks" else "id"
    found = {}
    for batch in groups(sorted(set(ids))):
        body = client.get("/api/v4/" + kind, limit=250,
                          **{f"filter[{field}][]": batch, **params})
        rows = body.get("_embedded", {}).get(kind, [])
        for row in rows:
            key = row[field]
            if key not in batch or key in found:
                raise ValueError(f"Unexpected {kind} ID filter response")
            found[key] = row
    return found


def references(entity, kind):
    return {entry["id"] for entry in entity["_embedded"][kind]}


def binding(talk):
    """Distinguish a verified contact-only talk from a missing or moved binding."""
    cid, owner, kind = talk["contact_id"], talk["entity_id"], talk["entity_type"]
    if not cid or references(talk, "contacts") != {cid} or references(talk, "customers"):
        raise ValueError("unverified_contact")
    if kind == "lead" and owner and references(talk, "leads") == {owner}:
        return cid, owner
    if kind is None and owner is None and not references(talk, "leads"):
        return cid, None
    raise ValueError("unverified_owner")


def ownership(client, talks):
    links, result = {}, {}
    for tid, talk in talks.items():
        try:
            links[tid] = binding(talk)
        except (KeyError, TypeError, ValueError):
            result[tid] = ("unknown", 0)
    contacts = read_ids(client, "contacts", {cid for cid, _ in links.values()}, **{"with": "leads"})
    by_contact = {}
    for cid, contact in contacts.items():
        if isinstance(contact.get("_embedded", {}).get("leads"), list) and not contact.get("is_deleted"):
            by_contact[cid] = references(contact, "leads")
    all_ids = {lid for ids in by_contact.values() for lid in ids}
    all_ids.update(owner for _, owner in links.values() if owner)
    leads = read_ids(client, "leads", all_ids)
    for tid, (cid, owner) in links.items():
        ids = by_contact.get(cid)
        if ids is None:
            result[tid] = ("unknown", 0)
            continue
        ids = ids | ({owner} if owner else set())
        if any(lid not in leads or not leads[lid].get("status_id") or leads[lid].get("is_deleted")
               or migration_blocked(leads[lid]) for lid in ids):
            result[tid] = ("unknown", 0)
        elif owner and leads[owner]["status_id"] not in FINAL:
            result[tid] = ("direct_active", 0)
        elif any(leads[lid]["status_id"] not in FINAL for lid in ids):
            result[tid] = ("other_active", 0)
        elif any(not isinstance(leads[lid].get("closed_at"), int) or leads[lid]["closed_at"] <= 0
                 for lid in ids):
            result[tid] = ("unknown", 0)
        else:
            result[tid] = ("eligible", max((leads[lid]["closed_at"] for lid in ids), default=0))
    return result


def close_batch(client, expected, *, now, cutover=None):
    """Read live bindings and deal states just before closing. Confirm async responses by GET."""
    talks = read_ids(client, "talks", expected)
    pending, result = {}, {}
    for tid, (cid, owner) in expected.items():
        talk = talks.get(tid)
        if not talk:
            result[tid] = "unknown"
        elif talk.get("status") == "closed" and talk.get("is_in_work") is False:
            result[tid] = "already_closed"
        elif talk.get("contact_id") != cid or talk.get("entity_id") != owner:
            result[tid] = "moved"
        elif talk.get("status") != "in_work" or talk.get("is_in_work") is not True:
            result[tid] = "unknown"
        else:
            pending[tid] = talk
    requested = []
    for tid, (reason, closed_at) in ownership(client, pending).items():
        if reason != "eligible":
            result[tid] = reason
        elif closed_at + GRACE > now and (cutover is None or closed_at >= cutover):
            result[tid] = "within_48h"
        else:
            response = client.amo.post(f"/api/v4/talks/{tid}/close", json={"force_close": True})
            if response.status_code not in (202, 422):
                response.raise_for_status()
                raise ValueError("Unexpected talk close response")
            requested.append(tid)
    verified = read_ids(client, "talks", requested)
    for tid in requested:
        talk = verified.get(tid) or {}
        result[tid] = ("closed" if talk.get("status") == "closed" and talk.get("is_in_work") is False
                       else "awaiting_crm")
    return result


def record(db, key, state, result):
    op = db.get(templates.Operation, key)
    if op is None:
        op = templates.Operation(id=key)
        db.add(op)
    op.state, op.digest, op.result = state, templates.digest(result), result
    return op


def close_stage_event(client, event, now):
    lead = client.get(f"/api/v4/leads/{event.lead_id}", **{"with": "contacts"})
    if lead.get("id") != event.lead_id or migration_blocked(lead):
        return "retry"
    if lead.get("status_id") not in FINAL:
        return "reopened"
    if not isinstance(lead.get("closed_at"), int):
        return "retry"
    if lead["closed_at"] + GRACE > now:
        return "retry"
    contacts = references(lead, "contacts")
    direct = templates.all_pages(client, "/api/v4/talks", "talks", **{
        "filter[entity_type]":"lead", "filter[entity_id]":event.lead_id, "filter[only_in_work]":1})
    for talk in direct:
        if talk.get("entity_id") != event.lead_id or talk.get("entity_type") != "lead":
            raise ValueError("Unexpected talk in lead lookup")
        contacts.add(binding(talk)[0])
    seen = set()
    for cid in contacts:
        talks = templates.all_pages(client, "/api/v4/talks", "talks",
                                    **{"filter[contact_id]": cid, "filter[only_in_work]": 1})
        expected = {}
        for talk in talks:
            if talk["contact_id"] != cid or talk["talk_id"] in seen:
                raise ValueError("Unexpected talk in contact lookup")
            seen.add(talk["talk_id"])
            expected[talk["talk_id"]] = (cid, talk["entity_id"])
        for batch in groups(expected, 6):
            states = close_batch(client, {tid: expected[tid] for tid in batch}, now=now)
            if set(states.values()) - {"closed", "already_closed", "direct_active", "other_active", "moved"}:
                return "retry"
    return "done"


def sweep_events(db, client, stamp):
    from app.crm_automation_worker import Event
    op = templates.Operation
    activation = db.get(op, ACTIVATION)
    if activation is None:
        return
    now = int(stamp.timestamp())
    query = select(Event).outerjoin(op, op.id == EVENT + Event.id).where(
        Event.at >= activation.result["at"], Event.at <= now - GRACE,
        Event.after["id"].as_integer().in_(FINAL),
        (op.id.is_(None)) | ((op.state == "waiting") & (op.result["next_check"].as_integer() <= now)),
    ).order_by(Event.at, Event.id).limit(10)
    for event in list(db.scalars(query)):
        try:
            reason = close_stage_event(client, event, now)
        except (ValueError, KeyError, TypeError, httpx.HTTPError):
            reason = "retry"
        record(db, EVENT + event.id, "waiting" if reason == "retry" else "done",
               {"reason": reason, "next_check": now + 900})
        db.commit()
