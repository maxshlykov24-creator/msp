from __future__ import annotations

import re
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional
from urllib.parse import parse_qs, urlparse

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.calltrack.phones import digits10, display, e164
from app.calltrack.pool import allocate_pool, sync_numbers, record_load
from app.calltrack.telphin import ingest
from app.config import get_settings
from app.database import get_db

router = APIRouter()

_hits: dict[str, list[float]] = {}
_hits_lock = threading.Lock()
_BOT = re.compile(r"bot|crawl|spider|headless|lighthouse|preview", re.I)
_JS = (Path(__file__).parent / "static" / "ct.js").read_text(encoding="utf-8")


class SessionIn(BaseModel):
    visit_id: Optional[int] = None
    url: str = ""
    referrer: str = ""
    ym_uid: Optional[str] = None
    test: bool = False
    call_intent: bool = False
    identity_only: bool = False


class PingIn(BaseModel):
    visit_id: int


def _allowed_origins() -> list[str]:
    return [o.strip() for o in (get_settings().ct_allowed_origins or "").split(",") if o.strip()]


def _origin(request: Request) -> Optional[str]:
    origin = (request.headers.get("origin") or "").strip()
    if origin in _allowed_origins():
        return origin
    return None


def _cors(origin: Optional[str]) -> dict[str, str]:
    if not origin:
        return {}
    return {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
        "Vary": "Origin",
    }


def _client_ip(request: Request) -> str:
    real = (request.headers.get("x-real-ip") or "").strip()
    if real:
        return real
    fwd = (request.headers.get("x-forwarded-for") or "").strip()
    if fwd:
        return fwd.split(",")[0].strip()
    if request.client:
        return request.client.host
    return "unknown"


def allow_ip(ip: str, limit: int = 30) -> bool:
    now = time.time()
    with _hits_lock:
        window = [t for t in _hits.get(ip, []) if now - t < 60]
        if len(window) >= limit:
            _hits[ip] = window
            return False
        window.append(now)
        _hits[ip] = window
        return True


def _one(qs: dict, key: str, limit: int = 255) -> Optional[str]:
    values = qs.get(key) or []
    if not values:
        return None
    text = str(values[0]).strip()
    return text[:limit] if text else None


def tracking_from_url(url: str) -> dict[str, Optional[str]]:
    try:
        qs = parse_qs(urlparse(url or "").query)
    except Exception:
        qs = {}
    return {
        "utm_source": _one(qs, "utm_source"),
        "utm_medium": _one(qs, "utm_medium"),
        "utm_campaign": _one(qs, "utm_campaign"),
        "utm_content": _one(qs, "utm_content"),
        "utm_term": _one(qs, "utm_term"),
        "yclid": _one(qs, "yclid"),
    }


def _clip(value: Optional[str], limit: int) -> Optional[str]:
    if not value:
        return None
    text = value.strip()
    return text[:limit] if text else None


def _payload(mode: str, visit_id: Optional[int], number: Optional[str]) -> dict[str, Optional[object]]:
    return {
        "mode": mode,
        "visit_id": visit_id,
        "number": e164(number) if number else None,
        "display": display(number) if number else None,
    }


def _organic_number() -> Optional[str]:
    return digits10(get_settings().ct_organic_number)


def _load_visit(db: Session, visit_id: Optional[int], now: datetime):
    from app.calltrack.models import Visit

    if not visit_id:
        return None
    from app.models import KvState

    reset = db.get(KvState, "ct_visit_reset_max_id")
    if reset and visit_id <= int(reset.value):
        return None
    from sqlalchemy import select
    visit = db.scalar(select(Visit).where(Visit.id == visit_id).with_for_update())
    if visit is None:
        return None
    created = visit.created_at
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    if created < now - timedelta(hours=24):
        return None
    return visit


def _merge_identity(visit, value):
    if not value or not value.isascii() or not value.isdigit() or int(value) <= 0 or len(value) > 255:
        return
    if visit.ym_uid and visit.ym_uid != value:
        visit.disputed = True
    elif not visit.ym_uid:
        visit.ym_uid = value


def _fill_visit(visit, fresh: dict[str, Optional[str]], url: str, referrer: str, ym_uid: Optional[str], ua: str, now: datetime) -> None:
    paid_now = bool(fresh.get("utm_source") or fresh.get("yclid"))
    if paid_now:
        visit.is_paid = True
    for key, val in fresh.items():
        if val and not getattr(visit, key):
            setattr(visit, key, val)
    if url and not visit.landing_url:
        visit.landing_url = _clip(url, 4000)
    if referrer and not visit.referrer:
        visit.referrer = _clip(referrer, 4000)
    _merge_identity(visit, ym_uid)
    if ua and not visit.user_agent:
        visit.user_agent = ua[:500]
    visit.last_seen_at = now


def _new_visit(db: Session, fresh: dict[str, Optional[str]], url: str, referrer: str, ym_uid: Optional[str], ua: str, now: datetime):
    from app.calltrack.models import Visit

    visit = Visit(
        utm_source=fresh.get("utm_source"),
        utm_medium=fresh.get("utm_medium"),
        utm_campaign=fresh.get("utm_campaign"),
        utm_content=fresh.get("utm_content"),
        utm_term=fresh.get("utm_term"),
        yclid=fresh.get("yclid"),
        ym_uid=_clip(ym_uid, 255),
        referrer=_clip(referrer, 4000),
        landing_url=_clip(url, 4000),
        user_agent=(ua or "")[:500],
        is_paid=bool(fresh.get("utm_source") or fresh.get("yclid")),
        disputed=False,
        created_at=now,
        last_seen_at=now,
    )
    db.add(visit)
    db.flush()
    return visit


def _issue(db: Session, visit, now: datetime, *, call_intent: bool = False) -> dict:
    from sqlalchemy import select
    from app.calltrack.models import PoolNumber
    # Keep renewing a number obtained on a call click, even on untagged pages.
    has_pool = bool(db.scalar(select(PoolNumber.id).where(
        PoolNumber.held_by_visit_id == visit.id, PoolNumber.kind == "pool",
        PoolNumber.active.is_(True)).limit(1)))
    if not visit.is_paid and not has_pool and not (call_intent and get_settings().ct_call_intent_enabled):
        return _payload("organic", visit.id, _organic_number())
    number = allocate_pool(db, visit, now)
    if number is None:
        return _payload("fallback", visit.id, _organic_number())
    body = _payload("pool", visit.id, number.number)
    body["lease_seconds"] = max(0, int((number.held_until - now).total_seconds()))
    return body


@router.get("/ct.js")
def ct_js() -> Response:
    settings = get_settings()
    body = (
        _JS.replace("__CT_LIVE__", "true" if settings.ct_live else "false")
        .replace("__CT_IDENTITY__", "true" if settings.ct_identity_enabled else "false")
        .replace("__CT_COUNTER__", str(settings.ct_metrika_counter_id))
        .replace("__CT_API__", (settings.bridge_public_base or "").rstrip("/"))
        .replace("__CT_ORIGINAL__", digits10(settings.ct_original_number) or "9310090251")
    )
    return Response(
        content=body,
        media_type="application/javascript",
        headers={"Cache-Control": "max-age=60"},
    )


@router.options("/ct/session")
@router.options("/ct/ping")
def ct_options(request: Request) -> Response:
    origin = _origin(request)
    if not origin:
        raise HTTPException(status_code=403, detail="Origin")
    return Response(status_code=204, headers=_cors(origin))


def _guard(request: Request) -> tuple[str, dict[str, str]]:
    origin = _origin(request)
    if not origin:
        raise HTTPException(status_code=403, detail="Origin")
    headers = _cors(origin)
    if not allow_ip(_client_ip(request)):
        raise HTTPException(status_code=429, detail="Too Many Requests", headers=headers)
    return origin, headers


@router.post("/ct/session")
def ct_session(
    payload: SessionIn,
    request: Request,
    db: Session = Depends(get_db),
) -> Response:
    from fastapi.responses import JSONResponse

    _, headers = _guard(request)
    settings = get_settings()
    if not settings.ct_live and not payload.test:
        return JSONResponse(_payload("off", None, None), headers=headers)
    ua = request.headers.get("user-agent") or ""
    if _BOT.search(ua):
        return JSONResponse(_payload("organic", None, _organic_number()), headers=headers)
    try:
        from sqlalchemy import text
        db.execute(text("SET LOCAL lock_timeout = '1500ms'"))
        db.execute(text("SET LOCAL statement_timeout = '2500ms'"))
        now = datetime.now(timezone.utc)
        if payload.identity_only:
            if not settings.ct_identity_enabled:
                raise HTTPException(status_code=409, detail="identity disabled", headers=headers)
            visit = _load_visit(db, payload.visit_id, now)
            if visit is None:
                raise HTTPException(status_code=404, detail="visit", headers=headers)
            _merge_identity(visit, payload.ym_uid)
            db.commit()
            return JSONResponse({"mode": "identity", "visit_id": visit.id}, headers=headers)
        sync_numbers(db, settings)
        fresh = tracking_from_url(payload.url)
        visit = _load_visit(db, payload.visit_id, now)
        # Новый размеченный переход не смешиваем с метками прошлой кампании.
        if visit is not None and any(getattr(visit, k) for k in fresh):
            if any(v and v != getattr(visit, k) for k, v in fresh.items()):
                visit = None
        if visit is None:
            visit = _new_visit(db, fresh, payload.url, payload.referrer, payload.ym_uid, ua, now)
        else:
            _fill_visit(visit, fresh, payload.url, payload.referrer, payload.ym_uid, ua, now)
        body = _issue(db, visit, now, call_intent=payload.call_intent)
        record_load(db, now)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return JSONResponse(body, headers=headers)


@router.post("/ct/ping")
def ct_ping(
    payload: PingIn,
    request: Request,
    db: Session = Depends(get_db),
) -> Response:
    from fastapi.responses import JSONResponse

    _, headers = _guard(request)
    try:
        sync_numbers(db, get_settings())
        now = datetime.now(timezone.utc)
        visit = _load_visit(db, payload.visit_id, now)
        if visit is None:
            raise HTTPException(status_code=404, detail="visit", headers=headers)
        visit.last_seen_at = now
        body = _issue(db, visit, now)
        record_load(db, now)
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise
    return JSONResponse(body, headers=headers)


@router.post("/webhooks/telphin/{secret}")
async def telphin_webhook(
    secret: str,
    request: Request,
    background_tasks: BackgroundTasks,
) -> Response:
    import secrets as _secrets

    expected = (get_settings().telphin_webhook_secret or "").strip()
    if not expected or not secret or not _secrets.compare_digest(secret, expected):
        raise HTTPException(status_code=401, detail="Unauthorized")
    raw_body = await request.body()
    content_type = (request.headers.get("content-type") or "").lower()
    data: object
    if "application/json" in content_type:
        try:
            import json

            data = json.loads(raw_body.decode("utf-8") or "{}")
        except (UnicodeDecodeError, ValueError):
            raise HTTPException(status_code=400, detail="Invalid JSON body")
    elif "application/x-www-form-urlencoded" in content_type:
        # Decode directly: Starlette request.form requires python-multipart,
        # even for URL-encoded events. Never acknowledge a discarded body.
        from urllib.parse import parse_qsl

        try:
            data = dict(parse_qsl(raw_body.decode("utf-8"), keep_blank_values=True, strict_parsing=True))
        except (UnicodeDecodeError, ValueError):
            raise HTTPException(status_code=400, detail="Invalid form body")
    else:
        raise HTTPException(status_code=415, detail="Unsupported event content type")
    if not isinstance(data, dict):
        data = {"items": data}

    def _run(payload: dict) -> None:
        from app.database import get_session_factory

        session = get_session_factory()()
        try:
            ingest(session, payload)
            session.commit()
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()

    from starlette.concurrency import run_in_threadpool

    await run_in_threadpool(_run, data)
    return Response(status_code=200)


@router.get("/ct/health")
def ct_health(db: Session = Depends(get_db)) -> Response:
    """Проверка БД и живости сверки без клиентских данных."""
    import json
    from fastapi.responses import JSONResponse
    from sqlalchemy import text
    from app.models import KvState
    try:
        db.execute(text("SELECT 1"))
        row = db.get(KvState, "ct_reconcile_state")
        state = json.loads(row.value) if row and row.value else {}
        stamp = datetime.fromisoformat(state["heartbeat"]) if state.get("heartbeat") else None
        healthy = bool(get_settings().ct_reconcile_enabled and stamp and datetime.now(timezone.utc) - stamp < timedelta(minutes=10))
        if get_settings().ct_metrika_enabled:
            metric_row = db.get(KvState, "ct_metrika_state")
            metric_state = json.loads(metric_row.value) if metric_row and metric_row.value else {}
            metric_stamp = datetime.fromisoformat(metric_state["heartbeat"]) if metric_state.get("heartbeat") else None
            healthy = bool(healthy and metric_stamp and datetime.now(timezone.utc) - metric_stamp < timedelta(minutes=10))
        from sqlalchemy import select
        alerts = db.scalars(select(KvState).where(KvState.key.like("ct_alert:%"))).all()
        notification_failures = sum(bool(json.loads(r.value).get("delivery_failed")) for r in alerts)
        counts = db.execute(text("""SELECT
            count(*) FILTER (WHERE status IN ('new','retry','error','no_lead') AND started_at > now()-interval '1 day'),
            count(*) FILTER (WHERE status='unattributed' AND started_at > now()-interval '1 day'),
            count(*) FILTER (WHERE status IN ('no_lead','unattributed','error') AND started_at <= now()-interval '1 day')
            FROM ct_call""")).one()
        jobs = db.scalar(text("""SELECT count(*) FROM kv_state WHERE key LIKE 'ct_lead_job:%'
            AND ((value::jsonb->>'status' IN ('failed','retry')
            AND (value::jsonb->>'created_at')::float > extract(epoch from now()-interval '1 day'))
            OR (value::jsonb->>'status'='pending' AND (value::jsonb->>'created_at')::float < extract(epoch from now()-interval '5 minutes')))""")) or 0
        fallback = db.scalar(text("""SELECT count(*) FROM kv_state WHERE key LIKE 'ct_fallback:%'
            AND (value::jsonb->>'last_at')::timestamptz > now()-interval '5 minutes'""")) or 0
        metric = json.loads(db.get(KvState, "ct_metrika_state").value) if db.get(KvState, "ct_metrika_state") else {}
        reasons = {"crm_pending_or_error": counts[0], "unattributed_recent": counts[1],
                   "crm_jobs": jobs, "fallback_recent": fallback,
                   "metrika_errors": metric.get("quality_problems", 0),
                   "metrika_stalled": metric.get("stalled", 0),
                   "missing_identifier_recent": metric.get("missing_recent", 0),
                   "notification_failures": notification_failures}
        from app.calltrack.pool import MSK
        last_check = db.get(KvState, "ct_cdr_check")
        today = datetime.now(MSK)
        expected = (today - timedelta(days=1 if today.hour >= 9 else 2)).date().isoformat()
        journal_through = json.loads(last_check.value).get("through") if last_check else None
        if journal_through:
            reasons["provider_journal_late"] = int(journal_through < expected)
        quality = {"status": "warning" if any(reasons.values()) else "ok", "reasons": reasons,
                   "provider_journal_through": journal_through,
                   "history_unresolved": counts[2], "metrika_counts": metric.get("counts", {})}
        return JSONResponse({"status": "ok" if healthy else "degraded", "live": get_settings().ct_live, "quality": quality},
                            status_code=200 if healthy else 503, headers={"Cache-Control": "no-store"})
    except Exception:
        return JSONResponse({"status": "unavailable"}, status_code=503)
