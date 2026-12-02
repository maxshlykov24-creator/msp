"""Take a frozen inventory, close eligible talks in resumable batches, and verify it."""
import argparse
from collections import Counter
from contextlib import closing
import json
import time

import httpx

from sqlalchemy import select, text

from app import terminal_conversations as tc
from app.database import get_engine, get_session_factory
from app.message_templates import Operation
from app.reservation_reminders import Clients, ReminderSettings

LOCK = 674002187


class CleanupClient:
    """Retry reads in place when other CRM workers consume the account rate limit."""
    def __init__(self, client):
        self.client = client
        self.amo = client.amo

    def get(self, path, **params):
        for attempt in range(10):
            try:
                return self.client.get(path, **params)
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code not in (429, 502, 503, 504):
                    raise
                delay = int(exc.response.headers.get("Retry-After") or 0)
            except httpx.TransportError:
                delay = 0
            time.sleep(max(delay, min(5 * (attempt+1), 60)))
        raise RuntimeError("CRM read retry limit reached")


def snapshot(db, client):
    activation = db.get(Operation, tc.ACTIVATION)
    if activation:
        # Keep the frozen cleanup boundary and carry over unexpired stage deadlines.
        if "snapshot_at" not in activation.result:
            at = activation.result["at"]
            tc.record(db, tc.ACTIVATION, activation.state, {
                **activation.result, "snapshot_at": at, "at": at - tc.GRACE})
            db.commit()
        return
    at = int(time.time())
    head = client.get("/api/v4/talks", limit=250).get("_embedded", {}).get("talks", [])
    last = max((x["talk_id"] for x in head), default=0)
    talks = {}
    for batch in tc.groups(range(1, last + 1)):
        talks.update(tc.read_ids(client, "talks", batch, **{"filter[only_in_work]": 1}))
    if any(t.get("is_in_work") is not True for t in talks.values()):
        raise ValueError("Unexpected open talk filter")
    classified = tc.ownership(client, talks)
    counts = Counter()
    for tid, talk in talks.items():
        state, closed_at = classified[tid]
        if talk.get("status") != "in_work":
            state = "unknown"
        counts[state] += 1
        db.add(Operation(id=tc.BACKLOG + str(tid), state="ready" if state == "eligible" else state,
                         digest="snapshot", result={"tid":tid, "cid":talk["contact_id"],
                         "owner":talk["entity_id"], "initial":state, "read":talk.get("is_read"),
                         "closed_at":closed_at}))
    tc.record(db, tc.ACTIVATION, "live", {"at": at - tc.GRACE, "snapshot_at": at,
                                          "max_talk_id": last, "counts": dict(counts)})
    db.commit()


def status(db):
    activation = db.get(Operation, tc.ACTIVATION)
    print(json.dumps({"snapshot": activation.result if activation else None,
                      "states": dict(Counter(db.scalars(select(Operation.state).where(
                          Operation.id.startswith(tc.BACKLOG)))))}), flush=True)


def apply(db, client):
    activation = db.get(Operation, tc.ACTIVATION)
    if activation is None:
        raise ValueError("Take a snapshot first")
    cutover = activation.result.get("snapshot_at", activation.result["at"])
    while True:
        now = int(time.time())
        rows = list(db.scalars(select(Operation).where(
            Operation.id.startswith(tc.BACKLOG), Operation.state.in_(("ready", "waiting")),
            (Operation.result["next_check"].as_integer().is_(None)) |
            (Operation.result["next_check"].as_integer() <= now),
        ).order_by(Operation.id).limit(6)))
        if not rows:
            return
        expected = {r.result["tid"]:(r.result["cid"],r.result["owner"]) for r in rows}
        for attempt in range(10):
            try:
                outcomes = tc.close_batch(client, expected, now=int(time.time()), cutover=cutover)
                break
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code not in (429, 502, 503, 504):
                    raise
                delay = int(exc.response.headers.get("Retry-After") or 0)
            except httpx.TransportError:
                delay = 0
            # Re-read all bindings and confirmed close outcomes after an uncertain POST.
            time.sleep(max(delay, min(5 * (attempt+1), 60)))
        else:
            raise RuntimeError("CRM close retry limit reached")
        for row in rows:
            reason = outcomes[row.result["tid"]]
            retry = reason in ("awaiting_crm", "unknown")
            row.state = "waiting" if retry else reason
            row.result = {**row.result, "reason":reason, "checked_at":now, "next_check":now+120 if retry else 0}
        db.commit()


def verify(db, client):
    rows = list(db.scalars(select(Operation).where(Operation.id.startswith(tc.BACKLOG))))
    confirmed = [r.result["tid"] for r in rows if r.state in ("closed","already_closed")]
    talks = tc.read_ids(client, "talks", confirmed)
    closed = sum(t.get("status") == "closed" and t.get("is_in_work") is False for t in talks.values())
    protected = [r.result["tid"] for r in rows if r.state in ("direct_active", "other_active")]
    kept = tc.read_ids(client, "talks", protected)
    print(json.dumps({"verified_closed":closed, "expected_closed":len(confirmed),
                      "protected_now_open":sum(t.get("is_in_work") is True for t in kept.values()),
                      "protected_snapshot":len(protected)}), flush=True)
    if closed != len(confirmed):
        raise RuntimeError("Talk verification incomplete")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("snapshot", "apply", "status", "verify"))
    args = parser.parse_args()
    with get_engine().connect() as lock, get_session_factory()() as db:
        if args.action == "status":
            return status(db)
        if not lock.scalar(text("select pg_try_advisory_lock(:k)"), {"k": LOCK}):
            raise RuntimeError("Cleanup already running")
        try:
            with closing(Clients(db, ReminderSettings())) as client:
                # Leave headroom for incoming webhooks and the regular CRM workers.
                last = [0.0]
                def throttle(request):
                    time.sleep(max(0, last[0] + .32 - time.monotonic()))
                    last[0] = time.monotonic()
                client.amo.event_hooks["request"].append(throttle)
                {"snapshot": snapshot, "apply": apply, "verify": verify}[args.action](db, CleanupClient(client))
            status(db)
        finally:
            lock.execute(text("select pg_advisory_unlock(:k)"), {"k":LOCK})


if __name__ == "__main__":
    main()
