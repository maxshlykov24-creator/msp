"""Тесты коллтрекинга. База только bridge_test, см. conftest."""

from __future__ import annotations

import os

os.environ.setdefault(
    "DATABASE_URL",
    "postgresql+psycopg2://postgres:@/bridge_test?host=/private/tmp/mansband-ct-pg",
)
os.environ["CT_LIVE"] = "true"
os.environ["CT_RECONCILE_ENABLED"] = "false"
os.environ["TALKME_POLL_ENABLED"] = "false"
os.environ["CT_POOL_NUMBERS"] = ",".join(f"931000{i:04d}" for i in range(15))
os.environ["CT_ORGANIC_NUMBER"] = "9310090251"
os.environ["CT_CHANNEL_NUMBERS"] = "9311111111=Авито;9312222222=2ГИС"
os.environ["CT_ORIGINAL_NUMBER"] = "9310090251"
os.environ["CT_UTM_SOURCE_MAP"] = "yandex=Яндекс Директ"
os.environ["CT_HOLD_MINUTES"] = "15"
os.environ["CT_VISIT_ID_BASE"] = "900000000"
os.environ["TELPHIN_WEBHOOK_SECRET"] = "telphin-test"
os.environ["INTERNAL_SECRET"] = "test-secret"
os.environ["BRIDGE_PUBLIC_BASE"] = "https://mansband-chat-bridge.twc1.net"
os.environ["AMO_SUBDOMAIN"] = "mansband"

import pytest
from sqlalchemy import text

_TABLES = (
    "ct_assignment",
    "ct_call",
    "ct_visit",
    "ct_number",
    "conversation_map",
    "processed_event",
    "kv_state",
)


@pytest.fixture(scope="session", autouse=True)
def _database():
    url = os.environ["DATABASE_URL"]
    if "bridge_test" not in url:
        raise RuntimeError("отказ: тесты только на bridge_test")
    from app.config import get_settings

    get_settings.cache_clear()
    from app.database import get_engine, init_db

    eng = get_engine()
    with eng.begin() as conn:
        conn.execute(text("DROP TABLE IF EXISTS ct_assignment, ct_call, ct_number, ct_visit CASCADE"))
    init_db()
    yield


@pytest.fixture(autouse=True)
def _clean():
    from app.calltrack.routes import _hits
    from app.database import get_engine

    _hits.clear()
    eng = get_engine()
    with eng.begin() as conn:
        conn.execute(text("TRUNCATE " + ", ".join(_TABLES) + " RESTART IDENTITY CASCADE"))
    yield
    _hits.clear()


@pytest.fixture
def client():
    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as c:
        yield c


def _db():
    from app.database import get_session_factory

    return get_session_factory()()


ORIGIN = {"Origin": "https://mansband.ru"}
PAID_URL = (
    "https://mansband.ru/?utm_source=yandex&utm_medium=cpc"
    "&utm_campaign=brand&utm_content=ad&utm_term=suit&yclid=abc"
)


def test_01_paid_visit_keeps_number(client):
    first = client.post("/ct/session", headers=ORIGIN, json={"url": PAID_URL, "referrer": "https://yandex.ru"})
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["mode"] == "pool"
    assert body["visit_id"] >= 900_000_000
    assert body["number"].startswith("+7")
    second = client.post(
        "/ct/session",
        headers=ORIGIN,
        json={"visit_id": body["visit_id"], "url": "https://mansband.ru/catalog"},
    )
    assert second.status_code == 200
    assert second.json()["number"] == body["number"]
    assert second.json()["visit_id"] == body["visit_id"]


def test_02_organic_creates_visit_without_pool(client):
    r = client.post("/ct/session", headers=ORIGIN, json={"url": "https://mansband.ru/", "referrer": ""})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["mode"] == "organic"
    assert body["number"] == "+79310090251"
    assert body["visit_id"]
    db = _db()
    try:
        from app.calltrack.models import Visit

        visit = db.get(Visit, body["visit_id"])
        assert visit is not None
        assert visit.is_paid is False
    finally:
        db.close()


def test_03_sixteenth_visit_uses_fallback_without_stealing(client):
    numbers = []
    for i in range(16):
        r = client.post(
            "/ct/session",
            headers=ORIGIN,
            json={"url": f"https://mansband.ru/?utm_source=yandex&utm_campaign=c{i}"},
        )
        assert r.status_code == 200, r.text
        numbers.append(r.json()["number"])
    assert len(set(numbers[:15])) == 15
    assert numbers[15] == "+79310090251"
    assert r.json()["mode"] == "fallback"
    db = _db()
    try:
        from sqlalchemy import func, select

        from app.calltrack.models import Visit
        from app.models import KvState

        disputed = db.execute(select(func.count()).select_from(Visit).where(Visit.disputed.is_(True))).scalar_one()
        assert disputed == 0
        row = db.execute(select(KvState).where(KvState.key.like("ct_pool_exhausted:%"))).scalar_one()
        assert row.value == "1"
    finally:
        db.close()


def test_04_parallel_allocate_does_not_share_without_dispute():
    import threading
    from datetime import datetime, timedelta, timezone

    from app.calltrack.models import Assignment, PoolNumber, Visit
    from app.calltrack.pool import allocate_pool, sync_numbers
    from app.config import get_settings

    db = _db()
    try:
        sync_numbers(db, get_settings())
        now = datetime.now(timezone.utc)
        dummy = Visit(is_paid=True, landing_url="https://mansband.ru/", created_at=now, last_seen_at=now)
        db.add(dummy)
        db.flush()
        numbers = list(db.execute(select_pool()).scalars())
        assert len(numbers) == 15
        for number in numbers[:14]:
            number.held_by_visit_id = dummy.id
            number.held_until = now + timedelta(hours=1)
            db.add(
                Assignment(
                    number_id=number.id,
                    visit_id=dummy.id,
                    started_at=now,
                    last_seen_at=now,
                )
            )
        numbers[14].held_by_visit_id = None
        numbers[14].held_until = None
        v1 = Visit(is_paid=True, created_at=now, last_seen_at=now)
        v2 = Visit(is_paid=True, created_at=now, last_seen_at=now)
        db.add_all([v1, v2])
        db.commit()
        ids = [v1.id, v2.id]
    finally:
        db.close()

    barrier = threading.Barrier(2)
    out: list[str | None] = []
    errors: list[BaseException] = []

    def worker(vid: int) -> None:
        session = _db()
        try:
            barrier.wait(5)
            visit = session.get(Visit, vid)
            number = allocate_pool(session, visit)
            session.commit()
            out.append(None if number is None else number.number)
        except BaseException as exc:
            session.rollback()
            errors.append(exc)
        finally:
            session.close()

    from app.calltrack.models import Visit

    threads = [threading.Thread(target=worker, args=(vid,)) for vid in ids]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert not errors
    assert len(out) == 2
    assert sum(number is not None for number in out) == 1
    check = _db()
    try:
        assert not any(check.get(Visit, vid).disputed for vid in ids)
    finally:
        check.close()


def select_pool():
    from sqlalchemy import select

    from app.calltrack.models import PoolNumber

    return select(PoolNumber).where(PoolNumber.kind == "pool").order_by(PoolNumber.id)


def test_05_ping_extends_and_expired_hold_is_free(client):
    from datetime import datetime, timedelta, timezone

    from sqlalchemy import select

    from app.calltrack.models import Assignment, PoolNumber

    first = client.post("/ct/session", headers=ORIGIN, json={"url": PAID_URL}).json()
    db = _db()
    try:
        number = db.execute(select(PoolNumber).where(PoolNumber.held_by_visit_id == first["visit_id"])).scalar_one()
        number.held_until = datetime.now(timezone.utc) + timedelta(minutes=1)
        db.commit()
        number_id = number.id
        shown = number.number
    finally:
        db.close()
    ping = client.post("/ct/ping", headers=ORIGIN, json={"visit_id": first["visit_id"]})
    assert ping.status_code == 200
    assert ping.json()["number"] == first["number"]
    db = _db()
    try:
        number = db.get(PoolNumber, number_id)
        assert number.held_until > datetime.now(timezone.utc) + timedelta(minutes=10)
        future = datetime.now(timezone.utc) + timedelta(hours=1)
        others = db.execute(
            select(PoolNumber).where(PoolNumber.kind == "pool", PoolNumber.id != number_id)
        ).scalars()
        for other in others:
            other.held_until = future
            other.held_by_visit_id = first["visit_id"]
        past = datetime.now(timezone.utc) - timedelta(minutes=16)
        number.held_until = datetime.now(timezone.utc) - timedelta(minutes=1)
        number.held_by_visit_id = first["visit_id"]
        assignment = db.execute(select(Assignment).where(Assignment.visit_id == first["visit_id"])).scalar_one()
        assignment.last_seen_at = past
        db.commit()
    finally:
        db.close()
    nxt = client.post(
        "/ct/session",
        headers=ORIGIN,
        json={"url": "https://mansband.ru/?utm_source=vk"},
    )
    assert nxt.status_code == 200
    assert nxt.json()["number"] == "+7" + shown
    db = _db()
    try:
        from app.calltrack.models import Visit

        visit = db.get(Visit, nxt.json()["visit_id"])
        assert visit.disputed is False
    finally:
        db.close()


def test_06_call_during_hold_finds_visit():
    from datetime import datetime, timedelta, timezone

    from app.calltrack.matching import visit_for_call
    from app.calltrack.models import Assignment, CallEvent, PoolNumber, Visit

    now = datetime.now(timezone.utc)
    db = _db()
    try:
        visit = Visit(utm_source="yandex", is_paid=True, created_at=now, last_seen_at=now)
        db.add(visit)
        db.flush()
        number = PoolNumber(number="9310000000", kind="pool", active=True, held_by_visit_id=visit.id, held_until=now + timedelta(minutes=15))
        db.add(number)
        db.flush()
        db.add(Assignment(number_id=number.id, visit_id=visit.id, started_at=now, last_seen_at=now))
        call = CallEvent(call_id="c6", called="9310000000", caller="9001110006", started_at=now + timedelta(minutes=2), status="new")
        db.add(call)
        db.commit()
        found, disputed = visit_for_call(db, call)
        assert found is not None and found.id == visit.id
        assert disputed is False
    finally:
        db.close()


def test_07_call_during_first_hold_returns_first_visit():
    from datetime import datetime, timedelta, timezone

    from app.calltrack.matching import visit_for_call
    from app.calltrack.models import Assignment, CallEvent, PoolNumber, Visit

    t0 = datetime.now(timezone.utc) - timedelta(minutes=10)
    db = _db()
    try:
        first = Visit(utm_source="yandex", is_paid=True, created_at=t0, last_seen_at=t0)
        second = Visit(utm_source="vk", is_paid=True, created_at=t0 + timedelta(minutes=6), last_seen_at=t0 + timedelta(minutes=6))
        db.add_all([first, second])
        db.flush()
        number = PoolNumber(number="9310000001", kind="pool", active=True)
        db.add(number)
        db.flush()
        db.add(Assignment(number_id=number.id, visit_id=first.id, started_at=t0, last_seen_at=t0))
        db.add(
            Assignment(
                number_id=number.id,
                visit_id=second.id,
                started_at=t0 + timedelta(minutes=6),
                last_seen_at=t0 + timedelta(minutes=6),
            )
        )
        call = CallEvent(
            call_id="c7",
            called="9310000001",
            caller="9001110007",
            started_at=t0 + timedelta(minutes=3),
            status="new",
        )
        db.add(call)
        db.commit()
        found, _ = visit_for_call(db, call)
        assert found is not None and found.id == first.id
    finally:
        db.close()


def test_08_yclid_without_utm_is_direct():
    from datetime import datetime, timedelta, timezone

    from app.calltrack.matching import attribute_call
    from app.calltrack.models import Assignment, CallEvent, PoolNumber, Visit

    now = datetime.now(timezone.utc)
    db = _db()
    try:
        visit = Visit(yclid="clid-1", is_paid=True, created_at=now, last_seen_at=now)
        db.add(visit)
        db.flush()
        number = PoolNumber(number="9310000002", kind="pool", active=True)
        db.add(number)
        db.flush()
        db.add(Assignment(number_id=number.id, visit_id=visit.id, started_at=now, last_seen_at=now))
        call = CallEvent(call_id="c8", called="9310000002", caller="9001110008", started_at=now + timedelta(minutes=1), status="new")
        db.add(call)
        db.commit()
        attr = attribute_call(db, call)
        assert attr.tech_source == "Яндекс Директ"
        assert attr.tracking.get("yclid") == "clid-1"
        assert "utm_source" not in attr.tracking
    finally:
        db.close()


def test_09_channel_number_sets_source_without_utm():
    from datetime import datetime, timezone

    from app.calltrack.matching import attribute_call
    from app.calltrack.models import CallEvent
    from app.calltrack.pool import sync_numbers
    from app.config import get_settings

    db = _db()
    try:
        sync_numbers(db, get_settings())
        call = CallEvent(
            call_id="c9",
            called="9311111111",
            caller="9001110009",
            started_at=datetime.now(timezone.utc),
            status="new",
        )
        db.add(call)
        db.commit()
        attr = attribute_call(db, call)
        assert attr.tech_source == "Авито"
        assert attr.tracking == {}
        assert attr.kind == "channel"
    finally:
        db.close()


def test_10_old_call_does_not_match_new_lead():
    from datetime import datetime, timedelta, timezone

    from app.calltrack.matching import match_call_for_lead
    from app.calltrack.models import CallEvent

    now = datetime.now(timezone.utc)
    db = _db()
    try:
        db.add(
            CallEvent(
                call_id="old",
                called="9310000000",
                caller="9005556600",
                started_at=now - timedelta(hours=3),
                status="new",
            )
        )
        recent = CallEvent(
            call_id="recent",
            called="9310000000",
            caller="9005556677",
            started_at=now - timedelta(minutes=1),
            status="new",
        )
        db.add(recent)
        db.commit()
        assert match_call_for_lead(db, ["+7 900 555-66-00"], now) is None
        found = match_call_for_lead(db, ["89005556677"], now)
        assert found is not None and found.call_id == "recent"
    finally:
        db.close()


def test_11_call_closer_than_chat_wins():
    from datetime import datetime, timedelta, timezone

    from app.calltrack.matching import decide
    from app.calltrack.models import Assignment, CallEvent, PoolNumber, Visit
    from app.models import ConversationMap

    t0 = datetime.now(timezone.utc)
    db = _db()
    try:
        visit = Visit(
            utm_source="yandex",
            utm_medium="cpc",
            is_paid=True,
            landing_url="https://mansband.ru/?utm_source=yandex",
            created_at=t0,
            last_seen_at=t0,
        )
        db.add(visit)
        db.flush()
        number = PoolNumber(number="9310000003", kind="pool", active=True)
        db.add(number)
        db.flush()
        db.add(Assignment(number_id=number.id, visit_id=visit.id, started_at=t0, last_seen_at=t0))
        db.add(
            CallEvent(
                call_id="c11",
                called="9310000003",
                caller="9001112233",
                started_at=t0 + timedelta(minutes=1),
                status="new",
            )
        )
        db.add(
            ConversationMap(
                scope_id="s",
                external_conversation_id="tmc-11",
                tracking={"utm_source": "chat", "roistat": "111"},
                client_phone="9001112233",
                last_message_at=t0 - timedelta(hours=1),
            )
        )
        db.commit()
        decision = decide(db, phones=["+79001112233"], names=[], lead_created_at=t0 + timedelta(minutes=2))
        assert decision["kind"] == "call"
        assert decision["attr"].tracking["utm_source"] == "yandex"
    finally:
        db.close()


def test_12_chat_without_call_keeps_foreign_roistat():
    from datetime import datetime, timezone

    from app.calltrack.matching import decide, resolve_our_visit
    from app.models import ConversationMap

    db = _db()
    try:
        cm = ConversationMap(
            scope_id="s",
            external_conversation_id="tmc-12",
            tracking={"utm_source": "google", "roistat": "4567890"},
            client_phone="9001112244",
            last_message_at=datetime.now(timezone.utc),
        )
        db.add(cm)
        db.commit()
        decision = decide(db, phones=["9001112244"], names=[], lead_created_at=datetime.now(timezone.utc))
        assert decision["kind"] == "chat"
        resolved = resolve_our_visit(db, decision["conversation"].tracking)
        assert resolved["utm_source"] == "google"
        assert resolved["roistat"] == "4567890"
    finally:
        db.close()


def test_13_filled_fields_are_not_overwritten():
    from app.calltrack.matching import plan_lead_patch

    lead = {
        "custom_fields_values": [
            {"field_id": 1, "values": [{"value": "already"}]},
            {"field_id": 99, "values": [{"value": "Яндекс Директ", "enum_id": 5}]},
        ]
    }
    values, meta = plan_lead_patch(
        tracking={"utm_source": "yandex", "yclid": "abc"},
        tech_source="Авито",
        lead=lead,
        id_by_key={"utm_source": 1, "yclid": 2},
        select_info={"field_id": 99, "enums": {"Яндекс Директ": 5, "Авито": 6}},
    )
    written_ids = {item["field_id"] for item in values}
    assert 1 not in written_ids
    assert 99 not in written_ids
    assert written_ids == {2}
    assert meta["written"] == {"yclid": "abc"}
    assert meta["tech_written"] is True


def test_14_our_visit_id_expands_and_foreign_stays():
    from app.calltrack.matching import resolve_our_visit
    from app.calltrack.models import Visit

    db = _db()
    try:
        db.add(Visit(id=900000123, utm_source="yandex", utm_medium="cpc", yclid="yy", is_paid=True))
        db.commit()
        ours = resolve_our_visit(db, {"roistat": "900000123"})
        assert ours["utm_source"] == "yandex"
        assert ours["utm_medium"] == "cpc"
        assert ours["yclid"] == "yy"
        assert "roistat" not in ours
        foreign = resolve_our_visit(db, {"roistat": "4567890", "utm_source": "google"})
        assert foreign["roistat"] == "4567890"
        assert foreign["utm_source"] == "google"
    finally:
        db.close()


def test_chat_stale_visit_does_not_mix_campaigns():
    from app.calltrack.matching import resolve_our_visit
    from app.calltrack.models import Visit
    with _db() as db:
        db.add(Visit(id=900000123, utm_source="yandex", utm_medium="cpc",
                     utm_campaign="old", utm_content="old_ad", utm_term="old_term",
                     yclid="old_click", is_paid=True))
        db.commit()
        current = {"roistat": "900000123", "utm_source": "yandex",
                   "utm_medium": "cpc", "utm_campaign": "new"}
        resolved = resolve_our_visit(db, current)
        assert resolved == {"utm_source": "yandex", "utm_medium": "cpc", "utm_campaign": "new"}
        compatible = resolve_our_visit(db, {"roistat": "900000123", "utm_campaign": "old"})
        assert compatible["utm_content"] == "old_ad"
        assert "roistat" not in compatible


def test_15_origin_rate_limit_and_off_mode(client):
    from app.config import get_settings

    denied = client.post("/ct/session", headers={"Origin": "https://evil.example"}, json={"url": "https://mansband.ru/"})
    assert denied.status_code == 403
    from app.calltrack.routes import _hits

    _hits.clear()
    settings = get_settings()
    old = settings.ct_live
    settings.ct_live = False
    try:
        for _ in range(30):
            r = client.post("/ct/session", headers=ORIGIN, json={"url": "https://mansband.ru/", "test": False})
            assert r.status_code == 200, r.text
            assert r.json()["mode"] == "off"
        blocked = client.post("/ct/session", headers=ORIGIN, json={"url": "https://mansband.ru/", "test": False})
        assert blocked.status_code == 429
    finally:
        settings.ct_live = old


def test_bot_does_not_create_visit(client):
    r = client.post(
        "/ct/session",
        headers={**ORIGIN, "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1)"},
        json={"url": PAID_URL},
    )
    assert r.status_code == 200
    assert r.json()["mode"] == "organic"
    assert r.json()["visit_id"] is None


def test_script_placeholders(client):
    r = client.get("/ct.js")
    assert r.status_code == 200
    assert "var LIVE = true;" in r.text
    assert "9310090251" in r.text
    assert "mansband-chat-bridge.twc1.net" in r.text
    assert "max-age=60" in r.headers["cache-control"]


def test_telphin_webhook_stores_normalized_and_raw(client):
    from datetime import datetime, timezone

    from sqlalchemy import select

    from app.calltrack.models import CallEvent

    denied = client.post("/webhooks/telphin/nope", json={"call_id": "no"})
    assert denied.status_code == 401
    ok = client.post(
        "/webhooks/telphin/telphin-test",
        json={
            "call_id": "real-1",
            "called": "+7 931 000-00-00",
            "caller": "8 900 111-22-33",
            "started_at": datetime.now(timezone.utc).isoformat(),
            "incoming": True,
        },
    )
    assert ok.status_code == 200
    unknown = client.post(
        "/webhooks/telphin/telphin-test",
        json={"EventType": "dial-in", "SomeId": "abc"},
    )
    assert unknown.status_code == 200
    db = _db()
    try:
        parsed = db.execute(select(CallEvent).where(CallEvent.call_id == "real-1")).scalar_one()
        assert parsed.called == "9310000000"
        assert parsed.caller == "9001112233"
        assert parsed.status == "new"
        raw_rows = db.execute(select(CallEvent).where(CallEvent.call_id.like("raw-%"))).scalars().all()
        assert len(raw_rows) == 1
        assert raw_rows[0].status == "new"
        assert raw_rows[0].called == ""
    finally:
        db.close()


def test_classify_repeat_and_no_lead():
    from datetime import datetime, timedelta, timezone

    from app.calltrack.models import CallEvent
    from app.calltrack.reconcile import classify_call

    now = datetime.now(timezone.utc)
    old = CallEvent(call_id="a", called="9310000000", caller="9000000000", started_at=now - timedelta(minutes=40), status="new")
    fresh = CallEvent(call_id="b", called="9310000000", caller="9000000000", started_at=now - timedelta(minutes=10), status="new")
    assert classify_call(old, [{"id": 1}], now) == "repeat"
    assert classify_call(old, [], now) == "no_lead"
    assert classify_call(fresh, [], now) == "wait"


def test_shared_number_never_claims_organic():
    from app.calltrack.matching import attribute_call
    from app.calltrack.models import CallEvent
    from app.calltrack.pool import sync_numbers
    with _db() as db:
        sync_numbers(db)
        db.commit()
        attr = attribute_call(db, CallEvent(called="9310090251"))
        assert attr.kind == "shared"
        assert attr.tech_source is None and attr.tracking == {}


def test_alert_failure_retry_dedup_recovery(monkeypatch):
    from datetime import datetime, timedelta, timezone
    from app.calltrack import telegram
    from app.models import KvState
    import json
    sent = []
    outcomes = iter([False, True, False, True])
    monkeypatch.setattr(telegram, "send", lambda message: sent.append(message) or next(outcomes))
    now = datetime.now(timezone.utc)
    with _db() as db:
        assert not telegram.incident(db, "test", True, "problem", now)
        db.commit()
        assert telegram.incident(db, "test", True, "problem", now + timedelta(minutes=1))
        db.commit()
        assert not telegram.incident(db, "test", True, "problem", now + timedelta(minutes=2))
        assert len(sent) == 2
        assert not telegram.incident(db, "test", False, "problem", now + timedelta(minutes=3))
        db.commit()
        assert telegram.incident(db, "test", False, "problem", now + timedelta(minutes=4))
        db.commit()
        assert json.loads(db.get(KvState, "ct_alert:test").value) == {}


def test_crm_error_persists_and_reconcile_retries(monkeypatch):
    from datetime import datetime, timedelta, timezone
    import httpx
    from app import amo_v4, tokens
    from app.calltrack.matching import apply_call
    from app.calltrack.models import CallEvent
    from app.calltrack.pool import sync_numbers
    from app.calltrack.reconcile import run_reconcile_once
    monkeypatch.setattr(tokens, "get_valid_access_token", lambda db: "test")
    monkeypatch.setattr(amo_v4, "field_id_by_key", lambda **kw: {})
    monkeypatch.setattr(amo_v4, "select_field", lambda **kw: {"field_id": 99, "enums": {"Авито": 5}})
    lead = {"id": 123, "custom_fields_values": []}
    monkeypatch.setattr(amo_v4, "get_lead", lambda **kw: lead)
    responses = iter([500, 200])
    monkeypatch.setattr(amo_v4, "patch_lead_fields", lambda **kw: httpx.Response(next(responses), request=httpx.Request("PATCH", "https://example.test")))
    notes = []
    monkeypatch.setattr(amo_v4, "lead_has_note_text", lambda **kw: False)
    monkeypatch.setattr(amo_v4, "add_lead_note", lambda **kw: notes.append(kw))
    with _db() as db:
        sync_numbers(db)
        call = CallEvent(call_id="retry-test", called="9311111111", caller="9000000000",
                         started_at=datetime.now(timezone.utc) - timedelta(minutes=6), status="new")
        db.add(call)
        db.commit()
        assert not apply_call(db, call, 123, lead, "test")["ok"]
        cid = call.id
        assert call.status == "retry" and call.lead_id == 123
    with _db() as db:
        result = run_reconcile_once(db)
        call = db.get(CallEvent, cid)
        assert result["retry"] == 1
        assert call.status == "matched"
        assert call.result["attempts"] == 2
        assert len(notes) == 1


def test_repeat_tracking_survives_crm_timeout_without_duplicate(monkeypatch):
    from datetime import datetime, timedelta, timezone
    from app import amo_v4, tokens
    from app.calltrack import reconcile
    from app.calltrack.matching import CallAttribution
    from app.calltrack.models import CallEvent, Visit
    monkeypatch.setattr(tokens, "get_valid_access_token", lambda db: "test")
    notes = []
    monkeypatch.setattr(amo_v4, "lead_has_note_text", lambda **kw: any(kw["needle"] in n for n in notes))
    def accepted_but_timeout(**kw):
        notes.append(kw["text"])
        raise TimeoutError("accepted but response lost")
    monkeypatch.setattr(amo_v4, "add_lead_note", accepted_but_timeout)
    with _db() as db:
        visit = Visit(utm_source="yandex", utm_campaign="repeat-test")
        db.add(visit)
        db.flush()
        attr = CallAttribution({"utm_source": "yandex", "utm_campaign": "repeat-test"}, None, visit, False, "pool")
        monkeypatch.setattr(reconcile, "attribute_call", lambda *args: attr)
        call = CallEvent(call_id="repeat-test", called="9311111111", caller="9000000000",
                         started_at=datetime.now(timezone.utc) - timedelta(minutes=6), status="new")
        db.add(call)
        db.commit()
        cid = call.id
        with pytest.raises(TimeoutError):
            reconcile.save_repeat_call(db, call, 123, "test")
        db.rollback()
    with _db() as db:
        call = db.get(CallEvent, cid)
        assert call.result["repeat_snapshot"]["tracking"]["utm_campaign"] == "repeat-test"
        monkeypatch.setattr(reconcile, "attribute_call", lambda *args: pytest.fail("must reuse snapshot"))
        monkeypatch.setattr(amo_v4, "patch_lead_fields", lambda **kw: pytest.fail("must not change lead fields"))
        assert reconcile.run_reconcile_once(db)["repeat"] == 1
        assert call.status == "repeat"
        assert not call.result["repeat_note_pending"]
        assert len(notes) == 1
        assert "utm_source: yandex" in notes[0]
        assert "utm_campaign: repeat-test" in notes[0]


def test_summary_delivery_is_retried(monkeypatch):
    from datetime import datetime, timezone
    from app.calltrack import reconcile
    monkeypatch.setattr(reconcile, "summary_text", lambda *args: "summary")
    outcomes = iter([False, True])
    monkeypatch.setattr(reconcile, "send", lambda message: next(outcomes))
    now = datetime(2026, 10, 21, 12, tzinfo=timezone.utc)
    with _db() as db:
        assert not reconcile.maybe_summary(db, now)
        assert "last_hour" not in reconcile._load_state(db)
        assert reconcile.maybe_summary(db, now)
        assert reconcile._load_state(db)["last_hour"]


def test_monitor_detects_exhaustion_and_persists_heartbeat(client, monkeypatch):
    from app.calltrack import reconcile, telegram
    from app.calltrack.routes import _hits
    messages = []
    monkeypatch.setattr(telegram, "send", lambda message: messages.append(message) or True)
    for _ in range(16):
        _hits.clear()
        assert client.post("/ct/session", headers=ORIGIN, json={"url": PAID_URL}).status_code == 200
    with _db() as db:
        reconcile.monitor_once(db)
        assert any("Не хватает номеров" in message for message in messages)
        assert reconcile._load_state(db)["heartbeat"]
        report = reconcile.summary_text(db)
        assert "визитов с метками: 16" in report
        assert "Показов резерва: 1" in report
        assert "Визитов с резервом: 1" in report


def test_crm_retries_stop_after_six_failures(monkeypatch):
    from datetime import datetime, timezone
    from app import amo_v4
    from app.calltrack.matching import apply_call
    from app.calltrack.models import CallEvent
    monkeypatch.setattr(amo_v4, "field_id_by_key", lambda **kw: (_ for _ in ()).throw(RuntimeError("down")))
    with _db() as db:
        call = CallEvent(call_id="failed", called="9311111111", caller="9000000000", started_at=datetime.now(timezone.utc))
        db.add(call); db.commit()
        for _ in range(6):
            assert not apply_call(db, call, 123, {"id": 123}, "test")["ok"]
        assert call.status == "error"
        assert call.result["attempts"] == 6


def test_failed_api_request_is_counted(client, monkeypatch):
    from fastapi import HTTPException
    from app.calltrack import routes
    from app.models import KvState
    def fail(*args, **kwargs):
        raise HTTPException(status_code=503, detail="test")
    monkeypatch.setattr(routes, "_issue", fail)
    assert client.post("/ct/session", headers=ORIGIN, json={"url": PAID_URL}).status_code == 503
    with _db() as db:
        assert db.get(KvState, "ct_api_errors").value == "1"


def test_health_checks_monitor_liveness(client, monkeypatch):
    from datetime import datetime, timedelta, timezone
    from app.config import get_settings
    from app.calltrack.reconcile import _save_state
    monkeypatch.setattr(get_settings(), "ct_reconcile_enabled", True)
    assert client.get("/ct/health").status_code == 503
    with _db() as db:
        _save_state(db, {"heartbeat": datetime.now(timezone.utc).isoformat()})
        db.commit()
    assert client.get("/ct/health").status_code == 200
    with _db() as db:
        _save_state(db, {"heartbeat": (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()})
        db.commit()
    assert client.get("/ct/health").status_code == 503


def test_ten_number_pool_falls_back_on_eleventh(client, monkeypatch):
    from app.config import get_settings
    monkeypatch.setattr(get_settings(), "ct_pool_numbers", ",".join(f"931000{i:04d}" for i in range(10)))
    issued = [client.post("/ct/session", headers=ORIGIN, json={"url": PAID_URL}).json() for _ in range(11)]
    assert len({r["number"] for r in issued[:10]}) == 10
    assert all(r["mode"] == "pool" for r in issued[:10])
    assert issued[10]["mode"] == "fallback"
    assert issued[10]["number"] == "+79310090251"


def test_duplicate_lead_hook_does_not_fall_back_to_old_chat(monkeypatch):
    from datetime import datetime, timezone
    from app import main, amo_v4
    from app.calltrack.models import CallEvent
    monkeypatch.setattr(main, "get_valid_access_token", lambda db: "test")
    monkeypatch.setattr(amo_v4, "get_lead", lambda **kw: pytest.fail("completed call must be skipped"))
    with _db() as db:
        db.add(CallEvent(call_id="completed", called="9311111111", lead_id=123,
                         started_at=datetime.now(timezone.utc), status="matched"))
        db.commit()
    main._amo_lead_added_task([123])


def test_amo_lead_webhook_decodes_form_and_schedules(client, monkeypatch):
    from app import main
    received = []
    monkeypatch.setattr(main, "_amo_lead_added_task", lambda ids, attempt: received.append((ids, attempt)))
    path = "/amo/webhooks/leads/test-secret"
    assert client.post(path, data={"leads[add][0][id]": "123"}).status_code == 200
    assert received == [([123], 0)]
    assert client.post(path, content="broken", headers={"Content-Type": "application/x-www-form-urlencoded"}).status_code == 400
    assert client.post(path, json={}).status_code == 415


def test_new_campaign_creates_visit_without_mixing_old_tags(client):
    from app.calltrack.models import Visit
    first = client.post("/ct/session", headers=ORIGIN, json={"url": PAID_URL}).json()
    new_url = "https://mansband.ru/?utm_source=vk&utm_medium=social&utm_campaign=new"
    second = client.post("/ct/session", headers=ORIGIN, json={"url": new_url, "visit_id": first["visit_id"]}).json()
    assert second["visit_id"] != first["visit_id"]
    with _db() as db:
        old = db.get(Visit, first["visit_id"])
        new = db.get(Visit, second["visit_id"])
        assert old.utm_campaign == "brand"
        assert new.utm_campaign == "new"
        assert new.utm_content is None and new.utm_term is None and new.yclid is None
    plain = client.post("/ct/session", headers=ORIGIN, json={"url": "https://mansband.ru/catalog", "visit_id": second["visit_id"]}).json()
    assert plain["visit_id"] == second["visit_id"]


def test_telphin_urlencoded_preserves_real_event_fields(client):
    from sqlalchemy import select
    from app.calltrack.models import CallEvent
    payload = {"EventType": "dial-in", "CallID": "form-event-1", "CalledDID": "+79310000000", "Empty": ""}
    response = client.post("/webhooks/telphin/telphin-test", data=payload)
    assert response.status_code == 200
    with _db() as db:
        event = db.execute(select(CallEvent)).scalar_one()
        assert event.raw == payload


def test_telphin_invalid_body_not_acknowledged(client):
    path = "/webhooks/telphin/telphin-test"
    assert client.post(path, content="{", headers={"Content-Type": "application/json"}).status_code == 400
    assert client.post(path, content="broken", headers={"Content-Type": "application/x-www-form-urlencoded"}).status_code == 400
    assert client.post(path, content="unhandled", headers={"Content-Type": "text/plain"}).status_code == 415


def test_native_telphin_dial_in_microseconds_and_did():
    from app.calltrack.telphin import parse_telphin
    from datetime import datetime, timezone
    raw = {"EventType": "dial-in", "CallFlow": "in", "CallID": "native-test-id", "CalledDID": "+79310000000", "CalledNumber": "account*102", "CallerIDNum": "+79001112233", "EventTime": "1792598074745888"}
    result = parse_telphin(raw)
    assert result["parsed"] is True
    assert result["called"] == "9310000000"
    assert result["caller"] == "9001112233"
    assert result["started_at"] == datetime(2026, 10, 21, 15, 54, 34, 745888, tzinfo=timezone.utc)
    assert parse_telphin({**raw, "CallFlow": "out"})["incoming"] is False
    assert parse_telphin({**raw, "EventTime": "invalid"})["parsed"] is False
    assert parse_telphin({**raw, "CalledDID": ""})["parsed"] is False


def test_snapshot_survives_long_call_reassignment_and_duplicate(monkeypatch):
    import datetime as dt
    from app.calltrack.models import Visit, PoolNumber, Assignment
    from app.calltrack.telphin import ingest
    from app.calltrack.matching import attribute_call
    now = dt.datetime.now(dt.timezone.utc)
    with _db() as db:
        visit = Visit(utm_source="yandex", utm_campaign="original", landing_url="https://mansband.ru/original")
        db.add(visit)
        db.flush()
        number = PoolNumber(number="9310000000", kind="pool")
        db.add(number)
        db.flush()
        db.add(Assignment(number_id=number.id, visit_id=visit.id,
                          started_at=now-dt.timedelta(minutes=2), last_seen_at=now,
                          expires_at=now+dt.timedelta(minutes=5)))
        db.flush()
        raw = dict(call_id="long-call", called=number.number, caller="9310000099", started_at=now.isoformat())
        call = ingest(db, raw)
        db.commit()
        saved = dict(call.result)
        visit.utm_campaign = "changed"
        visit.landing_url = "https://mansband.ru/changed"
        number.kind = "channel"
        number.source = "other"
        db.commit()
        assert ingest(db, raw).result == saved
        attr = attribute_call(db, call)
        assert attr.tracking["utm_campaign"] == "original"
        assert attr.landing_url.endswith("/original")
        assert attr.kind == "pool"


def test_historical_expiry_and_no_fallthrough(monkeypatch):
    import datetime as dt
    from app.calltrack.models import Visit, PoolNumber, Assignment, CallEvent
    from app.calltrack.matching import visit_for_call
    from app.config import get_settings
    monkeypatch.setattr(get_settings(), "ct_hold_minutes", 5)
    now = dt.datetime.now(dt.timezone.utc)
    with _db() as db:
        a, b = Visit(), Visit()
        n = PoolNumber(number="9310000000", kind="pool")
        db.add_all([a, b, n]); db.flush()
        db.add(Assignment(number_id=n.id, visit_id=a.id, started_at=now,
                          last_seen_at=now, expires_at=now+dt.timedelta(minutes=15)))
        db.flush()
        assert visit_for_call(db, CallEvent(called=n.number, started_at=now+dt.timedelta(minutes=9)))[0] == a
        db.add(Assignment(number_id=n.id, visit_id=b.id, started_at=now+dt.timedelta(minutes=10),
                          last_seen_at=now+dt.timedelta(minutes=10), expires_at=now+dt.timedelta(minutes=11)))
        db.flush()
        assert visit_for_call(db, CallEvent(called=n.number, started_at=now+dt.timedelta(minutes=12)))[0] is None


def test_five_minute_lease_preserves_existing_promise(monkeypatch):
    import datetime as dt
    from app.calltrack.models import Visit, PoolNumber, Assignment
    from app.calltrack.pool import allocate_pool
    from app.config import get_settings
    from sqlalchemy import select
    monkeypatch.setattr(get_settings(), "ct_hold_minutes", 5)
    now = dt.datetime.now(dt.timezone.utc)
    with _db() as db:
        v = Visit()
        n = PoolNumber(number="9310000000", kind="pool")
        db.add_all([v, n]); db.flush()
        assert allocate_pool(db, v, now).held_until == now+dt.timedelta(minutes=5)
        db.flush()
        n.held_until = now+dt.timedelta(minutes=15)
        assert allocate_pool(db, v, now).held_until == now+dt.timedelta(minutes=15)
        db.flush()
        assert db.scalar(select(Assignment)).expires_at == n.held_until


def test_telphin_does_not_ack_failed_persistence(client, monkeypatch):
    from app.calltrack import routes
    def fail(*args):
        raise RuntimeError("database unavailable")
    monkeypatch.setattr(routes, "ingest", fail)
    # A background task would already have emitted HTTP 200 here.
    client.raise_server_exceptions = False
    from fastapi.testclient import TestClient
    from app.main import app
    with TestClient(app, raise_server_exceptions=False) as c:
        response = c.post("/webhooks/telphin/telphin-test", json={"call_id": "failed"})
    assert response.status_code == 500


def test_reset_archives_old_visit_and_cookie_starts_new(client):
    from app.models import KvState
    from app.calltrack.models import Visit, PoolNumber
    from app.calltrack.pool import pool_snapshot
    from sqlalchemy import update
    first = client.post("/ct/session", headers=ORIGIN, json={"url": PAID_URL}).json()
    with _db() as db:
        db.add(KvState(key="ct_visit_reset_max_id", value=str(first["visit_id"])))
        db.execute(update(PoolNumber).values(held_by_visit_id=None, held_until=None))
        db.commit()
        assert pool_snapshot(db)["demand"] == 0
        assert db.get(Visit, first["visit_id"]) is not None
    second = client.post("/ct/session", headers=ORIGIN,
                         json={"url": PAID_URL, "visit_id": first["visit_id"]}).json()
    assert second["visit_id"] > first["visit_id"]


@pytest.fixture
def metrika_settings(monkeypatch):
    from app.config import get_settings
    settings = get_settings()
    for key, value in dict(ct_metrika_enabled=True, ct_metrika_counter_id=95530802,
                           ct_metrika_goal="coll_r", ct_metrika_token="test-only",
                           ct_metrika_start_call_id=0).items():
        monkeypatch.setattr(settings, key, value)
    return settings


def _metrika_call(db):
    import datetime as dt
    from app.calltrack.models import Visit, CallEvent
    visit = Visit(ym_uid="1792580245123456789", utm_source="yandex", landing_url="https://mansband.ru/")
    db.add(visit); db.flush()
    call = CallEvent(call_id="native-pilot", called="9310000000", visit_id=visit.id,
                     number_kind="pool", status="new",
                     started_at=dt.datetime.now(dt.timezone.utc)-dt.timedelta(minutes=1),
                     raw={"EventType":"dial-in", "CallFlow":"in"},
                     result={"attribution_snapshot":{"kind":"pool", "visit_id":visit.id,
                             "ym_uid":visit.ym_uid,"tracking":{},"disputed":False}})
    db.add(call); db.flush()
    return call, visit


def test_metrika_outbox_survives_crm_rewrite_and_duplicate(metrika_settings):
    import json
    from app.calltrack.metrika import enqueue_call, _csv, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    with _db() as db:
        call, visit = _metrika_call(db)
        assert enqueue_call(db, call)
        db.commit()
        assert not enqueue_call(db, call)
        call.result = {"error":"crm_failed"}
        visit.ym_uid = "999999"
        db.commit()
        row = db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%")))
        state = json.loads(row.value)
        assert state["identifier"] == "1792580245123456789"
        assert _csv(state).decode().splitlines() == ["ClientId,Target,DateTime",
               f"1792580245123456789,coll_r,{state['time']}"]


def test_metrika_excludes_shared_disputed_and_history(metrika_settings):
    import json
    from app.calltrack.metrika import enqueue_call, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    with _db() as db:
        call, visit = _metrika_call(db)
        metrika_settings.ct_metrika_start_call_id = call.id
        assert not enqueue_call(db, call)
        call.result = {"attribution_snapshot":{"kind":"shared"}}
        assert enqueue_call(db, call, pilot=True)
        db.commit()
        row = db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%")))
        assert json.loads(row.value)["status"] == "skipped"
        assert json.loads(row.value)["reason"] == "no_unique_visit"


def test_metrika_yclid_fallback(metrika_settings):
    import json
    from app.calltrack.metrika import enqueue_call, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    with _db() as db:
        call, visit = _metrika_call(db)
        visit.ym_uid = None
        call.result = {"attribution_snapshot":{"kind":"pool", "visit_id":visit.id,
                                              "tracking":{"yclid":"12345678901234567890"}}}
        assert enqueue_call(db, call)
        db.commit()
        state = json.loads(db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%"))).value)
        assert state["id_type"] == "Yclid"
        assert state["identifier"] == "12345678901234567890"


def test_metrika_delivery_polls_without_duplicate_post(metrika_settings):
    import json, httpx
    from app.calltrack.metrika import enqueue_call, _deliver, _now, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    posts=[]
    def respond(request):
        if request.method == "POST":
            posts.append(request)
            return httpx.Response(200, json={"uploading":{"id":123,"status":"UPLOADED"}})
        return httpx.Response(200,json={"uploading":{"id":123,"status":"PROCESSED","line_quantity":1}})
    with _db() as db, httpx.Client(transport=httpx.MockTransport(respond)) as client:
        call, _ = _metrika_call(db)
        enqueue_call(db, call);db.commit()
        row=db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%")))
        state=json.loads(row.value)
        _deliver(db,row,state,client,_now())
        assert state["status"] == "uploaded"
        _deliver(db,row,state,client,_now())
        assert state["status"] == "processed"
        _deliver(db,row,state,client,_now())
        assert len(posts) == 1


def test_metrika_timeout_recovers_accepted_upload(metrika_settings):
    import json, httpx
    from app.calltrack.metrika import enqueue_call, _deliver, _now, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    posts=[]
    comment=[None]
    def respond(request):
        if request.method == "POST":
            posts.append(request)
            comment[0]=request.url.params["comment"]
            raise httpx.ReadTimeout("response lost",request=request)
        return httpx.Response(200,json={"uploadings":[{"id":456,"comment":comment[0]}]})
    with _db() as db, httpx.Client(transport=httpx.MockTransport(respond)) as client:
        call,_=_metrika_call(db)
        enqueue_call(db,call);db.commit()
        row=db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%")))
        state=json.loads(row.value)
        _deliver(db,row,state,client,_now())
        assert state["status"] == "uncertain"
        state["next_try"]=0
        _deliver(db,row,state,client,_now())
        assert state["upload_id"] == 456
        assert len(posts) == 1


def test_metrika_ambiguous_request_is_never_blindly_reposted(metrika_settings):
    import json, httpx
    from app.calltrack.metrika import enqueue_call, _deliver, _now, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    def respond(request):
        assert request.method == "GET"
        return httpx.Response(200,json={"uploadings":[]})
    with _db() as db, httpx.Client(transport=httpx.MockTransport(respond)) as client:
        call,_=_metrika_call(db)
        enqueue_call(db,call);db.commit()
        row=db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%")))
        state=json.loads(row.value);state["status"]="sending"
        _deliver(db,row,state,client,_now())
        assert state["status"]=="uncertain"
        assert state["error"]=="ambiguous_upload"


def test_metrika_network_connection_failure_retries_safely(metrika_settings):
    import json, httpx
    from app.calltrack.metrika import enqueue_call, _deliver, _now, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    def respond(request):
        raise httpx.ConnectTimeout("not connected",request=request)
    with _db() as db, httpx.Client(transport=httpx.MockTransport(respond)) as client:
        call,_=_metrika_call(db)
        enqueue_call(db,call);db.commit()
        row=db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%")))
        state=json.loads(row.value)
        _deliver(db,row,state,client,_now())
        assert state["status"]=="retry"
        assert state["attempts"]==1


def test_metrika_worker_scans_once_and_does_not_resend_processed(metrika_settings, monkeypatch):
    import httpx
    from app.calltrack import metrika
    from app.calltrack import telegram
    posts=[]
    notifications=[]
    monkeypatch.setattr(telegram,"send",lambda message:notifications.append(message) or True)
    def respond(request):
        if request.method == "POST":
            posts.append(request)
            return httpx.Response(200,json={"uploading":{"id":789}})
        return httpx.Response(200,json={"uploading":{"id":789,"status":"PROCESSED","line_quantity":1}})
    real_client=httpx.Client
    monkeypatch.setattr(metrika.httpx,"Client",lambda **kw:real_client(transport=httpx.MockTransport(respond),**kw))
    with _db() as db:
        _metrika_call(db);db.commit()
    assert metrika.run_once()=={"uploaded":1}
    assert metrika.run_once()=={"processed":1}
    assert metrika.run_once()=={"processed":1}
    assert len(posts)==1
    assert len(notifications)==1


def test_metrika_revoked_token_retries_without_marking_delivered(metrika_settings):
    import json, httpx
    from app.calltrack.metrika import enqueue_call, _deliver, _now, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    with _db() as db, httpx.Client(transport=httpx.MockTransport(lambda r:httpx.Response(403))) as client:
        call,_=_metrika_call(db);enqueue_call(db,call);db.commit()
        row=db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%")))
        state=json.loads(row.value)
        _deliver(db,row,state,client,_now())
        assert state["status"]=="retry"
        assert "upload_id" not in state


def test_metrika_unmatched_identifier_is_failure_not_success(metrika_settings):
    import json, httpx
    from app.calltrack.metrika import enqueue_call, _deliver, _now, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    with _db() as db, httpx.Client(transport=httpx.MockTransport(lambda r:httpx.Response(200,json={"uploading":{"id":123,"status":"LINKAGE_FAILURE"}}))) as client:
        call,_=_metrika_call(db);enqueue_call(db,call);db.commit()
        row=db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%")))
        state=json.loads(row.value);state.update(status="uploaded",upload_id=123)
        _deliver(db,row,state,client,_now())
        assert state["status"]=="failed"
        assert state["error"]=="linkage_failure"


def test_metrika_does_not_export_quiz_subdomain(metrika_settings):
    import json
    from app.calltrack.metrika import enqueue_call, PREFIX
    from app.models import KvState
    from sqlalchemy import select
    with _db() as db:
        call,visit=_metrika_call(db)
        visit.landing_url="https://zamer.mansband.ru/"
        enqueue_call(db,call);db.commit()
        row=db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%")))
        assert json.loads(row.value)["reason"]=="not_main_site"


def test_native_webhook_atomically_queues_metrika_once(metrika_settings, client):
    import datetime as dt, json
    from sqlalchemy import select,func
    from app.calltrack.models import Visit,PoolNumber,Assignment,CallEvent
    from app.models import KvState
    from app.calltrack.metrika import PREFIX
    now=dt.datetime.now(dt.timezone.utc)
    with _db() as db:
        v=Visit(utm_source="yandex",ym_uid="1792580245123456789",landing_url="https://mansband.ru/")
        n=db.scalar(select(PoolNumber).where(PoolNumber.number=="9310000000"))
        db.add(v);db.flush()
        db.add(Assignment(number_id=n.id,visit_id=v.id,started_at=now-dt.timedelta(minutes=1),
                          last_seen_at=now,expires_at=now+dt.timedelta(minutes=5)))
        db.commit()
    raw={"EventType":"dial-in","CallFlow":"in","CallID":"native-metrika-hook",
         "CalledDID":"79310000000","CallerIDNum":"79310000999","EventTime":str(int(now.timestamp()*1000000))}
    for _ in range(2):
        assert client.post("/webhooks/telphin/telphin-test",data=raw).status_code==200
    with _db() as db:
        call=db.scalar(select(CallEvent).where(CallEvent.call_id=="native-metrika-hook"))
        assert call.result["attribution_snapshot"]["ym_uid"]=="1792580245123456789"
        rows=db.scalars(select(KvState).where(KvState.key.like(PREFIX+"%"))).all()
        assert len(rows)==1
        assert json.loads(rows[0].value)["status"]=="pending"


def test_organic_call_intent_allocates_only_on_dial_and_renews(client, monkeypatch):
    from app.config import get_settings
    monkeypatch.setattr(get_settings(), "ct_call_intent_enabled", True)
    first = client.post("/ct/session", headers=ORIGIN, json={"url": "https://mansband.ru/"}).json()
    assert first["mode"] == "organic"
    dial = client.post("/ct/session", headers=ORIGIN, json={
        "url": "https://mansband.ru/", "visit_id": first["visit_id"], "call_intent": True}).json()
    assert dial["mode"] == "pool" and dial["lease_seconds"] > 0
    again = client.post("/ct/ping", headers=ORIGIN, json={"visit_id": first["visit_id"]}).json()
    assert again["mode"] == "pool" and again["number"] == dial["number"]


def test_fallback_journal_counts_visits_and_recovery(client, monkeypatch):
    import json
    from app.config import get_settings
    from app.calltrack.models import PoolNumber
    from app.models import KvState
    from sqlalchemy import select
    monkeypatch.setattr(get_settings(), "ct_pool_numbers", "9310000000")
    client.post("/ct/session", headers=ORIGIN, json={"url": PAID_URL})
    blocked = client.post("/ct/session", headers=ORIGIN, json={"url": PAID_URL}).json()
    assert blocked["mode"] == "fallback"
    client.post("/ct/ping", headers=ORIGIN, json={"visit_id": blocked["visit_id"]})
    with _db() as db:
        rows = db.scalars(select(KvState).where(KvState.key.like("ct_fallback:%"))).all()
        assert len(rows) == 1 and json.loads(rows[0].value)["responses"] == 2
        db.scalar(select(PoolNumber).where(PoolNumber.kind == "pool")).held_until = None
        db.commit()
    recovered = client.post("/ct/ping", headers=ORIGIN, json={"visit_id": blocked["visit_id"]}).json()
    assert recovered["mode"] == "pool"
    with _db() as db:
        assert json.loads(db.scalar(select(KvState).where(KvState.key.like("ct_fallback:%"))).value)["recovered_at"]


def test_frozen_ya_alias_is_enriched_without_changing_snapshot():
    from app.calltrack.models import CallEvent
    from app.calltrack.matching import attribute_call
    with _db() as db:
        call = CallEvent(call_id="alias", called="9310000000", result={"attribution_snapshot": {
            "tracking": {"utm_source": "ya", "utm_campaign": "original"}, "kind": "pool",
            "visit_id": None, "tech_source": None}})
        attr = attribute_call(db, call)
        assert attr.tech_source == "Яндекс Директ"
        assert attr.tracking["utm_campaign"] == "original" and attr.visit is None
        assert call.result["attribution_snapshot"]["tech_source"] is None


def test_ysclid_is_not_an_ad_click_identifier():
    from app.calltrack.routes import tracking_from_url
    assert tracking_from_url("https://mansband.ru/?ysclid=organic_search")["yclid"] is None


def test_recent_closed_deal_receives_repeat_note_without_reopening(monkeypatch):
    import datetime as dt
    from app import amo_v4, tokens
    from app.calltrack.models import CallEvent
    from app.calltrack.reconcile import run_reconcile_once
    monkeypatch.setattr(tokens, "get_valid_access_token", lambda db: "test")
    monkeypatch.setattr(amo_v4, "open_leads_for_phone", lambda **kw: [])
    monkeypatch.setattr(amo_v4, "recent_closed_leads_for_call", lambda **kw: [{"id": 123, "status_id": 143}])
    monkeypatch.setattr(amo_v4, "lead_has_note_text", lambda **kw: False)
    notes = []
    monkeypatch.setattr(amo_v4, "add_lead_note", lambda **kw: notes.append(kw))
    monkeypatch.setattr(amo_v4, "patch_lead_fields", lambda **kw: pytest.fail("must not modify a closed deal"))
    with _db() as db:
        call = CallEvent(call_id="closed", called="9311111111", caller="9000000000",
                         started_at=dt.datetime.now(dt.timezone.utc)-dt.timedelta(minutes=6), status="new")
        db.add(call); db.commit()
        assert run_reconcile_once(db)["repeat"] == 1
        assert call.lead_id == 123 and call.status == "repeat" and len(notes) == 1


def test_ambiguous_deals_keep_frozen_snapshot(monkeypatch):
    import datetime as dt
    from app import amo_v4, tokens
    from app.calltrack.models import CallEvent
    from app.calltrack.reconcile import run_reconcile_once
    monkeypatch.setattr(tokens, "get_valid_access_token", lambda db: "test")
    monkeypatch.setattr(amo_v4, "open_leads_for_phone", lambda **kw: [{"id": 1}, {"id": 2}])
    with _db() as db:
        call = CallEvent(call_id="ambiguous", called="9311111111", caller="9000000000",
                         started_at=dt.datetime.now(dt.timezone.utc)-dt.timedelta(minutes=6),
                         result={"attribution_snapshot": {"tracking": {"utm_source": "ya"}}}, status="new")
        db.add(call); db.commit()
        run_reconcile_once(db)
        assert call.status == "error" and call.result["error"] == "multiple_open_leads"
        assert call.result["attribution_snapshot"]["tracking"]["utm_source"] == "ya"


def test_stale_source_alarm_rechecks_actual_crm_without_duplicate_note(monkeypatch):
    import datetime as dt
    from app import amo_v4, tokens
    from app.calltrack.models import CallEvent
    from app.calltrack.reconcile import run_reconcile_once
    monkeypatch.setattr(tokens, "get_valid_access_token", lambda db: "test")
    monkeypatch.setattr(amo_v4, "get_lead", lambda **kw: {"id": 123, "custom_fields_values": [
        {"field_id": 99, "values": [{"value": "Яндекс Карты"}]}]})
    monkeypatch.setattr(amo_v4, "field_id_by_key", lambda **kw: {})
    monkeypatch.setattr(amo_v4, "select_field", lambda **kw: {"field_id": 99, "enums": {}})
    monkeypatch.setattr(amo_v4, "add_lead_note", lambda **kw: pytest.fail("already noted"))
    with _db() as db:
        call = CallEvent(call_id="stale", called="9310000000", caller="9000000000", lead_id=123,
            started_at=dt.datetime.now(dt.timezone.utc)-dt.timedelta(minutes=6),
            status="unattributed", result={"note_sent": True})
        db.add(call); db.commit()
        run_reconcile_once(db)
        assert call.status == "matched" and call.result["tech_written"]


def test_unattributed_recheck_is_scheduled_and_transient_errors_still_retry(monkeypatch):
    import datetime as dt
    from app import amo_v4, tokens
    from app.calltrack.models import CallEvent
    from app.calltrack.reconcile import run_reconcile_once

    reads = []
    def get_lead(**kwargs):
        reads.append(kwargs["lead_id"])
        return {"id": kwargs["lead_id"], "custom_fields_values": []}

    monkeypatch.setattr(tokens, "get_valid_access_token", lambda db: "test")
    monkeypatch.setattr(amo_v4, "get_lead", get_lead)
    monkeypatch.setattr(amo_v4, "field_id_by_key", lambda **kw: {})
    monkeypatch.setattr(amo_v4, "select_field", lambda **kw: {"field_id": 99, "enums": {}})
    now = dt.datetime.now(dt.timezone.utc)
    with _db() as db:
        call = CallEvent(call_id="slow-source", called="9310000000", caller="9000000000", lead_id=123,
                         started_at=now-dt.timedelta(days=2), status="unattributed",
                         result={"note_sent": True, "attempts": 400})
        db.add(call)
        db.commit()
        run_reconcile_once(db)
        assert call.status == "unattributed"
        assert call.result["source_recheck_at"] >= (now + dt.timedelta(hours=6)).timestamp()
        run_reconcile_once(db)
        assert reads == [123]
        call.result = {**call.result, "source_recheck_at": now.timestamp()-1}
        db.commit()
        def unavailable(**kwargs):
            raise RuntimeError("temporary")
        monkeypatch.setattr(amo_v4, "select_field", unavailable)
        run_reconcile_once(db)
        assert call.status == "retry" and call.result["apply_failures"] == 1
        monkeypatch.setattr(amo_v4, "select_field", lambda **kw: {"field_id": 99, "enums": {}})
        monkeypatch.setattr(amo_v4, "get_lead", lambda **kw: {"id": 123, "custom_fields_values": [
            {"field_id": 99, "values": [{"value": "Яндекс Карты"}]}]})
        run_reconcile_once(db)
        assert call.status == "matched" and call.result["apply_failures"] == 0
        assert "source_recheck_at" not in call.result

def test_initial_note_timeout_recovers_marker_without_duplicate(monkeypatch):
    import datetime as dt
    from app import amo_v4
    from app.calltrack.models import CallEvent
    from app.calltrack.matching import apply_call
    monkeypatch.setattr(amo_v4, "field_id_by_key", lambda **kw: {})
    monkeypatch.setattr(amo_v4, "select_field", lambda **kw: {"field_id": 99, "enums": {}})
    lead = {"id": 123, "custom_fields_values": [{"field_id": 99, "values": [{"value": "source"}]}]}
    notes = []
    monkeypatch.setattr(amo_v4, "lead_has_note_text", lambda **kw: any(kw["needle"] in n for n in notes))
    def accepted(**kw):
        notes.append(kw["text"])
        raise TimeoutError()
    monkeypatch.setattr(amo_v4, "add_lead_note", accepted)
    with _db() as db:
        call = CallEvent(call_id="note-timeout", called="9310000000",
                         started_at=dt.datetime.now(dt.timezone.utc), status="new")
        db.add(call); db.commit()
        assert not apply_call(db, call, 123, lead, "test")["ok"]
        assert apply_call(db, call, 123, lead, "test")["ok"]
        assert len(notes) == 1


def test_note_marker_is_found_after_first_page(monkeypatch):
    import httpx
    from app import amo_v4
    pages = []
    def handler(request):
        pages.append(request.url.params["page"])
        if len(pages) == 1:
            return httpx.Response(200, json={"_embedded": {"notes": [{"params": {"text": "other"}}]},
                                            "_links": {"next": {"href": "ignored"}}})
        return httpx.Response(200, json={"_embedded": {"notes": [{"params": {"text": "[ct-call:123]"}}]}})
    original = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kw: original(transport=httpx.MockTransport(handler)))
    assert amo_v4.lead_has_note_text(lead_id=123, needle="[ct-call:123]", access_token="test")
    assert pages == ["1", "2"]


def test_contact_search_never_uses_partial_phone_match(monkeypatch):
    import httpx
    from app import amo_v4
    original = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kw: original(transport=httpx.MockTransport(
        lambda req: httpx.Response(200, json={"_embedded": {"contacts": [{"id": 1}]}}))))
    monkeypatch.setattr(amo_v4, "get_contact_phones", lambda **kw: ["+79310000001"])
    assert amo_v4.find_contact_by_phone(phone="+79310000002", access_token="test") is None


def test_mobile_click_waits_for_number_and_fails_open_to_base():
    import shutil
    import subprocess
    if not shutil.which("node"):
        pytest.skip("Node required for frontend runtime check")
    script = r'''
const vm = require('node:vm'), fs = require('node:fs'), assert = require('node:assert/strict');
const source = fs.readFileSync('app/calltrack/static/ct.js', 'utf8')
  .replace('__CT_IDENTITY__', 'false').replace('__CT_COUNTER__', '95530802').replace('__CT_LIVE__', 'true').replace('__CT_API__', 'https://example.test').replace('__CT_ORIGINAL__', '9310090251');
const settle = () => new Promise(setImmediate);
function setup(fetcher) {
  const events={}, calls=[];
  const link={href:'tel:+79310090251', getAttribute(){return this.href}, setAttribute(k,v){this.href=v}};
  const footer={href:'/',textContent:'+7 931 009-02-51',getAttribute(){return this.href},setAttribute(k,v){this.href=v}};
  const location={hostname:'mansband.ru',origin:'https://mansband.ru',search:'',href:'https://mansband.ru/'};
  const document={cookie:'',body:null,referrer:'',visibilityState:'visible',
    addEventListener(k,v){events[k]=v}, querySelectorAll(){return [link,footer]}};
  const window={addEventListener(k,v){events[k]=v}, removeEventListener(){}};
  vm.runInNewContext(source,{window,document,location,navigator:{webdriver:false},
    URL,URLSearchParams,AbortController,Date,Promise, setInterval(){},setTimeout(){return 1},clearTimeout(){},
    fetch(url,opts){ const body=JSON.parse(opts.body);calls.push(body);return fetcher(body,calls.length)} });
  function click(){ const e={defaultPrevented:false,target:{closest(){return link}},preventDefault(){this.defaultPrevented=true}};
    events.click(e);return e.defaultPrevented; }
  return {events,calls,link,footer,location,click};
}
const response = data => Promise.resolve({ok:true,json:()=>Promise.resolve(data)});
(async()=>{
  // An untagged visitor consumes no pool until the phone click.
  const a=setup(body=>response({visit_id:1,mode:body.call_intent?'pool':'organic',
    number:body.call_intent?'+79310000001':'+79310090251',display:'phone',lease_seconds:300}));
  a.events.scroll();await settle();assert.equal(a.calls[0].call_intent,false);
  assert.equal(a.footer.href,'tel:+79310090251');
  assert.equal(a.click(),true);await settle();assert.equal(a.calls[1].call_intent,true);
  assert.equal(a.location.href,'tel:+79310000001');
  assert.equal(a.footer.href,'tel:+79310000001');
  // A server failure must never prevent a real call.
  const b=setup(()=>Promise.reject(new Error('offline')));
  assert.equal(b.click(),true);await settle();assert.equal(b.location.href,'tel:+79310090251');
  // An expired tab must refresh instead of dialing a number now owned by another visit.
  const c=setup((body,n)=>response({visit_id:2,mode:'pool',number:n===1?'+79310000002':'+79310000003',
    display:'phone',lease_seconds:n===1?1:300}));
  c.events.scroll();await settle();assert.equal(c.click(),true);await settle();
  assert.equal(c.location.href,'tel:+79310000003');
  // A click while the initial request is in flight reuses the returned visit ID.
  let release;
  const d=setup((body,n)=>n===1?new Promise(r=>{release=r}):response({visit_id:7,mode:'pool',
    number:'+79310000004',display:'phone',lease_seconds:300}));
  d.events.scroll();assert.equal(d.click(),true);
  release({ok:true,json:()=>Promise.resolve({visit_id:7,mode:'organic',number:'+79310090251',display:'phone'})});
  await settle();assert.equal(d.calls.length,2);assert.equal(d.calls[1].visit_id,7);
  assert.equal(d.location.href,'tel:+79310000004');
  console.log('mobile click scenarios passed');
})().catch(e=>{console.error(e);process.exitCode=1});
'''
    result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr


def test_metrika_diagnostic_visit_never_creates_business_conversion(metrika_settings):
    import datetime as dt
    import json
    from sqlalchemy import select
    from app.calltrack.models import Visit, CallEvent
    from app.calltrack.metrika import enqueue_call, PREFIX
    from app.models import KvState
    with _db() as db:
        visit = Visit(utm_source="ya", utm_campaign="ct_ops_check_20261026", ym_uid="1792580245123456789",
                      landing_url="https://mansband.ru/", is_paid=True)
        db.add(visit); db.flush()
        call = CallEvent(call_id="diagnostic-goal", called="9310000000", visit_id=visit.id, number_kind="pool",
                         started_at=dt.datetime.now(dt.timezone.utc),
                         raw={"EventType": "dial-in", "CallFlow": "in"})
        db.add(call); db.flush()
        assert enqueue_call(db, call, pilot=True)
        state = json.loads(db.scalar(select(KvState).where(KvState.key.like(PREFIX+"%"))).value)
        assert state["status"] == "skipped" and state["reason"] == "diagnostic_visit"


def test_summary_separates_calls_coverage_and_errors_and_merges_aliases():
    import datetime as dt
    from app.calltrack.models import Visit, CallEvent
    from app.calltrack.reconcile import summary_text
    from app.models import KvState
    now = dt.datetime(2026, 10, 25, 12, tzinfo=dt.timezone.utc)
    with _db() as db:
        visits = [Visit(utm_source=source, yclid=yclid, created_at=now, last_seen_at=now)
                  for source, yclid in [("yandex", None), ("ya", None), (None, "123"), (None, None)]]
        visits.append(Visit(yclid="old_search", landing_url="https://mansband.ru/?ysclid=old_search",
                            created_at=now, last_seen_at=now))
        db.add_all(visits); db.flush()
        db.add_all([
            CallEvent(call_id="report-pool", called="9310000000", started_at=now,
                      status="matched", number_kind="pool", visit_id=visits[0].id, lead_id=101),
            CallEvent(call_id="report-channel", called="9311111111", started_at=now,
                      status="repeat", number_kind="channel", lead_id=102),
            CallEvent(call_id="report-shared", called="9310090251", started_at=now,
                      status="unattributed", number_kind="shared", lead_id=103),
            CallEvent(call_id="report-error", called="9312222222", started_at=now,
                      status="error", number_kind="unknown"),
            CallEvent(call_id="report-archived", called="", started_at=now, status="archived_test"),
            KvState(key="ct_pool_exhausted:2026-10-25", value="3"),
        ])
        db.commit()
        report = summary_text(db, now)
        assert "Звонки: 4 · повторные: 1" in report
        assert "Со сделкой: 3 из 4" in report
        assert "визит — 1 · канал — 1 · общий номер — 1 · не определена — 1" in report
        assert "ошибки CRM: 1" in report and "источник требует проверки" not in report
        assert "Яндекс Директ: 3" in report and "Без меток: 1" in report
        assert "Яндекс Поиск: 1" in report
        assert "Число визитов с резервом за этот день не записывалось" in report
        assert "{'" not in report and "yclid:" not in report
        visits[-1].landing_url = "https://[broken"
        db.commit()
        assert "Источник не определён: 1" in summary_text(db, now)


def test_active_lease_wins_over_expired_own_number(monkeypatch):
    import datetime as dt
    from app.config import get_settings
    from app.calltrack.models import Visit, PoolNumber, Assignment
    from app.calltrack.pool import allocate_pool
    monkeypatch.setattr(get_settings(), 'ct_allocation_v2_enabled', True)
    now = dt.datetime.now(dt.timezone.utc)
    with _db() as db:
        v = Visit(is_paid=True); db.add(v); db.flush()
        for i, expiry in [(1, now-dt.timedelta(minutes=1)), (2, now+dt.timedelta(minutes=2))]:
            n = PoolNumber(number=f'931000000{i}', kind='pool', held_by_visit_id=v.id, held_until=expiry)
            db.add(n); db.flush()
            db.add(Assignment(number_id=n.id, visit_id=v.id, started_at=now-dt.timedelta(minutes=10), last_seen_at=now, expires_at=expiry))
        db.commit()
        n = allocate_pool(db, v, now)
        assert n.number == '9310000002'
        assert db.query(Assignment).count() == 2


def test_concurrent_same_visit_gets_only_one_number(monkeypatch):
    import concurrent.futures, threading
    from app.config import get_settings
    from app.calltrack.models import Visit, PoolNumber, Assignment
    from app.calltrack.pool import allocate_pool, sync_numbers
    monkeypatch.setattr(get_settings(), 'ct_allocation_v2_enabled', True)
    with _db() as db:
        sync_numbers(db); v = Visit(is_paid=True); db.add(v); db.commit(); vid=v.id
    barrier=threading.Barrier(4)
    def allocate(_):
        with _db() as db:
            v=db.get(Visit,vid); barrier.wait(timeout=5)
            number=allocate_pool(db,v).number; db.commit(); return number
    with concurrent.futures.ThreadPoolExecutor(4) as ex:
        assert len(set(ex.map(allocate,range(4))))==1
    with _db() as db:
        assert db.query(Assignment).count()==1


def test_identity_update_never_renews_or_creates_lease(client, monkeypatch):
    from app.config import get_settings
    from app.calltrack.models import Visit, PoolNumber, Assignment
    monkeypatch.setattr(get_settings(),'ct_identity_enabled',True)
    first=client.post('/ct/session',headers=ORIGIN,json={'url':PAID_URL}).json()
    vid=first['visit_id']
    with _db() as db:
        a=db.query(Assignment).filter_by(visit_id=vid).one(); expiry=a.expires_at
        v=db.get(Visit,vid); last_seen=v.last_seen_at
    uid='179258024512345678901234'
    assert client.post('/ct/session',headers=ORIGIN,json={'visit_id':vid,'identity_only':True,'ym_uid':uid}).status_code==200
    with _db() as db:
        assert db.query(Assignment).filter_by(visit_id=vid).one().expires_at==expiry
        assert db.get(Visit,vid).last_seen_at==last_seen
        assert db.get(Visit,vid).ym_uid==uid
    assert client.post('/ct/session',headers=ORIGIN,json={'visit_id':vid+999,'identity_only':True,'ym_uid':uid}).status_code==404
    client.post('/ct/session',headers=ORIGIN,json={'visit_id':vid,'identity_only':True,'ym_uid':'123'})
    with _db() as db:
        assert db.get(Visit,vid).disputed
        assert db.get(Visit,vid).ym_uid==uid
        assert db.query(Visit).count()==1


def test_waiting_identity_then_single_delivery(metrika_settings,monkeypatch):
    import json,datetime as dt,httpx
    from app.calltrack.metrika import enqueue_call,_deliver,_now,PREFIX
    from app.models import KvState
    monkeypatch.setattr(metrika_settings,'ct_metrika_wait_enabled',True)
    posts=[]
    def respond(r):
        posts.append(r);return httpx.Response(200,json={'uploading':{'id':998}})
    with _db() as db,httpx.Client(transport=httpx.MockTransport(respond)) as client:
        call,v=_metrika_call(db);v.ym_uid=None;v.yclid=None
        snap=dict(call.result['attribution_snapshot']);snap['ym_uid']=None;snap['tracking']={}
        call.result={'attribution_snapshot':snap};db.flush()
        enqueue_call(db,call);db.commit()
        row=db.query(KvState).filter(KvState.key.like(PREFIX+'%')).one();state=json.loads(row.value)
        assert state['status']=='waiting_identifier'
        _deliver(db,row,state,client,_now());assert not posts
        v.ym_uid='1792580245123456789';db.commit();state['next_try']=0
        _deliver(db,row,state,client,_now());assert state['status']=='pending';assert not posts
        _deliver(db,row,state,client,_now());assert state['status']=='uploaded';assert len(posts)==1


def test_unknown_state_cannot_send_and_wait_expires(metrika_settings,monkeypatch):
    import json,datetime as dt,httpx
    from app.calltrack.metrika import enqueue_call,_deliver,_now,PREFIX
    from app.models import KvState
    with _db() as db,httpx.Client(transport=httpx.MockTransport(lambda r:pytest.fail('unexpected HTTP'))) as client:
        call,v=_metrika_call(db);enqueue_call(db,call);db.commit()
        row=db.query(KvState).filter(KvState.key.like(PREFIX+'%')).one();state=json.loads(row.value)
        state['status']='future_state';_deliver(db,row,state,client,_now())
        assert state['status']=='future_state'
        state.update(status='waiting_identifier',wait_until=0)
        _deliver(db,row,state,client,_now());assert state['status']=='skipped'


def test_ready_upload_not_starved_by_waiters(metrika_settings,monkeypatch):
    import httpx,json,time
    from app.calltrack import metrika,telegram
    from app.models import KvState
    monkeypatch.setattr(telegram,'send',lambda message:True)
    posts=[];real=httpx.Client
    def handler(r):
        posts.append(r);return httpx.Response(200,json={'uploading':{'id':123}})
    monkeypatch.setattr(metrika.httpx,'Client',lambda **kw:real(transport=httpx.MockTransport(handler),**kw))
    with _db() as db:
        call,v=_metrika_call(db);metrika.enqueue_call(db,call)
        for i in range(100):
            db.add(KvState(key=f'ct_metrika:95530802:coll_r:{1000+i}',value=json.dumps({
                'status':'waiting_identifier','call':call.id,'counter':95530802,'target':'coll_r',
                'time':int(time.time())-60,'next_try':time.time()+300,'wait_until':time.time()+3600})))
        db.commit()
    counts=metrika.run_once()
    assert counts['uploaded']==1 and len(posts)==1 and counts['waiting_identifier']==100


def test_nested_ids_and_durable_retry_survive_worker_restart(monkeypatch):
    import json
    from app import main
    from app.models import KvState
    assert main._lead_ids_from_form({'leads[add][0][id]':'123','leads[add][0][custom_fields][0][id]':'456',
                                    'leads[add][1][id]':'123','leads[add][2][id]':'-1'})==[123]
    main._enqueue_amo_lead_jobs([123]);main._enqueue_amo_lead_jobs([123])
    monkeypatch.setattr(main,'_amo_lead_added_task',lambda ids,attempt:ids)
    main._run_amo_lead_jobs()
    with _db() as db:
        row=db.get(KvState,'ct_lead_job:123');state=json.loads(row.value)
        assert state['status']=='retry' and state['attempts']==1
        state['next_try']=0;row.value=json.dumps(state);db.commit()
    monkeypatch.setattr(main,'_amo_lead_added_task',lambda ids,attempt:[])
    main._run_amo_lead_jobs()
    with _db() as db:assert json.loads(db.get(KvState,'ct_lead_job:123').value)['status']=='done'


def test_empty_crm_lead_response_is_not_json_error(monkeypatch):
    import httpx
    from app import amo_v4
    real=httpx.Client
    monkeypatch.setattr(httpx,'Client',lambda **kw:real(transport=httpx.MockTransport(lambda r:httpx.Response(204))))
    assert amo_v4.get_lead(lead_id=123,access_token='test')=={}


def test_late_clientid_runtime_stays_with_requested_visit():
    import subprocess
    script=r'''
const vm=require('node:vm'),fs=require('node:fs'),assert=require('node:assert/strict');
const source=fs.readFileSync('app/calltrack/static/ct.js','utf8').replace('__CT_LIVE__','true')
.replace('__CT_IDENTITY__','true').replace('__CT_COUNTER__','95530802')
.replace('__CT_API__','https://example.test').replace('__CT_ORIGINAL__','9310090251');
const events={},posts=[],callbacks=[];let vid=1;
const window={addEventListener(k,v){events[k]=v},removeEventListener(){},ym(id,op,cb){callbacks.push(cb)}};
const document={cookie:'',body:null,referrer:'',visibilityState:'visible',addEventListener(k,v){events[k]=v}};
const location={hostname:'mansband.ru',search:'',href:'https://mansband.ru/'};
vm.runInNewContext(source,{window,document,location,navigator:{webdriver:false},URLSearchParams,URL,AbortController,Date,Promise,
setTimeout(){return 1},clearTimeout(){},setInterval(){},fetch(url,opts){let b=JSON.parse(opts.body);posts.push(b);
return Promise.resolve({ok:true,json:()=>Promise.resolve(b.identity_only?{mode:'identity'}:{visit_id:vid,mode:'organic'})})}});
const settle=()=>new Promise(setImmediate);
(async()=>{
 events.scroll();await settle();assert.equal(callbacks.length,1);
 callbacks.shift()('179258024512345678901234');await settle();
 assert.equal(posts.at(-1).ym_uid,'179258024512345678901234');assert.equal(posts.at(-1).visit_id,1);
 events.visibilitychange();await settle();assert.equal(callbacks.length,1);
 vid=2;events.visibilitychange();await settle();
 let before=posts.length;callbacks.shift()('123');await settle();assert.equal(posts.length,before);
 events.visibilitychange();await settle();callbacks.shift()('456');await settle();assert.equal(posts.at(-1).visit_id,2);
})().catch(e=>{console.error(e);process.exitCode=1});
'''
    result=subprocess.run(['node','-e',script],capture_output=True,text=True,timeout=10)
    assert result.returncode==0,result.stderr


def test_crm_retry_after_is_persisted(monkeypatch):
    import httpx,json,time
    from app import main,amo_v4
    from app.models import KvState
    monkeypatch.setattr(main,'get_valid_access_token',lambda db:'test')
    def limited(**kw):
        response=httpx.Response(429,headers={'Retry-After':'7200'},request=httpx.Request('GET','https://crm.invalid'))
        response.raise_for_status()
    monkeypatch.setattr(amo_v4,'get_lead',limited)
    main._enqueue_amo_lead_jobs([123]);main._run_amo_lead_jobs()
    with _db() as db:
        state=json.loads(db.get(KvState,'ct_lead_job:123').value)
        assert state['status']=='retry' and state['next_try']>=time.time()+7190


def test_identity_conflict_prevents_waiting_goal(metrika_settings,monkeypatch):
    import json,httpx
    from app.calltrack.metrika import enqueue_call,_deliver,_now,PREFIX
    from app.models import KvState
    with _db() as db,httpx.Client(transport=httpx.MockTransport(lambda r:pytest.fail('no upload on conflict'))) as client:
        call,v=_metrika_call(db);enqueue_call(db,call);db.commit()
        row=db.query(KvState).filter(KvState.key.like(PREFIX+'%')).one();state=json.loads(row.value)
        state['status']='waiting_identifier';v.disputed=True;db.commit()
        _deliver(db,row,state,client,_now());assert state['status']=='skipped'


def test_quality_monitor_does_not_recover_on_transport_failure():
    import importlib.util
    spec=importlib.util.spec_from_file_location('ct_watch_test','scripts/uptime_watch.py')
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
    messages=[];send=lambda message:messages.append(message) or True
    state=m.step_quality({}, {'status':'warning','reasons':{'missing_identifier_recent':1}},send,100)
    assert state['notified']
    state=m.step_quality(state,None,send,200);assert len(messages)==1
    state=m.step_quality(state,{'status':'warning','reasons':{'missing_identifier_recent':2}},send,201)
    assert len(messages)==2
    state=m.step_quality(state,{'status':'ok','reasons':{}},send,202)
    assert not state.get('notified') and 'не считаются восстановленными' in messages[-1]


def test_health_exposes_quality_without_changing_transport(client,monkeypatch):
    import datetime as dt,json
    from app.config import get_settings
    from app.models import KvState
    monkeypatch.setattr(get_settings(),'ct_reconcile_enabled',True)
    with _db() as db:
        db.add(KvState(key='ct_reconcile_state',value=json.dumps({'heartbeat':dt.datetime.now(dt.timezone.utc).isoformat()})))
        db.add(KvState(key='ct_metrika_state',value=json.dumps({'missing_recent':1})));db.commit()
    r=client.get('/ct/health')
    assert r.status_code==200 and r.json()['status']=='ok'
    assert r.json()['quality']['status']=='warning'


def test_chat_tracking_failure_keeps_durable_job_retryable(monkeypatch):
    import json,time
    from types import SimpleNamespace
    from app import main,amo_v4
    from app.calltrack import matching
    from app.models import KvState
    monkeypatch.setattr(main,'get_valid_access_token',lambda db:'test')
    monkeypatch.setattr(amo_v4,'get_lead',lambda **kw:{'id':123,'created_at':int(time.time())})
    monkeypatch.setattr(amo_v4,'lead_phones',lambda **kw:[])
    monkeypatch.setattr(amo_v4,'lead_contact_names',lambda **kw:[])
    monkeypatch.setattr(matching,'decide',lambda *args,**kw:{'kind':'chat','conversation':SimpleNamespace(tracking={'utm_source':'yandex'})})
    monkeypatch.setattr(main,'apply_tracking_to_lead',lambda *args,**kw:{'ok':False})
    main._enqueue_amo_lead_jobs([123]);main._run_amo_lead_jobs()
    with _db() as db:assert json.loads(db.get(KvState,'ct_lead_job:123').value)['status']=='retry'



def test_operator_journal_recovers_one_call_and_late_native_hook(metrika_settings):
    import datetime as dt
    import json
    from app.calltrack.models import Assignment, CallEvent, PoolNumber, Visit
    from app.calltrack.telphin import ingest
    from app.models import KvState

    now = dt.datetime.now(dt.timezone.utc)
    uuid = "ab" * 16
    with _db() as db:
        visit = Visit(ym_uid="123456789", landing_url="https://mansband.ru/contact")
        number = PoolNumber(kind="pool", number="9310000101")
        db.add_all([visit, number])
        db.flush()
        db.add(Assignment(visit_id=visit.id, number_id=number.id, started_at=now-dt.timedelta(minutes=1),
                          last_seen_at=now, expires_at=now+dt.timedelta(minutes=4)))
        db.flush()
        raw = {"call_id": uuid, "called": number.number, "caller": "9310000202", "started_at": now.isoformat()}
        row = ingest(db, raw, from_history=True)
        db.commit()
        assert row.status == "cdr_review" and row.visit_id == visit.id and row.result["from_history"]
        again = ingest(db, {**raw, "call_id": uuid.upper()}, from_history=True)
        assert again.id == row.id
        native = {"EventType": "dial-in", "CallFlow": "in", "CallID": uuid.upper(),
                  "CalledDID": number.number, "CallerIDNum": raw["caller"], "EventTime": int(now.timestamp()*1000000)}
        assert ingest(db, native).id == row.id
        db.commit()
        assert db.query(CallEvent).count() == 1
        states = db.query(KvState).filter(KvState.key.like("ct_metrika:%")).all()
        assert len(states) == 1 and json.loads(states[0].value)["status"] == "pending"
        assert row.raw["EventType"] == "dial-in"


def test_operator_notes_resolve_by_leg_and_leave_conflicts_unmatched():
    from app.calltrack.cdr import match_notes
    first, second, leg = "ab"*16, "cd"*16, "ef"*16
    records = {first: {"cdr": [{"record_uuid": "123456-"+leg}]}, second: {"cdr": []}}
    note = {"time": 1}
    matches, extra = match_notes(records, {"999999-"+leg: note})
    assert matches[first] == [note] and not extra
    records[second]["cdr"] = [{"record_uuid": leg}]
    matches, extra = match_notes(records, {"999999-"+leg: note})
    assert not matches and extra == [note]


def test_cdr_nearby_goal_is_reviewed_not_reposted(metrika_settings):
    import json
    from app.calltrack.metrika import enqueue_call
    from app.calltrack.models import CallEvent
    from app.models import KvState
    with _db() as db:
        call, visit = _metrika_call(db)
        assert enqueue_call(db, call)
        recovered = CallEvent(call_id="12"*16, called=call.called, started_at=call.started_at,
                              raw={}, visit_id=visit.id, number_kind="pool",
                              result={**call.result, "from_history": True})
        db.add(recovered)
        db.flush()
        assert enqueue_call(db, recovered)
        state = db.query(KvState).filter(KvState.key.endswith(":"+str(recovered.id))).one()
        assert json.loads(state.value)["reason"] == "review_nearby_conversion"



def test_expired_number_and_stalled_clientid_runtime():
    import subprocess
    script = r"""
const vm=require('node:vm'), fs=require('node:fs'), assert=require('node:assert/strict');
let now=0,fail=false,visit=1,heartbeat;
const timers=new Map(), events={}, callbacks=[];let seq=0;
function later(fn,ms){timers.set(++seq,{at:now+ms,fn});return seq;}
function advance(t){now=t;for(const [k,v] of [...timers])if(v.at<=now){timers.delete(k);v.fn();}}
const source=fs.readFileSync('app/calltrack/static/ct.js','utf8').replace('__CT_LIVE__','true')
.replace('__CT_IDENTITY__','true').replace('__CT_COUNTER__','1').replace('__CT_API__','https://example.test')
.replace('__CT_ORIGINAL__','9310000101');
const anchor={href:'tel:+79310000101',getAttribute(){return this.href},setAttribute(_,v){this.href=v}};
const store=new Map();const posted=[];
const window={addEventListener(k,h){events[k]=h},removeEventListener(){},ym(id,op,cb){callbacks.push(cb)},
sessionStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)}};
const location={origin:'https://mansband.ru',hostname:'mansband.ru',href:'https://mansband.ru/contact',search:''};
store.set('mansband_ct_landing',JSON.stringify({url:'https://mansband.ru/?utm_source=yandex',referrer:'',at:0}));
const document={body:null,cookie:'',referrer:'https://mansband.ru/',visibilityState:'visible',
addEventListener(k,h){events[k]=h},querySelectorAll(){return [anchor]}};
vm.runInNewContext(source,{window,document,location,navigator:{webdriver:false},URLSearchParams,URL,
AbortController,Date:{now:()=>now},Promise,clearTimeout:id=>timers.delete(id),setTimeout:later,
setInterval:fn=>{heartbeat=fn},fetch:async(_,opts)=>{const body=JSON.parse(opts.body);posted.push(body);
if(fail)throw Error('offline');return {ok:true,json:async()=>({visit_id:visit,mode:'pool',number:'+79310000202',display:'pool',lease_seconds:300})}}});
const settle=()=>new Promise(setImmediate);
(async()=>{
events.scroll();await settle();assert.equal(posted[0].url,'https://mansband.ru/?utm_source=yandex');
assert.equal(window.ctVisit.utm.utm_source,'yandex');assert.equal(callbacks.length,1);
visit=2;events.visibilitychange();await settle();assert.equal(callbacks.length,2);
callbacks[0]('12345');await settle();assert.ok(!posted.some(x=>x.ym_uid==='12345'));
advance(5000);advance(9000);assert.ok(callbacks.length>=3);
fail=true;advance(310000);heartbeat();await settle();
assert.equal(anchor.href,'tel:+79310000101');
})().catch(e=>{console.error(e);process.exitCode=1});
"""
    subprocess.run(["node", "-e", script], check=True, timeout=12)




def test_journal_keeps_snapshot_after_refresh_and_rerun(metrika_settings, monkeypatch):
    import datetime as dt
    import json
    from types import SimpleNamespace
    from app import amo_v4
    from app.calltrack import cdr
    from app.calltrack.matching import match_call_for_lead
    from app.calltrack.models import Assignment, CallEvent, PoolNumber, Visit
    from app.calltrack.reconcile import summary_text
    from app.models import KvState

    now = dt.datetime.now(cdr.MSK)
    day = now.date()
    uuid = "cd" * 16
    crm = SimpleNamespace(headers={"Authorization": "Bearer test"})
    monkeypatch.setattr(amo_v4, "select_field", lambda **kwargs: None)
    monkeypatch.setattr(cdr, "native_notes", lambda *args: {})
    monkeypatch.setattr(cdr, "goal_reports", lambda *args: {})
    with _db() as db:
        visit = Visit(utm_source="sms_numb", ym_uid="12345", landing_url="https://mansband.ru/",
                      created_at=now, last_seen_at=now)
        number = PoolNumber(kind="pool", number="9310000101")
        db.add_all([visit, number])
        db.flush()
        db.add(Assignment(visit_id=visit.id, number_id=number.id,
                          started_at=now-dt.timedelta(minutes=1), last_seen_at=now,
                          expires_at=now+dt.timedelta(minutes=3)))
        db.commit()
        rows = {uuid: {"init_time_gmt": now.astimezone(dt.timezone.utc).replace(tzinfo=None).isoformat(),
                       "result": "answered", "did_number": number.number, "from_username": "9310000202"}}
        for _ in range(2):
            cdr.run_period(db, rows, crm, day, day, True)
            call = db.query(CallEvent).one()
            assert call.visit_id == visit.id and call.result["from_history"]
            assert call.result["attribution_snapshot"]["tracking"]["utm_source"] == "sms_numb"
            assert call.status == "cdr_review"
            assert match_call_for_lead(db, [call.caller], now) is None
            report = json.loads(db.get(KvState, "ct_cdr_day:"+str(day)).value)
            assert report["counts"]["with_visit"] == 1
            assert report["call_sources"] == {"SMS Calltouch": 1}
            assert db.query(KvState).filter(KvState.key.like("ct_metrika:%")).count() == 1
        assert "SMS Calltouch · визиты: 1" in summary_text(db, now)


def test_journal_honors_crm_retry_after(monkeypatch):
    from app.calltrack import cdr
    import httpx
    delays = []
    replies = [httpx.Response(429, headers={"Retry-After": "5"}), httpx.Response(200, json={"ok": True})]
    with httpx.Client(base_url="https://example.test",
                      transport=httpx.MockTransport(lambda request: replies.pop(0))) as crm:
        monkeypatch.setattr(cdr.time, "sleep", delays.append)
        assert cdr.json_get(crm, "/notes") == {"ok": True}
    assert 5 in delays and not replies


def test_sms_utm_is_confirmed_only_when_written_or_matching_existing_value():
    from app.calltrack.matching import plan_lead_patch
    tracking={"utm_source": "sms_numb"}
    select={"field_id": 42, "enums": {"Другое": 2}}
    for value, confirmed in ((None, True), ("sms_numb", True), ("yandex", False)):
        card={"custom_fields_values": [{"field_id": 10, "values": [{"value": value}]}]}
        changes, meta = plan_lead_patch(tracking=tracking, tech_source=None, lead=card,
                                        id_by_key={"utm_source": 10}, select_info=select)
        assert meta["sms_utm"] is confirmed and not meta["tech_written"]
        assert all(change["field_id"] == 10 for change in changes)


def test_two_calltouch_sms_links_keep_distinct_content_through_call_and_crm(client):
    import datetime as dt
    from urllib.parse import urlencode
    from app.calltrack.matching import plan_lead_patch
    from app.calltrack.telphin import ingest

    fields = {"utm_source": 1, "utm_medium": 2, "utm_campaign": 3, "utm_content": 4}
    visits = set()
    for index, link in enumerate(("pjiaIy37ZX", "DnsqFuc4ZX"), start=1):
        tags = {"utm_source": "sms_numb", "utm_medium": "sms_online", "utm_campaign": "sms", "utm_content": link}
        response = client.post("/ct/session", headers=ORIGIN, json={"url": "https://mansband.ru/?" + urlencode(tags)})
        assert response.status_code == 200
        lease = response.json()
        assert lease["mode"] == "pool"
        visits.add(lease["visit_id"])
        with _db() as db:
            event = ingest(db, {"EventType": "dial-in", "CallFlow": "in", "CallID": f"{index:032x}",
                                "CalledDID": lease["number"], "CallerIDNum": "9310000202",
                                "EventTime": int(dt.datetime.now(dt.timezone.utc).timestamp() * 1_000_000)})
            snapshot = event.result["attribution_snapshot"]
            assert event.visit_id == lease["visit_id"]
            assert all(snapshot["tracking"].get(key) == value for key, value in tags.items())
            patch, result = plan_lead_patch(tracking=snapshot["tracking"], tech_source=snapshot["tech_source"],
                                            lead={}, id_by_key=fields, select_info={"field_id": 5, "enums": {}})
            assert {field["field_id"]: field["values"][0]["value"] for field in patch} == {
                fields[key]: value for key, value in tags.items()
            }
            assert result["sms_utm"] and not result["tech_written"]
    assert len(visits) == 2
