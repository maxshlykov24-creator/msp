"""Versioned messenger rules. Dormant executor until an explicit, audited cutover.

The existing email service is deliberately outside this module. No provider POST
is retried after an uncertain outcome; attempt claims are committed first.
"""
from __future__ import annotations

import asyncio
import calendar
import hashlib
import hmac
import json
import logging
import re
import uuid
from time import sleep as _scan_delay
from datetime import date, datetime, timedelta, timezone
from typing import Literal, Optional, Union

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import DateTime, Integer, JSON, String, UniqueConstraint, cast, select, text
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base
from app.database import get_engine, get_session_factory
from app.certificate_mail import MSK
from app.pipeline_guard import messaging_allowed, valid_certificate_rule_scope, migration_blocked

log = logging.getLogger(__name__)
LOCK = 674001929
MEETING = "legacy-meeting_today"
FOLLOWUP = "legacy-meeting_followup"
PAID_HOLD = "legacy-paid_hold"
MEETING_RULES = (MEETING, FOLLOWUP)
CALENDAR_RULES = (*MEETING_RULES, PAID_HOLD)
VALIDATION_REJECTIONS = {"INVALID_MESSAGE_DATA", "WRONG_TRANSPORT", "VALIDATION_ERROR",
    "MESSAGE_NOTHING_TO_SEND", "MESSAGES_TEXT_CAN_NOT_BE_BLANK", "MESSAGE_TEXT_TOO_LONG",
    "MESSAGES_TOO_LONG_TELEGRAM", "MESSAGES_TOO_LONG_INSTAGRAM", "MESSAGES_TOO_LONG_VK",
    "MESSAGE_ONLY_TEXT_OR_CONTENT", "MESSAGES_ONLY_TEXT_OR_CONTENT"}


def now():
    return datetime.now(timezone.utc)


def aware(t):
    return t.replace(tzinfo=timezone.utc) if t.tzinfo is None else t


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="TEMPLATES_", extra="ignore")
    executor: Literal["preview", "live"] = "preview"
    # Fail closed unless migration was explicitly allowed by the operator.
    allow_cutover: bool = False
    friday_webhook_secret: SecretStr = SecretStr("")


class Condition(BaseModel):
    model_config = ConfigDict(extra="forbid")
    field: int = Field(gt=0)
    op: Literal["eq", "ne", "contains", "gt", "gte", "lt", "lte", "empty", "filled"]
    value: Optional[Union[str, int, float, bool]] = None


class Trigger(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["date", "stage", "webhook"] = "date"
    field: Optional[int] = Field(default=None, gt=0)
    offset: int = Field(default=0, ge=-3660, le=3660)
    unit: Literal["days", "weeks", "months"] = "days"
    time: str = Field(default="10:00", pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")
    delay_minutes: int = Field(default=0, ge=0, le=525600)
    repeat: Literal["each_entry", "once"] = "each_entry"
    @model_validator(mode="after")
    def date_field(self):
        if self.type == "date" and self.field is None:
            raise ValueError("Выбери поле даты")
        return self


class Rule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["text", "certificate"] = "text"
    purpose: Literal["service", "marketing"] = "service"
    marketing_finished: bool = False
    certificate_pdf: dict = Field(default_factory=dict)
    name: str = Field(min_length=1, max_length=150)
    enabled: bool = False
    pipelines: list[int] = Field(default_factory=lambda: [9601214], min_length=1)
    statuses: list[int] = Field(default_factory=list)
    match: Literal["all", "any"] = "all"
    conditions: list[Condition] = Field(default_factory=list, max_length=30)
    trigger: Trigger
    recipient: Literal["contact", "field"] = "contact"
    phone_field: Optional[int] = Field(default=None, gt=0)
    content: str = Field(min_length=1, max_length=10000)
    variants: dict[str, str] = Field(default_factory=dict)
    store_field: int = 3158921
    window_start: int = Field(default=10, ge=0, le=23)
    window_end: int = Field(default=20, ge=1, le=24)
    # Existing stage rules preserve their historical outside-window behavior.
    late_policy: Literal["skip", "same_day", "legacy_stage"] = "skip"
    legacy_next_day: bool = False
    @model_validator(mode="after")
    def complete(self):
        if self.action=="certificate":
            if not valid_certificate_rule_scope(self.pipelines, self.statuses) or self.phone_field!=3830052 or self.trigger.field!=3829442 or self.trigger.type!="date" or self.trigger.offset!=0:
                raise ValueError("Выдача сертификата использует фиксированные поля оплаты и получателя")
        if self.window_start >= self.window_end:
            raise ValueError("Начало окна должно быть раньше окончания")
        if self.recipient == "field" and not self.phone_field:
            raise ValueError("Выбери поле телефона получателя")
        if self.trigger.type == "stage" and not self.statuses:
            raise ValueError("Для перехода выбери этапы")
        return self


class Routing(BaseModel):
    model_config = ConfigDict(extra="forbid")
    order: list[Literal["telegram", "whatsapp", "max"]] = Field(default_factory=lambda: ["telegram", "whatsapp", "max"])
    previous_first: bool = True
    social_fallback: bool = True
    @model_validator(mode="after")
    def unique(self):
        if len(self.order) != 3 or set(self.order) != {"telegram", "whatsapp", "max"}:
            raise ValueError("Укажи каждый мессенджер ровно один раз")
        return self


class Document(Base):
    __tablename__ = "message_template_document"
    id: Mapped[str] = mapped_column(String(80), primary_key=True)
    kind: Mapped[str] = mapped_column(String(16))
    version: Mapped[int] = mapped_column(Integer, default=1)
    published_version: Mapped[int] = mapped_column(Integer, default=0)
    draft: Mapped[dict] = mapped_column(JSON)
    active: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    checked: Mapped[str] = mapped_column(String(64), default="")
    reviewed_overlaps: Mapped[list] = mapped_column(JSON, default=list)
    reviewed_routing: Mapped[str] = mapped_column(String(64), default="")
    published_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)


class History(Base):
    __tablename__ = "message_template_history"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    doc_id: Mapped[str] = mapped_column(String(80), index=True)
    version: Mapped[int] = mapped_column(Integer)
    actor: Mapped[str] = mapped_column(String(150))
    action: Mapped[str] = mapped_column(String(40))
    payload: Mapped[dict] = mapped_column(JSON)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class Job(Base):
    __tablename__ = "message_template_job"
    __table_args__ = (UniqueConstraint("rule_id", "lead_id", "occurrence"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    rule_id: Mapped[str] = mapped_column(String(80), index=True)
    lead_id: Mapped[int] = mapped_column(Integer, index=True)
    occurrence: Mapped[str] = mapped_column(String(120))
    due_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    source_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    state: Mapped[str] = mapped_column(String(24), default="ready", index=True)
    reason: Mapped[str] = mapped_column(String(150), default="")
    snapshot: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)
    plan: Mapped[Optional[list]] = mapped_column(JSON, nullable=True)
    recipient_key: Mapped[str] = mapped_column(String(64), default="")
    rendered: Mapped[str] = mapped_column(String(10000), default="")


class Attempt(Base):
    __tablename__ = "message_template_attempt"
    __table_args__ = (UniqueConstraint("job_id", "position"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(Integer, index=True)
    position: Mapped[int] = mapped_column(Integer)
    transport: Mapped[str] = mapped_column(String(20))
    state: Mapped[str] = mapped_column(String(24))
    message_id: Mapped[str] = mapped_column(String(100), default="", index=True)
    crm_id: Mapped[str] = mapped_column(String(150), unique=True)
    reason: Mapped[str] = mapped_column(String(150), default="")


class Operation(Base):
    __tablename__ = "message_template_operation"
    id: Mapped[str] = mapped_column(String(80), primary_key=True)
    digest: Mapped[str] = mapped_column(String(64))
    state: Mapped[str] = mapped_column(String(20))
    result: Mapped[dict] = mapped_column(JSON, default=dict)


class OutboundEvidence(Base):
    """Provider echoes, including manual sends. No message text/contact PII stored."""
    __tablename__ = "message_template_outbound_evidence"
    id: Mapped[str] = mapped_column(String(100), primary_key=True)
    channel: Mapped[str] = mapped_column(String(100))
    transport: Mapped[str] = mapped_column(String(24))
    recipients: Mapped[list] = mapped_column(JSON)
    body_hash: Mapped[str] = mapped_column(String(64), index=True)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    status: Mapped[str] = mapped_column(String(24))
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


TABLES = [Document.__table__, History.__table__, Job.__table__, Attempt.__table__, Operation.__table__, OutboundEvidence.__table__]


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def body_hash(body):
    # Ignore only presentation whitespace, never words, links or punctuation.
    return digest(" ".join(body.split()))


def recipient_hash(kind, value):
    value = str(value or "").strip()
    if kind == "phone": value = re.sub(r"\D", "", value)
    if kind == "username": value = value.lstrip("@").casefold()
    return digest([kind, value]) if value else ""


def record_outbound(db, body):
    """Durable evidence before forwarding callbacks. Edits/deletes cannot prove a send."""
    if not body.get("messages"): return
    from app.reservation_reminders import SUCCESS
    for msg in body.get("messages") or []:
        if not isinstance(msg, dict) or msg.get("isEcho") is not True: continue
        mid = str(msg.get("messageId") or "")
        if not mid or len(mid) > 100: continue
        existing = db.get(OutboundEvidence, mid)
        if msg.get("isEdited") or msg.get("isDeleted"):
            if existing: existing.status = "changed"
            continue
        text_body = msg.get("text")
        if not isinstance(text_body, str) or not text_body.strip(): continue
        try:
            stamp = datetime.fromisoformat(str(msg["dateTime"]).replace("Z", "+00:00"))
            if stamp.tzinfo is None or stamp > now() + timedelta(minutes=5): continue
        except (KeyError, ValueError): continue
        channel, transport = str(msg.get("channelId") or ""), str(msg.get("chatType") or "")
        if not channel or transport not in {"telegram", "whatsapp", "max", "vk", "avito", "instagram"}: continue
        contact = msg.get("contact") or {}
        keys = [recipient_hash("chatId", msg.get("chatId")),
                recipient_hash("phone", contact.get("phone")),
                recipient_hash("username", contact.get("username"))]
        if transport == "whatsapp": keys.append(recipient_hash("phone", msg.get("chatId")))
        keys = sorted(set(k for k in keys if k))
        if not keys: continue
        status = str(msg.get("status") or "")
        if status not in SUCCESS | {"error"}: status = "pending"
        if existing:
            # A changed message must never be restored by an older replay.
            if existing.status == "changed": continue
            ranks = {"pending":0, "error":0, "sent":1, "delivered":2, "read":3}
            if ranks.get(status,0) > ranks.get(existing.status,0): existing.status = status
        else:
            db.add(OutboundEvidence(id=mid, channel=channel, transport=transport, recipients=keys,
                body_hash=body_hash(text_body), at=stamp, status=status))
        db.flush()
    db.commit()


def review_used_for_other_sale(db, job, message_id):
    other_sales = select(Job.id).where(Job.rule_id == job.rule_id, Job.lead_id != job.lead_id)
    sent_attempt = select(Attempt.id).where(Attempt.job_id.in_(other_sales), Attempt.message_id == message_id)
    if db.scalar(sent_attempt.limit(1)) is not None:
        return True
    # Manual sends can have an outgoing proof without a local provider attempt.
    proof_ids = select("outgoing-proof-" + cast(Job.id, String)).where(
        Job.rule_id == job.rule_id, Job.lead_id != job.lead_id)
    proof = select(Operation.id).where(Operation.id.in_(proof_ids),
        Operation.result["message_id"].as_string() == message_id)
    return db.scalar(proof.limit(1)) is not None


def confirmed_copy(db, j, c=None):
    """Proves the task is fulfilled, not which sender/attempt produced the copy."""
    from app.reservation_reminders import ReminderEvent, SUCCESS
    if not j.rendered.strip() or not j.plan: return None
    start = aware(j.source_at or j.due_at)
    if j.rule_id in CALENDAR_RULES:
        start = aware(j.due_at).astimezone(MSK).replace(hour=0, minute=0, second=0, microsecond=0)
    native = None
    if j.rule_id == "legacy-review":
        for attempt in db.scalars(select(Attempt).where(Attempt.job_id == j.id).order_by(Attempt.position.desc())):
            trace = db.get(Operation, f"send-trace-{attempt.id}")
            if trace and trace.result.get("bot_id") and attempt.state not in ("error", "skipped"):
                native = (attempt, trace.result)
                start = datetime.fromisoformat(trace.result["started_at"]) - timedelta(seconds=60)
                break
    hashes = {body_hash(j.rendered)}
    # The old SalesBot review contained both stores. Accept only that exact
    # known text, and only when the current body is one of these two variants.
    if j.rule_id == "legacy-review":
        from app.stage_notifications import REVIEW_PREFIX, REVIEW_PYAT, REVIEW_BAUM
        if body_hash(j.rendered) in {body_hash(REVIEW_PYAT), body_hash(REVIEW_BAUM)}:
            hashes.add(body_hash(REVIEW_PYAT + "\n\n" + REVIEW_BAUM.removeprefix(REVIEW_PREFIX)))
    for e in db.scalars(select(OutboundEvidence).where(OutboundEvidence.body_hash.in_(hashes),
            OutboundEvidence.at >= start, OutboundEvidence.at <= now()).order_by(OutboundEvidence.at)):
        if e.status == "changed": continue
        if j.rule_id in CALENDAR_RULES:
            if aware(e.at).astimezone(MSK).date() != start.date():
                continue
            if review_used_for_other_sale(db, j, e.id):
                continue
        states = {e.status} | set(db.scalars(select(ReminderEvent.status).where(ReminderEvent.message_id == e.id)))
        if not states & SUCCESS: continue
        for route in j.plan:
            keys = {recipient_hash(k,v) for k,v in (route.get("recipient") or {}).items() if k in {"phone","username","chatId"}}
            if e.channel == route.get("channelId") and e.transport == route.get("transport") and keys & set(e.recipients):
                if j.rule_id in CALENDAR_RULES and not db.scalar(select(Attempt.id).where(
                        Attempt.job_id == j.id, Attempt.message_id == e.id)):
                    from app.review_conversations import native_echo_owner
                    cid = (j.snapshot or {}).get("verified_contact")
                    if not cid or not c or not native_echo_owner(c, j, e, {
                            "started_at": aware(e.at).isoformat(), "contact_id": cid}):
                        raise ValueError("Нужно сверить исходящее сообщение с перепиской сделки")
                if j.rule_id == "legacy-review" and review_used_for_other_sale(db, j, e.id):
                    break
                if native:
                    from app.review_conversations import native_echo_owner
                    attempt, trace = native
                    if (not c or e.transport != attempt.transport or e.body_hash != body_hash(j.rendered)
                            or aware(e.received_at) < datetime.fromisoformat(trace["started_at"])
                            or not native_echo_owner(c, j, e, trace)):
                        continue
                    attempt.message_id, attempt.state = e.id, "sent"
                return e, "delivered" if states & {"delivered","read"} else "sent"
    return None


def apply_confirmed_copy(db, j, c=None):
    match = confirmed_copy(db, j, c)
    if not match: return False
    e, state = match
    j.state, j.reason = state, "confirmed_outgoing_copy"
    for attempt in db.scalars(select(Attempt).where(Attempt.job_id == j.id, Attempt.message_id == e.id)):
        attempt.state, attempt.reason = "sent", ""
    opid = f"outgoing-proof-{j.id}"
    op = db.get(Operation, opid)
    result = {"message_id":e.id, "sent_at":aware(e.at).isoformat(), "proof":"recipient_channel_text_time"}
    if op is None: db.add(Operation(id=opid, digest=digest(result), state="confirmed", result=result))
    db.commit()
    return True


def review_that_opened_lead(db, c, lead, success_at):
    """Identify a Wazzup conversation opened by the review of another sale."""
    from app.reservation_reminders import ReminderEvent, SUCCESS, primary_contact
    from app.stage_notifications import ORIGINS

    created = lead.get("created_at")
    contact = primary_contact(lead)
    source = (lead.get("_embedded", {}).get("source") or {}).get("id")
    if not created or lead.get("created_by") != 0 or not contact or not source or not success_at:
        return None

    created_at = datetime.fromtimestamp(created, timezone.utc)
    # WhatsApp echoes sometimes round down to the start of the minute.
    confirmed_status = select(ReminderEvent.key).where(ReminderEvent.message_id == OutboundEvidence.id,
        ReminderEvent.status.in_(SUCCESS)).exists()
    candidates = db.execute(select(Job.lead_id, Attempt.transport, OutboundEvidence.body_hash, Job.rendered)
        .join(Attempt, Attempt.job_id == Job.id)
        .join(OutboundEvidence, OutboundEvidence.id == Attempt.message_id)
        .where(Job.rule_id == "legacy-review", Job.lead_id != lead["id"],
               OutboundEvidence.at.between(created_at - timedelta(minutes=1), created_at + timedelta(seconds=5)),
               OutboundEvidence.status != "changed",
               OutboundEvidence.status.in_(SUCCESS) | confirmed_status)).all()
    if not candidates:
        return None

    events = all_pages(c, "/api/v4/events", "events", **{
        "filter[entity]": "contact", "filter[entity_id]": contact,
        "filter[created_at][from]": created - 2,
        "filter[created_at][to]": min(created + 2, int(aware(success_at).timestamp())),
        "filter[type][]": ["outgoing_chat_message", "incoming_chat_message"],
    })
    incoming_talks = set()
    opening = []
    for event in events:
        for value in event.get("value_after") or []:
            message = value.get("message") or {}
            talk_id = message.get("talk_id")
            if not talk_id or abs(event["created_at"] - created) > 2:
                continue
            if event["type"] == "incoming_chat_message":
                incoming_talks.add(talk_id)
            elif event["type"] == "outgoing_chat_message":
                opening.append((talk_id, message.get("origin")))
    for talk_id, origin in opening:
        if talk_id in incoming_talks or origin not in ORIGINS:
            continue
        talk = c.get(f"/api/v4/talks/{talk_id}")
        if (talk.get("entity_type"), talk.get("entity_id"), talk.get("contact_id"), talk.get("source_id")) != (
                "lead", lead["id"], contact, source):
            continue
        for previous_id, transport, echo_hash, body in candidates:
            if transport != ORIGINS[origin] or echo_hash != body_hash(body):
                continue
            original = c.get(f"/api/v4/leads/{previous_id}", **{"with": "contacts"})
            if primary_contact(original) == contact:
                return previous_id
    return None


def attempt_trace(db, a, **details):
    opid = f"send-trace-{a.id}"
    op = db.get(Operation, opid)
    if op is None:
        op = Operation(id=opid, digest=digest(a.crm_id), state="recorded", result={})
        db.add(op)
    op.result = {**op.result, **details}
    db.commit()


def delivery_attention(db):
    """Deterministic operational queue; absence of proof is never a delivery failure."""
    items = []
    for j in db.scalars(select(Job).where(Job.state.in_(["uncertain", "inflight", "pending", "blocked", "failed", "expired"]))):
        if j.state == "expired" and (j.rule_id not in CALENDAR_RULES or
                aware(j.due_at) < now() - timedelta(days=7)):
            continue
        if j.state == "failed" and j.rule_id not in CALENDAR_RULES and db.scalar(select(Job.id).where(Job.rule_id==j.rule_id,
                Job.lead_id==j.lead_id, Job.due_at>=j.due_at, Job.state.in_(["sent","delivered"])).limit(1)):
            # Preserve the failed attempt in the journal, but an explicitly
            # recovered task is no longer an operational incident.
            continue
        attempts = list(db.scalars(select(Attempt).where(Attempt.job_id == j.id)))
        traces = [db.get(Operation, f"send-trace-{a.id}") for a in attempts]
        starts = [datetime.fromisoformat(t.result["started_at"]) for t in traces if t and t.result.get("started_at")]
        since = max(starts) if starts else aware(j.due_at)
        age = max(0, int((now() - since).total_seconds()))
        if j.state in {"inflight", "pending"} and age < 1800: continue
        action = ("Сверить запуск бота и переписку в amoCRM. До проверки не повторять"
                  if any(t and t.result.get("bot_id") for t in traces) else
                  "Сверить идентификаторы сообщения в Wazzup. До подтверждения повтор запрещён"
                  if j.state in {"uncertain", "inflight", "pending"} else
                  "Проверить актуальность вручную. Срок отправки прошёл" if j.state == "expired" else
                  "Исправить данные сделки или шаблон" if j.state == "blocked" else
                  "Устранить подтверждённую причину отказа")
        items.append({"job_id":j.id, "lead_id":j.lead_id, "state":j.state, "reason":j.reason,
                      "age_seconds":age, "next_action":action,
                      "attempts":[{"crm_message_id":a.crm_id, "message_id":a.message_id,
                                   "reason":a.reason, "trace":t.result if t else {}}
                                  for a,t in zip(attempts,traces)]})
    return {"ok":not items, "attention_count":len(items), "items":items}


def entries(lead, field):
    from app.reservation_reminders import values
    return values(lead, field)


def condition(lead, c):
    vals = entries(lead, c.field)
    filled = any(v.get("value") not in (None, "") or v.get("enum_id") is not None for v in vals)
    if c.op == "empty": return not filled
    if c.op == "filled": return filled
    if not filled: return False
    eq = any((v.get("enum_id") == c.value if "enum_id" in v and isinstance(c.value, int) else v.get("value") == c.value) for v in vals)
    if c.op == "eq": return eq
    if c.op == "ne": return not eq
    if c.op == "contains": return any(str(c.value).casefold() in str(v.get("value", "")).casefold() for v in vals)
    try:
        if len(vals) != 1: return False
        a, b = float(vals[0]["value"]), float(c.value)
        return {"gt": a > b, "gte": a >= b, "lt": a < b, "lte": a <= b}[c.op]
    except (ValueError, TypeError, KeyError): return False


def matches(lead, r):
    if not messaging_allowed(lead): return False
    if lead.get("is_deleted") or lead.get("pipeline_id") not in r.pipelines: return False
    if r.statuses and lead.get("status_id") not in r.statuses: return False
    if not r.statuses and lead.get("status_id") in (142, 143): return False
    checks = [condition(lead, c) for c in r.conditions]
    return (all(checks) if r.match == "all" else any(checks)) if checks else True


def date_due(lead, r):
    from app.stage_notifications import calendar_date
    from app.reservation_reminders import MSK
    target = calendar_date(lead, r.trigger.field)
    if target is None: raise ValueError("Не заполнена однозначная дата")
    t = r.trigger
    if t.unit == "months":
        m = target.year * 12 + target.month - 1 + t.offset
        y, month = divmod(m, 12); month += 1
        target = date(y, month, min(target.day, calendar.monthrange(y, month)[1]))
    else: target += timedelta(days=t.offset * (7 if t.unit == "weeks" else 1))
    hour, minute = map(int, t.time.split(":"))
    return datetime(target.year, target.month, target.day, hour, minute, tzinfo=MSK).astimezone(timezone.utc)


def stage_due(stamp, r):
    from app.reservation_reminders import MSK
    due = stamp + timedelta(minutes=r.trigger.delay_minutes)
    local = due.astimezone(MSK)
    if r.window_start <= local.hour < r.window_end: return due
    opening = local.replace(hour=r.window_start, minute=0, second=0, microsecond=0)
    if r.legacy_next_day or local.hour >= r.window_end: opening += timedelta(days=1)
    return opening.astimezone(timezone.utc)


def render(lead, r):
    from app.stage_notifications import calendar_date
    body = r.content
    if r.variants:
        vals = entries(lead, r.store_field)
        key = str(vals[0].get("enum_id")) if len(vals) == 1 else "default"
        body = r.variants.get(key, r.variants.get("default", ""))
        if not body: raise ValueError("Не определён магазин для шаблона")
    def marker(match):
        key = match.group(1)
        if key == "lead.id": return str(lead["id"])
        if key == "lead.price":
            if lead.get("price") is None: raise ValueError("Не заполнен бюджет сделки")
            return str(lead["price"])
        m = re.fullmatch(r"lead\.(field|date)\.(\d+)", key)
        if not m: raise ValueError("Неизвестная переменная: " + key)
        if m[1] == "date":
            d = calendar_date(lead, int(m[2]))
            if d is None: raise ValueError("Не заполнена дата переменной")
            return d.strftime("%d.%m.%Y")
        vals = entries(lead, int(m[2]))
        if int(m[2]) == 3133923:
            track = str(vals[0].get("value") or "").strip() if len(vals) == 1 else ""
            if not track:
                raise ValueError("Для уведомления нужен трек-номер СДЭК в карточке сделки")
            return track
        if len(vals) != 1 or vals[0].get("value") in (None, ""): raise ValueError("Не заполнено поле переменной")
        return str(vals[0]["value"])
    body = re.sub(r"{{\s*([^{}]+?)\s*}}", marker, body)
    if not body.strip() or "{{" in body or "}}" in body: raise ValueError("Некорректный текст или переменная")
    return body


def _scan_page(c, path, **params):
    """Retry a transient CRM page read once. Never replay a delivery or a whole scan."""
    if path not in {"/api/v4/leads", "/api/v4/leads/pipelines", "/api/v4/leads/custom_fields", "/api/v4/events"}:
        return c.get(path, **params)
    try:
        return c.get(path, **params)
    except (httpx.NetworkError, httpx.RemoteProtocolError, httpx.HTTPStatusError) as exc:
        # The worker creates one client per tick. Bound delays across all rules and pages.
        retries = getattr(c, "_scan_retries", 0)
        if retries >= 2:
            raise
        delay = 0.5
        if isinstance(exc, httpx.HTTPStatusError):
            if exc.response.status_code not in {429, 500, 502, 503, 504}:
                raise
            delay = 1.0
            after = exc.response.headers.get("Retry-After")
            if after is not None:
                if after.strip() not in {"0", "1", "2"}:
                    raise
                delay = max(delay, float(after))
        c._scan_retries = retries + 1
        _scan_delay(delay)
    return c.get(path, **params)


def _scan_error(exc):
    if isinstance(exc, httpx.HTTPStatusError):
        return f"HTTP {exc.response.status_code}"
    return type(exc).__name__


def all_pages(c, path, key, **params):
    result = []
    for page in range(1, 101):
        d = _scan_page(c, path, page=page, limit=250, **params)
        rows = d.get("_embedded", {}).get(key, []); result.extend(rows)
        if not d.get("_links", {}).get("next") and len(rows) < 250: return result
    raise ValueError("Справочник или выборка получены не полностью")


def catalog(c):
    if not hasattr(c,"_templates_catalog"):
        c._templates_catalog={"pipelines": all_pages(c, "/api/v4/leads/pipelines", "pipelines"),
            "fields": all_pages(c, "/api/v4/leads/custom_fields", "custom_fields")}
    return c._templates_catalog


def validate_catalog(r, cat):
    fields = {x["id"]: x for x in cat["fields"]}
    pipelines = {p["id"]: p for p in cat["pipelines"]}
    for p in r.pipelines:
        if p not in pipelines: raise ValueError("Воронка удалена или недоступна")
    available = {s["id"] for p in r.pipelines for s in pipelines[p].get("_embedded", {}).get("statuses", [])}
    if not set(r.statuses) <= available: raise ValueError("Этап не принадлежит выбранным воронкам")
    for c in r.conditions:
        f = fields.get(c.field)
        if not f: raise ValueError("Поле условия удалено")
        if f["type"] in ("select", "multiselect", "radiobutton") and c.op not in ("empty", "filled"):
            if c.op not in ("eq", "ne") or c.value not in {x["id"] for x in f.get("enums") or []}:
                raise ValueError("Значение списка удалено или некорректно")
        if c.op in ("gt", "gte", "lt", "lte") and f["type"] not in ("numeric", "date", "date_time", "price"):
            raise ValueError("Сравнение недоступно для этого типа поля")
    if r.trigger.type == "date" and fields.get(r.trigger.field, {}).get("type") not in ("date", "date_time"):
        raise ValueError("Выбранное поле не является датой")
    if r.recipient == "field" and r.phone_field not in fields: raise ValueError("Поле телефона удалено")
    if r.variants:
        store=fields.get(r.store_field)
        if not store:raise ValueError("Поле магазина удалено")
        keys={str(x["id"]) for x in store.get("enums") or []}|{"default"}
        if not set(r.variants)<=keys:raise ValueError("Вариант ссылается на удалённый магазин")
    for body in [r.content, *r.variants.values()]:
        if not body.strip():raise ValueError("Текст варианта пустой")
        static=re.sub(r"{{[^{}]+}}","",body)
        if "{{" in static or "}}" in static:raise ValueError("Незакрытая переменная в тексте")
        for key in re.findall(r"{{\s*([^{}]+?)\s*}}", body):
            if r.action=="certificate":
                if key!="buyer.name":raise ValueError("Неизвестная переменная сертификата: "+key)
                continue
            if key in ("lead.id", "lead.price"): continue
            m = re.fullmatch(r"lead\.(field|date)\.(\d+)", key)
            if not m or int(m[2]) not in fields: raise ValueError("Неизвестная переменная: " + key)
            if m[1] == "date" and fields[int(m[2])]["type"] not in ("date", "date_time"):
                raise ValueError("Переменная даты ссылается не на дату")


def scan_leads(c, r):
    if not hasattr(c,"_templates_scans"):c._templates_scans={}
    cache_key=(tuple(sorted(r.pipelines)),tuple(sorted(r.statuses)))
    if cache_key in c._templates_scans:return c._templates_scans[cache_key]
    leads = []
    pipelines={p["id"]:p for p in catalog(c)["pipelines"]}
    for pipeline in r.pipelines:
        available={x["id"] for x in pipelines.get(pipeline,{}).get("_embedded",{}).get("statuses",[])}
        statuses=sorted(set(r.statuses)&available if r.statuses else available-{142,143})
        if not statuses:continue
        params = {"with": "contacts"}
        for i, status in enumerate(statuses):
            params[f"filter[statuses][{i}][pipeline_id]"] = pipeline
            params[f"filter[statuses][{i}][status_id]"] = status
        leads.extend(all_pages(c, "/api/v4/leads", "leads", **params))
    result=list({x["id"]: x for x in leads}.values())
    c._templates_scans[cache_key]=result
    return result


def make_plan(db, c, lead, r, routing, rule_id=None):
    from app.stage_notifications import resolve_plan, StageSettings, CalendarSettings, certificate_plan, certificate_phone
    from app.reservation_reminders import primary_contact, ReminderSettings, recipient, first
    s, rs = StageSettings(), ReminderSettings()
    if r.recipient == "field":
        cs = CalendarSettings(recipient_phone_field=r.phone_field)
        phone = certificate_phone(lead, cs)
        plan = certificate_plan(db, c, lead, s, rs, cs, routing=routing)
        return plan, digest(["phone", phone, [(p["transport"],p["recipient"],p.get("recipient_contact_id")) for p in plan if p["transport"] in {"instagram","avito"}]])
    cid = primary_contact(lead)
    if not cid: raise ValueError("Не определён основной контакт")
    contact = c.get(f"/api/v4/contacts/{cid}")
    plan = resolve_plan(db, c, lead, contact, s, rs, calendar=True, routing=routing,
                        meeting=rule_id in MEETING_RULES)
    return plan, digest(["contact", cid, [(t,recipient(contact,t,rs)) for t in ("telegram","whatsapp","max")],
        [(t,first(contact,f)) for t,f in (("instagram",3816137),("avito",3642125))] +
        ([("vk", first(contact,3642123))] if any(p["transport"] == "vk" for p in plan) else [])])


FRIDAY_ID = "friday-2026"
FRIDAY_UNTIL = date(2026, 12, 31)
FRIDAY_TEXT = "Здравствуйте! Магазин мужских костюмов Mansband❄️\nПоздравляем, вы получили скидку 30% на коллекцию костюмов и верхней одежды по промокоду “NEW27”🎁\n\nПромокод действителен до 31.12.2026. Подскажите, когда планируете визит к нам?😉"
FRIDAY_ROUTING = {"order": ["telegram", "max", "whatsapp"], "previous_first": False, "social_fallback": False}


def document_routing(db, doc):
    if doc.id == FRIDAY_ID:
        return dict(FRIDAY_ROUTING)
    route = db.get(Document, "routing")
    return route.active or Routing().model_dump()


def snapshot(db, doc):
    return {"rule": doc.active, "version": doc.published_version,
            "routing": document_routing(db, doc)}


def audit(db, d, actor, action, payload):
    db.add(History(doc_id=d.id, version=d.version, actor=actor[:150], action=action, payload=payload))


def seed(db, pipelines=None):
    """One-time import of definitions, without enabling dormant features."""
    from app import stage_notifications as st
    from app.reservation_reminders import ReminderSettings, TEMPLATE
    if db.get(Document, "routing") is None:
        data = Routing().model_dump()
        db.add(Document(id="routing", kind="routing", draft=data, active=data, published_version=1))
    cs, ss, rs = st.CalendarSettings(), st.StageSettings(), ReminderSettings()
    names = {"meeting_today": "Напоминание о примерке", "meeting_followup": "После примерки",
        "rental_pickup": "Получение аренды", "rental_return": "Возврат аренды",
        "certificate_month": "Сертификат: за месяц", "certificate_fortnight": "Сертификат: за две недели",
        "wants_order": "Хочет заказать", "wants_visit": "Хочет прийти", "free_hold_expired": "Бесплатная бронь истекла"}
    for kind, (status, field, offset, hour, minute) in st.CALENDAR_RULES.items():
        id = "legacy-" + kind
        if db.get(Document, id): continue
        enabled = cs.live_ready() and ss.live_ready() and kind in st.active_calendar_rules(cs)
        variants = {}
        if kind in ("meeting_today", "rental_pickup", "rental_return"):
            variants = {"4765787": {"meeting_today": st.MEETING_PYAT, "rental_pickup": st.RENTAL_PYAT, "rental_return": st.RETURN_PYAT}[kind],
                        "4765789": {"meeting_today": st.MEETING_BAUM, "rental_pickup": st.RENTAL_BAUM, "rental_return": st.RETURN_BAUM}[kind]}
            if kind == "meeting_today": variants["default"] = st.MEETING_BOTH
        content = {"meeting_followup": "Здравствуйте! Удалось ли посетить нас вчера, подобрали желаемый образ?🙌🏻",
            "certificate_month": st.CERTIFICATE_MONTH, "certificate_fortnight": st.CERTIFICATE_FORTNIGHT,
            "wants_order": st.WANTS_ORDER, "wants_visit": st.WANTS_VISIT,
            "free_hold_expired": st.FREE_HOLD_EXPIRED}.get(kind, "Выбери магазин")
        r = Rule(name=names[kind], enabled=enabled, statuses=[getattr(cs, status)], content=content, variants=variants,
            trigger=Trigger(field=getattr(cs, field), offset=-1 if kind == "certificate_month" else offset,
                            unit="months" if kind == "certificate_month" else "days", time=f"{hour:02}:{minute:02}"),
            recipient="field" if kind in st.CERTIFICATE_KINDS else "contact",
            phone_field=cs.recipient_phone_field if kind in st.CERTIFICATE_KINDS else None,
            conditions=[Condition(field=cs.hold_field, op="eq", value=cs.free_hold_enum)] if kind == "free_hold_expired" else [])
        d = r.model_dump(); db.add(Document(id=id, kind="rule", draft=d, active=d, published_version=1))
    for status, kind in st.STAGES.items():
        id = "legacy-" + kind
        if db.get(Document, id): continue
        lead = {"status_id": status, "custom_fields_values": [{"field_id": ss.track_field,"values":[{"value":"{{lead.field.%s}}" % ss.track_field}]}]}
        variants = {}
        if kind in ("in_store", "review"):
            for enum in (ss.pyatnitskaya_enum, ss.baumanskaya_enum):
                lead["custom_fields_values"] = [{"field_id": ss.store_field,"values":[{"enum_id":enum}]}]
                variants[str(enum)] = st.render(lead, ss.model_copy(update={"pyatnitskaya_address": ss.pyatnitskaya_address or "ул. Пятницкая, д. 8"}))
            content = "Выбери магазин"
        else: content = st.render(lead, ss)
        r = Rule(name={"delivered":"Посылка прибыла", "shipped":"Посылка отправлена", "in_store":"Товар в магазине", "review":"Отзыв после покупки"}[kind],
            enabled=ss.live_ready() and (kind != "review" or ss.review_activated_at > 0), statuses=[status],
            trigger=Trigger(type="stage", delay_minutes=60 if kind == "review" else 0, repeat="once"),
            content=content, variants=variants, window_start=0 if kind == "review" and not ss.review_respect_window else 10,
            window_end=24 if kind == "review" and not ss.review_respect_window else 20, late_policy="legacy_stage", legacy_next_day=kind != "review")
        d=r.model_dump(); db.add(Document(id=id, kind="rule", draft=d, active=d, published_version=1, published_at=datetime.fromtimestamp(ss.review_activated_at if kind == "review" else ss.activated_at, timezone.utc)))
    if db.get(Document, "legacy-paid_hold") is None:
        r=Rule(name="Платная отложка", enabled=rs.live_ready(), pipelines=pipelines or [9601214], statuses=[],
            trigger=Trigger(field=rs.until_field, offset=-rs.days_before, time=f"{rs.hour:02}:00"),
            conditions=[Condition(field=rs.hold_field, op="eq", value=rs.paid_enum)],late_policy="same_day",
            content=TEMPLATE.replace("(Отложка до)", "{{lead.date.%s}}" % rs.until_field))
        d=r.model_dump();db.add(Document(id="legacy-paid_hold",kind="rule",draft=d,active=d,published_version=1))
    db.commit()
    paid=db.get(Document,"legacy-paid_hold")
    if pipelines and paid and paid.version==1:
        paid.draft={**paid.draft,"pipelines":pipelines}
        paid.active={**paid.active,"pipelines":pipelines}
        db.commit()


def migrate_jobs(db):
    """Copy legacy ledger once. Preserve provider IDs and do not resend terminal jobs."""
    from app import stage_notifications as st
    from app.reservation_reminders import ReminderJob, ReminderAttempt
    if db.get(Operation, "cutover-v1"): return
    groups = [(list(db.scalars(select(st.CalendarJob))), st.CalendarAttempt, "calendar"),
              (list(db.scalars(select(st.StageJob))), st.StageAttempt, "stage"),
              (list(db.scalars(select(ReminderJob))), ReminderAttempt, "paid")]
    # The old schema did not persist the exact sent body. Never invent a frozen
    # snapshot for a partially sent chain: drain it before cutover instead.
    for rows, cls, group in groups:
        for old in rows:
            if old.state in ("sent","delivered","failed","cancelled","expired"):continue
            attempts=list(db.scalars(select(cls).where(cls.job_id==old.id)))
            if any(a.state!="skipped" for a in attempts):
                raise RuntimeError("Cutover blocked: resolve/drain unfinished legacy delivery chains first")
    for rows, cls, group in groups:
        for old in rows:
            if group == "calendar": rid, occurrence, due = "legacy-"+old.kind, str(old.target_date), old.due_at
            elif group == "stage": rid, occurrence, due = "legacy-"+st.STAGES[old.status_id], "once", old.check_at
            else:
                rid, occurrence = "legacy-paid_hold", str(old.until)
                doc=db.get(Document,rid);r=Rule(**doc.active)
                fake={"custom_fields_values":[{"field_id":r.trigger.field,"values":[{"value":int(datetime.combine(old.until,datetime.min.time(),st.MSK).timestamp())}]}]}
                due=date_due(fake,r)
            doc=db.get(Document,rid)
            if doc is None: continue
            j=Job(rule_id=rid,lead_id=old.lead_id,occurrence=occurrence,due_at=due,
                  state=old.state,reason=old.reason or "",snapshot=None,plan=None,source_at=old.event_at if group=="stage" else None)
            db.add(j);db.flush()
            attempts=list(db.scalars(select(cls).where(cls.job_id == old.id)))
            for pos,a in enumerate(attempts):
                db.add(Attempt(job_id=j.id,position=getattr(a,"position",pos),transport=a.transport,
                    state=a.state,message_id=a.message_id or "",crm_id=a.crm_message_id,reason=a.reason or ""))
            if attempts:
                # Imported chains cannot be reconstructed exactly from legacy rows:
                # stop remaining fallbacks; callbacks still reconcile accepted sends.
                if j.state not in ("sent","failed","cancelled","expired"):
                    j.state,j.reason="uncertain","legacy_chain_requires_review"
    db.add(Operation(id="cutover-v1",digest="v1",state="done",result={}))
    db.commit()


def stage_floor_key(doc):
    return "stage-floors-" + digest(doc.id)[:40]


def stage_floors(db, doc, fallback):
    record = db.get(Operation, stage_floor_key(doc))
    default = int(aware(doc.published_at or fallback).timestamp())
    if record and record.result.get("version") == doc.published_version:
        return record.result["pipelines"]
    return {str(p): default for p in doc.active["pipelines"]}


KASSA_FREE_HOLD = "kassa-free-hold-confirmation"
STORE_ARRIVAL = "legacy-in_store"
SALES_PIPELINE = 9601214
STORE_STAGE = 76666306
HOLD_STAGE = 77086494
KASSA_LINK_FIELD = 3825941


def kassa_free_hold_rule():
    def body(address):
        return ("Здравствуйте! Ваш товар отложен в магазине MANSBAND по адресу " + address
                + ". Бесплатная бронь действует до 22:00 {{lead.date.3810739}}.")
    return Rule(name="Бесплатная отложка из кассы", enabled=True, pipelines=[SALES_PIPELINE],
                statuses=[HOLD_STAGE], trigger=Trigger(type="stage", repeat="once"),
                conditions=[Condition(field=3810737, op="eq", value=5452539),
                            Condition(field=KASSA_LINK_FIELD, op="filled")],
                content="Выберите магазин", store_field=3158921,
                variants={"4765787": body("ул. Пятницкая, д. 8"),
                          "4765789": body("Спартаковская площадь, 14с2")},
                window_start=10, window_end=20, late_policy="same_day")


def hold_confirmation_problem(db, job, lead, stamp):
    if job.rule_id not in (KASSA_FREE_HOLD, STORE_ARRIVAL):
        return None
    if job.rule_id == KASSA_FREE_HOLD:
        from app.stage_notifications import calendar_date, free_hold_valid, CalendarSettings
        from app.reservation_reminders import MSK
        links = entries(lead, KASSA_LINK_FIELD)
        if (lead.get("pipeline_id") != SALES_PIPELINE or lead.get("status_id") != HOLD_STAGE
                or not free_hold_valid(lead, CalendarSettings()) or len(links) != 1
                or not re.fullmatch(r"https://mansband-kassa\.ru/#board/all/all/[1-9][0-9]*",
                                    str(links[0].get("value", "")))):
            return "hold_not_confirmed_in_kassa"
        until = calendar_date(lead, 3810739)
        local = stamp.astimezone(MSK)
        if not until or until < local.date() or (until == local.date() and local.hour >= 22):
            return "hold_expired_or_missing_date"
    peer = STORE_ARRIVAL if job.rule_id == KASSA_FREE_HOLD else KASSA_FREE_HOLD
    prior = select(Job.id).where(Job.lead_id == job.lead_id, Job.rule_id == peer)
    if db.scalar(prior.where(Job.state.in_(["sent", "delivered", "pending", "inflight", "uncertain"])).limit(1)) is not None:
        return "hold_confirmation_already_attempted"
    if db.scalar(select(Attempt.id).where(Attempt.job_id.in_(prior),
                                         Attempt.state.notin_(["error", "skipped"])).limit(1)) is not None:
        return "hold_confirmation_already_attempted"
    return None


def ingest(db, form, stamp, *, observed_pipelines=None):
    from app.certificate_mail import transitions, MailSettings
    if Settings().executor != "live": return 0
    count=0
    for doc in db.scalars(select(Document).where(Document.kind=="rule")):
        if not doc.active: continue
        r=Rule(**doc.active)
        if r.action == "certificate" or not r.enabled or r.trigger.type != "stage": continue
        if doc.id == KASSA_FREE_HOLD:
            # Only recovery supplies a single verified CRM transition with both pipeline IDs.
            if (observed_pipelines != (SALES_PIPELINE, SALES_PIPELINE)
                    or form.get("leads[status][0][old_status_id]") != [str(STORE_STAGE)]
                    or form.get("leads[status][0][status_id]") != [str(HOLD_STAGE)]):
                continue
        floors=stage_floors(db, doc, stamp)
        from app.crm_automation import OFFLINE, ONLINE, RENTAL, COMPANY
        typed = {OFFLINE, ONLINE, RENTAL, COMPANY}
        for pipeline in r.pipelines:
            # A webhook need not include the previous pipeline. For the new
            # funnels use the ordered CRM event with both exact pipeline IDs.
            if pipeline in typed and observed_pipelines != (pipeline, pipeline):
                continue
            for status in r.statuses:
                cfg=MailSettings(pipeline_id=pipeline,status_id=status,activated_at=floors[str(pipeline)])
                for event in transitions(form,cfg,stamp,require_pipeline=bool(typed.intersection(r.pipelines))):
                    # Last state is rechecked against CRM before each send.
                    occurrence="once" if r.trigger.repeat=="once" else event["key"]
                    j=db.scalar(select(Job).where(Job.rule_id==doc.id,Job.lead_id==event["lead_id"],Job.occurrence==occurrence))
                    previous=list(db.scalars(select(Job).where(Job.rule_id==doc.id,Job.lead_id==event["lead_id"])))
                    if any(x.source_at and aware(x.source_at)>event["source_at"] for x in previous):continue
                    if j and r.trigger.repeat=="once" and (j.source_at is None or event["source_at"]>aware(j.source_at)):
                        if j.state in ("ready","blocked","cancelled") and db.scalar(select(Attempt.id).where(Attempt.job_id==j.id).limit(1)) is None:
                            j.source_at,j.due_at,j.state,j.reason=event["source_at"],stage_due(event["source_at"],r),"ready",""
                            j.snapshot,j.plan,j.recipient_key,j.rendered=None,None,"",""
                    if not j:
                        for old in previous:
                            if doc.id == "legacy-shipped" and old.occurrence.startswith("cdek:"): continue
                            if old.state in ("ready","blocked"):
                                old.state,old.reason="cancelled","new_stage_entry"
                        db.add(Job(rule_id=doc.id,lead_id=event["lead_id"],occurrence=occurrence,due_at=stage_due(event["source_at"],r),source_at=event["source_at"],snapshot=None));count+=1
    db.commit();return count



def event_form(event):
    """Use the real CRM event time, never the mutable lead.updated_at."""
    before = event["value_before"][0]["lead_status"]
    after = event["value_after"][0]["lead_status"]
    row = {"id": event["entity_id"], "status_id": after["id"],
           "old_status_id": before["id"], "pipeline_id": after["pipeline_id"],
           "account_id": event["account_id"], "last_modified": event["created_at"]}
    return {f"leads[status][0][{key}]": [str(value)] for key, value in row.items()}


def recover_stage_events(db, c, stamp):
    """Durable fallback for dropped webhooks, sharing ingest's deduplication.

    First activation starts now; historical recovery is an explicit operation.
    An overlap also catches events indexed slightly after their occurrence.
    Never advance the cursor after an incomplete/failed page or ingest.
    """
    key = "stage-events-cursor-v1"
    cursor = db.get(Operation, key)
    if cursor is None:
        db.add(Operation(id=key, digest="v1", state="ready",
                         result={"through": int(stamp.timestamp())}))
        db.commit()
        return 0
    start = int(cursor.result["through"]) - 300
    end = int(stamp.timestamp())
    events = []
    for page in range(1, 101):
        data = _scan_page(c, "/api/v4/events", page=page, limit=100, **{
            "filter[entity]": "lead", "filter[type]": "lead_status_changed",
            "filter[created_at][from]": start, "filter[created_at][to]": end})
        rows = data.get("_embedded", {}).get("events", [])
        events.extend(rows)
        if not data.get("_links", {}).get("next") and len(rows) < 100:
            break
    else:
        raise ValueError("Stage event history incomplete")
    count = 0
    for event in sorted(events, key=lambda e: (int(e["created_at"]), e["id"])):
        if event.get("entity_type") != "lead" or event.get("type") != "lead_status_changed":
            raise ValueError("Unexpected CRM event type")
        before = event["value_before"][0]["lead_status"]["pipeline_id"]
        after = event["value_after"][0]["lead_status"]["pipeline_id"]
        count += ingest(db, event_form(event), stamp, observed_pipelines=(before, after))
    cursor.result = {"through": end, "checked_at": stamp.isoformat(), "events": len(events)}
    db.commit()
    return count


def instagram_problem(db, route, stamp):
    if not all(route.get(k) for k in ("talk_id", "chat_hash", "contact_id", "last_incoming", "source_id")):
        return "instagram_chat_ambiguous"
    age = stamp.timestamp() - route["last_incoming"]
    if not 0 <= age < 86400:
        return "instagram_window_closed"
    mapping = db.get(Operation, "meeting-instagram-v1")
    if not mapping or mapping.state != "active":
        return "instagram_bot_unverified"
    settings = mapping.result
    if (route["source_id"] != settings.get("source") or
            not all(type(settings.get(k)) is int and settings[k] > 0 for k in ("field", "bot"))):
        return "instagram_source_changed"
    return ""


def check_upcoming_contact(db, c, job, lead, stamp):
    """Warn while it is still possible to agree on another channel. Never freeze a future route."""
    from app.reservation_reminders import primary_contact
    cid = primary_contact(lead)
    key = f"contact-check-{job.lead_id}-{job.occurrence}"
    check = db.get(Operation, key)
    identity = digest([cid, lead.get("updated_at"), aware(job.due_at).timestamp()])
    if check and check.digest == identity and check.result.get("until", 0) > stamp.timestamp():
        return
    # Forecasts cannot monopolise a dispatch cycle after a restart.
    if getattr(c, "_contact_checks", 0) >= 4:
        return
    c._contact_checks = getattr(c, "_contact_checks", 0) + 1
    reason = "no_main_contact"
    if cid:
        try:
            doc = db.get(Document, MEETING)
            routes, _ = make_plan(db, c, lead, Rule(**doc.active), document_routing(db, doc), MEETING)
            reason = "no_recipient"
            channels = {}
            if any(route.get("recipient") for route in routes):
                response = c.wz.get("/channels")
                response.raise_for_status()
                channels = {x["channelId"]: x for x in response.json()}
            for route in routes:
                if route.get("native"):
                    reason = instagram_problem(db, route, aware(job.due_at))
                    break
                if route.get("recipient"):
                    channel = channels.get(route.get("channelId"), {})
                    expected = "tgapi" if route["transport"] == "telegram" else route["transport"]
                    if channel.get("state") == "active" and channel.get("transport") == expected:
                        reason = ""
                        break
                    reason = "inactive_channel"
        except (httpx.HTTPError, ValueError):
            reason = "contact_lookup_unavailable"
    if not reason:
        from app.stage_notifications import calendar_date
        exact, estimate = calendar_date(lead, 3382311), calendar_date(lead, 3185681)
        if exact and estimate and exact.year != estimate.year and (exact.month, exact.day) == (estimate.month, estimate.day):
            reason = "meeting_year_conflict"
    if not check:
        check = Operation(id=key)
        db.add(check)
    check.digest, check.state = identity, "attention" if reason else "ok"
    check.result = {"reason": reason, "until": int(stamp.timestamp()) + 300}


def synchronize(db,c,stamp):
    from app.stage_notifications import calendar_date
    for doc in db.scalars(select(Document).where(Document.kind=="rule")):
        if not doc.active: continue
        r=Rule(**doc.active)
        if r.action == "certificate" or not r.enabled: continue
        if r.trigger.type != "date": continue
        found=set()
        held=set()
        for lead in scan_leads(c,r):
            if migration_blocked(lead):
                held.add(lead["id"])
                continue
            if not matches(lead,r): continue
            try: due=date_due(lead,r)
            except ValueError: continue
            occurrence=str(calendar_date(lead,r.trigger.field));key=(lead["id"],occurrence)
            if due.astimezone(MSK).date() < stamp.astimezone(MSK).date(): continue
            found.add(key)
            j=db.scalar(select(Job).where(Job.rule_id==doc.id,Job.lead_id==lead["id"],Job.occurrence==occurrence))
            if j is None:
                j = Job(rule_id=doc.id,lead_id=lead["id"],occurrence=occurrence,due_at=due)
                db.add(j)
            elif j.state in ("ready","blocked","cancelled") and db.scalar(select(Attempt.id).where(Attempt.job_id==j.id).limit(1)) is None:
                j.due_at,j.state,j.reason=due,"ready",""
            if (doc.id == MEETING and j.state == "ready" and due > stamp
                    and not (9, 57) <= (stamp.astimezone(MSK).hour, stamp.astimezone(MSK).minute) <= (10, 35)):
                check_upcoming_contact(db, c, j, lead, stamp)
        for j in db.scalars(select(Job).where(Job.rule_id==doc.id,Job.state.in_(["ready","blocked"]))):
            if j.lead_id in held: continue
            if (j.lead_id,j.occurrence) not in found:
                # A moved lead may no longer appear in this rule's pipeline scan.
                if migration_blocked(c.get(f"/api/v4/leads/{j.lead_id}")): continue
                if (j.rule_id in CALENDAR_RULES and
                        aware(j.due_at).astimezone(MSK).date() < stamp.astimezone(MSK).date()):
                    j.state, j.reason = "expired", "scheduled_window_passed"
                    continue
                j.state,j.reason="cancelled","conditions_changed"
        db.commit()


def reconcile(db, c=None):
    from app.reservation_reminders import ReminderEvent, SUCCESS, REJECTED
    for a in db.scalars(select(Attempt).join(Job,Job.id==Attempt.job_id).where(
            Attempt.state.in_(["inflight","pending","unknown","sent"]),
            (Job.state!="delivered") | ((Attempt.state!="sent") & (Attempt.message_id!="")))):
        j=db.get(Job,a.job_id)
        if not a.message_id:
            trace=db.get(Operation,f"send-trace-{a.id}")
            if trace and trace.result.get("http_status")==201 and trace.result.get("provider_message_id"):
                a.message_id=trace.result["provider_message_id"]
                a.state,j.state,j.reason="pending","pending",""
            elif trace and trace.result.get("bot_id"):
                # Acceptance only proves queuing. Recover from interruption after the HTTP response.
                if trace.result.get("http_status") == 202 and a.state == "inflight":
                    a.state, j.state, j.reason = "pending", "pending", "awaiting_native_delivery"
                if j.rule_id in MEETING_RULES or not c:
                    # Native Instagram has no Wazzup message ID. Never infer a
                    # rejection or successful delivery from another conversation.
                    if a.state == "inflight":
                        a.state, j.state, j.reason = "unknown", "uncertain", "interrupted_send"
                    continue
                from app.review_conversations import rejected_native_echo
                try:
                    rejected_mid = rejected_native_echo(db, c, j, a, trace.result)
                except (httpx.HTTPError, ValueError):
                    rejected_mid = None
                if rejected_mid and j.state not in {"sent", "delivered", "cancelled", "expired"}:
                    a.message_id, a.state, a.reason = rejected_mid, "error", "confirmed_delivery_error"
                    j.state, j.reason = "ready", a.reason
                    continue
            elif trace:
                status,code=trace.result.get("http_status",0),trace.result.get("error_code","")
                malformed=status==400 and code in VALIDATION_REJECTIONS
                rejected=400<=status<500 and code in REJECTED|{"CHANNEL_MAX_PHONE_NOT_OCCUPIED"}
                if malformed or rejected:
                    a.state,a.reason="error",code
                    if j.state not in {"sent","delivered","cancelled","expired"}:
                        j.state,j.reason=("failed",code) if malformed else ("ready","confirmed_delivery_error")
        if not a.message_id:
            if a.state=="inflight":a.state,j.state,j.reason="unknown","uncertain","interrupted_send"
            continue
        events=list(db.scalars(select(ReminderEvent).where(ReminderEvent.message_id==a.message_id)))
        if j.state == "delivered":
            if any(e.status in SUCCESS for e in events):
                a.state, a.reason = "sent", ""
            continue
        if any(e.status in SUCCESS for e in events):
            a.state="sent"
            j.state="delivered" if any(e.status in {"delivered","read"} for e in events) else "sent"
            j.reason=""
        elif any(e.status=="error" for e in events):
            a.state="error"
            if j.state not in ("cancelled","expired","sent","delivered"):
                j.state,j.reason=("ready","confirmed_delivery_error") if j.snapshot else ("failed","confirmed_delivery_error")
    db.commit()
    for j in db.scalars(select(Job).where(Job.state.in_(["uncertain", "pending", "inflight", "sent"]))):
        try:
            apply_confirmed_copy(db, j, c)
        except (httpx.HTTPError, ValueError) as exc:
            log.warning("Review proof check deferred for job=%s: %s", j.id, type(exc).__name__)


def cdek_number_in_use(lead):
    numbers = entries(lead, 3134117)
    carriers = entries(lead, 3134115)
    return (len(numbers) == 1 and bool(numbers[0].get("value"))
            and (not carriers or any(v.get("value") == "СДЭК" for v in carriers)))


def cdek_shipping_lead(job, lead):
    """Use the verified CDEK shipment for this specific notice, including the final pre-send check."""
    if job.rule_id != "legacy-shipped":
        return lead
    numbers = entries(lead, 3134117)
    number = str(numbers[0].get("value", "")).strip() if len(numbers) == 1 else ""
    if not job.occurrence.startswith("cdek:"):
        # A verified shipment gets its own occurrence. Preserve unrelated legacy jobs.
        if cdek_number_in_use(lead):
            raise ValueError("Уведомление обрабатывается по подтверждённой накладной СДЭК")
        return lead
    from app.reservation_reminders import ReminderSettings
    parcel = job.occurrence.split(":", 1)[1]
    url = f"https://mansband-kassa.ru/api/cdek/shipping-check/{job.lead_id}/{parcel}"
    try:
        check = httpx.get(url, headers={"X-Reminder-Key": ReminderSettings().admin_key.get_secret_value()},
                          timeout=10, follow_redirects=False)
        check.raise_for_status()
        verified = check.json().get("number")
    except (httpx.HTTPError, ValueError):
        raise ValueError("Не удалось проверить накладную перед отправкой") from None
    if not number or verified != number:
        raise ValueError("Текущая накладная не подтверждена к уведомлению")
    old = entries(lead, 3133923)
    if old and (len(old) != 1 or str(old[0].get("value") or "").strip() not in ("", number)):
        raise ValueError("Номера доставки в карточке не совпадают")
    fields = [f for f in lead.get("custom_fields_values") or [] if f.get("field_id") != 3133923]
    return {**lead, "custom_fields_values": [*fields, {"field_id": 3133923, "values": [{"value": number}]}]}


def refresh_message_body(db, job, lead, rule, started):
    body = render(lead, rule)
    if body == job.rendered:
        return
    if started:
        raise ValueError("Данные сообщения изменились после попытки отправки")
    job.rendered = body
    db.commit()


def calendar_deadline(job, rule):
    due = aware(job.due_at)
    if job.rule_id == MEETING:
        return due + timedelta(minutes=30)
    if rule.late_policy == "skip":
        return due + timedelta(minutes=5)
    return None


def meeting_problem(c, lead, job):
    """Use CRM change time, not the first poll after a worker restart."""
    due = aware(job.due_at).timestamp()
    if lead.get("created_at", 0) > due:
        return "meeting_booked_late"
    if lead.get("updated_at", 0) and lead["updated_at"] <= due:
        return ""
    for kind in ("custom_field_3382311_value_changed", "lead_status_changed"):
        result = c.get("/api/v4/events", limit=1, **{
            "filter[entity]": "lead", "filter[entity_id]": job.lead_id, "filter[type]": kind,
            "filter[created_at][from]": int(due) + 1})
        for event in result.get("_embedded", {}).get("events", []):
            if event.get("entity_id") != job.lead_id:
                return "meeting_history_unverified"
            if event["created_at"] > due:
                return "meeting_booked_late"
    return ""


def appointment_store_problem(c, job, lead):
    from app.crm_automation_worker import Client
    from app.stage_notifications import calendar_date
    if job.rule_id not in (KASSA_FREE_HOLD, PAID_HOLD, MEETING):
        return ""
    store = [v for f in lead.get("custom_fields_values") or [] if f.get("field_id") == 3158921
             for v in f.get("values") or []]
    enum = store[0].get("enum_id") if len(store) == 1 else None
    shop = {4765787: "На Пятницкой", 4765789: "На Бауманской"}.get(enum)
    if job.rule_id == MEETING and (len(store) > 1 or (store and not shop and enum != 4893873)):
        return "store_unverified"
    if job.rule_id == KASSA_FREE_HOLD and not shop:
        return "store_unverified"
    if job.rule_id == PAID_HOLD:
        hold_types = [v.get("enum_id") for f in lead.get("custom_fields_values") or []
                      if f.get("field_id") == 3810737 for v in f.get("values") or []]
        if hold_types != [5452541]:
            return "hold_type_ambiguous"
        until = calendar_date(lead, 3810739)
        if not until or aware(job.due_at).astimezone(MSK).date() != until - timedelta(days=3):
            return "paid_hold_schedule_changed"
    try:
        state = Client(c).kassa_state(job.lead_id)
    except (httpx.HTTPError, ValueError):
        return "kassa_lookup_unavailable"
    if state.get("version") != 1 or state.get("lead_id") != job.lead_id or not isinstance(state.get("bindings"), list):
        return "kassa_lookup_unavailable"
    bindings = state["bindings"]
    if not bindings:
        return "hold_not_confirmed_in_kassa" if job.rule_id == KASSA_FREE_HOLD else ""
    if len(bindings) != 1:
        return "kassa_binding_ambiguous"
    binding = bindings[0]
    if (str(binding.get("lead_id")) != str(job.lead_id) or binding.get("isTest") or binding.get("edit_pending")
            or binding.get("cancelled") or binding.get("stage") in ("Успех", "Провал", "Не слив")):
        return "kassa_binding_conflict"
    if job.rule_id == KASSA_FREE_HOLD:
        link = entries(lead, KASSA_LINK_FIELD)
        if binding.get("mirror") is not False or len(link) != 1 or str(link[0].get("value")).split("/")[-1] != str(binding.get("number")):
            return "hold_not_confirmed_in_kassa"
    if job.rule_id in (KASSA_FREE_HOLD, PAID_HOLD):
        if binding.get("stage") != "Товар отложен" or binding.get("reserved_until") != str(calendar_date(lead, 3810739)):
            return "kassa_hold_changed"
    if job.rule_id != PAID_HOLD and (not shop or binding.get("store") != shop):
        return "store_conflict"
    return ""


def native_conversation_changed(c, lead_id, route, stamp):
    # CRM events have no text. An outgoing message in this chat today needs
    # human verification; it proves neither a matching reminder nor delivery.
    start = int(stamp.astimezone(MSK).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    events = all_pages(c, "/api/v4/events", "events", **{
        "filter[entity]":"contact", "filter[entity_id]":route["contact_id"],
        "filter[type]":"outgoing_chat_message", "filter[created_at][from]":start})
    return any(e.get("entity_id") == lead_id and e.get("created_at", 0) >= start
               and (v.get("message") or {}).get("talk_id") == route["talk_id"]
               for e in events for v in e.get("value_after") or [])


def meeting_identities(job, route):
    contact = (job.snapshot or {}).get("verified_contact")
    if contact:
        yield digest(["contact", str(contact)])
    if route.get("chat_hash"):
        yield digest(["native", route["transport"], route["chat_hash"]])
    for field in ("phone", "chatId"):
        address = recipient_hash(field, (route.get("recipient") or {}).get(field))
        if address:
            yield digest([route.get("channelId"), route["transport"], address])


def reserve_meeting_send(db, job, route, lead):
    """Commit identity claims with the inflight attempt, before contacting a provider."""
    from sqlalchemy.exc import IntegrityError
    from app.reservation_reminders import primary_contact
    contact = (job.snapshot or {}).get("verified_contact")
    if contact and primary_contact(lead) != contact:
        raise ValueError("Контакт встречи изменился")
    identities = set(meeting_identities(job, route))
    if not identities:
        raise ValueError("Нет подтверждённого получателя встречи")
    shop = (job.snapshot or {}).get("meeting_store")
    body = body_hash(job.rendered)
    # Older workers left attempts without claims. A callback cannot prove two sends.
    peers = select(Job, Attempt).join(Attempt, Job.id == Attempt.job_id).where(
        Job.id != job.id, Job.rule_id == job.rule_id, Job.occurrence == job.occurrence,
        Attempt.state.notin_(["error", "skipped"]))
    for other, attempt in db.execute(peers):
        other_shop = (other.snapshot or {}).get("meeting_store")
        if shop and other_shop and shop != other_shop:
            continue
        plan = other.plan or []
        used = plan[attempt.position] if 0 <= attempt.position < len(plan) else {}
        if body_hash(other.rendered) == body and identities.intersection(meeting_identities(other, used)):
            return False
    # A unique primary key closes the race between two workers on different leads.
    keys = sorted(digest([job.rule_id, job.occurrence, shop, body, key]) for key in identities)
    class Duplicate(Exception):
        pass
    try:
        with db.begin_nested():
            for key in keys:
                name = "meeting-" + key
                claim = db.get(Operation, name, with_for_update=True)
                if claim is None:
                    db.add(Operation(id=name, digest=key, state="claimed", result={"job":job.id}))
                    db.flush()
                elif claim.result.get("job") != job.id:
                    owner = db.get(Job, claim.result["job"])
                    if not owner or owner.state != "failed" or db.scalar(select(Attempt.id).where(
                            Attempt.job_id == owner.id, Attempt.state.notin_(["error", "skipped"])).limit(1)):
                        raise Duplicate()
                    claim.result = {"job":job.id}
    except Duplicate:
        return False
    except IntegrityError:
        if not any((op := db.get(Operation, "meeting-" + key)) and op.result.get("job") != job.id for key in keys):
            raise
        return False
    return True


def send(db,j,c,stamp):
    if j.state not in ("ready", "blocked"): return
    from app.reservation_reminders import MSK, ReminderSettings, REJECTED
    doc=db.get(Document,j.rule_id)
    if not doc or not doc.active or not doc.active["enabled"]:
        j.state,j.reason="cancelled","disabled";db.commit();return
    r=Rule(**(j.snapshot["rule"] if j.snapshot else doc.active))
    lead=c.get(f"/api/v4/leads/{j.lead_id}", **{"with":"contacts"})
    if migration_blocked(lead): return
    local=stamp.astimezone(MSK);due=aware(j.due_at)
    if j.rule_id == "legacy-shipped" and not j.occurrence.startswith("cdek:") and cdek_number_in_use(lead):
        if not db.scalar(select(Attempt.id).where(Attempt.job_id == j.id).limit(1)):
            j.state, j.reason = "cancelled", "verified_cdek_shipment"
            db.commit()
            return
    if j.rule_id == "crm-night-response":
        from app.crm_automation_messages import night_send_allowed
        if not night_send_allowed(db,j,lead,stamp,c):
            j.state,j.reason="cancelled","night_response_no_longer_applicable";db.commit();return
    if j.rule_id == FRIDAY_ID and local.date() > FRIDAY_UNTIL:
        j.state,j.reason="expired","promotion_ended";db.commit();return
    started=db.scalar(select(Attempt.id).where(Attempt.job_id==j.id,Attempt.state!="skipped").limit(1)) is not None
    if stamp < due:return
    if r.late_policy=="legacy_stage" and not r.window_start<=local.hour<r.window_end:
        without_delay=r.model_copy(update={"trigger":r.trigger.model_copy(update={"delay_minutes":0})})
        j.due_at=stage_due(stamp,without_delay);db.commit();return
    deadline = calendar_deadline(j, r)
    if r.trigger.type != "webhook" and ((r.late_policy!="legacy_stage" and (local.date()!=due.astimezone(MSK).date() or local.hour>=r.window_end)) or (deadline and (not started or j.rule_id in MEETING_RULES) and stamp>deadline)):
        j.state,j.reason="expired","scheduled_window_passed";db.commit();return
    if local.hour<r.window_start:return
    expand = "contacts,source" if j.rule_id == "legacy-review" else "contacts"
    lead=c.get(f"/api/v4/leads/{j.lead_id}", **{"with":expand})
    if migration_blocked(lead): return
    hold_problem = hold_confirmation_problem(db, j, lead, stamp)
    if hold_problem:
        j.state,j.reason="cancelled",hold_problem;db.commit();return
    if not matches(lead,r) or not matches(lead,Rule(**doc.active)):
        j.state,j.reason="cancelled","conditions_changed";db.commit();return
    if j.rule_id == "legacy-review":
        original = review_that_opened_lead(db, c, lead, j.source_at)
        if original:
            j.state, j.reason = "cancelled", f"review_created_lead:{original}"
            db.commit()
            return
    if r.trigger.type=="date":
        from app.stage_notifications import calendar_date
        if str(calendar_date(lead,r.trigger.field))!=j.occurrence:
            j.state,j.reason="cancelled","date_changed";db.commit();return
    if j.rule_id in MEETING_RULES:
        reason = meeting_problem(c, lead, j)
        if reason:
            j.state, j.reason = "expired", reason
            db.commit()
            return
    problem = appointment_store_problem(c, j, lead)
    if problem:
        j.state, j.reason = "blocked", problem
        db.commit()
        return
    try:
        lead=cdek_shipping_lead(j,lead)
        validate_catalog(r,catalog(c))
        routing=j.snapshot["routing"] if j.snapshot else document_routing(db, doc)
        plan,key=make_plan(db,c,lead,r,routing,j.rule_id)
        if j.recipient_key and key!=j.recipient_key: raise ValueError("Получатель изменился")
        if not j.snapshot:
            # Render before mutating the persistent claim: validation may fail.
            # Otherwise a blocked job could retain a snapshot with an empty body
            # and bypass rendering on the next tick.
            body=render(lead,r)
            j.snapshot=snapshot(db,doc);j.plan=plan;j.recipient_key=key;j.rendered=body
            if j.rule_id in CALENDAR_RULES:
                from app.reservation_reminders import primary_contact
                j.snapshot["verified_contact"] = primary_contact(lead)
                if j.rule_id in MEETING_RULES:
                    j.snapshot["meeting_store"] = [v.get("enum_id") for v in entries(lead, 3158921)]
            db.commit()
        if not j.rendered.strip():
            raise ValueError("Пустой текст сообщения: требуется проверка шаблона")
        refresh_message_body(db, j, lead, r, started)
        if apply_confirmed_copy(db, j, c): return
        channels = {}
        if any(p.get("recipient") for p in j.plan):
            channels={x["channelId"]:x for x in c.wz.get("/channels").json()}
        native_skip = ""
        for pos,route in enumerate(j.plan):
            prior=db.scalar(select(Attempt).where(Attempt.job_id==j.id,Attempt.position==pos))
            if prior:
                if prior.state == "retry":
                    trace = db.get(Operation, f"send-trace-{prior.id}")
                    if not trace or now() < datetime.fromisoformat(trace.result["retry_at"]): return
                else:
                    if prior.state not in ("skipped","error"):return
                    continue
            channel=channels.get(route["channelId"],{})
            available=bool(route["recipient"]) and channel.get("state")=="active"
            if channel.get("transport") != ("tgapi" if route["transport"]=="telegram" else route["transport"]):available=False
            native_config = db.get(Operation, "review-native-routing-v1") if j.rule_id == "legacy-review" else None
            bot_id, native_skip = None, ""
            native_instagram = j.rule_id in MEETING_RULES and route.get("native")
            if native_instagram:
                native_skip = instagram_problem(db, route, now())
                available = not native_skip
            if available:
                fresh=c.get(f"/api/v4/leads/{j.lead_id}", **{"with":"contacts"})
                if migration_blocked(fresh): return
                if j.rule_id == "crm-night-response" and not night_send_allowed(db,j,fresh,now(),c):
                    j.state,j.reason="cancelled","night_response_no_longer_applicable";db.commit();return
                hold_problem = hold_confirmation_problem(db, j, fresh, now())
                if hold_problem:
                    j.state,j.reason="cancelled",hold_problem;db.commit();return
                db.refresh(doc)
                if not doc.active["enabled"] or not matches(fresh,r) or not matches(fresh,Rule(**doc.active)):
                    j.state,j.reason="cancelled","conditions_changed_before_post";db.commit();return
                fresh_plan,freshkey=make_plan(db,c,fresh,r,routing,j.rule_id)
                if freshkey!=key: raise ValueError("Получатель изменился перед отправкой")
                if not any(all(candidate.get(k) == route.get(k) for k in ("transport", "channelId", "recipient", "native", "source_id", "talk_id", "chat_hash"))
                           for candidate in fresh_plan):
                    raise ValueError("Канал или адрес получателя изменился перед отправкой")
                fresh=cdek_shipping_lead(j,fresh)
                refresh_message_body(db, j, fresh, r, started)
                if r.trigger.type=="date" and date_due(fresh,r)!=due: raise ValueError("Дата изменилась")
                problem = appointment_store_problem(c, j, fresh)
                if problem:
                    raise ValueError(problem)
                if j.rule_id in MEETING_RULES:
                    problem = meeting_problem(c, fresh, j)
                    if problem:
                        raise ValueError(problem)
                current=now()
                if deadline and current > deadline and (not started or j.rule_id in MEETING_RULES):
                    raise ValueError("Окно отправки прошло")
                if current.astimezone(MSK).date()!=local.date() or not r.window_start<=current.astimezone(MSK).hour<r.window_end:raise ValueError("Окно отправки закрыто")
                limit={"telegram":4096,"max":4096,"whatsapp":10000,"instagram":1000,"avito":1000,"vk":1000}[route["transport"]]
                if len(j.rendered)>limit:raise ValueError("Текст превышает лимит канала "+route["transport"])
                if native_config:
                    from app.review_conversations import native_route, prepare_native_text
                    bot_id, native_skip = native_route(c, fresh, route, native_config.result)
                    available = bool(bot_id)
                    if available:
                        prepare_native_text(c, fresh, native_config.result["field"], j.rendered, r)
                if native_instagram:
                    from app.review_conversations import prepare_native_text
                    mapping = db.get(Operation, "meeting-instagram-v1")
                    config = mapping.result
                    if native_conversation_changed(c, j.lead_id, route, now()):
                        raise ValueError("instagram_manual_review")
                    prepare_native_text(c, fresh, config["field"], j.rendered, r)
                    verify = c.get(f"/api/v4/leads/{j.lead_id}", **{"with":"contacts"})
                    latest, final_key = make_plan(db, c, verify, r, routing, j.rule_id)
                    db.refresh(mapping)
                    if (route not in latest or final_key != key or not matches(verify, r)
                            or migration_blocked(verify) or mapping.result != config
                            or [v.get("value") for v in entries(verify, config["field"])] != [j.rendered]
                            or appointment_store_problem(c, j, verify) or meeting_problem(c, verify, j)
                            or render(verify, r) != j.rendered or date_due(verify, r) != due
                            or native_conversation_changed(c, j.lead_id, route, now())
                            or instagram_problem(db, route, now()) or (deadline and now() > deadline)):
                        raise ValueError("instagram_preflight_changed")
                    bot_id = config["bot"]
            if apply_confirmed_copy(db, j, c): return
            if available and j.rule_id in MEETING_RULES and not reserve_meeting_send(db, j, route, fresh):
                j.state, j.reason = "cancelled", "duplicate_meeting"
                db.commit()
                return
            a=prior or Attempt(job_id=j.id,position=pos,transport=route["transport"],crm_id=f"rule-{j.id}-{pos}-{uuid.uuid4().hex}")
            a.state="inflight" if available else "skipped"
            if not available:a.reason=native_skip or ("no_recipient" if not route["recipient"] else "inactive_channel")
            db.add(a);j.state="inflight" if available else "ready";db.commit()
            if not available:continue
            attempt_trace(db, a, started_at=now().isoformat(), job_id=j.id,
                          body_hash=body_hash(j.rendered), crm_message_id=a.crm_id)
            try:
                if bot_id:
                    from app.reservation_reminders import primary_contact
                    attempt_trace(db, a, bot_id=bot_id, contact_id=primary_contact(fresh), lead_id=j.lead_id,
                                  **({"talk_id":route["talk_id"],"chat_hash":route["chat_hash"]} if native_instagram else {}))
                    resp = c.amo.post(f"/api/v4/bots/{bot_id}/run",
                                      json={"entity_type": "leads", "entity_id": j.lead_id})
                    attempt_trace(db, a, http_status=resp.status_code, response_at=now().isoformat())
                    if resp.status_code == 202:
                        a.state, j.state, j.reason = "pending", "pending", "awaiting_native_delivery"
                    elif resp.status_code in (400, 401, 403, 404):
                        a.state, j.state, j.reason = "error", "failed", f"native_bot_http_{resp.status_code}"
                    else:
                        a.state, j.state, j.reason = "unknown", "uncertain", "native_bot_result_unknown"
                    db.commit()
                    return
                resp=c.wz.post("/message",json={"channelId":route["channelId"],"chatType":route["transport"],**route["recipient"],"text":j.rendered,"clearUnanswered":False,"crmMessageId":a.crm_id})
                try:result=resp.json()
                except ValueError:result={}
                if not isinstance(result,dict):result={}
                code=str(result.get("error") or "")[:100]
                safe_code=code if re.fullmatch(r"[A-Za-z0-9_]+",code) else "unclassified"
                request_id=str(result.get("requestId") or "")
                attempt_trace(db, a, http_status=resp.status_code, error_code=safe_code,
                              request_id=request_id if re.fullmatch(r"[A-Za-z0-9_-]{1,120}",request_id) else "",
                              provider_message_id=str(result.get("messageId") or "")[:100] if resp.status_code==201 else "",
                              response_at=now().isoformat())
                if resp.status_code==201 and result.get("messageId"):
                    a.message_id=str(result["messageId"]);a.state,j.state="pending","pending";db.commit();return
                if resp.status_code==400 and code in VALIDATION_REJECTIONS:
                    # Explicit validation rejection: no message was accepted.
                    # Retrying another channel would repeat the malformed request.
                    a.state,a.reason,j.state,j.reason="error",code,"failed",code
                    db.commit();return
                if 400<=resp.status_code<500 and code in REJECTED|{"CHANNEL_MAX_PHONE_NOT_OCCUPIED"}:
                    a.state,a.reason,j.state="error",code,"ready";db.commit();started=True;continue
                a.reason=f"http_{resp.status_code}:{safe_code}"[:150]
                log.warning("Managed provider result unknown: job=%s status=%s code=%s",j.id,resp.status_code,safe_code)
                a.state,j.state,j.reason="unknown","uncertain","provider_result_unknown"
            except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout) as exc:
                # No HTTP request body could be submitted. Retry the same claim,
                # bounded and delayed. Write/read timeouts are NOT safe retries.
                trace=db.get(Operation,f"send-trace-{a.id}")
                retries=int(trace.result.get("connect_failures",0))+1
                a.reason=type(exc).__name__
                a.state,j.state,j.reason=("retry","ready","connection_retry") if retries<5 else ("error","failed","connection_unavailable")
                attempt_trace(db,a,exception=type(exc).__name__,connect_failures=retries,
                              retry_at=(now()+timedelta(seconds=30*2**(retries-1))).isoformat())
            except httpx.HTTPError as exc:
                a.state,j.state,j.reason="unknown","uncertain","network_result_unknown"
                a.reason=type(exc).__name__
                attempt_trace(db, a, exception=type(exc).__name__, response_at=now().isoformat())
            db.commit();return
        j.state,j.reason="failed","all_channels_exhausted"
        if j.rule_id in MEETING_RULES and native_skip:
            j.reason = native_skip
        db.commit()
    except ValueError as exc:
        j.state,j.reason="blocked",str(exc)[:150];db.commit()


last_scan=None
last_successful_calendar_scan=None
last_event_scan=None
last_review_close_scan=None

def tick():
    global last_scan, last_event_scan, last_review_close_scan, last_successful_calendar_scan
    if Settings().executor!="live":return
    from app.reservation_reminders import Clients,ReminderSettings
    with get_engine().connect() as conn,get_session_factory()() as db:
        if not conn.execute(text("SELECT pg_try_advisory_lock(:key)"),{"key":LOCK}).scalar():return
        c=None
        try:
            c=Clients(db,ReminderSettings());reconcile(db,c)
            if last_event_scan is None or (now()-last_event_scan).total_seconds()>=30:
                last_event_scan=now()
                try:recover_stage_events(db,c,now())
                except Exception as exc:
                    db.rollback();log.error("Managed event recovery failed: %s",_scan_error(exc))
            if last_scan is None or (now()-last_scan).total_seconds()>=30:
                last_scan=now()
                try:
                    synchronize(db,c,now())
                    last_successful_calendar_scan=now()
                except Exception as exc:
                    db.rollback();log.error("Managed calendar scan failed: %s",_scan_error(exc))
            for j in list(db.scalars(select(Job).where(Job.state.in_(["ready","blocked"]),Job.due_at<=now()).order_by(Job.due_at).limit(100))):
                try:send(db,j,c,now())
                except Exception as exc:db.rollback();log.error("Managed message failed: %s",type(exc).__name__)
            if last_review_close_scan is None or now() - last_review_close_scan >= timedelta(minutes=2):
                from app.review_conversations import sweep
                last_review_close_scan = now()
                try:
                    sweep(db, c, last_review_close_scan)
                except Exception as exc:
                    db.rollback()
                    log.error("Review conversation scan failed: %s", type(exc).__name__)
            attention=delivery_attention(db)
            summary={"checked_at":now().isoformat(),"attention_count":attention["attention_count"],
                     "calendar_checked_at":last_successful_calendar_scan.isoformat() if last_successful_calendar_scan else None,
                     "jobs":[{"job_id":x["job_id"],"state":x["state"],"reason":x["reason"]} for x in attention["items"]]}
            key="delivery-watchdog-v1";watch=db.get(Operation,key)
            fingerprint=digest(summary["jobs"])
            if watch is None:
                watch=Operation(id=key,digest="",state="ok",result={});db.add(watch)
            if watch.digest!=fingerprint and attention["attention_count"]:
                log.error("Message delivery requires attention: %s",summary["jobs"])
            watch.digest,watch.state,watch.result=fingerprint,"attention" if attention["attention_count"] else "ok",summary
            db.commit()
        finally:
            if c:c.close()
            conn.execute(text("SELECT pg_advisory_unlock(:key)"),{"key":LOCK})


async def worker():
    while True:
        try:await asyncio.to_thread(tick)
        except Exception as exc:log.error("Managed worker: %s",type(exc).__name__)
        await asyncio.sleep(5)

# Internal API. Kassa authenticates users; its server alone holds this key.
def authorized(x_reminder_key: str=Header(default="")):
    from app.reservation_reminders import ReminderSettings
    secret=ReminderSettings().admin_key.get_secret_value()
    if not secret or not hmac.compare_digest(secret,x_reminder_key):raise HTTPException(403)


def session():
    with get_session_factory()() as db:yield db


def client(db=Depends(session)):
    from app.reservation_reminders import Clients,ReminderSettings
    c=Clients(db,ReminderSettings())
    try:yield c
    finally:c.close()


def mutation_lock():
    # Same lock as the sender: disable/publish never races a fresh POST claim.
    with get_engine().connect() as conn:
        conn.execute(text("SELECT pg_advisory_lock(:key)"),{"key":LOCK})
        try:yield
        finally:conn.execute(text("SELECT pg_advisory_unlock(:key)"),{"key":LOCK})


webhook_router = APIRouter()


def friday_lead_ids(payload):
    """Native Digital Pipeline URL-encoded fields or equivalent JSON. Never contacts."""
    ids = []
    for key, value in payload.items():
        if re.fullmatch(r"leads\[(?:add|status|update)\]\[\d+\]\[id\]", key):
            ids.extend(value if isinstance(value, list) else [value])
    leads = payload.get("leads", {})
    if isinstance(leads, dict):
        for action in ("add", "status", "update"):
            rows = leads.get(action, [])
            if isinstance(rows, dict): rows = list(rows.values())
            if isinstance(rows, list):
                ids.extend(row.get("id") for row in rows if isinstance(row, dict))
    if not ids or len(ids) > 100:
        raise HTTPException(422, "Expected amoCRM lead IDs")
    if any(isinstance(x, bool) or not re.fullmatch(r"[1-9]\d{0,14}", str(x)) for x in ids):
        raise HTTPException(422, "Invalid lead ID")
    return sorted({int(x) for x in ids})


def enqueue_friday(db, lead_ids, stamp):
    from app.reservation_reminders import MSK
    if Settings().executor != "live":
        raise HTTPException(503, "Message executor is paused")
    if stamp.astimezone(MSK).date() > FRIDAY_UNTIL:
        raise HTTPException(410, "Promotion ended")
    doc = db.get(Document, FRIDAY_ID)
    if not doc or not doc.active or not doc.active.get("enabled"):
        raise HTTPException(503, "Template is disabled")
    result = []
    for lead_id in lead_ids:
        j = db.scalar(select(Job).where(Job.rule_id == FRIDAY_ID, Job.lead_id == lead_id, Job.occurrence == "once"))
        duplicate = j is not None
        if j is None:
            j = Job(rule_id=FRIDAY_ID, lead_id=lead_id, occurrence="once", due_at=stamp, source_at=stamp)
            db.add(j); db.flush()
        result.append({"job_id": j.id, "duplicate": duplicate, "state": j.state})
    db.commit()
    return {"ok": True, "jobs": result}


@webhook_router.post("/amo/templates/friday/{secret}")
async def friday_webhook(secret: str, request: Request):
    from urllib.parse import parse_qs
    expected = Settings().friday_webhook_secret.get_secret_value()
    if not expected or not hmac.compare_digest(secret, expected):
        raise HTTPException(403)
    body = await request.body()
    if len(body) > 1048576: raise HTTPException(413)
    content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    try:
        if content_type == "application/json":
            payload = json.loads(body)
        elif content_type == "application/x-www-form-urlencoded":
            payload = parse_qs(body.decode("utf-8"), max_num_fields=10000)
        else:
            raise HTTPException(415)
        if not isinstance(payload, dict): raise ValueError()
    except (ValueError, UnicodeDecodeError):
        raise HTTPException(400, "Invalid webhook body")
    lead_ids = friday_lead_ids(payload)
    # Reuse the sender's lock on the same DB connection, including the commit.
    # This serializes concurrent amo retries without any provider calls in the handler.
    def enqueue():
        from sqlalchemy.orm import Session
        with get_engine().connect() as conn:
            conn.execute(text("SELECT pg_advisory_lock(:key)"), {"key": LOCK})
            conn.commit()
            try:
                with Session(bind=conn) as db:
                    return enqueue_friday(db, lead_ids, now())
            finally:
                conn.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": LOCK})
                conn.commit()
    return await asyncio.to_thread(enqueue)


router=APIRouter(prefix="/internal/templates",dependencies=[Depends(authorized)])


class ShipmentNotice(BaseModel):
    lead_id: int = Field(gt=0)
    uuid: uuid.UUID
    number: str = Field(pattern=r"^[0-9]{5,20}$")
    source_at: int = Field(gt=0)


@router.post("/cdek-shipment")
def register_cdek_shipment(body: ShipmentNotice, db=Depends(session), c=Depends(client)):
    if Settings().executor != "live":
        raise HTTPException(503, "Исполнитель уведомлений выключен")
    # Same lock as send/ingest: a legacy notification cannot be claimed during the handoff.
    db.execute(text("select pg_advisory_xact_lock(:key)"), {"key": LOCK})
    doc = db.get(Document, "legacy-shipped")
    if not doc or not doc.active or not doc.active.get("enabled"):
        raise HTTPException(409, "Шаблон отправки выключен")
    rule = Rule(**doc.active)
    lead = c.get(f"/api/v4/leads/{body.lead_id}")
    vals = entries(lead, 3134117)
    if len(vals) != 1 or str(vals[0].get("value")) != body.number or not matches(lead, rule):
        raise HTTPException(409, "Изменились условия отправки")
    occurrence = "cdek:" + str(body.uuid)
    previous = list(db.scalars(select(Job).where(Job.rule_id == doc.id, Job.lead_id == body.lead_id)))
    for job in previous:
        if job.occurrence == occurrence:
            return {"ok": True, "reused": True}
        attempted = db.scalar(select(Attempt.id).where(Attempt.job_id == job.id,
                              Attempt.state != "skipped").limit(1)) is not None
        if attempted and (re.search(r"(?<![0-9])" + re.escape(body.number) + r"(?![0-9])", job.rendered or "")
                          or (not job.rendered and job.state in ("inflight", "uncertain", "pending"))):
            return {"ok": True, "reused": True}
    for job in previous:
        if job.state in ("ready", "blocked") and not db.scalar(select(Attempt.id).where(Attempt.job_id == job.id).limit(1)):
            job.state, job.reason = "cancelled", "verified_cdek_shipment"
    when = now()
    db.add(Job(rule_id=doc.id, lead_id=body.lead_id, occurrence=occurrence,
               source_at=datetime.fromtimestamp(body.source_at, timezone.utc), due_at=stage_due(when, rule),
               state="ready", reason=""))
    db.commit()
    return {"ok": True, "reused": False}


class Change(BaseModel):
    model_config=ConfigDict(extra="forbid")
    id: str=Field(pattern=r"^[a-zA-Z0-9_-]{1,80}$")
    kind: Literal["rule","routing","manual"]
    version: int=Field(ge=0)
    payload: dict
    actor: str=Field(min_length=1,max_length=150)


class Publish(BaseModel):
    model_config=ConfigDict(extra="forbid")
    version: int
    actor: str=Field(min_length=1,max_length=150)
    overlaps_confirmed: bool=False
    delete_confirmed: bool=False


def document(db,id):
    d=db.get(Document,id)
    if not d:raise HTTPException(404,"Шаблон не найден")
    return d


def manual_crm(db,d):
    if d.kind!="manual" or db is None:return None
    ops=list(db.scalars(select(Operation).where(Operation.id.like(f"manual-{d.id}-%"))))
    if not ops:return None
    def ver(op):
        tail=op.id.rsplit("-",1)[-1]
        return int(tail) if tail.isdigit() else 0
    op=max(ops,key=ver)
    result=op.result or {}
    return {"state":op.state,"version":ver(op),"message":str(result.get("message") or "")[:500],"http_status":result.get("http_status")}


def dto(d,db=None):
    data={"id":d.id,"kind":d.kind,"version":d.version,"published_version":d.published_version,"draft":d.draft,"active":d.active,
        "checked":bool(d.checked),"published_at":aware(d.published_at).isoformat() if d.published_at else None}
    if d.kind=="manual":data["crm"]=manual_crm(db,d)
    return data


@router.get("")
def listing(db=Depends(session)):
    return {"executor":Settings().executor,"rules":[dto(d,db) for d in db.scalars(select(Document).order_by(Document.id))],
        "last_scan":last_scan.isoformat() if last_scan else None}


@router.get("/catalog")
def get_catalog(c=Depends(client)):
    return catalog(c)


@router.get("/manual")
def get_manual(c=Depends(client)):
    return {"items":[{**x,"source_hash":remote_digest(x)} for x in all_pages(c,"/api/v4/chats/templates","chat_templates")]}


def remote_digest(value):
    return digest({k:value.get(k) for k in ("id","name","content","type","buttons","attachment","updated_at","is_editable","external_id")})


@router.get("/stage-sla-evidence")
def stage_sla_evidence(ids: str, db=Depends(session)):
    if not re.fullmatch(r"[1-9]\d{0,14}(?:,[1-9]\d{0,14}){0,49}", ids):
        raise HTTPException(422, "Invalid lead IDs")
    from app.stage_sla_evidence import evidence
    return evidence(db, [int(value) for value in ids.split(",")])


REMINDER_REASONS = {
    "no_main_contact":"Проверь основной контакт сделки",
    "no_recipient":"Нет адресата для канала",
    "inactive_channel":"Канал недоступен",
    "contact_lookup_unavailable":"Не удалось проверить канал связи",
    "instagram_window_closed":"К моменту отправки пройдёт 24 часа с последнего сообщения в Instagram. Согласуй другой канал",
    "instagram_bot_unverified":"Отправка через Instagram не проверена. Проверь чат сделки вручную",
    "instagram_source_changed":"Не подтверждён источник Instagram",
    "instagram_chat_ambiguous":"Не удалось однозначно определить активный чат Instagram этой сделки",
    "instagram_preflight_changed":"Данные Instagram или сделки изменились перед отправкой",
    "instagram_manual_review":"Сегодня в этом чате уже писали клиенту. Сверь переписку перед повторным контактом",
    "meeting_booked_late":"Встречу назначили или перенесли после времени напоминания",
    "duplicate_meeting":"Это напоминание уже обрабатывается по другой заявке. Сверь журнал отправки",
    "meeting_year_conflict":"День и месяц встречи совпадают, год в двух датах отличается. Уточни дату",
    "meeting_history_unverified":"Не подтверждено время назначения встречи",
    "kassa_lookup_unavailable":"Не удалось проверить заявку кассы",
    "kassa_binding_ambiguous":"К сделке привязано несколько заявок",
    "kassa_binding_conflict":"Связь с заявкой кассы требует проверки",
    "kassa_hold_changed":"Сверь срок и этап отложки в кассе и amoCRM",
    "hold_not_confirmed_in_kassa":"Нет подтверждённой отложки из кассы",
    "hold_type_ambiguous":"Уточни вид отложки",
    "paid_hold_schedule_changed":"Проверь расписание платной отложки. Напоминание нужно за три дня до окончания",
    "store_conflict":"Сверь магазин в кассе и amoCRM",
    "store_unverified":"Уточни и заполни адрес магазина",
    "awaiting_native_delivery":"amoCRM приняла запуск бота. Отправка не подтверждена",
    "native_bot_result_unknown":"Нужно проверить результат запуска бота в чате сделки",
    "scheduled_window_passed":"Плановое время пропущено",
    "all_channels_exhausted":"Нет доступного канала после отказов или пропусков",
}


def contact_warnings(db, jobs):
    keys = {f"contact-check-{j.lead_id}-{j.occurrence}": j.id for j in jobs
            if j.rule_id == MEETING and j.state == "ready" and aware(j.due_at) > now()}
    if not keys:
        return {}
    return {keys[o.id]: o.result["reason"] for o in db.scalars(select(Operation).where(
        Operation.id.in_(keys), Operation.state == "attention"))
        if o.result.get("until", 0) > now().timestamp()}


def journal_times(db, jobs, attempts):
    """Callback time is the time we saw the status, never the planned send time."""
    from app.reservation_reminders import ReminderEvent
    from collections import defaultdict
    keys = {f"outgoing-proof-{j.id}":j.id for j in jobs}
    proofs = {keys[o.id]:o.result for o in db.scalars(select(Operation).where(Operation.id.in_(keys)))}
    mids = {a.message_id for a in attempts if a.message_id}
    mids.update(p["message_id"] for p in proofs.values())
    echoes = {e.id:e for e in db.scalars(select(OutboundEvidence).where(OutboundEvidence.id.in_(mids)))}
    callbacks = defaultdict(list)
    for event in db.scalars(select(ReminderEvent).where(ReminderEvent.message_id.in_(mids))):
        callbacks[event.message_id].append(event)
    times = defaultdict(dict)
    def add(job_id, key, value):
        values = times[job_id]
        if value and (not values.get(key) or value < values[key]):
            values[key] = value
    for jid, proof in proofs.items():
        add(jid, "sent_at", proof.get("sent_at"))
    for jid, mid in ([(a.job_id,a.message_id) for a in attempts if a.message_id] +
                     [(jid,p["message_id"]) for jid,p in proofs.items()]):
        echo = echoes.get(mid)
        if echo and echo.status in ("sent", "delivered", "read"):
            add(jid, "sent_at", aware(echo.at).isoformat())
        for event in callbacks[mid]:
            if event.status in ("delivered","read"):
                add(jid, "delivery_confirmed_at", aware(event.created_at).isoformat())
            elif event.status == "sent":
                add(jid, "send_confirmed_at", aware(event.created_at).isoformat())
    return times


@router.get("/journal")
def journal(db=Depends(session)):
    labels={"ready":"Запланировано","blocked":"Заблокировано","pending":"Принято провайдером",
        "inflight":"Передаётся провайдеру","sent":"Отправлено","delivered":"Доставлено",
        "cancelled":"Отменено","expired":"Пропущено","failed":"Ошибка","uncertain":"Результат неизвестен",
        "skipped":"Пропущен","error":"Подтверждённый отказ","unknown":"Результат неизвестен", "retry":"Повтор подключения запланирован"}
    reasons={"conditions_changed":"Изменились условия", "conditions_changed_before_post":"Условия изменились перед отправкой",
        "date_changed":"Дата изменена", "disabled":"Сценарий выключен", "scheduled_window_passed":"Плановое время пропущено",
        "all_channels_exhausted":"Нет доступного канала после подтверждённых отказов или пропусков",
        "provider_result_unknown":"Ответ провайдера требует проверки", "network_result_unknown":"Связь прервалась; результат требует проверки",
        "interrupted_send":"Работа прервалась после начала отправки", "new_stage_entry":"Новый вход на этап заменил ожидание",
        "explicit_test":"Тестовая отправка", "confirmed_delivery_error":"Провайдер подтвердил отказ",
        "test_result_requires_review":"Проверь результат теста", "no_recipient":"Нет адресата для канала", "inactive_channel":"Канал недоступен",
        "confirmed_outgoing_copy":"Подтверждено исходящим сообщением Wazzup; повтор не нужен",
        "connection_retry":"Запрос не передан; повтор подключения запланирован",
        "connection_unavailable":"Запрос не передан: пять неудачных подключений"}
    def reason(code):return REMINDER_REASONS.get(code,reasons.get(code,code))
    from collections import defaultdict
    from app.certificate_gift import journal as gift_journal
    jobs = list(db.scalars(select(Job).order_by(Job.id.desc()).limit(200)))
    attempts = list(db.scalars(select(Attempt).where(Attempt.job_id.in_([j.id for j in jobs])).order_by(Attempt.position)))
    grouped = defaultdict(list)
    for a in attempts:
        grouped[a.job_id].append({"channel":a.transport, "state":labels.get(a.state,a.state), "reason":reason(a.reason)})
    times = journal_times(db, jobs, attempts)
    warnings = contact_warnings(db, jobs)
    attention = delivery_attention(db)
    actions = {item["job_id"]:item["next_action"] for item in attention["items"]}
    return {"attention":attention, "items":gift_journal(db)+[{
        "id":j.id,"rule_id":j.rule_id,"lead_id":j.lead_id,"due_at":aware(j.due_at).isoformat(),
        "target_date":j.occurrence if j.rule_id in CALENDAR_RULES else None, **times[j.id],
        "state":j.state, "label":labels.get(j.state,j.state), "reason":reason(warnings.get(j.id,j.reason)),
        "next_action":actions.get(j.id), "attempts":grouped[j.id]} for j in jobs]}


@router.get("/history/{id}")
def history(id:str,db=Depends(session)):
    return {"items":[{"version":h.version,"actor":h.actor,"action":h.action,"at":aware(h.at).isoformat(),"payload":h.payload}
        for h in db.scalars(select(History).where(History.doc_id==id).order_by(History.id.desc()).limit(100))]}


@router.post("/draft",dependencies=[Depends(mutation_lock)])
def draft(body:Change,db=Depends(session),c=Depends(client)):
    if (body.kind=="routing") != (body.id=="routing"):raise HTTPException(422,"Некорректный ID общих настроек")
    d=db.get(Document,body.id)
    if (d.version if d else 0)!=body.version:raise HTTPException(409,"Версия изменилась. Обнови страницу")
    try:
        if body.kind=="rule":
            value=Rule(**body.payload).model_dump()
            if value["action"]=="certificate" and body.id!="gift-certificate":raise ValueError("Допускается один сценарий выдачи сертификата")
        elif body.kind=="routing":value=Routing(**body.payload).model_dump()
        else:
            value=body.payload
            if set(value)-{"remote_id","name","content","source_hash","original","delete","external_id"}:raise ValueError("Некорректный черновик")
            if value.get("remote_id"):
                remote=c.get(f"/api/v4/chats/templates/{int(value['remote_id'])}")
                if remote.get("type")!="amocrm":raise ValueError("Этот тип шаблона доступен только для просмотра")
                if value.get("source_hash")!=remote_digest(remote):raise HTTPException(409,"Шаблон изменился в amoCRM")
                value={**value,"original":remote}
            if not str(value.get("name","")).strip() or not str(value.get("content","")).strip():raise ValueError("Заполни название и текст")
            if len(value["name"])>150 or len(value["content"])>10000:raise ValueError("Название или текст слишком длинные")
        if d:
            if d.kind!=body.kind:raise ValueError("Нельзя менять тип документа")
            d.version+=1;d.draft=value;d.checked=""
        else:
            d=Document(id=body.id,kind=body.kind,version=1,draft=value,active=None);db.add(d)
        audit(db,d,body.actor,"draft",value);db.commit();return dto(d,db)
    except ValueError as exc:raise HTTPException(422,str(exc))


def check_rule(db,c,d,lead_id=None):
    r=Rule(**d.draft)
    if not r.enabled and d.active and d.active.get("enabled"):return {"total":0,"samples":[],"overlaps":[],"disabled":True}
    validate_catalog(r,catalog(c))
    overlaps=[]
    for other in db.scalars(select(Document).where(Document.kind=="rule",Document.id!=d.id)):
        if not other.active or not other.active.get("enabled"):continue
        o=Rule(**other.active)
        if r.action==o.action and set(r.pipelines)&set(o.pipelines) and (not r.statuses or not o.statuses or set(r.statuses)&set(o.statuses)) and r.trigger.type==o.trigger.type:
            overlaps.append({"id":other.id,"name":o.name})
    targets=list(scan_leads(c,r))
    if lead_id:
        selected=c.get(f"/api/v4/leads/{int(lead_id)}",**{"with":"contacts"})
        targets=[selected,*[x for x in targets if x["id"]!=selected["id"]]]
    rows=[];total=0
    for lead in targets:
        if not matches(lead,r):continue
        total+=1
        if len(rows)>=10:continue
        try:
            body=render(lead,r)
            plan,_=make_plan(db,c,lead,r,document_routing(db,d),d.id)
            due=date_due(lead,r) if r.trigger.type=="date" else None
            rows.append({"lead_id":lead["id"],"due_at":due.isoformat() if due else None,"text":body,
                "channels":[p["transport"] for p in plan if p["recipient"]],
                "reason":"Время уже прошло" if due and due<now() else "Только новый переход" if not due else ""})
        except ValueError as exc:rows.append({"lead_id":lead["id"],"reason":str(exc)})
    return {"total":total,"samples":rows,"overlaps":overlaps,"sample_limit":10}


@router.post("/check/{id}")
def check(id:str,body:dict,db=Depends(session),c=Depends(client)):
    d=document(db,id)
    if body.get("version")!=d.version:raise HTTPException(409,"Версия изменилась")
    try:
        if d.kind=="rule":
            if d.draft.get("action")=="certificate":
                from app.certificate_gift import preview
                result=preview(db,c,d,body.get("lead_id"))
                from app.certificate_pdf import render_pdf
                render_pdf({"guest":"Проверка","number":"ПРЕДПРОСМОТР","until":"01.01.2030","start":"01.01.2029","nominal":1,"greeting":""},d.draft.get("certificate_pdf",{}))
            else:result=check_rule(db,c,d,body.get("lead_id"))
        elif d.kind=="routing":Routing(**d.draft);result={"routing":d.draft}
        else:
            if d.draft.get("remote_id"):
                remote=c.get(f"/api/v4/chats/templates/{d.draft['remote_id']}")
                if remote_digest(remote)!=d.draft["source_hash"]:raise HTTPException(409,"Шаблон изменился в amoCRM")
            result={"name":d.draft["name"],"text":d.draft["content"],"delete":bool(d.draft.get("delete"))}
        d.checked=digest([d.version,d.draft])
        d.reviewed_overlaps=sorted([[x["id"],digest(document(db,x["id"]).active)] for x in result.get("overlaps",[])])
        d.reviewed_routing=digest(document(db,"routing").active) if d.kind=="rule" else ""
        db.commit();return result
    except ValueError as exc:raise HTTPException(422,str(exc))


PATCH_SHAPE="full-v2"


def content_key(p):
    return digest({"name":p.get("name"),"content":p.get("content"),"delete":bool(p.get("delete"))})


def amo_message(resp):
    try:data=resp.json()
    except ValueError:data=None
    bits=[]
    if isinstance(data,dict):
        for key in ("title","detail"):
            if isinstance(data.get(key),str) and data[key].strip():bits.append(data[key].strip())
        found=[]
        def walk(node):
            if isinstance(node,dict):
                if isinstance(node.get("detail"),str) and node["detail"].strip():found.append(node["detail"].strip())
                for value in node.values():walk(value)
            elif isinstance(node,list):
                for item in node:walk(item)
        walk(data.get("errors") or data.get("validation-errors") or [])
        if found:bits.append("; ".join(dict.fromkeys(found))[:300])
    return " ".join(bits).replace("\n"," ")[:500]


def rejection_text(status,text):
    if "template with id" in text.lower() and "not found" in text.lower():
        return "Этот шаблон создан в amoCRM. Касса может менять только шаблоны, созданные в кассе. Измени этот текст в amoCRM."
    if status in (401,403):return "У интеграции нет прав администратора amoCRM"
    if status==404:return "Шаблон удалён в amoCRM"
    if text:return f"amoCRM не приняла запись: {text}"
    return "amoCRM не приняла запись. Исправь текст и попробуй снова"


def patch_body(p):
    original=p.get("original") if isinstance(p.get("original"),dict) else {}
    body={"name":p["name"],"content":p["content"]}
    if original.get("type"):body["type"]=original["type"]
    if "is_editable" in original:body["is_editable"]=bool(original["is_editable"])
    if original.get("buttons"):body["buttons"]=original["buttons"]
    if original.get("attachment"):body["attachment"]=original["attachment"]
    if original.get("external_id"):body["external_id"]=original["external_id"]
    return body


def publish_manual(db,c,d,body):
    p=d.draft;remote_id=p.get("remote_id")
    op_id=f"manual-{d.id}-{d.version}";op=db.get(Operation,op_id)
    external_id="msp-"+hashlib.sha256(d.id.encode()).hexdigest()[:32]
    key=content_key(p)
    def located():
        rows=all_pages(c,"/api/v4/chats/templates","chat_templates")
        return [x for x in rows if (x.get("id")==remote_id if remote_id else x.get("external_id")==external_id)]
    def blocked(row):
        result=row.result or {}
        return result.get("shape")==PATCH_SHAPE and result.get("content_key")==key and result.get("http_status") in (400,422) and not p.get("delete")
    if op and op.state=="done":return op.result
    retry=False
    if op and op.state in ("uncertain","inflight"):
        found=located()
        applied=len(found)==1 and found[0].get("name")==p.get("name") and found[0].get("content")==p.get("content") and not p.get("delete")
        if (p.get("delete") and not found) or applied:
            op.state="done";op.result={"remote_id":found[0]["id"] if found else remote_id,"deleted":bool(p.get("delete"))};db.commit();return op.result
        if remote_id and not p.get("delete") and len(found)==1 and remote_digest(found[0])==p.get("source_hash"):retry=True
        else:raise HTTPException(409,"Неизвестно, дошла ли прошлая запись. Повтор сам не отправляется.")
    if op and op.state=="rejected" and not retry:
        status=(op.result or {}).get("http_status")
        shaped=(op.result or {}).get("shape")==PATCH_SHAPE
        if status in (400,422) and shaped:raise HTTPException(422,(op.result or {}).get("message") or rejection_text(status,""))
        if status==404:raise HTTPException(422,"Шаблон удалён в amoCRM")
        if status in (401,403) or (status in (400,422) and not shaped):retry=True
        else:raise HTTPException(409,"Неизвестно, дошла ли прошлая запись. Повтор сам не отправляется.")
    if not retry:
        same=next((row for row in db.scalars(select(Operation).where(Operation.id.like(f"manual-{d.id}-%"),Operation.state=="rejected")) if blocked(row)),None)
        if same:raise HTTPException(422,(same.result or {}).get("message") or rejection_text(400,""))
    if not remote_id:
        previous=list(db.scalars(select(Operation).where(Operation.id.like(f"manual-{d.id}-%"),Operation.state.in_(["uncertain","inflight"]))))
        if previous:raise HTTPException(409,"Есть незавершённая запись этого шаблона. Сначала сверка с amoCRM")
        existing=[x for x in all_pages(c,"/api/v4/chats/templates","chat_templates") if x.get("external_id")==external_id]
        if existing:raise HTTPException(409,"Шаблон уже создан в amoCRM. Обнови список и открой его для редактирования")
    if remote_id:
        remote=c.get(f"/api/v4/chats/templates/{remote_id}")
        if remote_digest(remote)!=p["source_hash"]:raise HTTPException(409,"Шаблон изменился в amoCRM")
    if p.get("delete") and not body.delete_confirmed:raise HTTPException(409,"Подтверди удаление из amoCRM")
    if not op:
        op=Operation(id=op_id,digest=digest(p),state="uncertain",result={});db.add(op)
    op.state,op.digest,op.result="uncertain",digest(p),{}
    audit(db,d,body.actor,"manual_attempt",p);db.commit()
    payload=patch_body(p)
    try:
        if p.get("delete"):resp=c.amo.delete(f"/api/v4/chats/templates/{remote_id}")
        elif remote_id:resp=c.amo.patch(f"/api/v4/chats/templates/{remote_id}",json=payload)
        else:resp=c.amo.post("/api/v4/chats/templates",json=[{**payload,"external_id":external_id,"type":"amocrm","is_editable":True}])
        if resp.status_code in (400,401,403,404,422):
            text=rejection_text(resp.status_code,amo_message(resp))
            op.state="rejected";op.result={"http_status":resp.status_code,"message":text,"content_key":key,"shape":PATCH_SHAPE};db.commit()
            log.warning("Manual template rejected: doc=%s status=%s",d.id,resp.status_code)
            raise HTTPException(422,text)
        resp.raise_for_status()
        if not remote_id:remote_id=resp.json()["_embedded"]["chat_templates"][0]["id"]
        op.result={"remote_id":remote_id,"deleted":bool(p.get("delete"))};op.state="done";db.commit();return op.result
    except HTTPException:raise
    except (httpx.HTTPError,KeyError,ValueError):raise HTTPException(502,"Неизвестно, дошла ли прошлая запись. Повтор сам не отправляется.")


@router.post("/publish/{id}",dependencies=[Depends(mutation_lock)])
def publish(id:str,body:Publish,db=Depends(session),c=Depends(client)):
    d=document(db,id)
    if d.version!=body.version:raise HTTPException(409,"Версия изменилась")
    if d.checked!=digest([d.version,d.draft]):raise HTTPException(409,"Сначала проверь текущий черновик")
    result={}
    try:
        if d.kind=="rule":
            r=Rule(**d.draft)
            if r.enabled:validate_catalog(r,catalog(c))
            # Reject any enabled overlapping rule unless explicitly reviewed.
            overlapping=[x for x in db.scalars(select(Document).where(Document.kind=="rule",Document.id!=d.id))
                         if x.active and x.active.get("enabled") and x.active.get("action","text")==r.action and set(x.active["pipelines"])&set(r.pipelines)
                         and (not r.statuses or not x.active["statuses"] or set(x.active["statuses"])&set(r.statuses))
                         and x.active["trigger"]["type"]==r.trigger.type]
            if r.enabled and sorted([[x.id,digest(x.active)] for x in overlapping]) != (d.reviewed_overlaps or []):
                raise HTTPException(409,"Другие сценарии изменились. Повтори проверку пересечений")
            if r.enabled and d.reviewed_routing and d.reviewed_routing!=digest(document(db,"routing").active):
                raise HTTPException(409,"Порядок каналов изменился. Повтори проверку")
            if r.enabled and overlapping and not body.overlaps_confirmed:raise HTTPException(409,"Подтверди пересечение сценариев")
        elif d.kind=="manual":
            result=publish_manual(db,c,d,body)
            if not result.get("deleted"):
                remote=c.get(f"/api/v4/chats/templates/{result['remote_id']}")
                d.draft={**d.draft,"remote_id":result["remote_id"],"source_hash":remote_digest(remote),"original":remote}
        else:Routing(**d.draft)
        # Adding coverage to new funnels does not revise the dates,
        # contents or outcomes of obligations in the existing funnels.
        preserve_jobs = False
        if d.kind == "rule" and d.active and r.enabled and r.action == "text" and r.trigger.type in ("date", "stage"):
            old = Rule(**d.active)
            added_statuses = set(r.statuses) - set(old.statuses)
            if (old.statuses and set(old.pipelines) < set(r.pipelines)
                    and set(old.statuses) <= set(r.statuses)
                    and old.model_dump(exclude={"pipelines","statuses"}) == r.model_dump(exclude={"pipelines","statuses"})):
                old_catalog = {stage["id"] for pipe in catalog(c)["pipelines"] if pipe["id"] in old.pipelines
                               for stage in pipe.get("_embedded", {}).get("statuses", [])}
                preserve_jobs = old_catalog.isdisjoint(added_statuses)
        publication=now()
        if preserve_jobs and r.trigger.type == "stage":
            old_floors=stage_floors(db,d,publication)
            floors={str(p): old_floors.get(str(p),int(publication.timestamp())) for p in r.pipelines}
            db.merge(Operation(id=stage_floor_key(d),digest=digest(floors),state="active",
                               result={"version":d.version,"pipelines":floors}))
        d.active=dict(d.draft);d.published_at=publication;d.published_version=d.version;d.checked=""
        if d.kind == "rule" and (d.active.get("purpose") == "marketing" or d.id == FRIDAY_ID):
            from app.campaign import Control
            key = "mailing-meta/" + d.id
            meta = db.get(Control, key)
            if meta is None:
                meta = Control(id=key, data={})
                db.add(meta)
            first = db.scalar(select(History.at).where(History.doc_id == d.id).order_by(History.at).limit(1))
            meta.data = {**meta.data, "marketing": True, "name": d.active.get("name") or d.id,
                         "created_at": meta.data.get("created_at") or aware(first or publication).isoformat(),
                         "completed_at": (meta.data.get("completed_at") or publication.isoformat())
                         if not d.active.get("enabled") and d.active.get("marketing_finished") else None}
        audit(db,d,body.actor,"published",{"document":d.active,**result})
        if d.kind in ("rule","routing") and not preserve_jobs:
            for j in db.scalars(select(Job).where(Job.state.in_(["ready","blocked","cancelled","expired","failed"] if d.kind=="rule" else ["ready","blocked"]))):
                if d.kind=="rule" and j.rule_id!=d.id:continue
                if db.scalar(select(Attempt.id).where(Attempt.job_id==j.id,Attempt.state!="skipped").limit(1)) is None:
                    # Skipped channels made no outbound requests; safe to re-plan.
                    for skipped in db.scalars(select(Attempt).where(Attempt.job_id==j.id,Attempt.state=="skipped",Attempt.position>=0)):
                        skipped.position=-skipped.id-1
                    j.snapshot,j.plan,j.recipient_key,j.rendered=None,None,"",""
                    if d.kind=="rule" and not d.active["enabled"]:
                        j.state,j.reason="cancelled","disabled"
                        continue
                    if d.kind=="rule":
                        if d.active["trigger"]["type"]=="stage" and j.state not in ("ready","blocked"):continue
                        lead=c.get(f"/api/v4/leads/{j.lead_id}",**{"with":"contacts"})
                        published=Rule(**d.active)
                        try:
                            if not matches(lead,published):raise ValueError("conditions_changed")
                            j.state,j.reason="ready",""
                            if published.trigger.type=="date":
                                from app.stage_notifications import calendar_date
                                if str(calendar_date(lead,published.trigger.field))!=j.occurrence:raise ValueError("date_changed")
                                j.due_at=date_due(lead,published)
                            elif j.source_at:j.due_at=stage_due(aware(j.source_at),published)
                            else:raise ValueError("trigger_changed")
                        except ValueError as exc:j.state,j.reason="cancelled",str(exc)
                if d.kind=="rule" and not d.active["enabled"]:j.state,j.reason="cancelled","disabled"
        if d.kind in ("rule","routing"):
            from app.certificate_gift import GiftJob, RULE_ID
            if d.kind=="routing" or d.id==RULE_ID:
                gift=db.get(Document,RULE_ID)
                for gift_job in (db.scalars(select(GiftJob).where(GiftJob.lead_id>0)) if gift else []):
                    if gift_job.attempts:continue
                    gift_job.snapshot,gift_job.pdf=None,None
                    gift_job.state="queued" if gift.active and gift.active.get("enabled") else "cancelled"
                    gift_job.reason="" if gift_job.state=="queued" else "Сценарий выключен"
                    gift_job.check_at=now()
        db.commit();return {**dto(d,db),**result}
    except ValueError as exc:raise HTTPException(422,str(exc))


class TestSend(BaseModel):
    model_config=ConfigDict(extra="forbid")
    version: int
    lead_id: int=Field(gt=0)
    transport: Literal["telegram","whatsapp","max"]
    destination: str=Field(min_length=5,max_length=80)
    confirmed: bool=False
    operation_id: str=Field(pattern=r"^[a-zA-Z0-9_-]{16,80}$")
    actor: str=Field(min_length=1,max_length=150)


@router.post("/test/{id}",dependencies=[Depends(mutation_lock)])
def test_send(id:str,body:TestSend,db=Depends(session),c=Depends(client)):
    from app.reservation_reminders import ReminderSettings
    d=document(db,id)
    if d.draft.get("action")=="certificate":raise HTTPException(409,"Используй отдельный тест PDF сертификата")
    if d.kind!="rule" or d.version!=body.version or d.checked!=digest([d.version,d.draft]):raise HTTPException(409,"Сначала проверь актуальный черновик")
    if not body.confirmed:raise HTTPException(409,"Подтверди тестового получателя")
    opid="test-"+body.operation_id
    if db.get(Operation,opid):raise HTTPException(409,"Этот тест уже запускался. Проверь журнал; повтор запрещён")
    destination=body.destination.strip()
    if body.transport=="telegram" and re.fullmatch(r"@?[a-zA-Z][a-zA-Z0-9_]{4,31}",destination):recipient={"username":destination.lstrip("@")}
    else:
        phone=re.sub(r"[ ()+-]","",destination)
        if not re.fullmatch(r"\d{10,15}",phone):raise HTTPException(422,"Укажи корректный тестовый телефон или Telegram username")
        if len(phone)==11 and phone.startswith("8"):phone="7"+phone[1:]
        recipient={"chatId":phone} if body.transport=="whatsapp" else {"phone":phone}
    r=Rule(**d.draft);validate_catalog(r,catalog(c))
    rendered="ТЕСТ MANSBAND.\n\n"+render(c.get(f"/api/v4/leads/{body.lead_id}"),r)
    if len(rendered)>({"telegram":4096,"max":4096,"whatsapp":10000}[body.transport]):raise HTTPException(422,"Текст превышает лимит канала")
    channel=getattr(ReminderSettings(),body.transport+"_channel")
    channels=c.wz.get("/channels");channels.raise_for_status()
    if not any(x.get("channelId")==channel and x.get("state")=="active" and x.get("transport")==("tgapi" if body.transport=="telegram" else body.transport) for x in channels.json()):raise HTTPException(422,"Тестовый канал недоступен")
    j=Job(rule_id=d.id,lead_id=body.lead_id,occurrence=opid,due_at=now(),state="inflight",reason="explicit_test")
    db.add(j);db.flush();a=Attempt(job_id=j.id,position=0,transport=body.transport,state="inflight",crm_id=opid);db.add(a)
    db.add(Operation(id=opid,digest=digest([id,body.version,body.transport,destination]),state="uncertain",result={"job_id":j.id}))
    # No raw phone/username in audit records.
    audit(db,d,body.actor,"test_send",{"job_id":j.id,"channel":body.transport});db.commit()
    try:
        response=c.wz.post("/message",json={"channelId":channel,"chatType":body.transport,**recipient,"text":rendered,"crmMessageId":opid,"clearUnanswered":False})
        data=response.json()
        if response.status_code==201 and data.get("messageId"):
            a.message_id=str(data["messageId"]);a.state,j.state="pending","pending"
        else:a.state,j.state,j.reason="unknown","uncertain","test_result_requires_review"
    except (httpx.HTTPError,ValueError):a.state,j.state,j.reason="unknown","uncertain","test_result_requires_review"
    db.commit();return {"job_id":j.id,"state":j.state}
