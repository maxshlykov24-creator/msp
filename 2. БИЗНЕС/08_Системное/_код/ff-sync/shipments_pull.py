"""Отгрузки FBS/FBO из кабинетов + коды маркировки."""

from datetime import datetime, timedelta, timezone
import json
import math

import statuses as statuses_mod
from db import (
    connect,
    find_cache,
    get_client_by_id,
    get_order_log,
    get_setting,
    get_shipments_by_ext,
    init_db,
    list_cabinets,
    lock_name,
    map_shipments,
    prefer_hit,
    prune_old_shipments,
    record_sync,
    replace_shipment_marks,
    run_lock,
    set_shipment_supply,
    upsert_shipment,
)
from net import OZON_BASE, WB_BASE, ozon_headers, req, wb_headers, wb_read
from orders_pull import WB_FBS_WAREHOUSES, filter_wb_fbs, ozon_fbs_served, moment_of, ozon_list, pull_wb_fbo, pull_wb_fbs, since_days
from orders_pull import moscow_stamp as ozon_stamp

MSK = timezone(timedelta(hours=3))
MARK_KEYS = {
    "sgtin",
    "cis",
    "uin",
    "kiz",
    "mark",
    "mandatory_mark",
    "datamatrix",
    "data_matrix",
}


def now_iso():
    return datetime.now(MSK).isoformat(timespec="seconds")


def day_of(raw):
    text = moment_of(raw) or ""
    return text[:10]


def stamp_of(raw):
    """Дата и время до минуты: смена делит заказы по времени поступления."""
    return (moment_of(raw) or "")[:16]


def ozon_composition(products):
    """Проверяем весь состав до записи. Нулевая/дробная строка не становится 1 шт."""
    if not isinstance(products, list) or not products:
        raise ValueError('Ozon не отдал полный состав отправления. Обнови данные.')
    out = []
    seen = set()
    for p in products:
        if not isinstance(p, dict):
            raise ValueError('Ozon: неверная товарная строка')
        pid = str(p.get('sku') or p.get('product_id') or '')
        article = str(p.get('offer_id') or '').strip()
        try:
            qty = float(p.get('quantity'))
        except (TypeError, ValueError):
            qty = 0
        if not pid.isdigit() or int(pid) <= 0 or not article or not math.isfinite(qty) or qty <= 0 or not qty.is_integer() or pid in seen:
            raise ValueError('Ozon: неполный или противоречивый состав, прежние данные сохранены')
        seen.add(pid)
        out.append({'product_id': int(pid), 'article': article, 'name': str(p.get('name') or article), 'qty': int(qty)})
    return out


def ozon_items(client, cab, products):
    items = ozon_composition(products)
    for item in items:
        hits = [dict(h) for h in find_cache(client['id'], article=item['article'])
                if h['cabinet_id'] == cab['id']]
        hit = hits[0] if hits else {}
        item.update({
            'barcode': hit.get('ext_barcode') or '', 'gtin': hit.get('gtin') or '',
            'image': hit.get('image') or '', 'need_kiz': bool(hit.get('need_kiz')),
        })
    return items


_catalog_mem = {}


def catalog_of(client_id, barcode, article):
    """Имя и фото из кэша каталога. У WB в задании названия нет — только артикул."""
    key = (client_id, barcode or "", article or "")
    if key in _catalog_mem:
        return _catalog_mem[key]
    hits = find_cache(client_id, barcode=barcode or None, article=article or None)
    name = ""
    image = ""
    want = (article or "").strip()
    for hit in prefer_hit(hits) if hits else []:
        title = (hit["name"] or "").strip()
        if title and title != want and not name:
            name = title
        elif title and not name:
            name = title
        if not image and "image" in hit.keys() and hit["image"]:
            image = hit["image"]
        if name and name != want and image:
            break
    found = {"name": name, "image": image}
    _catalog_mem[key] = found
    return found


def photo_of(client_id, barcode, article):
    return catalog_of(client_id, barcode, article)["image"]


def name_of(client_id, barcode, article, fallback=""):
    """Наименование карточки, если оно не просто повтор артикула."""
    title = catalog_of(client_id, barcode, article)["name"]
    return title or fallback or article or ""


def looks_mark(raw):
    text = str(raw or "").strip()
    if len(text) < 18:
        return False
    if text.lower().startswith("ozn"):
        return False
    return True


def add_mark(val, out):
    if isinstance(val, str):
        if looks_mark(val):
            out.append(val)
    elif isinstance(val, list):
        for item in val:
            add_mark(item, out)
    elif isinstance(val, dict):
        if "value" in val:
            add_mark(val.get("value"), out)
        else:
            collect_marks(val, out)


def collect_marks(obj, out):
    if isinstance(obj, dict):
        for key, val in obj.items():
            low = str(key).lower()
            if low in MARK_KEYS or low.endswith("sgtin") or low in ("marks", "marking_codes", "mark_codes"):
                add_mark(val, out)
            else:
                collect_marks(val, out)
    elif isinstance(obj, list):
        for item in obj:
            collect_marks(item, out)


def uniq_marks(values):
    seen = set()
    out = []
    for raw in values:
        code = str(raw or "").strip()
        if not looks_mark(code) or code in seen:
            continue
        seen.add(code)
        out.append(code)
    return out


def gtin_of(code):
    digits = "".join(ch for ch in str(code or "") if ch.isdigit())
    if digits.startswith("01") and len(digits) >= 16:
        return digits[2:16]
    if len(digits) in (13, 14):
        return digits
    return ""


def save_row(client, cab, kind, ext_id, status, shipped_at, article, barcode, name, qty, marks, extra=None, known=None):
    """Сохранить отправление. `marks=None` — коды не спрашивали, старые не трогаем."""
    if not ext_id:
        return 0
    log = get_order_log(cab["id"], ext_id)
    # None must reach the SQL update: a scanner can add a mark after the
    # sync's known-row snapshot. Reusing that old count would erase its badge.
    count = len(marks) if marks is not None else None
    sid = upsert_shipment(
        client["id"],
        cab["id"],
        cab["marketplace"],
        kind,
        ext_id,
        status or kind.upper(),
        shipped_at or "",
        article or "",
        barcode or "",
        name or "",
        float(qty or 1),
        (log["ms_order_id"] if log else None),
        count,
        now_iso(),
        extra=extra,
    )
    if marks is not None:
        replace_shipment_marks(
            sid,
            [{"code": code, "gtin": gtin_of(code), "article": article or ""} for code in marks],
        )
    return 1


def wb_statuses(token, order_ids, strict=False):
    found = {}
    ids = []
    for raw in order_ids:
        try:
            ids.append(int(raw))
        except (TypeError, ValueError):
            continue
    for i in range(0, len(ids), 1000):
        try:
            r = wb_read(
                "POST",
                WB_BASE + "/api/v3/orders/status",
                request_fn=req,
                headers=wb_headers(token),
                json={"orders": ids[i : i + 1000]},
            )
        except Exception as exc:
            # без статуса задание всё равно сохраним: wb_group отдаст «Новые», и
            # сборщик увидит заказ, а не потеряет его вместе со всей пачкой
            if strict:
                raise RuntimeError("WB статусы: ошибка соединения") from exc
            print("WB статусы не ответили: %s" % exc)
            continue
        if r.status_code != 200:
            if strict:
                raise RuntimeError("WB статусы: HTTP %s" % r.status_code)
            continue
        requested = set(map(str, ids[i : i + 1000]))
        batch = r.json().get("orders")
        if not isinstance(batch, list):
            if strict:
                raise RuntimeError("WB не вернул список статусов")
            continue
        for row in batch:
            ext = str(row.get("id") or "") if isinstance(row, dict) else ""
            if (ext not in requested or ext in found or not row.get("supplierStatus")
                    or not row.get("wbStatus")):
                if strict:
                    raise RuntimeError("WB вернул неполный или неоднозначный статус задания")
                continue
            found[ext] = {"supplier": row["supplierStatus"], "wb": row["wbStatus"]}
    if strict and set(map(str, ids)) - set(found):
        raise RuntimeError("WB статусы: ответ неполный, прежние статусы сохранены")
    return found


def wb_meta(token, order_ids):
    found = {}
    ids = []
    for raw in order_ids:
        try:
            ids.append(int(raw))
        except (TypeError, ValueError):
            continue
    for i in range(0, len(ids), 100):
        chunk = ids[i : i + 100]
        try:
            r = wb_read(
                "POST",
                WB_BASE + "/api/marketplace/v3/orders/meta",
                request_fn=req,
                headers=wb_headers(token),
                json={"orders": chunk},
            )
        except Exception as exc:
            print("WB коды маркировки не ответили: %s" % exc)
            continue
        if r.status_code != 200:
            continue
        rows = (r.json() or {}).get("orders") or []
        for row in rows:
            ext = str(row.get("id") or row.get("orderId") or "")
            bag = []
            collect_marks(row, bag)
            if ext:
                found[ext] = uniq_marks(bag)
    return found


def pull_ozon_get(headers, kind, posting_number, strict=False):
    if kind == "fbo":
        urls = (OZON_BASE + "/v2/posting/fbo/get", OZON_BASE + "/v3/posting/fbo/get")
        body = {"posting_number": posting_number, "with": {"analytics_data": True, "financial_data": True}}
    else:
        urls = (OZON_BASE + "/v3/posting/fbs/get",)
        body = {
            "posting_number": posting_number,
            "with": {"analytics_data": True, "financial_data": True, "product_exemplars": True},
        }
    for url in urls:
        r = req("POST", url, headers=headers, json=body)
        if r.status_code == 200:
            data = r.json()
            detail = data.get("result", data) if isinstance(data, dict) else None
            if isinstance(detail, dict) and detail.get("posting_number") == str(posting_number):
                return detail
            if strict:
                raise RuntimeError("Ozon не подтвердил запрошенный номер отправления")
            return None
    if strict:
        raise RuntimeError("Ozon детали: HTTP %s" % r.status_code)
    return None


def ozon_exemplar_marks(detail, items, bindings=False):
    """Из posting/get берём КиЗ только у соответствующего SKU."""
    by_sku = {str(i["product_id"]): i["article"] for i in items}
    block = detail.get("product_exemplars")
    if block is not None and not isinstance(block, dict):
        raise ValueError("Ozon: неверный формат экземпляров")
    products = (block or {}).get("products", [])
    if not isinstance(products, list):
        raise ValueError("Ozon: неверный список экземпляров")
    rows = {}
    for prod in list(detail.get("products") or []) + products:
        sku = str(prod.get("sku") or prod.get("product_id") or "")
        examples = prod.get("exemplars") or prod.get("exemplar_info") or []
        if examples and sku not in by_sku:
            raise ValueError("Ozon: экземпляры относятся к неизвестному SKU")
        for ex in examples:
            values = []
            add_mark(ex.get("mandatory_mark"), values)
            for m in ex.get("marks") or []:
                if m.get("mark_type") == "mandatory_mark":
                    add_mark(m.get("mark"), values)
            for code in uniq_marks(values):
                target = (int(sku), str(ex.get("exemplar_id") or ""))
                if code in rows and rows[code] != target:
                    raise ValueError("Ozon: один КиЗ назначен разным экземплярам")
                rows[code] = target
    if bindings:
        if any(not exemplar for sku, exemplar in rows.values()):
            raise ValueError("Ozon не подтвердил экземпляр с КиЗ")
        return sorted([sku, exemplar, code] for code, (sku, exemplar) in rows.items())
    return [{"code":code, "gtin":gtin_of(code), "article":by_sku[str(sku)]} for code, (sku, _) in rows.items()]


def ozon_marks(detail):
    bag = []
    collect_marks(detail, bag)
    for prod in (detail or {}).get("products") or []:
        for ex in prod.get("exemplar_info") or prod.get("exemplars") or []:
            collect_marks(ex, bag)
            if looks_mark(ex.get("mandatory_mark")):
                bag.append(ex.get("mandatory_mark"))
    return uniq_marks(bag)


ACTIVE = (statuses_mod.NEW, statuses_mod.ASSEMBLING, statuses_mod.READY)


def remember_wb_requirements(cabinet_id, orders):
    updates = []
    for order in orders:
        if "requiredMeta" not in order or order["requiredMeta"] is None:
            continue
        fields = order["requiredMeta"]
        if not isinstance(fields, list) or any(not isinstance(key, str) or not key for key in fields):
            raise RuntimeError("WB вернул неизвестный формат требований задания")
        updates.append(("wb-required:%s:%s" % (cabinet_id, order["id"]), sorted(set(fields))))
    if not updates:
        return
    conn = connect()
    try:
        with conn:
            conn.executemany("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE "
                             "SET value=excluded.value WHERE value!=excluded.value",
                             ((k, json.dumps(v)) for k,v in updates if v))
            conn.executemany("DELETE FROM settings WHERE key=?", ((k,) for k,v in updates if not v))
    finally:
        conn.close()


def stage_wb_new(client, cab, orders):
    """Persist only unseen orders confirmed by orders/new before history is read.

    Existing orders and operator work states are left for the normal status
    reconciliation. This never creates MoySklad documents or guessed marks.
    """
    orders = filter_wb_fbs(client, orders)
    ids = [str(o.get('id') or '') for o in orders if isinstance(o, dict)]
    if len(ids) != len(orders) or len(ids) != len(set(ids)) or any(not i.isdigit() or int(i) <= 0 for i in ids):
        raise RuntimeError('WB новые: неверные или повторяющиеся номера заданий')
    remember_wb_requirements(cab['id'], orders)
    known = map_shipments(cab['id'], 'fbs')
    saved = 0
    for order, ext in zip(orders, ids):
        if ext in known:
            continue
        article = order.get('article') or ''
        barcode = (order.get('skus') or [''])[0]
        cat = catalog_of(client['id'], barcode, article)
        saved += save_row(client, cab, 'fbs', ext, statuses_mod.wb_text('new', 'waiting'),
            day_of(order.get('createdAt')), article, barcode, cat['name'] or article, 1, None,
            extra={'status_group': statuses_mod.NEW, 'accepted_at': stamp_of(order.get('createdAt')),
                   'warehouse': WB_FBS_WAREHOUSES.get(client['ms_counterparty_id'] if 'ms_counterparty_id' in client.keys() else None, {}).get(str(order.get('warehouseId') or ''), ''),
                   'image': cat['image'], 'cargo_type': str(order.get('cargoType') or '')})
    return saved


def recover_wb_marks(cab, ext_ids):
    """Коды, принятые при отгрузке через ЛК, могут отсутствовать в локальной сборке."""
    from contextlib import closing
    from db import connect
    from kiz import _wb_meta_many, _wb_sgtin

    recovered = 0
    with closing(connect()) as conn:
        for start in range(0, len(ext_ids), 500):
            batch = ext_ids[start:start + 500]
            placeholders = ",".join("?" for _ in batch)
            rows = conn.execute(f"""
                SELECT s.id, s.ext_id, s.article FROM shipments s
                WHERE s.cabinet_id=? AND s.kind='fbs' AND s.marks_count=0
                AND s.ext_id IN ({placeholders})
                AND EXISTS (SELECT 1 FROM catalog_cache c WHERE c.cabinet_id=s.cabinet_id
                    AND c.need_kiz=1 AND (c.ext_article=s.article OR c.barcode_norm=s.barcode))
                AND NOT EXISTS (SELECT 1 FROM shipment_marks m WHERE m.shipment_id=s.id)
            """, [cab["id"], *batch]).fetchall()
            for offset in range(0, len(rows), 100):
                part = rows[offset:offset + 100]
                orders = _wb_meta_many(cab, [r["ext_id"] for r in part])
                with conn:
                    for row in part:
                        slot = _wb_sgtin(orders.get(row["ext_id"], {})) or {}
                        if slot.get("decision") not in ("filled", "sgtinIntroduced"):
                            continue
                        value = slot.get("value")
                        codes = uniq_marks(value if isinstance(value, list) else [value])
                        if not codes:
                            continue
                        # Захватываем строку перед вставкой: сканер мог сохранить код во время HTTP.
                        changed = conn.execute("""UPDATE shipments SET marks_count=?
                            WHERE id=? AND marks_count=0 AND NOT EXISTS
                            (SELECT 1 FROM shipment_marks WHERE shipment_id=?)""",
                            (len(codes), row["id"], row["id"])).rowcount
                        if changed:
                            conn.executemany("INSERT INTO shipment_marks(shipment_id,code,gtin,article) VALUES(?,?,?,?)",
                                [(row["id"], code, gtin_of(code), row["article"]) for code in codes])
                            recovered += 1
    return recovered


def handle_wb_fbs(client, cab, orders, status_cache=None):
    """Задания WB: статусы у всех, коды и запись — только по изменившимся.

    В кабинете ЛЕГКО ИДЁТ 21 157 заданий за окно. Перезаписывать их все каждый
    круг — это ~85 тысяч обращений к базе и запрос кодов маркировки на каждую
    сотню заданий. Статус спрашиваем у всех, это 22 запроса, а пишем дельту.
    """
    orders = filter_wb_fbs(client, orders)
    remember_wb_requirements(cab["id"], orders)
    n = 0
    known = map_shipments(cab["id"], "fbs")
    ids = [str(o.get("id") or "") for o in orders if o.get("id")]
    statuses = wb_statuses(cab["token"], ids, strict=True)
    if status_cache is not None:
        status_cache.update(statuses)
    # коды маркировки нужны тому, что ещё в работе: у отгруженного они уже
    # переданы площадке и лежат у нас
    asked = [
        i
        for i in ids
        if statuses_mod.wb_group((statuses.get(i) or {}).get("supplier"), (statuses.get(i) or {}).get("wb")) in ACTIVE
    ]
    meta = wb_meta(cab["token"], asked) if asked else {}
    fresh = set(asked)
    for order in orders:
        ext_id = str(order.get("id") or "")
        info = statuses.get(ext_id)
        if not info:
            continue
        status = statuses_mod.wb_text(info.get("supplier"), info.get("wb"))
        group = statuses_mod.wb_group(info.get("supplier"), info.get("wb"))
        row = known.get(ext_id)
        # supplyId приходит в самом задании. Если заказ положили в поставку
        # через ЛК, наша выгрузка раньше это поле выбрасывала, и задание
        # висело отдельной строкой рядом со своей поставкой.
        supply_id = str(order.get("supplyId") or "").strip()
        if row is not None and supply_id and str(row["supply_ext"] or "") != supply_id:
            set_shipment_supply([row["id"]], supply_id)
        skus = order.get("skus") or []
        article = order.get("article") or ""
        barcode = skus[0] if skus else ""
        if (row is not None and ext_id not in fresh and row["status"] == status
                and row["status_group"] == group and row["article"] == article
                and row["barcode"] == barcode and row["qty"] == 1):
            continue
        cat = catalog_of(client["id"], barcode, article)
        n += save_row(
            client,
            cab,
            "fbs",
            ext_id,
            status,
            day_of(order.get("createdAt")),
            article,
            barcode,
            cat["name"] or article,
            1,
            # коды не спрашивали — те, что есть, не трогаем
            (meta.get(ext_id) or None) if ext_id in fresh else None,
            known=row,
            extra={
                "status_group": group,
                "accepted_at": stamp_of(order.get("createdAt")),
                # у WB в задании нет крайнего срока отгрузки и трек-номера:
                # идентификатор отправления — сам стикер
                "deadline_at": "",
                "track": "",
                "warehouse": WB_FBS_WAREHOUSES.get(
                    client["ms_counterparty_id"] if "ms_counterparty_id" in client.keys() else None, {}
                ).get(str(order.get("warehouseId") or ""), ""),
                "image": cat["image"],
                # адрес сдачи здесь не ставим: точку выбирают в ЛК на поставке,
                # и до неё везти некуда. Кластер покупателя из `offices` и флаг
                # isPickupPointShipmentAllowed не годятся — флаг 10.09 приходил
                # False на все 3929 свежих заказов, включая принятые на ПВЗ.
                # Адрес придёт от поставки через set_supply_shipments_dropoff
                "cargo_type": str(order.get("cargoType") or ""),
            },
        )
        if row is None and supply_id:
            created = get_shipments_by_ext(cab["id"], "fbs", [ext_id])
            if created:
                set_shipment_supply([created[0]["id"]], supply_id)
    finished = [i for i in ids if i in statuses and statuses_mod.wb_group(
        statuses[i]["supplier"], statuses[i]["wb"]) in ("shipped", "pickup", "delivered")]
    recover_wb_marks(cab, finished)
    return n


def handle_wb_fbo(client, cab, orders):
    n = 0
    known = map_shipments(cab["id"], "fbo")
    for order in orders:
        status = "отменён" if order.get("isCancel") else "со склада WB"
        row = known.get(str(order.get("srid") or ""))
        bag = []
        collect_marks(order, bag)
        article = order.get("supplierArticle") or ""
        barcode = order.get("barcode") or ""
        qty = float(order.get("quantity", 1))
        if not qty.is_integer() or qty <= 0:
            raise RuntimeError("WB FBO не подтвердил целое положительное количество")
        if (row is not None and row["status"] == status and row["article"] == article
                and row["barcode"] == barcode and row["qty"] == qty):
            continue
        cat = catalog_of(client["id"], barcode, article)
        n += save_row(
            client,
            cab,
            "fbo",
            str(order.get("srid") or ""),
            status,
            day_of(order.get("date")),
            article,
            barcode,
            cat["name"] or article,
            qty,
            uniq_marks(bag),
            extra={
                # заказ по стоку WB: товар уже на складе площадки, статуса доставки
                # этот отчёт не отдаёт. Отменённые сюда не доходят — их отсеивает pull_wb_fbo
                "status_group": statuses_mod.CANCELLED if order.get("isCancel") else statuses_mod.SHIPPED,
                "accepted_at": stamp_of(order.get("date")),
                "warehouse": order.get("warehouseName") or "",
                "image": cat["image"],
            },
        )
    return n


def as_dict(raw):
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, list) and raw and isinstance(raw[0], dict):
        return raw[0]
    return {}


def need_detail(row, post):
    """Нужен ли отдельный запрос по отправлению Ozon.

    `list` отдаёт сотню за раз, `get` — одно, и на кабинете это 874 запроса
    каждый круг. Поштучно спрашиваем только то, что могло измениться: новое
    отправление, сменившийся статус и всё, что ещё в работе. У уехавшего и
    доставленного детали больше не меняются.
    """
    if row is None:
        return True
    raw = str(post.get("status") or "")
    if statuses_mod.ru(raw) != (row["status"] or ""):
        return True
    return statuses_mod.ozon_group(raw) in (statuses_mod.NEW, statuses_mod.ASSEMBLING, statuses_mod.READY)


def same_ozon(row, post):
    """Строка у нас уже такая же, какой её отдаёт площадка."""
    if statuses_mod.ru(post.get("status") or "") != (row["status"] or ""):
        return False
    track = post.get("tracking_number")
    if track and str(track) != (row["track"] or ""):
        return False
    if post.get('scanit') and str(post['scanit']) != (dict(row).get('scanit') or ''):
        return False
    saved = json.loads(dict(row).get('items_json') or '[]')
    if not saved:
        return False
    current = ozon_composition(post.get('products'))
    signature = lambda items: sorted((int(i['product_id']), i['article'], i['name'], i['qty']) for i in items)
    if signature(saved) != signature(current):
        return False
    return True


def handle_ozon(client, cab, kind, postings, headers, status_cache=None):
    """Отправления Ozon. Пишем дельту: у кабинета 17 тысяч заказов FBO, и
    перезапись всей истории каждый круг занимала пять минут на одного клиента."""
    n = 0
    known = map_shipments(cab["id"], kind)
    for post in postings or []:
        post = as_dict(post)
        ext_id = str(post.get("posting_number") or "")
        if not ext_id:
            continue
        row = known.get(ext_id)
        # После разделения заказа refresh_ozon передаёт только номер.
        # В этом случае склад проверяется по detail ниже.
        if post.get("delivery_method") and not ozon_fbs_served(client, kind, post):
            continue
        # FBO list уже содержит состав. GET по каждому отправлению на больших кабинетах занимает минуты.
        detail = post
        fetched = False
        marks_before = None
        if kind == "fbs" and need_detail(row, post):
            if row is not None:
                from db import list_shipment_marks
                marks_before = {m["code"] for m in list_shipment_marks([row["id"]])}
            got = pull_ozon_get(headers, kind, ext_id, strict=True)
            if got:
                detail = as_dict(got)
                fetched = True
        elif row is not None and same_ozon(row, post) and ozon_fbs_served(client, kind, post):
            # ни статус, ни трек не менялись — строку не перезаписываем
            if status_cache is not None:
                status_cache[ext_id] = {k: post.get(k) for k in ('posting_number', 'status', 'tracking_number', 'scanit')}
            continue
        if not ozon_fbs_served(client, kind, detail):
            continue
        items = ozon_items(client, cab, detail.get('products') or post.get('products'))
        if str(detail.get('posting_number') or '') != ext_id:
            raise ValueError('Ozon: номер отправления в ответе не совпал с запросом')
        qty = sum(p['qty'] for p in items)
        article = items[0]['article']
        name = items[0]['name']
        if len(items) > 1:
            name += ' · ещё %s' % (len(items) - 1)
        analytics = detail.get("analytics_data") if isinstance(detail.get("analytics_data"), dict) else {}
        shipped = day_of(
            detail.get("shipment_date")
            or post.get("shipment_date")
            or detail.get("delivering_date")
            or post.get("delivering_date")
            or analytics.get("delivery_date")
            or post.get("in_process_at")
        )
        raw_status = detail.get("status") or post.get("status") or ""
        if raw_status not in statuses_mod.OZON:
            raise RuntimeError("Ozon: неизвестный или пустой статус, прежние данные сохранены")
        if status_cache is not None:
            status_cache[ext_id] = {'posting_number': ext_id, 'status': raw_status,
                                    'tracking_number': detail.get('tracking_number') or post.get('tracking_number'),
                                    'scanit': detail.get('scanit') or post.get('scanit')}
        method = detail.get("delivery_method") or post.get("delivery_method") or {}
        if not isinstance(method, dict):
            method = {}
        n += save_row(
            client,
            cab,
            kind,
            ext_id,
            statuses_mod.ru(raw_status),
            shipped,
            article,
            "",
            name,
            qty,
            # детали не запрашивали — коды маркировки оставляем как есть
            None,
            known=row,
            extra={
                "status_group": statuses_mod.ozon_group(raw_status),
                "accepted_at": ozon_stamp(detail.get("in_process_at") or post.get("in_process_at")),
                # крайний срок отгрузки: до него отправление надо собрать и сдать
                "deadline_at": ozon_stamp(detail.get("shipment_date") or post.get("shipment_date")),
                "track": detail.get("tracking_number") or post.get("tracking_number") or "",
                "scanit": detail.get('scanit') or post.get('scanit') or '',
                "warehouse": method.get("warehouse") or "",
                "image": items[0]['image'],
                "items_json": json.dumps(items, ensure_ascii=False),
            },
        )
        # Чтение отправления не всегда содержит экземпляры. Пустой/неполный
        # ответ не стирает сканы; полученные коды сохраняются за своим SKU.
        if fetched or kind == 'fbo':
            mark_rows = ozon_exemplar_marks(detail, items)
            if mark_rows:
                import wb_kiz_control
                from db import list_shipment_marks
                saved = get_shipments_by_ext(cab["id"], kind, [ext_id])[0]
                with run_lock(name="kiz-%s" % saved["id"]):
                    if wb_kiz_control.reservation(saved) or wb_kiz_control.confirmed_ozon(saved):
                        continue
                    previous = {m["code"]: dict(m) for m in list_shipment_marks([saved["id"]])}
                    if set(previous) != (marks_before or set()):
                        continue
                    previous.update({m["code"]: m for m in mark_rows})
                    replace_shipment_marks(saved["id"], list(previous.values()))


    return n


def fill_wb_names(client_id=None):
    """Старые WB-отправления писали артикул в имя. Подтягиваем title из каталога."""
    conn = connect()
    sql = (
        "SELECT id, client_id, article, barcode, name FROM shipments "
        "WHERE marketplace = 'wb' AND (name IS NULL OR name = '' OR name = article)"
    )
    args = []
    if client_id:
        sql += " AND client_id = ?"
        args.append(int(client_id))
    rows = conn.execute(sql, args).fetchall()
    n = 0
    for row in rows:
        title = catalog_of(row["client_id"], row["barcode"] or "", row["article"] or "")["name"]
        if not title or title == (row["name"] or ""):
            continue
        conn.execute("UPDATE shipments SET name = ? WHERE id = ?", (title, row["id"]))
        n += 1
    conn.commit()
    conn.close()
    if n:
        print("наименования WB из каталога: %s" % n)
    return n


def fill_images(client_id=None):
    """Превью из кэша каталога: в задании площадки фото нет."""
    conn = connect()
    sql = "SELECT id, client_id, article, barcode FROM shipments WHERE (image IS NULL OR image = '')"
    args = []
    if client_id:
        sql += " AND client_id = ?"
        args.append(int(client_id))
    rows = conn.execute(sql, args).fetchall()
    n = 0
    for row in rows:
        image = catalog_of(row["client_id"], row["barcode"] or "", row["article"] or "")["image"]
        if not image:
            continue
        conn.execute("UPDATE shipments SET image = ? WHERE id = ?", (image, row["id"]))
        n += 1
    conn.commit()
    conn.close()
    if n:
        print("фото из каталога: %s" % n)
    return n


def run(days=14, blocking=True, client_id=None, fbs_only=False, status_cache=None):
    """Проход по кабинетам. Замок свой у каждого контрагента.

    Один общий замок означал бы, что кнопка склада ждёт, пока воркер догрузит
    чужого клиента: проход по всем кабинетам идёт минутами. Разные контрагенты
    друг друга не трогают, записи в базу разводит WAL.
    """
    init_db()
    with run_lock(name=lock_name(client_id), blocking=blocking):
        return _run(days, client_id, fbs_only=fbs_only, status_cache=status_cache)


def _run(days, client_id=None, fbs_only=False, status_cache=None):
    """FBS и FBO обновляются независимо; частичный ответ не считается успехом."""
    fill_wb_names(client_id)
    fill_images(client_id)
    start = since_days(int(days or 14))
    created, notes, errors = 0, [], []
    for cab in list_cabinets():
        if not cab["active"] or not cab["token"] or (client_id and cab["client_id"] != int(client_id)):
            continue
        client = get_client_by_id(cab["client_id"])
        if not client or cab["marketplace"] not in ("wb", "ozon"):
            continue
        for kind in (("fbs",) if fbs_only else ("fbs", "fbo")):
            fresh_saved = 0
            window = None
            try:
                cached = status_cache.setdefault(cab["id"], {}) if status_cache is not None and kind == "fbs" else None
                if cab["marketplace"] == "wb":
                    pull = pull_wb_fbs if kind == "fbs" else pull_wb_fbo
                    handler = handle_wb_fbs if kind == "fbs" else handle_wb_fbo
                    ledger = json.loads(get_setting("sync:%s:%s" % (cab["id"], kind)) or "{}")
                    last = ledger.get("success")
                    window = min(start, datetime.fromisoformat(last.replace("Z", "+00:00")) - timedelta(days=1)) if last else start
                    if kind == 'fbs':
                        def save_new(rows):
                            nonlocal fresh_saved
                            fresh_saved = stage_wb_new(client, cab, rows)
                            record_sync(cab['id'], 'fbs_new', count=len(rows))
                        rows = pull(cab['token'], window, strict=True, on_new=save_new)
                    else:
                        rows = pull(cab["token"], window, strict=True)
                    n = handler(client, cab, rows, status_cache=cached) if cached is not None else handler(client, cab, rows)
                else:
                    headers = ozon_headers(cab["client_id_ext"], cab["token"])
                    url = OZON_BASE + ("/v4/posting/fbs/list" if kind == "fbs" else "/v3/posting/fbo/list")
                    from orders_pull import ozon_since
                    window = ozon_since(cab["id"], kind, min(int(days or 14), 3) if kind == "fbs" else int(days or 14))
                    rows = ozon_list(url, headers, window, strict=True)
                    n = handle_ozon(client, cab, kind, rows, headers, status_cache=cached) if cached is not None else handle_ozon(client, cab, kind, rows, headers)
                created += n
                if cab["marketplace"] == "ozon" and kind == "fbs":
                    from pack import recover_assemblies
                    try:
                        recover_assemblies(client, cab)
                    except Exception as exc:
                        raise RuntimeError("Сверка сборки Ozon: %s" % exc) from exc
                record_sync(cab["id"], kind, count=len(rows), window_start=window)
                notes.append("%s %s %s: %s отправлений" % (client["name"], cab["marketplace"], kind, n))
            except Exception as exc:
                created += fresh_saved
                if fresh_saved:
                    notes.append('%s: новых заданий WB сохранено %s; история не завершена' % (client['name'], fresh_saved))
                err = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
                record_sync(cab["id"], kind, error=err, window_start=window)
                errors.append("%s %s %s: %s" % (client["name"], cab["marketplace"], kind, err))
    archived = prune_old_shipments()
    if archived:
        notes.append("Перенесено в архив: %s" % archived)
    print("отгрузок обновлено: %s, ошибок источников: %s" % (created, len(errors)))
    return {"count": created, "notes": notes, "errors": errors, "partial": bool(errors), "archived": archived}


if __name__ == "__main__":
    print(run())
