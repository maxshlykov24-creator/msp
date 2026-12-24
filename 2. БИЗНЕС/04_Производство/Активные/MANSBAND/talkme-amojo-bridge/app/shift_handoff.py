"""Synchronize the MANSBAND managers' shared amoCRM queue using the existing roster."""
import argparse
from collections import defaultdict
from contextlib import closing
from dataclasses import dataclass, field
import json
import time

import httpx
from sqlalchemy import text

from app.campaign import OWNERS, duty, now
from app.database import get_engine, get_session_factory
from app.pipeline_guard import migration_blocked
from app.reservation_reminders import Clients, ReminderSettings

MANAGERS = frozenset(OWNERS.values())
# Only system-routed inbound work can enter from outside the two-person rota.
ROUTER = 9490530
SUPERVISOR = 12492586
SOURCES = MANAGERS | {ROUTER, SUPERVISOR}
SALES = {9601214, 9601246, 11482377, 11482385}
PROMO = (10730010, 90015549)
CLOSED = {142, 143}
BATCH = 40
INTERVAL = 300
LOCK_ID = 809815724


def chunks(values):
    values = sorted(set(values))
    for start in range(0, len(values), BATCH):
        yield values[start:start + BATCH]


def ids_filter(key, values):
    return {f"filter[{key}][{i}]": v for i, v in enumerate(values)}


def rows(client, kind, params):
    seen = set()
    for page in range(1, 2001):
        limit = 100 if kind == "events" else 250
        for attempt in range(4):
            time.sleep(.3 if not attempt else 2 ** attempt)
            try:
                response = client.amo.get(f"/api/v4/{kind}", params={**params, "limit": limit, "page": page})
            except httpx.TransportError:
                if attempt == 3:
                    raise
                continue
            if response.status_code != 429 and response.status_code < 500:
                break
        response.raise_for_status()
        if response.status_code == 204:
            return
        body = response.json()
        batch = body["_embedded"][kind]
        for item in batch:
            key = item["talk_id" if kind == "talks" else "id"]
            if key in seen:
                raise RuntimeError(f"{kind}: unstable pagination")
            seen.add(key)
            yield item
        if not body.get("_links", {}).get("next") and len(batch) < limit:
            return
    raise RuntimeError(f"{kind}: incomplete pagination")


def lookup(client, kind, ids, **params):
    found = {}
    for group in chunks(ids):
        for item in rows(client, kind, {**params, **ids_filter("id", group)}):
            if item["id"] not in group:
                raise RuntimeError(f"{kind}: ignored ID filter")
            found[item["id"]] = item
    return found


def in_pool(lead):
    return (lead["responsible_user_id"] in MANAGERS and lead["status_id"] not in CLOSED
            and not lead.get("is_deleted") and not migration_blocked(lead))


def open_portfolio(client):
    stages = client.get("/api/v4/leads/pipelines")["_embedded"]["pipelines"]
    result = {}
    for pipeline in stages:
        stage_ids = [s["id"] for s in pipeline["_embedded"]["statuses"]
                     if s["id"] not in CLOSED and s["type"] != 1]
        if not stage_ids:
            continue
        params = {"with": "contacts", **ids_filter("responsible_user_id", sorted(SOURCES))}
        for i, sid in enumerate(stage_ids):
            params[f"filter[statuses][{i}][pipeline_id]"] = pipeline["id"]
            params[f"filter[statuses][{i}][status_id]"] = sid
        for lead in rows(client, "leads", params):
            if (lead["pipeline_id"] != pipeline["id"] or lead["status_id"] not in stage_ids
                    or lead["responsible_user_id"] not in SOURCES):
                raise RuntimeError("unexpected portfolio filter result")
            result[lead["id"]] = lead
    return result


@dataclass
class Plan:
    targets: dict = field(default_factory=lambda: {k: {} for k in ("contacts", "companies", "leads", "tasks")})
    held: dict = field(default_factory=lambda: defaultdict(set))
    task_parents: dict = field(default_factory=dict)
    closed_work: set = field(default_factory=set)
    originals: dict = field(default_factory=dict)
    admitted: dict = field(default_factory=dict)
    chat_only: set = field(default_factory=set)
    chat_links: dict = field(default_factory=dict)
    deadlines: dict = field(default_factory=dict)
    talks: int = 0
    leads: int = 0

    def summary(self):
        return {"portfolio": self.leads, "talks": self.talks,
                "pending": {k: len(v) for k, v in self.targets.items()},
                "exceptions": {k: len(v) for k, v in self.held.items() if v}}


def personal_task(task):
    return "[MB-AUTO:" in (task.get("text") or "") and task["task_type_id"] in (3946574, 3946594)


def blocked(lead):
    return (lead.get("is_deleted") or migration_blocked(lead)
            or any(tag.get("name", "").strip().upper() == "ТЕСТ НЕ ОТПРАВЛЯТЬ"
                   for tag in lead["_embedded"].get("tags", [])))


def managed_stage(client, lead):
    # An explicit assignment to a third party must win over earlier work.
    query = {"filter[entity]": "lead", "filter[entity_id]": lead["id"],
             "filter[type]": "lead_status_changed,entity_responsible_changed"}
    history = list(rows(client, "events", query))
    if any(e["entity_id"] != lead["id"] or e["entity_type"] != "lead" for e in history):
        raise RuntimeError("unexpected lead history")
    latest = max((e["created_at"] for e in history), default=None)
    return bool(history) and all(e["type"] == "lead_status_changed" and e["created_by"] in MANAGERS
                                 for e in history if e["created_at"] == latest)


def manual_assignments(client, ids):
    result = set()
    ordered = sorted(ids)
    for start in range(0, len(ordered), 10):
        group = ordered[start:start + 10]
        query = {"filter[entity]": "lead", "filter[type]": "entity_responsible_changed",
                 **ids_filter("entity_id", group)}
        latest = {}
        for e in rows(client, "events", query):
            lid = e["entity_id"]
            if lid not in group or e["entity_type"] != "lead" or e["type"] != "entity_responsible_changed":
                raise RuntimeError("unexpected owner history")
            latest[lid] = max(latest.get(lid, (0, False)), (e["created_at"], e["created_by"] != 0))
        result.update(lid for lid, (_, manual) in latest.items() if manual)
    return result


def external_task(task):
    return (task.get("entity_type") == "leads" and task.get("created_by") in MANAGERS | {0}
            and not personal_task(task))


def eligible(lead, plan):
    if not lead or blocked(lead):
        return False
    if lead["status_id"] in CLOSED:
        return lead["id"] in plan.closed_work and (lead["responsible_user_id"] in MANAGERS
                or plan.admitted.get(lead["id"]) == admission_key(lead))
    return in_pool(lead) or plan.admitted.get(lead["id"]) == admission_key(lead)


def admission_key(lead):
    return (lead["responsible_user_id"], lead["pipeline_id"], lead["status_id"], lead.get("updated_at"))


def collect(client, outgoing):
    plan = Plan()
    current, = MANAGERS - {outgoing}
    portfolio = open_portfolio(client)
    open_tasks = list(rows(client, "tasks", {"filter[is_completed]": 0,
                                            **ids_filter("responsible_user_id", sorted(SOURCES))}))
    task_leads = {t["entity_id"] for t in open_tasks if t["entity_type"] == "leads"}
    talks = [t for t in rows(client, "talks", {"filter[only_in_work]": 1}) if t["is_in_work"]]
    chat_leads = {t["entity_id"] for t in talks if t.get("entity_type") == "lead" and t.get("entity_id")}
    chat_contacts = {t["contact_id"] for t in talks if t.get("contact_id")}
    direct_contacts = {t["contact_id"] for t in talks if t.get("contact_id") and not t.get("entity_id")}
    for lid, lead in list(portfolio.items()):
        owner = lead["responsible_user_id"]
        if owner in MANAGERS:
            continue
        # Passive campaign and shop cards do not belong to the sales rota.
        promo = (lead["pipeline_id"], lead["status_id"]) == PROMO
        live = (lid in task_leads or lid in chat_leads or
                any(c["id"] in chat_contacts for c in lead["_embedded"]["contacts"]))
        if (blocked(lead) or (lead["pipeline_id"] not in SALES and not (promo and live))
                or (owner == ROUTER and lead.get("created_by") not in MANAGERS | {0})
                or (owner == SUPERVISOR and not managed_stage(client, lead))):
            del portfolio[lid]
            if live:
                plan.held["external_leads"].add(lid)
            continue
        plan.admitted[lid] = admission_key(lead)
    routed = {lid for lid, key in plan.admitted.items() if key[0] == ROUTER}
    for lid in manual_assignments(client, routed):
        plan.held["explicit_owner_leads"].add(lid)
        del portfolio[lid], plan.admitted[lid]
    missing = (task_leads | chat_leads) - portfolio.keys() - plan.held["external_leads"]
    history = lookup(client, "leads", missing, **{"with": "contacts"})
    for lid, lead in history.items():
        # A live conversation can outlast its sale. Only follow its contact,
        # never rewrite historical lead ownership or unrelated companies.
        if lead["status_id"] not in CLOSED or blocked(lead):
            continue
        owner = lead["responsible_user_id"]
        if owner not in MANAGERS:
            if (lead["pipeline_id"] not in SALES or lid not in chat_leads | task_leads
                    or not ((owner == ROUTER and lead.get("created_by") in MANAGERS | {0})
                            or (owner == SUPERVISOR and managed_stage(client, lead)))):
                continue
            plan.admitted[lid] = admission_key(lead)
        plan.closed_work.add(lid)
        portfolio[lid] = lead
    linked = {k: defaultdict(set) for k in ("contacts", "companies")}
    for lid, lead in portfolio.items():
        if lid in plan.closed_work and lid not in task_leads:
            continue
        for kind in linked:
            for item in lead["_embedded"][kind]:
                linked[kind][item["id"]].add(lid)
        if lid in plan.closed_work:
            continue
        if not eligible(lead, plan):
            plan.held["blocked_leads"].add(lid)
            continue
        plan.leads += 1
        if lead["responsible_user_id"] != current:
            plan.originals["leads", lid] = lead["responsible_user_id"]
            plan.targets["leads"][lid] = {lid}

    for talk in talks:
        contact = talk.get("contact_id")
        if not contact:
            plan.held["unlinked_talks"].add(talk["talk_id"])
        elif talk.get("entity_type") == "lead" and talk.get("entity_id") in portfolio and talk["entity_id"] not in plan.held["blocked_leads"]:
            linked["contacts"][contact].add(talk["entity_id"])
            plan.chat_links.setdefault(contact, set()).add(talk["entity_id"])
            plan.talks += 1
        elif not talk.get("entity_id"):
            linked["contacts"].setdefault(contact, set())
            plan.chat_links.setdefault(contact, set()).add(None)

    # An open task can be attached directly to a contact or company outside an active deal.
    for task in open_tasks:
        if task["entity_type"] in linked:
            linked[task["entity_type"]].setdefault(task["entity_id"], set())
    parents = {}
    for kind, links in linked.items():
        parents[kind] = lookup(client, kind, links, **{"with": "leads"})
        outside = {r["id"] for item in parents[kind].values() for r in item["_embedded"]["leads"]} - portfolio.keys()
        extra_leads = lookup(client, "leads", outside)
        for entity_id, anchors in links.items():
            entity = parents[kind].get(entity_id)
            if entity is None:
                plan.held["unavailable_" + kind].add(entity_id)
                continue
            owner = entity["responsible_user_id"]
            refs = {r["id"] for r in entity["_embedded"]["leads"]}
            # Contact-only chats may be linked solely to completed promo requests.
            if kind == "contacts" and entity_id in direct_contacts and owner == ROUTER and refs:
                if all(r in extra_leads and extra_leads[r]["pipeline_id"] == PROMO[0]
                       and extra_leads[r]["status_id"] in CLOSED and not blocked(extra_leads[r])
                       and extra_leads[r]["responsible_user_id"] == ROUTER
                       and extra_leads[r].get("created_by") == 0 for r in refs):
                    for r in refs:
                        plan.closed_work.add(r)
                        plan.admitted[r] = admission_key(extra_leads[r])
                    anchors.update(refs)
            work = set(anchors) | (refs & portfolio.keys())
            if owner not in MANAGERS and not (work and (owner == ROUTER or
                    (owner == SUPERVISOR and kind == "contacts" and
                     (work - plan.closed_work or work & plan.admitted.keys())))):
                plan.held["other_owner_" + kind].add(entity_id)
                continue
            # A shared customer may also have a live deal outside this team's portfolio.
            if ((anchors | refs) & plan.held["blocked_leads"] or
                    any(r not in extra_leads or migration_blocked(extra_leads[r]) or extra_leads[r]["status_id"] not in CLOSED
                        for r in refs - portfolio.keys())):
                plan.held["shared_or_migrating_" + kind].add(entity_id)
                continue
            if owner != current:
                if (kind == "contacts" and entity_id in plan.chat_links and
                        not work - plan.closed_work and not work & task_leads):
                    plan.chat_only.add(entity_id)
                plan.originals[kind, entity_id] = owner
                plan.targets[kind][entity_id] = work

    for task in open_tasks:
        if task["responsible_user_id"] not in SOURCES:
            raise RuntimeError("unexpected task owner filter")
        if task["is_completed"] or task["responsible_user_id"] == current:
            continue
        tid, parent, eid = task["id"], task.get("entity_type"), task.get("entity_id")
        if task["responsible_user_id"] != outgoing and not external_task(task):
            plan.held["private_tasks"].add(tid)
            continue
        if personal_task(task):
            plan.held["personal_or_courier_tasks"].add(tid)
            continue
        if parent == "leads":
            if (not eligible(portfolio.get(eid), plan) or
                    (eid in plan.closed_work and eid in plan.admitted and task["responsible_user_id"] != outgoing)):
                plan.held["outside_portfolio_tasks"].add(tid)
                continue
            anchors = {eid}
        elif parent in parents:
            if (eid not in parents[parent] or parents[parent][eid]["responsible_user_id"] not in MANAGERS
                    or eid in plan.held["shared_or_migrating_" + parent]):
                plan.held["outside_portfolio_tasks"].add(tid)
                continue
            anchors = linked[parent][eid]
        elif not eid:
            anchors = set()
        else:
            plan.held["outside_portfolio_tasks"].add(tid)
            continue
        plan.originals["tasks", tid] = task["responsible_user_id"]
        plan.deadlines[tid] = task.get("complete_till")
        plan.targets["tasks"][tid] = anchors
        plan.task_parents[tid] = (parent, eid)
    return plan


def apply_batch(client, kind, group, plan, current, outgoing):
    targets = plan.targets[kind]
    refs = set().union(*(targets[i] for i in group))
    guards = lookup(client, "leads", refs, **{"with": "contacts"})
    related = kind in ("contacts", "companies")
    params = {"with": "leads"} if related else {}
    entities = guards if kind == "leads" else lookup(client, kind, group, **params)
    task_cards = {}
    if kind == "tasks":
        for parent in ("contacts", "companies"):
            parent_ids = {row["entity_id"] for row in entities.values() if row.get("entity_type") == parent}
            task_cards.update({(parent, i): card for i, card in
                               lookup(client, parent, parent_ids, **{"with": "leads"}).items()})
    cards = list(entities.values()) if related else list(task_cards.values())
    linked = {r["id"] for card in cards for r in card["_embedded"]["leads"]}
    guards.update(lookup(client, "leads", linked - guards.keys()))
    live_chats = None
    updates = []
    for eid in group:
        item = entities.get(eid)
        if not item or item["responsible_user_id"] != plan.originals[kind, eid]:
            continue
        if any(not eligible(guards.get(ref), plan) for ref in targets[eid]):
            continue
        card = item if related else None
        if kind == "tasks":
            parent = (item.get("entity_type"), item.get("entity_id"))
            if (item["is_completed"] or personal_task(item) or parent != plan.task_parents[eid]
                    or item.get("complete_till") != plan.deadlines[eid]
                    or (item["responsible_user_id"] != outgoing and not external_task(item))):
                continue
            if parent[0] in ("contacts", "companies"):
                card = task_cards.get(parent)
                if not card or card["responsible_user_id"] not in MANAGERS:
                    continue
        if card:
            fresh_links = [r["id"] for r in card["_embedded"]["leads"]]
            detached = targets[eid] and not targets[eid].intersection(fresh_links) and not any(
                eid in {c["id"] for c in guards[r]["_embedded"].get(kind, [])} for r in targets[eid])
            if detached or (kind == "contacts" and eid in plan.chat_only):
                if kind != "contacts" or eid not in plan.chat_links:
                    continue
                if live_chats is None:
                    live_chats = {(t["contact_id"], t["entity_id"]) for t in
                                  rows(client, "talks", {"filter[only_in_work]": 1})
                                  if t["is_in_work"] and (t.get("entity_type") == "lead" or not t.get("entity_id"))}
                if not any((eid, r) in live_chats for r in plan.chat_links[eid]):
                    continue
            if any(ref not in guards or blocked(guards[ref])
                   or (guards[ref]["status_id"] not in CLOSED and not eligible(guards[ref], plan))
                   for ref in fresh_links):
                continue
        updates.append({"id": eid, "responsible_user_id": current})
    if not updates:
        return
    if duty(now()) != current:
        raise RuntimeError("shift_changed")
    # Log the before/after pair and exact IDs before sending, including ambiguous attempts.
    for source in sorted({plan.originals[kind, x["id"]] for x in updates}):
        ids = [x["id"] for x in updates if plan.originals[kind, x["id"]] == source]
        print(json.dumps({"before": source, "after": current, "kind": kind, "ids": ids}), flush=True)
    response = client.amo.patch(f"/api/v4/{kind}", json=updates)
    response.raise_for_status()
    accepted = {item["id"] for item in response.json()["_embedded"][kind]}
    if accepted != {item["id"] for item in updates}:
        raise RuntimeError(f"{kind}: incomplete PATCH acknowledgement")
    actual = lookup(client, kind, accepted)
    if any(actual.get(i, {}).get("responsible_user_id") != current for i in accepted):
        raise RuntimeError(f"{kind}: owner readback failed")
    if kind == "tasks" and any(actual[i].get("complete_till") != plan.deadlines[i] for i in accepted):
        raise RuntimeError("tasks: deadline changed during handoff")


def reconcile(client, apply=False):
    owner = duty(now())
    outgoing, = MANAGERS - {owner}
    account = client.get("/api/v4/account")
    if account.get("subdomain") != "mansband":
        raise RuntimeError("unexpected amoCRM account")
    if not client.get(f"/api/v4/users/{owner}")["rights"]["is_active"]:
        raise RuntimeError("inactive_shift_owner")
    plan = collect(client, outgoing)
    print(json.dumps({"shift": owner, **plan.summary()}), flush=True)
    if not apply:
        return plan
    for kind, targets in plan.targets.items():
        for group in chunks(targets):
            apply_batch(client, kind, group, plan, owner, outgoing)
    if any(plan.targets.values()):
        remaining = collect(client, outgoing)
        print(json.dumps({"verified": remaining.summary()}), flush=True)
        if any(remaining.targets.values()):
            raise RuntimeError("pending_changes_after_verification")
    if duty(now()) != owner:
        raise RuntimeError("shift_changed")


def run_once(apply):
    with get_engine().connect() as lock:
        if not lock.scalar(text("SELECT pg_try_advisory_lock(:id)"), {"id": LOCK_ID}):
            raise RuntimeError("shift_worker_busy")
        try:
            with get_session_factory()() as db, closing(Clients(db, ReminderSettings())) as client:
                return reconcile(client, apply)
        finally:
            lock.execute(text("SELECT pg_advisory_unlock(:id)"), {"id": LOCK_ID})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--loop", action="store_true")
    args = parser.parse_args()
    failures = 0
    while True:
        try:
            run_once(args.apply)
            failures = 0
        except Exception as exc:
            if not args.loop:
                raise
            reason = f"HTTP {exc.response.status_code}" if isinstance(exc, httpx.HTTPStatusError) else str(exc)[:120] if isinstance(exc, (ValueError, RuntimeError)) else type(exc).__name__
            failures = min(failures + 1, 5)
            print("shift_handoff_failed", reason, flush=True)
        if not args.loop:
            break
        # A failed PATCH may have been accepted. Always re-plan before retry.
        time.sleep(min(15 * 2 ** failures, INTERVAL) if failures else INTERVAL)
