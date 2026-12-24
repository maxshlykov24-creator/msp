"""Read-only evidence for the authenticated cash-desk SLA reconciler."""
from sqlalchemy import select
from app.crm_automation import MigrationEntry, TaskExecution
from app.message_templates import (Job, Document, Operation, aware, contact_warnings, REMINDER_REASONS,
                                   CALENDAR_RULES, KASSA_FREE_HOLD)

RULES = (*CALENDAR_RULES, KASSA_FREE_HOLD, "legacy-shipped", "legacy-delivered", "legacy-rental_return")

def evidence(db, ids):
    jobs = list(db.scalars(select(Job).where(Job.lead_id.in_(ids), Job.rule_id.in_(RULES))))
    warnings = contact_warnings(db, jobs)
    watch = db.get(Operation, "delivery-watchdog-v1")
    enabled = [d.id for d in db.scalars(select(Document).where(Document.id.in_(RULES)))
               if d.active and d.active.get("enabled")]
    held = db.scalars(select(MigrationEntry.lead_id).where(MigrationEntry.lead_id.in_(ids),
                      MigrationEntry.state.not_in(("preview","verified","rolled_back"))))
    owners = db.scalars(select(TaskExecution).where(TaskExecution.lead_id.in_(ids),
                         TaskExecution.state.in_(("created","planned","inflight","uncertain","update_inflight","update_uncertain"))))
    return {"held": list(held), "checked_at":watch.result.get("checked_at") if watch else None,
        "calendar_checked_at":watch.result.get("calendar_checked_at") if watch else None,
        "enabled":enabled, "jobs": [
        {"lead": j.lead_id, "rule": j.rule_id, "date": j.occurrence, "state": j.state,
         "reason": REMINDER_REASONS.get(warnings.get(j.id, j.reason), ""),
         "source": int(aware(j.source_at).timestamp()) if j.source_at else None,
         "due": int(aware(j.due_at).timestamp())} for j in jobs],
        "owners": [{"lead":t.lead_id, "kind":t.rule_id, "occurrence":t.occurrence,
                    "state":t.state,"id":t.task_id} for t in owners]}

