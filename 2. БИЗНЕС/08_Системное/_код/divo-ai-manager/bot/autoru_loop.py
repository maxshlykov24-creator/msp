"""Опрос чатов Авто.ру. Те же правила, что у Авито: новые берём, к старым молчим.

Отвечаем только в чатах по нашим объявлениям. Диалоги, где DIVO сам пишет
как покупатель на чужую карточку, не трогаем.
"""
from __future__ import annotations

import json
import re
import logging
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

from bot import avito_match, human, store
from bot.autoru import Autoru, AutoruError, is_offer_room, listing_from_room, source_id
from bot.config import settings

log = logging.getLogger("autoru")

PRIOR_GAP_SEC = 2 * 3600
PREFIX = "ar:"


def _state_path() -> Path:
    settings.state_dir.mkdir(parents=True, exist_ok=True)
    return settings.state_dir / "_autoru.json"


def load_state() -> dict:
    path = _state_path()
    empty = {
        "cursor": {},
        "allow": [],
        "legacy": [],
        "foreign": [],
        "arm_next": False,
        "seen": [],
    }
    if not path.exists():
        return empty
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError) as exc:
        try:
            data = json.loads(path.with_suffix(path.suffix + ".bak").read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            raise RuntimeError("Corrupt provider cursor: " + path.name) from exc
        log.error("Восстановлен курсор из резервной копии: %s", path.name)
    if not isinstance(data, dict):
        return empty
    for key, default in empty.items():
        data.setdefault(key, default)
    return data


def save_state(data: dict) -> None:
    store.atomic_json(_state_path(), data)


def store_id(chat_id: str) -> str:
    return PREFIX + str(chat_id)


def raw_id(chat_key: str) -> str:
    text = str(chat_key)
    return text[len(PREFIX) :] if text.startswith(PREFIX) else text


def allowed(chat_id: str, state: dict | None = None) -> bool:
    state = state or load_state()
    if chat_id in settings.autoru_allowlist:
        return True
    return chat_id in set(state.get("allow") or [])


def is_legacy(chat_id: str, state: dict | None = None) -> bool:
    state = state or load_state()
    return chat_id in set(state.get("legacy") or [])


def _put(state: dict, key: str, chat_id: str) -> None:
    rows = [x for x in (state.get(key) or []) if x != chat_id]
    rows.append(chat_id)
    state[key] = rows[-500:]


def remember_allow(state: dict, chat_id: str) -> None:
    _put(state, "allow", chat_id)
    state["legacy"] = [x for x in (state.get("legacy") or []) if x != chat_id]


def remember_legacy(state: dict, chat_id: str) -> None:
    if chat_id in set(state.get("allow") or []) or chat_id in settings.autoru_allowlist:
        return
    _put(state, "legacy", chat_id)


def created_of(msg: dict) -> int:
    raw = msg.get("created")
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return int(raw)
    text = str(raw or "").strip()
    if not text:
        return 0
    if text.isdigit():
        return int(text)
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    except ValueError:
        return 0


def is_out(msg: dict, me: str = "") -> bool:
    if msg.get("is_me") is True or msg.get("me") is True:
        return True
    author = msg.get("author") or ""
    return bool(me) and author == me


def _usable(msg: dict) -> bool:
    payload = msg.get("payload") or {}
    ctype = str(payload.get("content_type") or "").upper()
    props = msg.get("properties") or {}
    kind = str(props.get("type") or "").upper()
    if kind.startswith("ADV") or kind in {"NOTIFICATION", "TECH"}:
        return False
    return True


def had_prior_correspondence(msgs: list[dict], newest_in: int, me: str = "") -> bool:
    """Уже был диалог: исходящее салона или входящее сильно раньше текущего."""
    for msg in msgs or []:
        if not _usable(msg):
            continue
        at = created_of(msg)
        if is_out(msg, me):
            return True
        if (not is_out(msg, me)) and newest_in and at and (newest_in - at) > PRIOR_GAP_SEC:
            return True
    return False


def message_text(msg: dict, me: str = "") -> str:
    if is_out(msg, me):
        return ""
    if not _usable(msg):
        return ""
    payload = msg.get("payload") or {}
    ctype = str(payload.get("content_type") or "").upper()
    if "IMAGE" in ctype or "PHOTO" in ctype:
        return "Клиент прислал фото"
    if "VOICE" in ctype or "AUDIO" in ctype:
        return "Клиент прислал голосовое"
    if "VIDEO" in ctype:
        return "Клиент прислал видео"
    if ctype and ctype not in {"TEXT_PLAIN", "TEXT", "TEXT_HTML"}:
        return ""
    import html
    return html.unescape(re.sub(r"<[^>]+>", " ", str(payload.get("value") or ""))).strip()


def we_sell(room: dict, own: dict[str, dict], state: dict) -> bool:
    oid = source_id(room)
    if not oid or not is_offer_room(room):
        return False
    if oid in own:
        return True
    num = oid.split("-", 1)[0]
    if num and any(key.split("-", 1)[0] == num for key in own):
        return True
    return False


class AutoruChannel:
    def __init__(self, api: Autoru, tg) -> None:
        self.api = api
        self.tg = tg

    async def send(self, chat_id: int | str, text: str) -> None:
        sent = human.for_chat(text)
        data = await self.api.send_text(raw_id(str(chat_id)), sent)
        from bot import crm

        msg = data.get("message") if isinstance(data, dict) else {}
        if not isinstance(msg, dict):
            msg = data if isinstance(data, dict) else {}
        crm.remember_out(
            chat_id,
            {"id": msg.get("id"), "created": created_of(msg) or int(time.time())},
        )
        crm.mirror_autoru_line(
            chat_id, "bot", sent, msg_id=str(msg.get("id") or "")
        )
        crm.schedule_notes(str(chat_id))

    async def typing(self, chat_id: int | str) -> None:
        return

    async def notify_admin(self, text: str) -> None:
        await self.tg.notify_admin(text)

    async def notify_owner(self, text: str) -> None:
        await self.tg.notify_owner(text)


def _known_seller_room(room: dict, state: dict) -> bool:
    """Доверяем сохранённой паре чат + объявление ранее принятого диалога."""
    cid = str(room.get("id") or "")
    oid = source_id(room)
    if not cid or not oid or not allowed(cid, state):
        return False
    saved = store.load_doc(store_id(cid)).get("autoru") or {}
    saved_oid = saved.get("source_item_id") or saved.get("item_id")
    return saved.get("chat_id") == cid and saved_oid == oid


async def prime_cursor(api: Autoru) -> None:
    """Запомнить хвост, ничего не отвечая."""
    state = load_state()
    if state.get("cursor"):
        return
    rooms = await api.rooms()
    state["cursor"] = {
        str(room["id"]): created_of(room.get("last_message") or {})
        for room in rooms if room.get("id")
    }
    save_state(state)
    log.info("авто.ру: начальный курсор на %d чатах", len(state["cursor"]))


async def remember_listing(chat_key: str, room: dict, catalog: dict[str, dict]) -> None:
    doc = store.load_doc(chat_key)
    last = room.get("last_message") or {}
    customer_id = str(last.get("author") or "") if not is_out(last, str(room.get("me") or "")) else ""
    listing = listing_from_room(room, catalog)
    previous = doc.get("autoru") or {}
    if (not listing.get("checked_at") and source_id(room)
            and (previous.get("source_item_id") or previous.get("item_id")) == source_id(room)):
        for key in ("vin", "url", "title"):
            if not listing.get(key) and previous.get(key):
                listing[key] = previous[key]
    title = listing.get("title") or ""
    price = listing.get("price") or ""
    url = listing.get("url") or ""
    doc["autoru"] = {
        **previous,
        **listing,
        "checked_at": listing.get("checked_at", 0),
        "availability": listing.get("availability", ""),
        "offer_status": listing.get("offer_status", ""),
        "chat_id": raw_id(chat_key),
        "me": str(room.get("me") or ""),
        "customer_id": customer_id or previous.get("customer_id", ""),
        "customer_names": customer_names(room),
        "title": title,
        "price": price,
        "url": url,
        "item_id": listing.get("item_id") or "",
        "source_item_id": source_id(room),
        "focus": avito_match.focus_block(
            title,
            price,
            url,
            "",
            channel="Авто.ру",
        ),
    }
    store.save_doc(chat_key, doc)


def customer_names(room: dict) -> list[str]:
    me = str(room.get("me") or "")
    if not me:
        return []
    peers = [u for u in (room.get("users") or []) if u.get("id") and str(u["id"]) != me]
    if len(peers) != 1:
        return []
    profile = peers[0].get("profile") or {}
    return sorted({str(profile[k]).strip() for k in ("alias", "full_name")
                   if isinstance(profile.get(k), str) and profile[k].strip()})


async def recover_customer_identity(api: Autoru, room: dict) -> None:
    """Recover CRM identity for an old queued note without reopening the chat."""
    key = store_id(str(room.get("id") or ""))
    doc = store.load_doc(key)
    src = doc.get("autoru") or {}
    crm = doc.get("crm") or {}
    names = customer_names(room)
    if src and room.get("me") and src.get("me") != str(room["me"]):
        src["me"] = str(room["me"])
        doc["autoru"] = src
        store.save_doc(key, doc)
    if src and names and names != src.get("customer_names"):
        src["customer_names"] = names
        doc["autoru"] = src
        store.save_doc(key, doc)
    if src.get("customer_id") or not (crm.get("note_pending") or crm.get("handoff_pending")):
        return
    if time.time() < src.get("identity_retry_at", 0):
        return
    src["identity_retry_at"] = time.time() + 300
    doc["autoru"] = src
    store.save_doc(key, doc)
    try:
        messages = await api.messages(raw_id(key), count=50)
    except AutoruError:
        return
    me = str(room.get("me") or "")
    authors = {str(m.get("author")) for m in messages
               if m.get("author") and not is_out(m, me) and message_text(m, me)}
    if len(authors) == 1:
        doc = store.load_doc(key)
        doc.setdefault("autoru", {})["customer_id"] = next(iter(authors))
        store.save_doc(key, doc)


async def poll_once(api: Autoru, channel: AutoruChannel, schedule, pending: dict) -> None:
    state = load_state()
    cursor: dict = dict(state.get("cursor") or {})
    health = state.get("health") or {}
    catalog_stage = "список объявлений API"
    waiting = time.time() < health.get("retry_at", 0)
    if waiting and health.get("stage") != catalog_stage:
        return
    rooms = None
    own = None
    stage = "список чатов кабинета" if api._use_cabinet() else "список чатов API"
    try:
        rooms = await api.rooms()
        if not waiting:
            stage = catalog_stage
            own = await api.own_offers()
    except (AutoruError, httpx.RequestError) as exc:
        log.warning("авто.ру чаты: %s, %s", stage, type(exc).__name__)
        now = time.time()
        if health.pop("recovered_since", None) is not None:
            health["failed_since"] = now
        health.update(retry_at=now + 60, failed_since=health.get("failed_since") or now)
        health["consecutive_failures"] = health.get("consecutive_failures", 0) + 1
        detail = str(exc).upper()
        if "NO_AUTH" in detail or "401" in detail or "403" in detail:
            reason = "отказ авторизации или доступа"
        elif isinstance(exc, httpx.RequestError) or "REQUEST_TIMEOUT" in detail:
            reason = "сетевая ошибка или тайм-аут"
        elif "429" in detail:
            reason = "ограничение частоты запросов"
        else:
            reason = "ошибка ответа сервиса"
        health.update(stage=stage, reason=reason)
        state["health"] = health
        save_state(state)
        last_notice = max(state.get("health_notified_at", 0), health.get("notified_at", 0))
        if health["consecutive_failures"] >= 3 and now - last_notice >= 3600:
            await channel.notify_owner(
                "Авто.ру: повторяются ошибки чтения. Этап: %s. Причина: %s. "
                "Новые сообщения могут обрабатываться с задержкой. Повторяем автоматически."
                % (stage, reason)
            )
            health["notified_at"] = now
            state["health_notified_at"] = now
            health["incident_notified"] = True
        state["health"] = health
        save_state(state)
        if rooms is None:
            return
    if health and own is not None:
        now = time.time()
        health["retry_at"] = 0
        health["consecutive_failures"] = 0
        health.setdefault("recovered_since", now)
        # Keep the throttle outside the incident, including older state files.
        state["health_notified_at"] = max(state.get("health_notified_at", 0), health.get("notified_at", 0))
        if now - health["recovered_since"] >= 60:
            if health.get("incident_notified") or health.get("notified_at"):
                await channel.notify_owner(
                    "Авто.ру: чтение объявлений и списка чатов восстановлено. "
                    "Успешные опросы идут не менее минуты. "
                    "Это подтверждает доступ, но не проверку доставки каждого ответа."
                )
            state.pop("health", None)
        else:
            state["health"] = health
        save_state(state)
    catalog = own or {}
    changed = False
    boundary = state.setdefault("cursor_ids", {})
    for room in rooms:
        cid = str(room.get("id") or "")
        if not cid or not is_offer_room(room):
            continue
        owner = ((room.get("subject") or {}).get("offer") or {}).get("owner")
        if owner and room.get("me") and owner != room["me"]:
            continue
        await recover_customer_identity(api, room)
        oid = source_id(room)
        if not we_sell(room, catalog, state) and not _known_seller_room(room, state):
            # Новый чат остаётся на площадке до подтверждения объявления. Курсор не двигаем.
            continue
        last = room.get("last_message") or {}
        last_at = created_of(last)
        seen = int(cursor.get(cid) or 0)
        if last_at < seen or (last_at == seen and str(last.get("id") or "") in boundary.get(cid, [])):
            continue
        me = str(room.get("me") or "")
        # На старой границе сначала сверяем ID, в том числе для исходящих.
        if is_out(last, me) and last_at > seen:
            from bot import crm

            crm.on_foreign_out(store_id(cid), {
                "id": last.get("id"), "created": last_at,
                "direction": "out", "type": "text",
                "content": {"text": str((last.get("payload") or {}).get("value") or "")},
            })
            cursor[cid] = max(seen, last_at)
            boundary[cid] = list(set(boundary.get(cid, []) if last_at == seen else []) | {str(last.get("id") or "")})
            changed = True
            continue
        if (
            not allowed(cid, state)
            and is_legacy(cid, state)
            and not state.get("arm_next")
        ):
            cursor[cid] = max(seen, last_at)
            changed = True
            log.info("авто.ру чат %s уже был, молчу", cid[:12])
            continue
        try:
            need = 50 if not allowed(cid, state) else 10
            msgs = await api.messages(cid, count=need, latest=True)
            if len(msgs) >= need and min(created_of(m) for m in msgs) >= seen:
                # При длинном перерыве дочитываем историю до сохранённой границы.
                limit = 1000
                msgs = await api.messages(cid, count=limit, latest=True)
                if len(msgs) >= limit and min(created_of(m) for m in msgs) >= seen:
                    log.warning("авто.ру сообщения %s: история не покрыла курсор", cid)
                    continue
            if last.get("id") and not any(m.get("id") == last["id"] for m in msgs):
                log.warning("авто.ру сообщения %s: последнее сообщение ещё не видно в истории", cid)
                continue
        except (AutoruError, httpx.RequestError) as exc:
            log.warning("авто.ру сообщения %s: %s", cid, type(exc).__name__)
            continue
        incoming = []
        at_cursor = {str(m.get("id") or "") for m in msgs if created_of(m) == seen}
        seen_ids = set(boundary.get(cid, at_cursor))
        # Старая ветка «чужое» сдвигала секунду, оставляя ID от прежней секунды.
        if oid in state.get("foreign", []) and not seen_ids.intersection(at_cursor):
            seen_ids = at_cursor
        max_at = seen
        for msg in msgs:
            at = created_of(msg)
            max_at = max(max_at, at)
            if at < seen or (at == seen and str(msg.get("id") or "") in seen_ids):
                continue
            if is_out(msg, me):
                from bot import crm

                crm.on_foreign_out(store_id(cid), {
                    "id": msg.get("id"), "created": at,
                    "direction": "out", "type": "text",
                    "content": {"text": str((msg.get("payload") or {}).get("value") or "")},
                })
                continue
            text = message_text(msg, me)
            if text:
                incoming.append((at, text))
        incoming.sort()
        cursor[cid] = max_at
        boundary[cid] = list({str(m.get("id") or "") for m in msgs if created_of(m) == max_at})
        changed = True
        if not incoming:
            continue
        if store.defer_historical_discovery(state, cid, incoming[-1][0]):
            cursor[cid] = max(max_at, last_at)
            continue
        texts = [t for _, t in incoming]
        listing = listing_from_room(room, catalog)
        title = listing.get("title") or "объявление"
        chat_key = store_id(cid)
        await remember_listing(chat_key, room, catalog)
        if state.get("arm_next") and not allowed(cid, state):
            remember_allow(state, cid)
            state["arm_next"] = False
            save_state(state)
            log.info("авто.ру: /next поймал чат %s", cid[:12])
        elif not allowed(cid, state):
            if is_legacy(cid, state) or had_prior_correspondence(
                msgs, incoming[-1][0], me
            ):
                remember_legacy(state, cid)
                save_state(state)
                log.info("авто.ру чат %s уже был, молчу (%s)", cid[:12], title)
                continue
            remember_allow(state, cid)
            save_state(state)
            log.info("авто.ру новый чат %s, беру (%s)", cid[:12], title)
        # Время исходного сообщения для SLA взятия, а не время опроса.
        doc = store.load_doc(chat_key)
        doc.setdefault("crm", {})["incoming_at"] = datetime.fromtimestamp(
            incoming[0][0], timezone.utc
        ).isoformat(timespec="seconds")
        store.save_doc(chat_key, doc)
        # Сохраняем очередь до сетевой эскалации и debounce: catchup
        # увидит входящее даже при рестарте до генерации ответа.
        history = store.load_history(chat_key)
        blob = "\n".join(texts)
        if history and history[-1].get("role") == "user":
            history[-1]["content"] += "\n" + blob
        else:
            history.append({"role": "user", "content": blob})
        store.save_history(chat_key, history)
        for text in texts:
            store.log_line(chat_key, "клиент", text)
        if store.hard_paused(chat_key):
            log.info("авто.ру чат %s на паузе", cid[:12])
            from bot import crm

            await crm.client_wrote_again(chat_key, texts[-1])
            continue
        from bot import crm

        urgent = await crm.capture_if_urgent(chat_key, texts)
        if urgent in crm.PAUSE_REASONS:
            await crm.ack_callback(channel, chat_key, texts, urgent)
            store.pause(chat_key, "эскалация: %s" % urgent)
            log.info("авто.ру чат %s сразу человеку (%s)", cid[:12], urgent)
            if store.hard_paused(chat_key):
                continue
        pending.setdefault(chat_key, []).extend(texts)
        schedule(channel, chat_key)
        log.info("авто.ру входящее %s (%s): %s", cid[:12], title, texts[-1][:80])
    if changed:
        state["cursor"] = cursor
        save_state(state)


def status_text() -> str:
    state = load_state()
    allow = list(state.get("allow") or [])
    extra = list(settings.autoru_allowlist)
    expire = (settings.autoru_session_expire or "")[:10]
    return (
        "Авто.ру: %s\nновые чаты по нашим объявлениям: беру сам\n"
        "live-чаты: %s\nстарые с перепиской: %s\nстарые метки чужих объявлений: %s\n"
        "next: %s\nкурсор чатов: %s\nсессия до: %s"
        % (
            "вкл" if settings.autoru_enabled else "выкл",
            ", ".join(allow + extra) or "пока пусто",
            len(state.get("legacy") or []),
            len(state.get("foreign") or []),
            "ждёт следующее входящее" if state.get("arm_next") else "нет",
            len(state.get("cursor") or {}),
            expire or "не задана",
        )
    )
