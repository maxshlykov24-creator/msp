from types import SimpleNamespace

import pytest

from app import terminal_conversations as tc

NOW = 2_000_000_000
TID, CID, LID = 12, 45, 70


class CRM:
    def __init__(self):
        self.amo = self
        self.talk = {"talk_id":TID, "contact_id":CID, "entity_id":LID, "entity_type":"lead",
                     "status":"in_work", "is_in_work":True, "is_read":False, "updated_at":NOW,
                     "_embedded":{"leads":[{"id":LID}],"contacts":[{"id":CID}],"customers":[]}}
        self.deals = {LID:{"id":LID,"closed_at":NOW-tc.GRACE,"status_id":142}}
        self.refs = [LID]
        self.posts = []

    def get(self, path, **params):
        kind = path.split("/")[-1]
        if kind == str(LID):
            return {**self.deals[LID], "_embedded":{"contacts":[{"id":CID}]}}
        if kind == "talks":
            items = [self.talk] if self.talk["is_in_work"] or "filter[talk_id][]" in params else []
        elif kind == "contacts":
            items = [{"id":CID, "_embedded":{"leads":[{"id":i} for i in self.refs]}}]
        else:
            assert kind == "leads"
            items = [self.deals[i] for i in params["filter[id][]"] if i in self.deals]
        return {"_embedded":{kind:items}}

    def post(self, path, *, json):
        assert path == f"/api/v4/talks/{TID}/close" and json == {"force_close":True}
        self.posts.append(TID)
        self.talk.update(status="closed", is_in_work=False)
        return SimpleNamespace(status_code=202)


@pytest.mark.parametrize("final", [142,143])
def test_after_last_terminal_transition_messages_do_not_reset_clock(final):
    c = CRM()
    c.deals[LID]["status_id"] = final
    event = SimpleNamespace(lead_id=LID)
    assert tc.close_stage_event(c, event, NOW-1) == "retry"
    assert c.posts == []
    assert tc.close_stage_event(c, event, NOW) == "done"
    assert tc.close_stage_event(c, event, NOW) == "done"
    assert c.posts == [TID]


@pytest.mark.parametrize("scenario,reason", [
    ("other","other_active"), ("reopened","direct_active"), ("new_close","within_48h"),
    ("unknown","unknown"), ("moved","moved"), ("missing_date","unknown"),
    ("cutover","closed"), ("contact_only","closed")])
def test_backlog_checks_current_state(scenario, reason):
    c = CRM()
    expected = {TID:(CID,LID)}
    if scenario == "other":
        c.deals[99] = {"id":99,"status_id":42,"pipeline_id":8}
        c.refs.append(99)
    elif scenario == "reopened":
        c.deals[LID]["status_id"] = 10
    elif scenario == "unknown":
        c.refs.append(99)
    elif scenario == "moved":
        c.talk["contact_id"] = 98
    elif scenario in ("new_close","cutover"):
        c.deals[LID]["closed_at"] = NOW-(10 if scenario=="new_close" else 60)
    elif scenario == "missing_date":
        del c.deals[LID]["closed_at"]
    elif scenario == "contact_only":
        c.talk.update(entity_type=None,entity_id=None)
        c.talk["_embedded"]["leads"] = []
        c.refs = []
        expected[TID] = (CID,None)
    assert tc.close_batch(c, expected, now=NOW, cutover=NOW-30) == {TID:reason}
    assert len(c.posts) == int(reason == "closed")


def test_stage_queue_survives_restart_and_waits_for_exact_deadline():
    from datetime import datetime, timezone
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session
    from app.crm_automation_worker import Event
    from app.message_templates import Operation

    engine = create_engine("sqlite://")
    Operation.__table__.create(engine)
    Event.__table__.create(engine)
    crm = CRM()
    boundary = NOW - tc.GRACE
    with Session(engine) as db:
        tc.record(db, tc.ACTIVATION, "live", {"at": boundary})
        for name, at in (("before", boundary-1), ("new", boundary)):
            db.add(Event(id=name, lead_id=LID, at=at, before={"id":10}, after={"id":142}))
        db.commit()
        tc.sweep_events(db, crm, datetime.fromtimestamp(NOW-1, timezone.utc))
        assert not crm.posts
    with Session(engine) as db:
        tc.sweep_events(db, crm, datetime.fromtimestamp(NOW, timezone.utc))
        assert db.get(Operation, tc.EVENT+"before") is None
        assert db.get(Operation, tc.EVENT+"new").state == "done"
    with Session(engine) as db:
        tc.sweep_events(db, crm, datetime.fromtimestamp(NOW+1, timezone.utc))
    assert crm.posts == [TID]


def test_cleanup_preserves_snapshot_and_carries_unexpired_deadlines():
    from datetime import datetime, timezone
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session
    from app.crm_automation_worker import Event
    from app.message_templates import Operation
    from scripts.terminal_talk_cleanup import snapshot

    engine = create_engine("sqlite://")
    Operation.__table__.create(engine)
    Event.__table__.create(engine)
    crm = CRM()
    at = NOW-3600
    crm.deals[LID]["closed_at"] = at
    with Session(engine) as db:
        tc.record(db, tc.ACTIVATION, "live", {"at":NOW, "counts":{"eligible":6}})
        db.add(Event(id="before_launch", lead_id=LID, at=at, before={"id":10}, after={"id":142}))
        db.commit()
        snapshot(db, crm)
        snapshot(db, crm)
        marker = db.get(Operation, tc.ACTIVATION).result
        assert marker == {"at":NOW-tc.GRACE, "snapshot_at":NOW, "counts":{"eligible":6}}
        tc.sweep_events(db, crm, datetime.fromtimestamp(at+tc.GRACE-1, timezone.utc))
        assert not crm.posts
        tc.sweep_events(db, crm, datetime.fromtimestamp(at+tc.GRACE, timezone.utc))
        assert crm.posts == [TID]
