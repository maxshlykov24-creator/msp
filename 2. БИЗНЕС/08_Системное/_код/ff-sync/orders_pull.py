"""Заказы FBS/FBO из кабинетов → заказ покупателя в МойСклад."""

from datetime import datetime, timedelta, timezone
import time
import json
import uuid
import hashlib
import sqlite3
from pathlib import Path
from collections import Counter
from contextlib import closing

from db import (
    barcode_norm,
    connect,
    db_path,
    get_client_by_id,
    get_order_log,
    get_setting,
    set_setting,
    get_sku,
    record_sync,
    init_db,
    list_cabinets,
    lock_name,
    run_lock,
    upsert_order_log,
)
from ms import ensure_projects, ms_meta, order_attrs, org_id, project_id, store_id
from net import MS_BASE, OZON_BASE, WB_BASE, WB_STATS, ms_headers, ozon_headers, req, wb_headers, wb_read

MSK = timezone(timedelta(hours=3))



# Овчинников: согласованный список складов FBS, проверен в WB 2026-10-09.
# Ключ — UUID контрагента МойСклад: переименование клиента правило не снимает.
WB_FBS_WAREHOUSES = {
    "0c28fc33-b1cf-11f1-0a80-1ed500791c0a": {
        "1877978": "МСК",
        "2084561": "Смоленск (МСК)",
        "2084659": "Ярославль (МСК)",
        "2084459": "Москва 2",
        "2193868": "Внуково (МСК)",
    },
}


def filter_wb_fbs(client, orders):
    """До любых записей/списаний. Неизвестный склад ограниченного клиента запрещён."""
    owner = client["ms_counterparty_id"] if "ms_counterparty_id" in client.keys() else None
    allowed = WB_FBS_WAREHOUSES.get(owner)
    if allowed is None:
        return orders
    return [o for o in orders if str(o.get("warehouseId") or "") in allowed]


# Кабинет Овчинников ОЗОН: ID склада продавца из delivery_method, не город доставки.
OZON_FBS_WAREHOUSES = {"b1879c7f-d210-11f1-0a80-0b61003b36fe": {"1020005034978570"}}


def ozon_fbs_served(client, kind, post):
    if kind != "fbs":
        return True
    allowed = OZON_FBS_WAREHOUSES.get(client["ms_counterparty_id"])
    if allowed is None:
        return True
    method = post.get("delivery_method") or {}
    warehouse = method.get("warehouse_id") if isinstance(method, dict) else None
    if not warehouse:
        raise ValueError("Ozon не сообщил склад отправления %s. Обнови отправления." % post.get("posting_number", ""))
    return str(warehouse) in allowed


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def resolve_product(client_id, cabinet_id, ext_key=None, barcode=None, article=None):
    if ext_key:
        sku = get_sku(cabinet_id, ext_key)
        if sku and sku["ms_product_id"]:
            if sku["client_id"] != client_id:
                return None
            if barcode and sku["ext_barcode"] and barcode_norm(barcode) != barcode_norm(sku["ext_barcode"]):
                return None
            return sku["ms_product_id"]
    if not barcode and not article:
        return None
    with closing(connect()) as db:
        if barcode:
            norm = barcode_norm(barcode)
            ids = {r[0] for r in db.execute(
                "SELECT ms_product_id FROM sku_map WHERE client_id=? AND ext_barcode IN (?,?) "
                "UNION SELECT m.ms_product_id FROM catalog_cache c JOIN sku_map m "
                "ON m.client_id=c.client_id AND m.cabinet_id=c.cabinet_id AND m.ext_key=c.ext_key "
                "WHERE c.client_id=? AND c.barcode_norm=?",
                (client_id, barcode, norm, client_id, norm)) if r[0]}
        else:
            ids = {r[0] for r in db.execute(
                "SELECT DISTINCT m.ms_product_id FROM catalog_cache c LEFT JOIN sku_map m "
                "ON m.client_id=c.client_id AND m.cabinet_id=c.cabinet_id AND m.ext_key=c.ext_key "
                "WHERE c.client_id=? AND c.cabinet_id=? AND c.ext_article=?",
                (client_id, cabinet_id, article))}
    return ids.pop() if len(ids) == 1 else None


def already_ok(cabinet_id, ext_id):
    row = get_order_log(cabinet_id, ext_id)
    return bool(row and row["result"] == "ok" and row["ms_order_id"] and
                get_setting("ms-order-verified:%s:%s" % (cabinet_id, ext_id)) == row["ms_order_id"])


class OrderConflict(RuntimeError):
    """Требует разбора одного документа, остальные заказы продолжаем."""


def find_ms_order(ext_code):
    r = req(
        "GET",
        MS_BASE + "/entity/customerorder",
        headers=ms_headers(),
        params={"filter": "externalCode=%s" % ext_code, "limit": 2},
    )
    if r.status_code != 200:
        raise RuntimeError('МойСклад не подтвердил поиск существующего заказа. Создание остановлено.')
    data = r.json()
    rows = data.get("rows")
    size = (data.get("meta") or {}).get("size")
    if isinstance(rows, list) and type(size) is int and size > 1:
        raise OrderConflict("МойСклад: несколько заказов с одним внешним номером")
    if not isinstance(rows, list) or type(size) is not int or size != len(rows):
        raise RuntimeError("МойСклад: неоднозначный или неполный ответ по внешнему номеру")
    if rows and (rows[0].get("externalCode") != ext_code or not rows[0].get("id")):
        raise RuntimeError("МойСклад вернул другой заказ")
    return rows[0]["id"] if rows else None


def verify_ms_order(order_id, payload):
    url = MS_BASE + "/entity/customerorder/" + str(uuid.UUID(order_id))
    r = req("GET", url, headers=ms_headers())
    if r.status_code != 200:
        raise RuntimeError("МойСклад не подтвердил чтение созданного заказа")
    doc = r.json()
    if doc.get("id") != order_id or doc.get("externalCode") != payload["externalCode"]:
        raise RuntimeError("МойСклад: идентификаторы заказа расходятся")
    for name in ("organization", "agent", "store", "project"):
        if name in payload and ((doc.get(name) or {}).get("meta") or {}).get("href") != payload[name]["meta"]["href"]:
            raise OrderConflict("МойСклад: в заказе расходится " + name)
    expected = Counter()
    for pos in payload["positions"]:
        expected[pos["assortment"]["meta"]["href"]] += pos["quantity"]
    observed, seen = Counter(), set()
    size = None
    while True:
        r = req("GET", url + "/positions", headers=ms_headers(), params={"limit": 100, "offset": len(seen)})
        if r.status_code != 200:
            raise RuntimeError("МойСклад не отдал позиции заказа")
        data = r.json()
        rows = data.get("rows")
        total = (data.get("meta") or {}).get("size")
        if not isinstance(rows, list) or type(total) is not int or (size is not None and total != size):
            raise RuntimeError("МойСклад не подтвердил полный состав заказа")
        size = total
        for pos in rows:
            if not pos.get("id") or pos["id"] in seen or pos.get("quantity", 0) <= 0:
                raise RuntimeError("МойСклад: неоднозначная позиция заказа")
            seen.add(pos["id"])
            observed[pos["assortment"]["meta"]["href"]] += pos["quantity"]
        if len(seen) == total:
            break
        if not rows or len(seen) > total:
            raise RuntimeError("МойСклад: позиции заказа изменились во время сверки")
    if expected != observed:
        raise OrderConflict("МойСклад: состав или количество не совпали с заказом площадки")


def create_order(client, cab, kind, ext_id, positions, posting, ship_date, status, moment):
    ext_code = "%s-%s" % (cab["id"], ext_id)
    pid = project_id(cab["marketplace"], kind)
    payload = {
        "organization": ms_meta("organization", client["ms_org_id"] or org_id()),
        "agent": ms_meta("counterparty", client["ms_counterparty_id"]),
        "store": ms_meta("store", client["ms_store_id"] or store_id()),
        "externalCode": ext_code,
        "syncId": str(uuid.uuid5(uuid.NAMESPACE_URL, "ff-sync:customerorder:" + ext_code)),
        "vatEnabled": False,
        "positions": [
            {
                "quantity": item["qty"],
                "price": 0,
                "assortment": ms_meta("product", item["product_id"]),
            }
            for item in positions
        ],
    }
    if pid:
        payload["project"] = ms_meta("project", pid)
    if moment:
        payload["moment"] = moment
    attrs = order_attrs(posting, ship_date, cab["name"] or cab["marketplace"], status)
    if attrs:
        payload["attributes"] = attrs
    with run_lock(name="ms-order-" + payload["syncId"]):
        prior = get_order_log(cab["id"], ext_id)
        linked_id = prior["ms_order_id"] if prior else None
        try:
            oid = find_ms_order(ext_code)
            if linked_id and linked_id != oid:
                raise OrderConflict("Прежняя привязка заказа к МойСкладу расходится с внешним номером")
            existing = bool(oid)
            if not oid:
                with closing(connect()) as conn:
                    closed = conn.execute("SELECT max(period_to) FROM invoices WHERE client_id=? AND coalesce(ms_invoice_id,'')!=''", (client["id"],)).fetchone()[0]
                source_day = str(moment or ship_date or "")[:10]
                start_day = get_setting("ms-orders:verified-start")
                if start_day and source_day < start_day:
                    with closing(connect()) as conn:
                        old = conn.execute("SELECT status_group FROM shipments WHERE cabinet_id=? AND ext_id=? AND kind=?",
                                           (cab["id"], ext_id, kind)).fetchone()
                    if not old or old[0] not in ("new", "assembling", "ready"):
                        raise OrderConflict("Предпросмотр восстановления старого заказа. Требуется решение по документу.")
                if closed and (not source_day or source_day <= closed):
                    raise OrderConflict("Заказ относится к выставленному периоду. Нужна отдельная сверка.")
                upsert_order_log(cab["id"], ext_id, None, "передача", "", now_iso())
                r = req("POST", MS_BASE + "/entity/customerorder", headers=ms_headers(), json=payload, retry_safe=False)
                if r.status_code not in (200, 201):
                    raise RuntimeError("МойСклад: создание заказа, HTTP %s" % r.status_code)
                oid = r.json().get("id")
                if not oid:
                    raise RuntimeError("МойСклад не подтвердил номер созданного заказа")
            verify_ms_order(oid, payload)
        except Exception as exc:
            upsert_order_log(cab["id"], ext_id, linked_id, "требует сверки", str(exc)[:220], now_iso())
            if isinstance(exc, OrderConflict):
                return None, str(exc)
            raise
        upsert_order_log(cab["id"], ext_id, oid, "ok", "", now_iso())
        set_setting("ms-order-verified:%s:%s" % (cab["id"], ext_id), oid)
        return oid, "уже есть" if existing else "создан"


def since_days(days=3):
    start = datetime.now(timezone.utc) - timedelta(days=days)
    return start


def pull_wb_new(token, strict=False):
    """Актуальные новые сборочные задания одним ответом.

    Отдельная ручка WB, без страниц и без окна дат. Спрашиваем её всегда: пока
    новые заказы брали только постраничной выборкой, обрыв на середине прятал
    свежие задания от сборщика.
    """
    try:
        r = wb_read("GET", WB_BASE + "/api/v3/orders/new", request_fn=req, headers=wb_headers(token))
    except Exception as exc:
        if strict:
            raise RuntimeError("WB новые: ошибка соединения") from exc
        print("WB новые не ответили: %s" % exc)
        return []
    if r.status_code != 200:
        if strict:
            raise RuntimeError("WB новые: HTTP %s" % r.status_code)
        print("WB новые %s %s" % (r.status_code, (r.text or "")[:180]))
        return []
    data = r.json()
    if not isinstance(data, dict) or not isinstance(data.get('orders'), list):
        raise RuntimeError('WB новые: неполный ответ, список заданий отсутствует')
    return data['orders']


def pull_wb_fbs(token, date_from, strict=False, on_new=None):
    """Задания за окно плюс все новые.

    Страницы идут от старых к новым, поэтому обрыв выборки терял свежие заказы.
    Начинаем с `orders/new`, дальше добираем историю по страницам, дубли по id
    отбрасываем.
    """
    out = list(pull_wb_new(token, strict=strict))
    if on_new is not None:
        on_new(out)
    end = int(datetime.now(timezone.utc).timestamp())
    start = int(date_from.timestamp())
    if start < int(since_days(90).timestamp()):
        raise RuntimeError("WB FBS: для начала пропущенного периода нужен архив заказов")
    seen = {str(o["id"]) for o in out}
    while start <= end:
        until = min(start + 29 * 86400, end)
        nxt, cursors = 0, {0}
        while True:
            r = wb_read("GET", WB_BASE + "/api/v3/orders", request_fn=req, headers=wb_headers(token),
                        params={"limit":1000,"next":nxt,"dateFrom":start,"dateTo":until})
            if r.status_code != 200:
                raise RuntimeError("WB FBS: неполный список, HTTP %s" % r.status_code)
            data = r.json()
            batch = data.get("orders") if isinstance(data, dict) else None
            if not isinstance(batch, list):
                raise RuntimeError("WB FBS: неполный ответ, список заданий отсутствует")
            for order in batch:
                ext = str(order.get("id") or "") if isinstance(order, dict) else ""
                if not ext.isdigit() or int(ext) <= 0:
                    raise RuntimeError("WB FBS: у задания отсутствует идентификатор")
                if ext not in seen:
                    seen.add(ext)
                    out.append(order)
            nxt = data.get("next")
            if not batch:
                break
            if type(nxt) is not int or nxt < 0:
                raise RuntimeError("WB FBS: у непустой страницы отсутствует курсор")
            if not nxt:
                break
            if nxt in cursors:
                raise RuntimeError("WB FBS: повтор курсора, история не загружена целиком")
            cursors.add(nxt)
            time.sleep(3.1)
        if until == end:
            break
        start = until
    return out


def pull_wb_fbo(token, date_from, strict=False):
    """Одна страница за попытку. Потребители делят лимит статистики и полный снимок."""
    key = hashlib.sha256(token.encode()).hexdigest()[:24]
    if date_from.date() < since_days(90).date():
        raise RuntimeError("WB FBO: начало окна выходит за 90 дней доступной статистики")
    start = date_from.strftime("%Y-%m-%d")
    folder = Path(db_path()).parent / "wb-stat-pages"
    folder.mkdir(exist_ok=True, mode=0o700)
    with run_lock(name="wb-stats-" + key), closing(sqlite3.connect(folder / (key + ".db"))) as pages:
        pages.execute("CREATE TABLE IF NOT EXISTS progress (id INTEGER PRIMARY KEY, start TEXT, cursor TEXT, "
                      "next_at REAL, completed REAL)")
        pages.execute("CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, changed TEXT, body TEXT)")
        stamp = time.time()
        state = pages.execute("SELECT start,cursor,next_at,completed FROM progress WHERE id=1").fetchone()
        if state and state[0] <= start and state[3] and stamp - state[3] < 300:
            return _wb_fbo_rows(pages, start, strict)
        if state and stamp < state[2]:
            raise RuntimeError("WB FBO: ожидание следующей страницы до %s" %
                               datetime.fromtimestamp(state[2], MSK).strftime("%H:%M:%S"))
        if not state or state[0] > start or state[3]:
            pages.execute("DELETE FROM orders")
            pages.execute("INSERT OR REPLACE INTO progress VALUES (1,?,?,0,0)", (start, start))
            cursor = start
        else:
            cursor = state[1]
        pages.execute("UPDATE progress SET next_at=? WHERE id=1", (stamp + 61,))
        pages.commit()
        r = req("GET", WB_STATS + "/api/v1/supplier/orders", headers=wb_headers(token),
                params={"dateFrom": cursor, "flag": 0})
        if r.status_code != 200:
            if r.status_code == 429:
                delay = r.headers.get("X-Ratelimit-Retry") or r.headers.get("Retry-After") or "61"
                if str(delay).isdigit():
                    pages.execute("UPDATE progress SET next_at=? WHERE id=1", (time.time() + max(61, int(delay)),))
                    pages.commit()
            raise RuntimeError("WB FBO: HTTP %s%s" % (r.status_code, " — нет доступа к статистике" if r.status_code == 403 else ""))
        rows = r.json()
        if not isinstance(rows, list):
            raise RuntimeError("WB FBO: вместо страницы статистики получен неполный ответ")
        if not rows:
            pages.execute("UPDATE progress SET completed=? WHERE id=1", (time.time(),))
            pages.commit()
            return _wb_fbo_rows(pages, start, strict)
        last = cursor
        for order in rows:
            if not isinstance(order, dict) or not order.get("srid") or not order.get("warehouseType"):
                raise RuntimeError("WB FBO: строка без идентификатора или типа склада")
            changed = order.get("lastChangeDate")
            if not isinstance(changed, str) or len(changed) < 19 or changed < last:
                raise RuntimeError("WB FBO: некорректная последовательность lastChangeDate")
            last = changed
            pages.execute("INSERT OR REPLACE INTO orders VALUES (?,?,?)",
                          (str(order["srid"]), changed, json.dumps(order, ensure_ascii=False)))
        if last == cursor:
            raise RuntimeError("WB FBO: повторилась граница lastChangeDate, полнота не подтверждена")
        pages.execute("UPDATE progress SET cursor=? WHERE id=1", (last,))
        pages.commit()
        raise RuntimeError("WB FBO: страница сохранена, продолжение с " + last)


def _wb_fbo_rows(pages, start, strict):
    rows = (json.loads(body) for body, in pages.execute("SELECT body FROM orders WHERE changed>=?", (start,)))
    return [r for r in rows if r["warehouseType"] == "Склад WB" and (strict or not r.get("isCancel"))]


def ozon_since(cabinet_id, kind, days=3, orders=False):
    """После сбоя догоняем период от последнего успеха с суточным перекрытием."""
    start = since_days(days)
    saved = get_setting("orders:%s:%s:success" % (cabinet_id, kind)) if orders else None
    if not saved:
        saved = json.loads(get_setting("sync:%s:%s" % (cabinet_id, kind)) or "{}").get("success")
    if saved:
        last = datetime.fromisoformat(saved.replace("Z", "+00:00"))
        if last.tzinfo is None:
            raise RuntimeError("Ozon: время последней загрузки без часового пояса")
        start = min(start, last - timedelta(days=1))
    if start < since_days(364):
        raise RuntimeError("Ozon: перерыв больше года, нужна загрузка истории отдельными периодами")
    return start


def ozon_list(url, headers, date_from, strict=False):
    """FBS v4 / FBO v3: полный список по cursor, без применения оборванных страниц."""
    from net import clear_fbs_list_pause, fbs_list_paused

    is_fbs = "/posting/fbs/list" in url
    if is_fbs and fbs_list_paused(headers):
        raise RuntimeError("Ozon: список на паузе после 429")
    out, seen, cursors = [], set(), set()
    cursor = ""
    since = date_from.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    until = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    while True:
        if is_fbs:
            time.sleep(2)
        r = req(
            "POST", url, headers=headers,
            json={"dir": "ASC", "filter": {"since": since, "to": until},
                  "limit": 100, "cursor": cursor},
        )
        if r.status_code != 200:
            reason = " — у ключа нет нужных прав" if r.status_code == 403 else ""
            raise RuntimeError("Ozon: неполный список, HTTP %s%s" % (r.status_code, reason))
        data = r.json()
        if not isinstance(data, dict) or not isinstance(data.get("postings"), list):
            raise RuntimeError("Ozon: список отправлений отсутствует в ответе")
        batch, more = data["postings"], data.get("has_next")
        if not isinstance(more, bool):
            raise RuntimeError("Ozon: признак продолжения списка отсутствует в ответе")
        for post in batch:
            key = post.get("posting_number") if isinstance(post, dict) else None
            if not isinstance(key, str) or not key or key in seen:
                raise RuntimeError("Ozon: неполный или повторяющийся список отправлений")
            seen.add(key)
        out.extend(batch)
        if not more:
            if is_fbs:
                clear_fbs_list_pause(headers)
            return out
        nxt = data.get("cursor")
        if not batch or not isinstance(nxt, str) or not nxt or nxt in cursors:
            raise RuntimeError("Ozon: пустая страница или повтор курсора при наличии продолжения")
        cursors.add(nxt)
        cursor = nxt


def moment_of(raw):
    if not raw:
        return None
    text = str(raw).replace("Z", "")
    if "T" in text:
        text = text.replace("T", " ")[:19]
    else:
        text = text[:19]
    return text


def moscow_stamp(raw, seconds=False):
    """Время события WB FBS или Ozon в часовом поясе склада."""
    if not raw:
        return ""
    dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(MSK).strftime("%Y-%m-%d %H:%M:%S" if seconds else "%Y-%m-%d %H:%M")


def eligible_wb_orders(client, cab, orders):
    from shipments_pull import wb_statuses
    from statuses import CANCELLED, WB_STATUS, WB_SUPPLIER, wb_group
    scoped = filter_wb_fbs(client, orders)
    candidates = [str(o["id"]) for o in scoped if not already_ok(cab["id"], str(o["id"]))]
    if not candidates:
        return scoped
    states = wb_statuses(cab["token"], candidates, strict=True)
    if set(candidates) != set(states):
        raise RuntimeError("WB не подтвердил статусы заданий перед записью в МойСклад")
    known = set(WB_STATUS) | {"waiting", "sorted", "postponed_delivery", "accepted_by_carrier", "sent_to_carrier"}
    allowed = []
    for order in scoped:
        ext = str(order["id"])
        state = states.get(ext)
        if state is None:
            allowed.append(order)
        elif state["supplier"] not in WB_SUPPLIER or state["wb"] not in known:
            upsert_order_log(cab["id"], ext, None, "требует сверки", "Неизвестный статус WB", now_iso())
            allowed.append(dict(order, _ms_blocked=True))
        elif wb_group(state["supplier"], state["wb"]) != CANCELLED:
            allowed.append(order)
    return allowed


def handle_wb_fbs(client, cab, orders):
    orders = filter_wb_fbs(client, orders)
    n = 0
    for order in orders:
        ext_id = str(order.get("id") or order.get("rid") or "")
        if order.get("_ms_blocked") or not ext_id or already_ok(cab["id"], ext_id):
            continue
        skus = order.get("skus") or []
        barcode = skus[0] if skus else ""
        pid = resolve_product(
            client["id"],
            cab["id"],
            ext_key=str(order.get("chrtId") or "") or None,
            barcode=barcode,
            article=order.get("article"),
        )
        if not pid:
            upsert_order_log(cab["id"], ext_id, None, "нет товара", "Нет подтверждённого соответствия для артикула " + str(order.get("article") or ""), now_iso())
            continue
        accepted_msk = moscow_stamp(order.get("createdAt"), seconds=True)
        oid, msg = create_order(
            client,
            cab,
            "fbs",
            ext_id,
            [{"product_id": pid, "qty": 1}],
            str(order.get("id") or ext_id),
            accepted_msk,
            "FBS",
            accepted_msk,
        )
        print("WB FBS %s: %s" % (ext_id, msg))
        if oid:
            n += 1
    return n


def handle_wb_fbo(client, cab, orders):
    n = 0
    for order in orders:
        ext_id = str(order.get("srid") or "")
        if order.get("isCancel"):
            continue
        if not ext_id or already_ok(cab["id"], ext_id):
            continue
        pid = resolve_product(
            client["id"],
            cab["id"],
            barcode=order.get("barcode"),
            article=order.get("supplierArticle"),
        )
        if not pid:
            upsert_order_log(cab["id"], ext_id, None, "нет товара", "Нет подтверждённого соответствия для артикула " + str(order.get("supplierArticle") or ""), now_iso())
            continue
        qty = float(order.get("quantity", 1))
        if not qty.is_integer() or qty <= 0:
            raise RuntimeError("WB FBO не подтвердил целое положительное количество")
        oid, msg = create_order(
            client,
            cab,
            "fbo",
            ext_id,
            [{"product_id": pid, "qty": int(qty)}],
            ext_id,
            moment_of(order.get("date")),
            "FBO",
            moment_of(order.get("date")),
        )
        print("WB FBO %s: %s" % (ext_id, msg))
        if oid:
            n += 1
    return n


def ozon_order_active(post):
    from statuses import OZON, CANCELLED
    status = post.get("status")
    if status not in OZON:
        raise RuntimeError("Ozon не подтвердил статус заказа для МойСклада")
    return OZON[status] != CANCELLED


def handle_ozon(client, cab, kind, postings):
    from shipments_pull import ozon_composition, ozon_stamp
    n = 0
    for post in postings:
        ext_id = str(post.get("posting_number") or "")
        if not ext_id or already_ok(cab["id"], ext_id):
            continue
        if not ozon_fbs_served(client, kind, post):
            continue
        if not ozon_order_active(post):
            continue
        positions = []
        missing = []
        for prod in ozon_composition(post.get('products')):
            pid = resolve_product(
                client["id"],
                cab["id"],
                ext_key=prod['article'],
                article=prod['article'],
            )
            if not pid:
                missing.append(prod['article'])
                continue
            positions.append({"product_id": pid, "qty": prod['qty']})
        if missing or not positions:
            upsert_order_log(cab["id"], ext_id, None, "нет товара", 'Не сопоставлены: ' + ', '.join(missing), now_iso())
            continue
        oid, msg = create_order(
            client,
            cab,
            kind,
            ext_id,
            positions,
            ext_id,
            ozon_stamp((post.get("analytics_data") or {}).get("delivery_date") or post.get("in_process_at"), seconds=True),
            post.get("status") or kind.upper(),
            ozon_stamp(post.get("in_process_at"), seconds=True),
        )
        print("Ozon %s %s: %s" % (kind, ext_id, msg))
        if oid:
            n += 1
    return n


def run(client_id=None, blocking=True):
    """Заказы в МойСклад. Замок свой у каждого контрагента, как у отправлений."""
    init_db()
    with run_lock(name=lock_name(client_id), blocking=blocking):
        return _run(client_id)


def update_order_backlog(client, cab, kind, rows):
    """Сохраняем только необходимые поля задания. Из очереди убираем подтверждённые и отменённые."""
    key = "order-backlog:%s:%s" % (cab["id"], kind)
    queue = json.loads(get_setting(key) or "{}")
    live = {str(r.get("posting_number") or r.get("srid") or r.get("id")) for r in rows}
    good = set()
    with closing(connect()) as conn:
        ids = list(live)
        for start in range(0, len(ids), 300):
            chunk = ids[start:start + 300]
            holes = ",".join("?" for _ in chunk)
            good.update(r[0] for r in conn.execute(
                "SELECT o.ext_order_id FROM orders_log o JOIN settings s "
                "ON s.key='ms-order-verified:' || o.cabinet_id || ':' || o.ext_order_id AND s.value=o.ms_order_id "
                "WHERE o.cabinet_id=? AND o.result='ok' AND o.ms_order_id!='' AND o.ext_order_id IN (" + holes + ")",
                [cab["id"], *chunk]))
        last_invoice = conn.execute(
            "SELECT max(period_to) FROM invoices WHERE client_id=? AND coalesce(ms_invoice_id,'')!=''",
            (client["id"],)).fetchone()[0] or ""
        for row in rows:
            ext = str(row.get("posting_number") or row.get("srid") or row.get("id"))
            if ext in good:
                queue.pop(ext, None)
                continue
            if cab["marketplace"] == "wb" and kind == "fbs":
                data = {k:row[k] for k in ("id","chrtId","skus","article","createdAt","warehouseId") if k in row}
            else:
                data = {}
            before = queue.get(ext, {})
            stamp = row.get("createdAt") or row.get("in_process_at") or row.get("date") or before.get("date") or ""
            if row.get("createdAt") or row.get("in_process_at"):
                stamp = moscow_stamp(stamp)
            queue[ext] = {"date":stamp[:10], "data":data}
    # Сохраняем результат до любых дальнейших запросов. В старые выставленные периоды автомат не пишет.
    set_setting(key, json.dumps(queue, ensure_ascii=False))
    if kind == "fbs" or cab["marketplace"] == "ozon":
        eligible = [(ext, rec) for ext, rec in queue.items() if ext not in live and rec["date"] > last_invoice]
        cursor_key = key + ":cursor"
        last = get_setting(cursor_key) or ""
        ordered = sorted(eligible, key=lambda pair: (pair[0] <= last, pair[0]))
        for ext, rec in ordered[:10]:
            set_setting(cursor_key, ext)
            if already_ok(cab["id"], ext):
                queue.pop(ext)
                continue
            if cab["marketplace"] == "ozon":
                from shipments_pull import pull_ozon_get
                headers = ozon_headers(cab["client_id_ext"], cab["token"])
                post = pull_ozon_get(headers, kind, ext, strict=True)
                if post.get("posting_number") != ext or not post.get("status"):
                    raise RuntimeError("Ozon не подтвердил номер или статус при повторной обработке заказа")
                if not ozon_order_active(post) or not ozon_fbs_served(client, kind, post):
                    queue.pop(ext)
                    continue
                handle_ozon(client, cab, kind, [post])
            else:
                batch = eligible_wb_orders(client, cab, [rec["data"]])
                if not batch:
                    queue.pop(ext)
                    continue
                handle_wb_fbs(client, cab, batch)
            if already_ok(cab["id"], ext):
                queue.pop(ext)
    set_setting(key, json.dumps(queue, ensure_ascii=False))
    return len(queue)


def _run(client_id=None):
    if not get_setting("ms-orders:verified-start"):
        set_setting("ms-orders:verified-start", datetime.now(MSK).date().isoformat())
    ensure_projects()
    created = 0
    for cab in list_cabinets():
        if not cab["active"] or not cab["token"]:
            continue
        if client_id and cab["client_id"] != int(client_id):
            continue
        client = get_client_by_id(cab["client_id"])
        if not client or not client["ms_counterparty_id"]:
            continue
        if cab["marketplace"] not in ("wb", "ozon"):
            continue
        for kind in ("fbs", "fbo"):
            stream = "ms_" + kind
            attempt = now_iso()
            window = None
            try:
                if cab["marketplace"] == "wb":
                    pull, handle = (pull_wb_fbs, handle_wb_fbs) if kind == "fbs" else (pull_wb_fbo, handle_wb_fbo)
                    window = since_days(3)
                    success = get_setting("orders:%s:%s:success" % (cab["id"], kind))
                    if kind == "fbo":
                        queue = json.loads(get_setting("order-backlog:%s:fbo" % cab["id"]) or "{}")
                        with closing(connect()) as conn:
                            closed = conn.execute("SELECT max(period_to) FROM invoices WHERE client_id=? AND coalesce(ms_invoice_id,'')!=''", (client["id"],)).fetchone()[0] or ""
                        dates = [r["date"] for r in queue.values() if r["date"] > closed]
                        if dates:
                            window = min(window, datetime.fromisoformat(min(dates)).replace(tzinfo=MSK))
                    if success:
                        window = min(window, datetime.fromisoformat(success.replace("Z", "+00:00")) - timedelta(days=1))
                    rows = pull(cab["token"], window, strict=True)
                    if kind == "fbs":
                        rows = eligible_wb_orders(client, cab, rows)
                    else:
                        rows = [r for r in rows if not r.get("isCancel")]
                    created += handle(client, cab, rows)
                    ids = [str(r["id"] if kind == "fbs" else r["srid"]) for r in rows]
                else:
                    window = ozon_since(cab["id"], kind, orders=True)
                    path = "/v4/posting/fbs/list" if kind == "fbs" else "/v3/posting/fbo/list"
                    rows = ozon_list(OZON_BASE + path, ozon_headers(cab["client_id_ext"], cab["token"]), window, strict=True)
                    rows = [r for r in rows if ozon_order_active(r)
                            and ozon_fbs_served(client, kind, r)]
                    created += handle_ozon(client, cab, kind, rows)
                    ids = [r["posting_number"] for r in rows]
                # Список прочитан полностью. Непривязанные позиции остаются в orders_log.
                pending = update_order_backlog(client, cab, kind, rows)
                set_setting("orders:%s:%s:success" % (cab["id"], kind), attempt)
                issue = "В очереди на сопоставление или сверку: %d" % pending if pending else ""
                record_sync(cab["id"], stream, issue, len(ids), window_start=window)
            except Exception as exc:
                record_sync(cab["id"], stream, str(exc), window_start=window)
                print("кабинет %s %s сбой: %s" % (cab["id"], stream, exc))

    print("заказов создано: %s" % created)
    return created


if __name__ == "__main__":
    run()
