"""Выгрузка номенклатуры кабинета в CSV. Печатает сырой JSON первой карточки."""

import argparse
import csv
import hashlib
import os
import tempfile

from db import cache_count, get_cabinet, get_setting, init_db, replace_cache, run_lock
from ms import kind_from_subject
from net import OZON_BASE, YANDEX_BASE, req, ozon_headers, wb_headers, yandex_headers
from products_push import gtin14

WB_CARDS = "https://content-api.wildberries.ru/content/v2/get/cards/list"

# Атрибуты Ozon приходят числами без названий, поэтому идентификаторы фиксируем
# здесь. Это общие для всех категорий поля справочника Ozon.
OZON_ATTR_BRAND = 85
OZON_ATTR_COLOR = 10096

FIELDS = [
    "cabinet_id",
    "marketplace",
    "ext_key",
    "ext_article",
    "ext_barcode",
    "name",
    "nmId",
    "chrtId",
    "offer_id",
    "size",
    "brand",
    "color",
    "Привезено",
    "Литраж_л",
    "gtin",
    "tracking_type",
    "subject",
    "need_kiz",
    "image",
]


def wb_photo(card):
    """Мелкая превьюшка карточки WB для списка сборки."""
    for photo in card.get("photos") or []:
        if not isinstance(photo, dict):
            continue
        for key in ("tm", "c246x328", "square", "big"):
            if photo.get(key):
                return photo[key]
    return ""


def ozon_thumb(url):
    """Ozon отдаёт полный кадр (~200 КБ). /wc50/ — тот же файл ~1–2 КБ."""
    if not url or "/wc" in url:
        return url or ""
    head, name = url.rsplit("/", 1)
    if not name:
        return url
    return "%s/wc50/%s" % (head, name)


def ozon_photo(det):
    url = ""
    if det.get("primary_image"):
        raw = det["primary_image"]
        url = raw[0] if isinstance(raw, list) and raw else (raw if isinstance(raw, str) else "")
    if not url:
        for raw in det.get("images") or []:
            if isinstance(raw, str) and raw:
                url = raw
                break
            if isinstance(raw, dict) and raw.get("file_name"):
                url = raw["file_name"]
                break
    return ozon_thumb(url)


def out_dir():
    db = os.environ.get("FF_DB") or os.path.dirname(os.path.abspath(__file__))
    folder = os.path.dirname(db) if db.endswith(".db") else db
    if not folder:
        folder = os.path.dirname(os.path.abspath(__file__))
    return folder


def pull_wb(token):
    cards = []
    cursor = {"limit": 100}
    seen = set()
    cursors = set()
    while True:
        body = {"settings": {"sort": {"ascending": True}, "cursor": cursor, "filter": {"withPhoto": -1}}}
        r = req("POST", WB_CARDS, headers=wb_headers(token), json=body)
        if r.status_code != 200:
            raise RuntimeError("WB cards %s %s" % (r.status_code, (r.text or "")[:300]))
        data = r.json()
        batch = data.get("cards") if isinstance(data, dict) else None
        cur = data.get("cursor") if isinstance(data, dict) else None
        if not isinstance(batch, list) or not isinstance(cur, dict) or cur.get("total") != len(batch):
            raise RuntimeError("WB: неполная страница каталога")
        for card in batch:
            if not isinstance(card, dict) or not card.get("vendorCode") or not isinstance(card.get("sizes"), list) or not card["sizes"]:
                raise RuntimeError("WB: карточка без артикула или списка вариантов")
            if any(not isinstance(size, dict) or not size.get("chrtID") or not isinstance(size.get("skus"), list) for size in card["sizes"]):
                raise RuntimeError("WB: неполная строка варианта товара")
            key = card.get("nmID") if isinstance(card, dict) else None
            if not key or key in seen:
                raise RuntimeError("WB: отсутствующий или повторный nmID в каталоге")
            seen.add(key)
        cards.extend(batch)
        total = len(batch)
        print("WB страница: %s карточек, total=%s" % (len(batch), total))
        if total < 100 or not batch:
            break
        boundary = (cur.get("updatedAt"), cur.get("nmID"))
        if not all(boundary) or boundary in cursors:
            raise RuntimeError("WB: курсор каталога отсутствует или повторяется")
        cursors.add(boundary)
        cursor = {"limit": 100, "updatedAt": boundary[0], "nmID": boundary[1]}
    return cards


def wb_color(card):
    """Цвет карточки WB. Отдельного поля нет — лежит характеристикой."""
    for ch in card.get("characteristics") or []:
        if not isinstance(ch, dict):
            continue
        if "цвет" not in str(ch.get("name") or "").lower():
            continue
        val = ch.get("value")
        if isinstance(val, list):
            return ", ".join(str(x) for x in val if x)
        if val:
            return str(val)
    return ""


def real_gtin(barcode):
    digits = "".join(ch for ch in str(barcode or "") if ch.isdigit())
    if len(digits) == 13 and not digits.startswith("2"):
        return gtin14(digits)
    if len(digits) == 14 and not digits.startswith("2"):
        return digits
    return ""


def rows_wb(cabinet_id, cards):
    rows = []
    for card in cards:
        title = card.get("title") or ""
        article = card.get("vendorCode") or ""
        nmid = card.get("nmID")
        subject = card.get("subjectName") or ""
        need_kiz = 1 if card.get("needKiz") else 0
        kind = kind_from_subject(subject + " " + title, need_kiz=bool(card.get("needKiz")))
        photo = wb_photo(card)
        brand = card.get("brand") or ""
        color = wb_color(card)
        sizes = card.get("sizes") or [{}]
        if not sizes:
            sizes = [{}]
        for size in sizes:
            skus = size.get("skus") or [""]
            chrt = size.get("chrtID")
            for sku in skus:
                rows.append(
                    {
                        "cabinet_id": cabinet_id,
                        "marketplace": "wb",
                        "ext_key": str(chrt or nmid or ""),
                        "ext_article": article,
                        "ext_barcode": sku,
                        "name": title,
                        "nmId": nmid or "",
                        "chrtId": chrt or "",
                        "offer_id": "",
                        "size": size.get("techSize") or "",
                        "brand": brand,
                        "color": color,
                        "Привезено": "",
                        "Литраж_л": "",
                        "gtin": real_gtin(sku),
                        "tracking_type": kind,
                        "subject": subject,
                        "need_kiz": need_kiz,
                        "image": photo,
                    }
                )
    return rows


def pull_ozon(client_id, api_key):
    items = []
    last_id = ""
    seen = set()
    cursors = set()
    expected = None
    while True:
        r = req(
            "POST",
            OZON_BASE + "/v3/product/list",
            headers=ozon_headers(client_id, api_key),
            json={"filter": {}, "last_id": last_id, "limit": 100},
        )
        if r.status_code != 200:
            raise RuntimeError("Ozon list %s %s" % (r.status_code, (r.text or "")[:300]))
        block = r.json().get("result") or {}
        batch = block.get("items")
        total = block.get("total")
        if not isinstance(batch, list) or type(total) is not int or total < 0:
            raise RuntimeError("Ozon: нет полного списка товаров или его размера")
        if expected is not None and expected != total:
            raise RuntimeError("Ozon: размер каталога изменился во время чтения")
        expected = total
        for item in batch:
            offer = item.get("offer_id") if isinstance(item, dict) else None
            if not offer or offer in seen:
                raise RuntimeError("Ozon: пустой или повторный offer_id")
            seen.add(offer)
        items.extend(batch)
        last_id = block.get("last_id") or ""
        print("Ozon страница: %s, last_id=%s" % (len(batch), bool(last_id)))
        if len(items) == expected:
            break
        if not batch or not last_id or last_id in cursors or len(items) > expected:
            raise RuntimeError("Ozon: не подтверждена полнота каталога")
        cursors.add(last_id)
    return items


def ozon_info(client_id, api_key, offer_ids):
    out = {}
    for i in range(0, len(offer_ids), 100):
        chunk = offer_ids[i : i + 100]
        r = req(
            "POST",
            OZON_BASE + "/v3/product/info/list",
            headers=ozon_headers(client_id, api_key),
            json={"offer_id": chunk, "product_id": [], "sku": []},
        )
        if r.status_code != 200:
            raise RuntimeError("Ozon не отдал карточки товаров: HTTP %s" % r.status_code)
        details = r.json().get("items")
        if not isinstance(details, list) or len(details) != len(chunk) or {
            item.get("offer_id") for item in details
        } != set(chunk):
            raise RuntimeError("Ozon: ответ с карточками товаров неполный")
        for item in details:
            if not item.get("name") or not isinstance(item.get("barcodes"), list):
                raise RuntimeError("Ozon: карточка без названия или списка штрихкодов")
            out[item["offer_id"]] = item
    return out


def ozon_attrs(client_id, api_key, offer_ids):
    """Бренд и цвет по офферам. В /v3/product/info/list их нет вовсе.

    Метод отдаёт атрибуты числами, без названий, поэтому берём по фиксированным
    идентификаторам справочника. Пустой ответ не ошибка: у части товаров эти
    поля не заполнены, и этикетка просто напечатается без них.
    """
    out = {}
    for i in range(0, len(offer_ids), 100):
        chunk = offer_ids[i : i + 100]
        r = req(
            "POST",
            OZON_BASE + "/v4/product/info/attributes",
            headers=ozon_headers(client_id, api_key),
            json={"filter": {"offer_id": chunk, "visibility": "ALL"}, "limit": 100, "sort_dir": "ASC"},
        )
        if r.status_code != 200:
            raise RuntimeError("Ozon: не получены атрибуты товаров, HTTP %s" % r.status_code)
        rows = r.json().get("result")
        if not isinstance(rows, list):
            raise RuntimeError("Ozon: не подтверждён список атрибутов")
        if len(rows) != len(chunk) or {item.get("offer_id") for item in rows} != set(chunk):
            raise RuntimeError("Ozon: атрибуты получены не для всех товаров")
        for item in rows:
            got = {}
            for attr in item.get("attributes") or []:
                if not isinstance(attr, dict):
                    continue
                attr_id = attr.get("id", attr.get("attribute_id"))
                key = {OZON_ATTR_BRAND: "brand", OZON_ATTR_COLOR: "color"}.get(attr_id)
                if not key:
                    continue
                vals = [str(v.get("value") or "") for v in (attr.get("values") or []) if isinstance(v, dict)]
                got[key] = ", ".join(v for v in vals if v)
            if got:
                out[item.get("offer_id")] = got
    return out


def rows_ozon(cabinet_id, items, info, attrs=None):
    rows = []
    attrs = attrs or {}
    for it in items:
        offer = it.get("offer_id") or ""
        det = info.get(offer) or {}
        extra = attrs.get(offer) or {}
        name = det.get("name") or ""
        kind = kind_from_subject(name)
        photo = ozon_photo(det)
        seen_bc = set()
        barcodes = []
        for raw in det.get("barcodes") or []:
            code = str(raw or "").strip()
            if not code:
                continue
            key = code.upper() if code.upper().startswith("OZN") else "".join(ch for ch in code if ch.isdigit()) or code
            if key in seen_bc:
                continue
            seen_bc.add(key)
            barcodes.append(code)
        if not barcodes:
            barcodes = [""]
        for code in barcodes:
            rows.append(
                {
                    "cabinet_id": cabinet_id,
                    "marketplace": "ozon",
                    "ext_key": offer,
                    "ext_article": offer,
                    "ext_barcode": code,
                    "name": name,
                    "nmId": "",
                    "chrtId": "",
                    "offer_id": offer,
                    "size": "",
                    "brand": extra.get("brand") or "",
                    "color": extra.get("color") or "",
                    "Привезено": "",
                    "Литраж_л": "",
                    "gtin": real_gtin(code),
                    "tracking_type": kind,
                    "subject": name,
                    "need_kiz": 1 if kind and kind != "Не маркируется" else 0,
                    "image": photo,
                }
            )
    return rows


def pull_yandex(token, campaign_id):
    """Офферы кампании Яндекс Маркета. Кампания FBS лежит в client_id_ext."""
    offers = []
    page = ""
    while True:
        body = {"limit": 100}
        if page:
            body["pageToken"] = page
        r = req(
            "POST",
            YANDEX_BASE + "/v2/campaigns/%s/offers" % campaign_id,
            headers=yandex_headers(token),
            json=body,
        )
        if r.status_code != 200:
            raise RuntimeError("Яндекс офферы %s %s" % (r.status_code, (r.text or "")[:300]))
        data = r.json()
        if data.get("status") not in (None, "OK"):
            raise RuntimeError("Яндекс офферы %s" % ((r.text or "")[:300]))
        result = data.get("result") or data
        batch = result.get("offers") or result.get("offerMappings") or []
        offers.extend(batch)
        page = ((result.get("paging") or {}).get("nextPageToken")) or ""
        print("Яндекс страница: %s офферов" % len(batch))
        if not page or not batch:
            break
    return offers


def rows_yandex(cabinet_id, offers):
    rows = []
    for raw in offers:
        offer = raw.get("offer") if isinstance(raw, dict) and "offer" in raw else raw
        if not isinstance(offer, dict):
            continue
        sku = str(offer.get("offerId") or offer.get("shopSku") or "").strip()
        barcodes = offer.get("barcodes") or [""]
        if not barcodes:
            barcodes = [""]
        for code in barcodes:
            rows.append(
                {
                    "cabinet_id": cabinet_id,
                    "marketplace": "yandex",
                    "ext_key": sku,
                    "ext_article": offer.get("vendorCode") or "",
                    "ext_barcode": str(code or "").strip(),
                    "name": offer.get("name") or "",
                    "nmId": "",
                    "chrtId": "",
                    "offer_id": sku,
                    "size": "",
                    "brand": offer.get("vendor") or "",
                    "color": "",
                    "Привезено": "",
                    "Литраж_л": "",
                    "gtin": real_gtin(code),
                    "tracking_type": "",
                    "subject": "",
                    "need_kiz": 0,
                    "image": "",
                }
            )
    return rows


def write_csv(path, rows):
    with open(path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS, delimiter=";")
        w.writeheader()
        for row in rows:
            w.writerow(row)


def csv_digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as src:
        for block in iter(lambda: src.read(65536), b""):
            h.update(block)
    return h.hexdigest()


def reindex_csvs():
    init_db()
    folder = out_dir()
    names = [n for n in os.listdir(folder) if n.startswith("catalog_") and n.endswith(".csv")]
    for name in names:
        parts = name.replace(".csv", "").split("_")
        if len(parts) < 3:
            continue
        cab_id = int(parts[-1])
        cab = get_cabinet(cab_id)
        if not cab:
            print("пропуск %s: нет кабинета %s" % (name, cab_id))
            continue
        with run_lock(name="catalog-%s" % cab_id):
            path = os.path.join(folder, name)
            expected = get_setting("catalog-csv:%d" % cab_id)
            if expected and expected != csv_digest(path):
                raise RuntimeError("CSV кабинета %s расходится с последним полным каталогом" % cab_id)
            with open(path, encoding="utf-8-sig", newline="") as f:
                reader = csv.DictReader(f, delimiter=";")
                if reader.fieldnames != FIELDS:
                    raise RuntimeError("Неполный заголовок CSV кабинета %s" % cab_id)
                rows = list(reader)
            if any(str(r["cabinet_id"]) != str(cab_id) or not r["ext_key"] for r in rows):
                raise RuntimeError("Неполные строки CSV кабинета %s" % cab_id)
            replace_cache(cab["client_id"], cab["id"], rows)
        print("кэш %s: %s строк" % (name, len(rows)))


def pull_one(cab):
    with run_lock(name="catalog-%s" % cab["id"]):
        return _pull_one(cab)


def _pull_one(cab):
    if cab["marketplace"] == "wb":
        cards = pull_wb(cab["token"])
        rows = rows_wb(cab["id"], cards)
    elif cab["marketplace"] == "ozon":
        items = pull_ozon(cab["client_id_ext"], cab["token"])
        offers = [it.get("offer_id") for it in items if it.get("offer_id")]
        info = ozon_info(cab["client_id_ext"], cab["token"], offers)
        attrs = ozon_attrs(cab["client_id_ext"], cab["token"], offers)
        rows = rows_ozon(cab["id"], items, info, attrs)
    elif cab["marketplace"] == "yandex":
        offers = pull_yandex(cab["token"], cab["client_id_ext"])
        rows = rows_yandex(cab["id"], offers)
    else:
        return 0, "неизвестный marketplace %s" % cab["marketplace"]
    if not rows and cache_count(cabinet_id=cab["id"]):
        if cab["marketplace"] == "wb":
            still_listed = pull_wb(cab["token"])
        elif cab["marketplace"] == "ozon":
            still_listed = pull_ozon(cab["client_id_ext"], cab["token"])
        else:
            return 0, "Пустой каталог требует подтверждения"
        if still_listed:
            raise RuntimeError("Пустой каталог не подтвердился при повторном чтении")
    path = os.path.join(out_dir(), "catalog_%s_%s.csv" % (cab["marketplace"], cab["id"]))
    with tempfile.NamedTemporaryFile(dir=out_dir(), suffix=".tmp", delete=False) as tmp:
        staging = tmp.name
    try:
        write_csv(staging, rows)
        replace_cache(cab["client_id"], cab["id"], rows, source_hash=csv_digest(staging))
        os.replace(staging, path)
    finally:
        if os.path.exists(staging):
            os.unlink(staging)
    print("строк в CSV: %s, в кэше кабинета %s" % (len(rows), cab["id"]))
    return len(rows), ""


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--cabinet", type=int)
    p.add_argument("--reindex", action="store_true")
    args = p.parse_args()
    if args.reindex:
        reindex_csvs()
        return
    if not args.cabinet:
        raise SystemExit("нужен --cabinet или --reindex")
    init_db()
    cab = get_cabinet(args.cabinet)
    if not cab:
        raise SystemExit("нет кабинета %s" % args.cabinet)
    n, err = pull_one(cab)
    if err:
        raise SystemExit(err)
    print("файл: catalog_%s_%s.csv, строк %s" % (cab["marketplace"], cab["id"], n))


if __name__ == "__main__":
    main()
