"""Read-only, minimal snapshot for the first ЛУКДЕКОР warehouse check."""
import json
import os
import re
from datetime import datetime
from pathlib import Path
from uuid import UUID
from zoneinfo import ZoneInfo

from ms_read import MoySklad, ReadError
from run import load_vault_access

ROOT = Path(__file__).resolve().parent
SNAPSHOT = ROOT / "data" / "review-source.json"
MAIN = "НОВЫЙ СКЛАД"


def pages(client, path, limit=500, **params):
    records = []
    while True:
        page = client.get(path, limit=limit, offset=len(records), **params)
        total = page["meta"]["size"]
        records.extend(page["rows"])
        if len(records) == total:
            return records
        if not page["rows"] or len(records) > total:
            raise ReadError(f"Неполная выборка {path.split('/')[2]}")


def product(row):
    codes = [str(code) for group in row.get("barcodes", [])
             for code in group.values() if code]
    return dict(id=row["id"], name=row["name"], article=row.get("article", ""),
                code=row.get("code", ""), barcodes=list(dict.fromkeys(codes)),
                group=row.get("pathName", ""), kind=row["meta"]["type"])


# Preserve user-entered attributes independently of the report and actual batches.
CARD_FIELDS = {
    "КГТ": ("bulky", "boolean"), "Этикетка FBO": ("label", "text"),
    "Длина": ("length", "double"), "Ширина": ("width", "double"), "Высота": ("height", "double"),
    "Состав": ("material", "string"), "Товар": ("goods", "string"),
    "Страна производства": ("origin", "string"), "Партия": ("lot", "string"),
    "Бренд": ("brand", "customentity"), "Основной цвет": ("color", "customentity"),
}


def fetch_card_rows(client, sample):
    if {s["id"]:s["name"] for s in pages(client, "/entity/store")} != {s["id"]:s["name"] for s in sample["stores"]}:
        raise ReadError("Склады не совпали со снимком")
    fields = pages(client, "/entity/product/metadata/attributes")
    rows = []
    for kind, expand in (("product","country,uom,supplier"), ("variant",""), ("service","uom")):
        path = "/entity/" + kind
        params = {"expand": expand} if expand else {}
        rows.extend(pages(client, path, limit=100, **params))
        for p in sample["products"]:
            if p["kind"] == kind and p.get("archived"):
                rows.append(client.get(path + "/" + str(UUID(p["id"])), **params))
    return rows, fields


def enrich_cards(client, sample, rows, fields):
    """Build a new snapshot, never replace a card on a name or barcode match."""
    def check(ok, message="Сведения о товарах изменились. Повтори сверку."):
        if not ok:
            raise ReadError(message)

    def ref(obj):
        return str(UUID(obj["meta"]["href"].split("?")[0].rstrip("/").split("/")[-1]))

    check({a["name"]:a["type"] for a in fields} == {k:t for k,(_,t) in CARD_FIELDS.items()}
          and len(fields)==len(CARD_FIELDS), "Изменился список дополнительных полей")
    attr_ids = {a["name"]:a["id"] for a in fields}
    by_id = {r["id"]:r for r in rows}
    check(len(rows)==len(by_id)==len(sample["products"])
          and set(by_id)=={p["id"] for p in sample["products"]}, "Состав номенклатуры не совпал")
    check(client.get("/entity/bundle",limit=1)["meta"]["size"] == 0, "Обнаружены комплекты вне снимка")
    refs = {}
    def directory(key, entries):
        mapping = {x["id"]:x["name"] for x in entries}
        check(len(entries)==len(mapping), "Повтор в справочнике " + key)
        refs[key] = mapping

    directory("country", pages(client, "/entity/country"))
    directory("unit", pages(client, "/entity/uom"))
    for name, (key, kind) in CARD_FIELDS.items():
        if kind == "customentity":
            meta = next(a["customEntityMeta"] for a in fields if a["name"]==name)
            directory_id = UUID(meta["href"].rstrip("/").split("/")[-2])
            directory(key, pages(client, "/entity/customentity/" + str(directory_id)))
    rub = {r["id"] for r in pages(client, "/entity/currency") if r["isoCode"]=="RUB"}
    prices = {a["priceType"]["id"]:a["priceType"]["name"] for a in rows[0]["salePrices"]}
    company = {r["id"]:r["name"] for r in sample["companies"]}
    suppliers, links, cards = {}, {}, []

    def money(obj):
        check(ref(obj["currency"]) in rub and obj["value"]>=0 and int(obj["value"])==obj["value"],
              "Проверь валюту и точность цены")
        return int(obj["value"])

    for base in sample["products"]:
        r = by_id[base["id"]]
        check(all(base[k]==v for k,v in product(r).items()) and bool(base.get("archived"))==r["archived"])
        check(not r.get("files",{}).get("meta",{}).get("size") and not r.get("packs"),
              "В карточке появились новые файлы или упаковки")
        check(not r.get("discountProhibited") and not r.get("isSerialTrackable")
              and r.get("trackingType","NOT_TRACKED")=="NOT_TRACKED", "Изменился режим учёта")
        parent = ref(r["product"]) if "product" in r else ""
        primary = by_id[parent] if parent else r
        spec = {"external":r["externalCode"], "unit":primary.get("uom",{}).get("name","")}
        ids = {"barcodes":r.get("barcodes",[]), "updated":r["updated"]}
        if parent:
            check(primary["meta"]["type"]=="product" and [v["name"] for v in r["characteristics"]]==["Размер"])
            spec["size"] = r["characteristics"][0]["value"]
            ids.update(parent=parent, size=r["characteristics"][0]["id"])
        if base["kind"]!="service":
            check(spec["unit"]==sample["stockReport"]["units"][r["id"]], "Изменилась единица измерения")
        for field, key in (("country","country"),("uom","unit")):
            obj = (primary if key=="unit" else r).get(field)
            if obj:
                ids[key] = ref(obj)
                check(refs[key].get(ids[key])==obj["name"])
                spec[key] = obj["name"]
        if r.get("supplier"):
            s = r["supplier"]
            sid = ref(s)
            check(sid==s["id"] and s["name"] and s["companyType"] in ("legal","entrepreneur"))
            check(company.get(sid,s["name"])==s["name"]==suppliers.setdefault(sid,s["name"]))
            spec["supplier"] = sid
        for k in ("description","weight","volume"):
            if k in r:
                spec[k] = r[k]
        if "useParentVat" in r:
            if r["useParentVat"]:
                spec["vat"] = "parent"
                check("effectiveVat" not in r)
            else:
                check(r["vat"]==r["effectiveVat"] and r["vatEnabled"]==r["effectiveVatEnabled"])
                spec["vat"] = str(r["vat"]) if r["vatEnabled"] else "off"
        for a in r.get("attributes",[]):
            key, t = CARD_FIELDS[a["name"]]
            check(a["id"]==attr_ids[a["name"]] and a["type"]==t and key not in spec)
            val = a["value"]
            if t=="customentity":
                ids[key] = ref(val)
                check(refs[key].get(ids[key])==val["name"])
                val = val["name"]
            spec[key] = val
        values = {a["priceType"]["id"]:money(a) for a in r["salePrices"]}
        check(len(r["salePrices"])==len(values)==len(prices) and values.keys()==prices.keys())
        for field,key in (("buyPrice","buy"),("minPrice","min")):
            if field in r:
                values[key] = money(r[field])
        spec["prices"] = values
        links[r["id"]] = ids
        cards.append(dict(base,spec=spec))
    options = dict(prices={"buy":"Закупочная цена","min":"Минимальная цена",**prices},
                   suppliers={k:v for k,v in suppliers.items() if k not in company},
                   parents={p:i["parent"] for p,i in links.items() if "parent" in i},
                   **{k:sorted(set(v.values()),key=str.casefold) for k,v in refs.items()})
    # Keep source IDs and repeated barcode records privately for future reconciliation.
    stamp = datetime.now(ZoneInfo("Europe/Moscow")).strftime("%d.%m.%Y %H:%M")
    return dict(sample, products=cards, cardOptions=options,
                cardSource=dict(time=stamp,links=links,refs=refs,fields=attr_ids))


def legal_companies(rows):
    # No contacts, personal names, bank details, notes or prices enter the stand.
    companies = {}
    index = {}
    for row in rows:
        name = row["name"].strip()
        if row.get("companyType") != "legal" or not re.match(r"^(ООО|АО|ПАО|ОАО|ЗАО)\b", name, re.I):
            continue
        if re.search(r"тест|test|демо|@|\+7", name, re.I):
            continue
        inn = str(row.get("inn", "")).strip()
        key = inn if re.fullmatch(r"\d{10}", inn) else " ".join(name.casefold().split())
        ref = companies.setdefault(key, dict(id=row["id"], name=name, code=row.get("code", "")))
        index[row["id"]] = ref["id"]
    return list(companies.values()), index


def references(client):
    all_stores = pages(client, "/entity/store")
    base = next(s for s in all_stores if s["name"] == MAIN)
    slots = []
    stores = []
    for s in all_stores:
        path = "/entity/store/" + s["id"] + "/slots"
        rows = pages(client, path, limit=1000)
        stores.append(dict(id=s["id"], name=s["name"], count=len(rows)))
        slots.extend(dict(id=r["id"], name=r["name"], barcode=r.get("barcode", ""),
                          store=s["id"]) for r in rows)
    print("Склады и ячейки", len(stores), len(slots), flush=True)
    products = []
    for kind in ("product", "variant", "service"):
        rows = pages(client, "/entity/" + kind, limit=250)
        products.extend(product(r) for r in rows if not r.get("archived"))
        print(kind, len(rows), flush=True)
    companies, aliases = legal_companies(pages(client, "/entity/counterparty"))
    products_by_id = {p["id"]: p for p in products}
    if len(products_by_id) != len(products) or len({s["id"] for s in slots}) != len(slots):
        raise ReadError("Повтор записей в выборке, повтори снимок")
    orders = []
    source = client.get("/entity/purchaseorder", limit=15, order="moment,desc",
                        filter="store=" + base["meta"]["href"] + ";moment>=2026-12-01 00:00:00;moment<2027-01-01 00:00:00",
                        expand="agent,state,positions.assortment")
    for row in source["rows"]:
        supplier = aliases.get(row["agent"]["id"])
        if not supplier or not row["applicable"] or row.get("state", {}).get("name") != "Ожидаем отгрузку":
            continue
        positions = row["positions"]
        if len(positions["rows"]) != positions["meta"]["size"]:
            continue
        lines = []
        for line in positions["rows"]:
            pid = line["assortment"]["id"]
            qty = line["quantity"] - line.get("shipped", 0)
            if qty <= 0:
                continue
            if pid not in products_by_id or not float(qty).is_integer() or not products_by_id[pid]["barcodes"]:
                break
            lines.append(dict(id=line["id"], product=pid, qty=int(qty),
                              expected=line.get("inTransit")))
        else:
            if lines:
                orders.append(dict(id=row["id"], number=row["name"], date=row["moment"][:10],
                                   supplier=supplier, store=base["id"], lines=lines))
    if not orders or not any(s["store"] == base["id"] for s in slots):
        raise ReadError("Нет открытого заказа с полными строками или мест размещения")
    print("Организации", len(companies),
          "Заказы для проверки", [len(o["lines"]) for o in orders], flush=True)
    return dict(time=datetime.now(ZoneInfo("Europe/Moscow")).strftime("%d.%m.%Y в %H:%M"),
                main=base["id"], stores=stores, slots=slots, companies=companies,
                products=products, orders=orders)


def stock_report(client, sample, units=None):
    """Only a complete by-store response may supply explicit zeros."""
    import math
    def ref(row):
        return row["meta"]["href"].split("?")[0].split("/")[-1]
    def amount(n):
        if not isinstance(n, (float,int)) or not math.isfinite(n):
            raise ReadError("Некорректный остаток")
        return int(n) if int(n)==n else n
    ids = {p["id"] for p in sample["products"] if p["kind"]!="service"}
    stores = [s["id"] for s in sample["stores"]]
    cells = {s["id"]:s["store"] for s in sample["slots"]}
    if units is None:
        units = {}
        for kind in ("product","variant"):
            for row in pages(client,"/entity/"+kind,limit=100,expand="uom" if kind=="product" else "product.uom"):
                units[row["id"]] = row.get("product",row).get("uom",{}).get("name","")
    if not ids.issubset(units):
        raise ReadError("Выгрузка единиц не соответствует выборке")
    report = {}
    start = datetime.now(ZoneInfo("Europe/Moscow"))
    for row in pages(client,"/report/stock/bystore",filter="stockMode=all"):
        key = ref(row)
        group = {ref(r):r for r in row["stockByStore"]}
        if key in report or set(group)!=set(stores) or len(group)!=len(row["stockByStore"]):
            raise ReadError("Состав складов или номенклатуры изменился")
        report[key] = [[amount(group[s][f]) for f in ("stock","reserve","inTransit")] for s in stores]
    if set(report)!=ids:
        raise ReadError("Состав номенклатуры изменился")
    positions = {}
    for store in sorted(set(cells.values())):
        for row in client.get("/report/stock/byslot/current", filter="storeId="+store, stockType="stock"):
            sku, slot = row["assortmentId"], row["slotId"]
            if sku not in ids or row["storeId"]!=store or cells.get(slot)!=store or sku in positions.get(slot,{}):
                raise ReadError("Проверь принадлежность ячейки и товара")
            positions.setdefault(slot,{})[sku]=amount(row["stock"])
    for order in sample["orders"]:
        actual = client.get("/entity/purchaseorder/"+order["id"],expand="positions,state")
        lines = {x["id"]:x for x in actual["positions"]["rows"]}
        if (not actual["applicable"] or actual["state"]["name"]!="Ожидаем отгрузку" or
                ref(actual["store"])!=order["store"] or
                {k for k,v in lines.items() if v["quantity"]>v.get("shipped",0)}!={l["id"] for l in order["lines"]}):
            raise ReadError("Заказ изменён, повтори выборку")
        for line in order["lines"]:
            row = lines[line["id"]]
            if (row["quantity"]-row.get("shipped",0)!=line["qty"] or
                    ref(row["assortment"])!=line["product"] or row.get("inTransit")!=line["qty"]):
                raise ReadError("Нужна сверка поставки и ожидания")
            line["expected"] = line["qty"]
    end = datetime.now(ZoneInfo("Europe/Moscow"))
    sample["stockReport"] = dict(stores=stores, values=report, slots=positions,
        units={i:units[i] for i in sorted(ids)}, time=start.strftime("%d.%m.%Y в %H:%M:%S")+"–"+end.strftime("%H:%M:%S"))
    main = stores.index(sample["main"])
    sample["balances"] = {k:v[main][0] for k,v in report.items()}
    return sample


def operation_history(client, sample, month):
    """Read-only, quantity-only history. Never replay it over the opening stock."""
    def ref(row):
        return row["meta"]["href"].split("?")[0].split("/")[-1] if row else ""

    start = datetime.strptime(month, "%Y-%m")
    end = start.replace(year=start.year + (start.month == 12), month=start.month % 12 + 1)
    window = f"moment>={start:%Y-%m-%d} 00:00:00;moment<{end:%Y-%m-%d} 00:00:00"
    stores = {s["id"]: s["name"] for s in sample["stores"]}
    slots = {s["id"]: s for s in sample["slots"]}
    items = {p["id"] for p in sample["products"]}
    if {s["id"]: s["name"] for s in pages(client, "/entity/store")} != stores:
        raise ReadError("Склады не совпали со снимком")
    docs = []
    for kind in ("move", "enter", "loss"):
        path = "/entity/" + kind
        params = dict(filter=window, order="moment,desc", limit=50)
        rows = pages(client, path, expand="positions,state", **params)
        checks = {(r["id"], r["updated"]) for r in rows}
        if len(checks) != len(rows):
            raise ReadError("Повтор документа")
        for r in rows:
            src = ref(r.get("sourceStore") or r.get("store")) if kind != "enter" else ""
            dst = ref(r.get("targetStore") or r.get("store")) if kind != "loss" else ""
            if any(s and s not in stores for s in (src, dst)):
                raise ReadError("Нет склада в справочнике")
            positions = r["positions"]
            lines = positions.get("rows", [])
            if len(lines) != positions["meta"]["size"]:
                lines = pages(client, path + "/" + r["id"] + "/positions")
            if len(lines) != positions["meta"]["size"] or len({x["id"] for x in lines}) != len(lines):
                raise ReadError("Изменился состав документа")
            doc = dict(id=r["id"], kind=kind, number=r["name"], created=r["moment"][:16],
                       src=src, dst=dst, posted=r["applicable"], status=r.get("state", {}).get("name", ""),
                       items=[])
            for x in lines:
                p = ref(x["assortment"])
                a = ref(x.get("sourceSlot") or (x.get("slot") if src else None))
                b = ref(x.get("targetSlot") or (x.get("slot") if dst else None))
                if p not in items or any(k and slots.get(k, {}).get("store") != s for k,s in [(a,src),(b,dst)]):
                    raise ReadError("Нужна сверка товара или адреса документа " + r["name"])
                doc["items"].append(dict(id=x["id"], product=p, qty=x["quantity"], source=a, target=b))
            docs.append(doc)
        fresh = pages(client, path, filter=window, order="moment,desc")
        if len(fresh) != len(rows) or checks != {(r["id"], r["updated"]) for r in fresh}:
            raise ReadError("Во время выгрузки изменились документы " + kind)
    return {"time": datetime.now(ZoneInfo("Europe/Moscow")).strftime("%d.%m.%Y %H:%M"),
            "docs": sorted(docs, key=lambda d: d["created"], reverse=True)}



def document_context(client, sample, start, until):
    """Read only observed workflow states and per-store stock age, never prices or notes."""
    import math
    stores = pages(client, "/entity/store")
    report = sample["stockReport"]
    if {s["id"]:s["name"] for s in stores} != {s["id"]:s["name"] for s in sample["stores"]}:
        raise ReadError("Состав складов изменился")
    result = dict(start=start, until=until, states={}, days={}, orders={})
    orders = {o["id"]:o for o in sample["orders"]}
    for kind in ("move", "enter", "loss", "supply", "purchaseorder"):
        rows = pages(client, "/entity/"+kind, limit=100, expand="state",
                     filter=f"moment>={start} 00:00:00;moment<{until} 00:00:00")
        if len(rows) != len({r["id"] for r in rows}):
            raise ReadError("Дубли при получении статусов")
        states = {r.get("state", {}).get("name", "") for r in rows}
        result["states"][kind] = sorted(states, key=str.casefold)
        if kind == "purchaseorder":
            for r in rows:
                if r["id"] in orders and r["moment"][:10] == orders[r["id"]]["date"]:
                    result["orders"][r["id"]] = dict(status=r.get("state", {}).get("name", ""), time=r["moment"][11:16])
    for store in stores:
        sid = store["id"]
        idx = report["stores"].index(sid)
        valid = {}
        rows = pages(client, "/report/stock/all", filter="stockMode=all;store="+store["meta"]["href"])
        for row in rows:
            pid = row["meta"]["href"].split("?")[0].split("/")[-1]
            n = row.get("stockDays")
            if pid in valid:
                raise ReadError("Повтор товара в отчёте о днях хранения")
            if (pid in report["values"] and row["stock"] > 0 and row["stock"] == report["values"][pid][idx][0]
                    and type(n) in (int,float) and math.isfinite(n) and n >= 0):
                valid[pid] = n
        result["days"][sid] = valid
    result["time"] = datetime.now(ZoneInfo("Europe/Moscow")).strftime("%d.%m.%Y %H:%M")
    return result


def photo_inventory(client, sample, *, extra_orders=()):
    """Use only the image collection owned by the exact product or variant."""
    if {s['id']:s['name'] for s in pages(client, '/entity/store')} != {s['id']:s['name'] for s in sample['stores']}:
        raise ReadError("Склады не совпали с выгрузкой")
    # Archive references only come from the orders included in this transfer.
    ordered = {line['product'] for orders in (sample.get('orders', []), extra_orders)
               for order in orders for line in order['lines']}
    result = {}
    for kind in ('product','variant','service'):
        path = '/entity/'+kind
        rows = pages(client, path, limit=100, expand='images')
        relevant = [p for p in sample['products'] if p['kind']==kind]
        expected = {p['id'] for p in relevant if not p.get('archived')}
        if (len(rows)!=len(expected) or {p['id'] for p in rows}!=expected or
                any(p.get('archived') for p in rows)):
            raise ReadError('Изменился состав номенклатуры. Нужна сверка идентификаторов.')
        archived = []
        for product in relevant:
            pid = product['id']
            if not product.get('archived') or pid not in ordered:
                continue
            original = client.get(path+'/'+str(UUID(pid)), expand='images')
            if (original.get('id')!=pid or original.get('archived') is not True or
                    original.get('meta',{}).get('type')!=kind):
                raise ReadError('Не удалось подтвердить архивный товар заказа')
            archived.append(original)
        for p in rows + archived:
            items = p.get('images',{})
            count = items.get('meta',{}).get('size',0)
            if not count:
                continue
            batch = items.get('rows',[])
            if len(batch)!=count:
                batch = pages(client,path+'/'+p['id']+'/images')
            if len(batch)!=count:
                raise ReadError('Изменилось количество фотографий')
            result[p['id']] = batch
    return result


def copy_photos(sample, images, dest):
    """Save original bytes and MoySklad previews, with no access keys in the index."""
    import hashlib
    import io
    import time
    import threading
    from urllib.parse import urlparse
    from concurrent.futures import ThreadPoolExecutor
    import requests
    from PIL import Image
    from ms_read import MS_BASE

    products = {p["id"]:p for p in sample['products']}
    manifest = {}
    queue = []
    seen = {}
    for pid, items in images.items():
        kind = products[pid]['kind']
        manifest[pid] = []
        for item in items:
            iid = str(UUID(item['meta']['href'].split('/')[-1]))
            path = MS_BASE+'/entity/'+kind+'/'+pid+'/images/'+iid
            url = item['meta']['downloadHref']
            thumb = item['miniature']['downloadHref']
            if (any(r['id']==iid for r in manifest[pid]) or item['meta']['href']!=path or url!=MS_BASE+'/download/'+iid
                    or not thumb.startswith('https://miniature-prod.moysklad.ru/')):
                raise ReadError('Неоднозначное соответствие фотографии')
            if iid in seen:
                ref, old_url, old_thumb, old_size = seen[iid]
                if (url,thumb,item['size'])!=(old_url,old_thumb,old_size):
                    raise ReadError('Разные файлы с одним идентификатором')
                manifest[pid].append(ref)
                continue
            ref = dict(id=iid)
            manifest[pid].append(ref)
            seen[iid]=(ref,url,thumb,item["size"])
            queue.append(seen[iid])

    dest.mkdir(parents=True,exist_ok=True,mode=0o700)
    sessions = threading.local()
    limit = threading.Lock()
    last = [0.0]
    token = os.environ.get("MOYSKLAD_TOKEN")
    auth = None if token else (os.environ.get("MOYSKLAD_LOGIN"),os.environ.get("MOYSKLAD_PASSWORD"))

    def fetch(url,private=False):
        if not hasattr(sessions,'api'):
            sessions.api = requests.Session()
            sessions.files = requests.Session()
            sessions.files.trust_env = False
        if private:
            with limit:
                time.sleep(max(0, last[0]+.18-time.monotonic()))
                last[0] = time.monotonic()
            headers = {"Authorization":"Bearer "+token} if token else {}
            res = sessions.api.get(url,headers=headers,auth=auth,timeout=(8,40),allow_redirects=False)
            if res.status_code==200:
                return res.content
            if res.status_code not in (302,303,307):
                raise ReadError(str(res.status_code))
            url = res.headers["Location"]
        target = urlparse(url)
        if target.scheme!='https' or not re.fullmatch(r'(s3\.ru-\d+\.storage\.selcloud\.ru|miniature-prod\.moysklad\.ru)',target.netloc):
            raise ReadError("host")
        res = sessions.files.get(url,timeout=(10,55),allow_redirects=False)
        if res.status_code!=200:
            raise ReadError(str(res.status_code))
        return res.content

    def save(task):
        ref, url, thumb, expected = task
        for name, address in (('original',url),('thumb',thumb)):
            file = dest/(ref['id']+'.'+name)
            for attempt in range(4):
                try:
                    raw = file.read_bytes() if file.exists() else fetch(address,name=='original')
                    if name=='original' and len(raw)!=expected:
                        raise ReadError('size')
                    with Image.open(io.BytesIO(raw)) as img:
                        mime = {'JPEG':'image/jpeg','PNG':'image/png','WEBP':'image/webp'}[img.format]
                        img.verify()
                    if not file.exists():
                        with file.open("xb") as f:
                            f.write(raw)
                    ref[name] = dict(mime=mime,size=len(raw),sha256=hashlib.sha256(raw).hexdigest())
                    break
                except Exception as error:
                    if attempt==3:
                        return (name, str(error) if isinstance(error,ReadError) else type(error).__name__)
                    time.sleep(1+attempt*2)
        return None

    from collections import Counter
    failures = Counter()
    with ThreadPoolExecutor(max_workers=4) as pool:
        for idx, problem in enumerate(pool.map(save,queue),1):
            if problem:
                failures[problem]+=1
            if idx%40==0 or idx==len(queue):
                print('Проверено',idx,'из',len(queue),'ошибки',dict(failures),flush=True)
    if failures:
        raise ReadError('Неполная загрузка фотографий')
    return manifest


def main():
    if SNAPSHOT.exists():
        raise SystemExit("Снимок первой проверки уже существует. Он связан с тестовыми документами.")
    os.umask(0o077)
    os.environ.pop("MOYSKLAD_TOKEN", None)
    load_vault_access()
    client = MoySklad()
    data = stock_report(client,references(client))
    SNAPSHOT.parent.mkdir(exist_ok=True)
    temporary = SNAPSHOT.with_suffix(".partial")
    temporary.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf8")
    temporary.replace(SNAPSHOT)


if __name__ == "__main__":
    main()
