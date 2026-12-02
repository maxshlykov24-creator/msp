"""Read-only evidence for the authenticated cash-desk SLA reconciler."""
from sqlalchemy import select
from app.crm_automation import MigrationEntry, TaskExecution
from app.message_templates import Job, aware

RULES = ("legacy-meeting_today", "legacy-shipped", "legacy-delivered", "legacy-rental_return")

def evidence(db, ids):
    jobs = db.scalars(select(Job).where(Job.lead_id.in_(ids), Job.rule_id.in_(RULES)))
    held = db.scalars(select(MigrationEntry.lead_id).where(MigrationEntry.lead_id.in_(ids),
                      MigrationEntry.state.not_in(("preview","verified","rolled_back"))))
    owners = db.scalars(select(TaskExecution).where(TaskExecution.lead_id.in_(ids),
                         TaskExecution.state.in_(("created","planned","inflight","uncertain","update_inflight","update_uncertain"))))
    return {"held": list(held), "jobs": [
        {"lead": j.lead_id, "rule": j.rule_id, "date": j.occurrence, "state": j.state,
         "source": int(aware(j.source_at).timestamp()) if j.source_at else None,
         "due": int(aware(j.due_at).timestamp())} for j in jobs],
        "owners": [{"lead":t.lead_id, "kind":t.rule_id, "occurrence":t.occurrence,
                    "state":t.state,"id":t.task_id} for t in owners]}

