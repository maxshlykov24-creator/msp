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
