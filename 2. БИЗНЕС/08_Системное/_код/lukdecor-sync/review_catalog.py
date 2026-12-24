"""Transactional catalogue and supply orders for the isolated review database."""
import json
from datetime import datetime, date
from uuid import UUID
from zoneinfo import ZoneInfo
from typing import Annotated, Literal, Optional, Union

from fastapi import HTTPException
from pydantic import BaseModel, Field, ConfigDict, StrictBool, StrictInt, StrictFloat


def now():
    return datetime.now(ZoneInfo("Europe/Moscow")).strftime("%d.%m.%Y %H:%M")


def schema(db):
    db.executescript("""
    CREATE TABLE IF NOT EXISTS revisions(
        seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, uid TEXT NOT NULL,
        version INTEGER NOT NULL, actor TEXT NOT NULL, changed TEXT NOT NULL,
        payload TEXT NOT NULL, UNIQUE(kind,uid,version)
    );
    CREATE TABLE IF NOT EXISTS proofs(
        receipt INTEGER PRIMARY KEY REFERENCES receipts(id), actor TEXT NOT NULL, labels TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reports(
        actor TEXT PRIMARY KEY, payload TEXT NOT NULL, updated TEXT NOT NULL
    );
    """)


def materialize(db, snapshot):
    data = dict(snapshot, operations=[])
    data.pop("cardSource",None)
    rows = db.execute("""SELECT * FROM revisions WHERE seq IN (
        SELECT MAX(seq) FROM revisions GROUP BY kind,uid) ORDER BY seq""").fetchall()
    changed = {}
    for r in rows:
        changed.setdefault(r['kind'], {})[r['uid']] = {
            **json.loads(r['payload']), 'version':r['version'], 'updated':r['changed'], 'actor':r['actor']}
    revisions = changed.pop("amendments", {})
    for kind, values in changed.items():
        index = {r['id']: r for r in data[kind]}
        if kind=="products":
            # Older revisions only stored the short form. Preserve all imported fields.
            for uid, row in values.items():
                spec = index.get(uid,{}).get("spec", {})
                if spec:
                    row["spec"] = {**spec, **row.get("spec",{})}
        index.update(values)
        data[kind] = list(index.values())
    if "stockReport" in data:
        units = dict(data["stockReport"]["units"])
        for p in data["products"]:
            if p["kind"]!="service" and "unit" in p.get("spec",{}):
                units[p["id"]] = p["spec"]["unit"]
        data["stockReport"] = dict(data["stockReport"],units=units)
    data['serial'] = max((r['seq'] for r in rows if r['kind'] != 'operations'), default=0)
    counts = {}
    for cell in data['slots']:
        if not cell.get('archived'):
            counts[cell['store']] = counts.get(cell['store'],0)+1
    data['stores'] = [{**s,'count':counts.get(s['id'],0)} for s in data['stores']]
    data['balances'] = {**snapshot['balances'], **{
        p['id']: 0 for p in data['products'] if p.get('local') and p['kind']!='service'}}
    context = data.get("context", {})
    data["orders"] = [{**o, **context.get("orders", {}).get(o["id"], {})} for o in data["orders"]]
    def amended(d, kind):
        rev = revisions.get(kind + ":" + d["id"])
        if not rev:
            return d
        return dict(rev["record"], revision=rev["version"])
    data["orders"] = [amended(o, "purchaseorder") for o in data["orders"]]
    data["operations"] = [amended(d, d["kind"]) for d in data["operations"]]
    if "archiveDocs" in snapshot:
        archive = snapshot["archiveDocs"]
        data["archiveDocs"] = dict(archive, docs=[amended(d, d["kind"]) for d in archive["docs"]])
    return data


def opening(data, product, store):
    if product.get("local") or any(s["id"]==store and s.get("local") for s in data["stores"]):
        return 0
    report = data.get("stockReport")
    if report and product["id"] in report["values"] and store in report["stores"]:
        return report["values"][product["id"]][report["stores"].index(store)][0]
    if store==data["main"]:
        return data["balances"].get(product["id"])
    return None


def archive_stock_check(data, section, previous):
    if section=="companies" or previous.get("local") or previous.get("kind")=="service":
        return
    report=data.get("stockReport")
    require(report,"Сначала проверь остатки по всем складам",409)
    uid=previous["id"]
    if section=="products":
        block = report["values"].get(uid)
        require(block and len(block)==len(report["stores"]) and not any(any(row) for row in block)
                and not any(rows.get(uid) for rows in report["slots"].values()),
                "Есть остаток, резерв, ожидание или расхождение по ячейкам. Проверь все склады.",409)
    if section=="stores":
        require(uid in report["stores"] and not any(any(rows[report["stores"].index(uid)])
                for rows in report["values"].values()),"На складе есть остаток, резерв или ожидание.",409)
    if section=="slots":
        require(not any(report["slots"].get(uid,{}).values()),"В ячейке есть остаток. Сначала сверь её содержимое.",409)


def require(valid, message, status=422):
    if not valid:
        raise HTTPException(status, message)


def norm(s):
    return ' '.join(str(s or '').casefold().split())


def get(rows, uid):
    result = next((r for r in rows if r['id']==uid),None)
    require(result and not result.get('archived'), 'Связанная запись недоступна. Обнови справочник.', 409)
    return result


class Request(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    id: UUID
    version: int = Field(default=0, ge=0)


Measure = Annotated[Union[StrictInt, StrictFloat], Field(ge=0, le=1_000_000_000, allow_inf_nan=False)]
Money = Annotated[int, Field(strict=True, ge=0, le=999_999_999_999)]
Short = Annotated[str, Field(max_length=350)]


class ProductSpec(BaseModel):
    # Whitespace in multiline labels and descriptions is significant.
    model_config = ConfigDict(extra="forbid")
    description: str = Field(default="", max_length=20000)
    country: Short = ""
    supplier: Short = ""
    unit: Short = ""
    weight: Optional[Measure] = None
    volume: Optional[Measure] = None
    vat: str = Field(default="", pattern=r"^(?:|parent|off|100|[1-9]?[0-9])$")
    bulky: StrictBool = False
    label: str = Field(default="", max_length=10000)
    length: Optional[Measure] = None
    width: Optional[Measure] = None
    height: Optional[Measure] = None
    material: str = Field(default="",max_length=4000)
    goods: Short = ""
    origin: Short = ""
    lot: Short = ""
    brand: Short = ""
    color: Short = ""
    size: Short = ""
    external: Short = ""
    prices: dict[str,Optional[Money]] = Field(default_factory=dict, max_length=100)


def locked_units(data):
    """An existing quantity must never change its meaning via a catalogue edit."""
    stock = data.get("stockReport", {})
    touched = {pid for pid,v in data["balances"].items() if v}
    touched.update(pid for pid,values in stock.get("values",{}).items() if any(any(t) for t in values))
    touched.update(pid for row in stock.get("slots",{}).values() for pid,v in row.items() if v)
    touched.update(l["product"] for d in data["orders"] for l in d["lines"])
    touched.update(i["product"] for d in data["operations"] for i in d["items"])
    for d in data.get("archiveDocs",{}).get("docs",[]):
        touched.update(i["product"] for i in d["items"]+d.get("correction",[]))
    return touched


def product_spec(data, body, previous, others, docs, can_price):
    old = (previous or {}).get("spec", {})
    options = data.get("cardOptions", {})
    uid = str(body.id)
    patch = body.spec.model_dump(exclude_unset=True) if body.spec else {}
    prices = patch.pop("prices", {})
    if prices:
        require(can_price, "Нет права менять цены.",403)
        require(prices.keys() <= options.get("prices",{}).keys(), "Неизвестный тип цены.")
    spec = {**old, **patch}
    if prices:
        spec["prices"] = {**old.get("prices",{}), **prices}
    if "unit" not in spec:
        spec["unit"] = data.get("stockReport",{}).get("units",{}).get(uid,"шт")
    unit = spec["unit"]
    before = old.get("unit", data.get("stockReport",{}).get("units",{}).get(uid,"шт"))
    if unit != before or not previous:
        require(bool(unit) or body.kind=="service","Выбери единицу измерения.")
        require(not unit or unit in options.get("unit",["шт"]), "Выбери единицу из справочника.")
        if previous and not before and unit not in ("кг","м","м2","пог. м"):
            stock = data.get("stockReport",{})
            measured = [n for v in stock.get("values",{}).get(uid,[]) for n in v]
            measured.extend(row.get(uid,0) for row in stock.get("slots",{}).values())
            require(all(float(n).is_integer() for n in measured),"Для дробного остатка выбери подходящую единицу.",409)
        if previous and before:
            require(uid not in locked_units(data) and not any(i["product"]==uid for d in docs for i in d["items"]),
                    "Есть остатки или документы. Чтобы изменить единицу, нужна сверка количества.",409)
    if spec.get("supplier") and spec["supplier"]!=old.get("supplier"):
        if spec["supplier"] not in options.get("suppliers",{}):
            get(data["companies"], spec["supplier"])
    if spec.get("external") and spec["external"]!=old.get("external"):
        require(not any(norm(r.get("spec",{}).get("external"))==norm(spec["external"]) for r in others),
                "Внешний код уже используется.",409)
    require(not spec.get("size") or body.kind=="variant","Размер модификации доступен только для модификаций.")
    if body.kind=="variant":
        require(bool(spec.get("size","").strip()) or not old.get("size"),"Укажи размер модификации.")
        parents = options.get("parents",{})
        if uid in parents and spec.get("size")!=old.get("size"):
            require(not any(parents.get(r["id"])==parents[uid] and
                            norm(r.get("spec",{}).get("size"))==norm(spec["size"]) for r in others),
                    "У товара уже есть модификация этого размера.",409)
    return spec


class Edit(Request):
    spec: Optional[ProductSpec] = None
    section: Literal['products','stores','companies','slots']
    name: str = Field(min_length=1,max_length=350)
    code: str = Field(default='',max_length=128)
    article: str = Field(default='',max_length=160)
    group: str = Field(default='',max_length=350)
    kind: Literal['product','service','variant'] = 'product'
    barcodes: list[str] = Field(default_factory=list,max_length=75)
    barcode: str = Field(default='',max_length=120)
    store: str = Field(default='',max_length=50)
    archived: bool = False
    note: str = Field(default='',max_length=500)


class Line(BaseModel):
    product: UUID
    qty: int = Field(strict=True,ge=1,le=10000000)


class Supply(Request):
    note: str = Field(default="",max_length=500)
    number: str = Field(min_length=1,max_length=80)
    supplier: UUID
    store: UUID
    date: date
    lines: list[Line] = Field(min_length=1,max_length=500)


def commit(db, section, row, version, actor):
    db.execute("""INSERT INTO revisions(kind,uid,version,actor,changed,payload)
                 VALUES(?,?,?,?,?,?)""",(section,row['id'],version+1,actor,now(),json.dumps(row,ensure_ascii=False)))


def update(db, data, docs, body, actor, *, can_price=False):
    section, uid = body.section,str(body.id)
    require(section=="products" or body.spec is None, "Лишние поля товара.")
    previous = next((r for r in data[section] if r['id']==uid),None)
    require((previous.get('version',0) if previous else 0)==body.version,
            'Карточку уже изменили. Обнови страницу и проверь свежие данные.',409)
    require(previous or body.id.version==4,'Проверь идентификатор новой записи')
    other = [r for r in data[section] if r['id']!=uid]
    result = dict(id=uid, name=body.name, note=body.note, archived=body.archived,
                  local=not previous or previous.get('local',False))
    require(previous or not body.archived,'Сначала создай запись')
    # An address is part of the permanent audit trail, including an empty source after transfer.
    used = any(uid in (i['product'], i['slot'], i['store'])
               for d in data['operations'] for i in d['items'])
    used |= any(uid in (i['product'], i['slot'], i['store'])
                for d in data.get("archiveDocs",{}).get("docs",[]) for i in d.get("correction",[]))
    if used:
        require(not body.archived, 'Запись используется в складских документах. Сначала сверь движения.',409)
        if section == 'slots':
            require(previous['store'] == body.store, 'Ячейка использована в документе. Нельзя менять склад.',409)
        if section == 'products':
            require(body.barcodes,'Для складских операций нужен штрихкод.',409)
    if section in ('companies','products'):
        if body.code and (not previous or body.code!=previous.get('code')):
            require(all(norm(r.get('code'))!=norm(body.code) for r in other),'Такой код уже используется',409)
        result['code']=body.code
    if section in ('stores','companies') and (not previous or previous['name']!=body.name):
        require(all(norm(r['name'])!=norm(body.name) for r in other),'Это название уже есть в справочнике',409)
    if section=='products':
        require(not previous or previous['kind']==body.kind,'Тип существующей позиции нельзя изменить')
        require(previous or body.kind!='variant','Для модификации нужен базовый товар')
        if previous and not body.barcodes:
            require(not any(l['product']==uid for o in data['orders'] for l in o['lines']),
                    'Не снимай последний штрихкод товара из заказа поставщику',409)
        require(all(0<len(b)<=150 and not any(c.isspace() for c in b) for b in body.barcodes),'Проверь формат штрихкода')
        codes=set(map(norm,body.barcodes))
        require(len(codes)==len(body.barcodes),'Один штрихкод введён дважды')
        for p in other:
            if codes.intersection(map(norm,p['barcodes'])):
                raise HTTPException(409,'Штрихкод уже используется у товара '+p['name'])
        spec = product_spec(data,body,previous,other,docs,can_price)
        result.update(kind=body.kind, group=body.group, article=body.article, barcodes=body.barcodes, spec=spec)
    if section=='slots':
        get(data['stores'],body.store)
        require(len(body.name)<=120 or (previous and previous["name"]==body.name),"Адрес должен быть не длиннее 120 символов")
        if previous and previous['store']!=body.store:
            require(previous.get('local') and not any(i['slot']==uid for d in docs for i in d['items']),
                    'Нельзя перенести ячейку с историей на другой склад. Создай новую.',409)
        keys={norm(body.name),norm(body.barcode)}-{''}
        for s in other:
            if s['store']==body.store and keys.intersection({norm(s['name']),norm(s.get('barcode'))}):
                raise HTTPException(409,'Адрес или штрихкод уже относится к другой ячейке этого склада')
        result.update(store=body.store,barcode=body.barcode)
    if body.archived and not (previous or {}).get('archived'):
        if section=='slots':
            require(not any(o['store']==body.store for o in data['orders']) or
                    any(not s.get('archived') and s['store']==body.store for s in other),
                    'В складе с заказами должна остаться ячейка приёмки',409)
        if section=="companies":
            require(not any(p.get("spec",{}).get("supplier")==uid and not p.get("archived")
                            for p in data["products"]),"Поставщик указан в действующих карточках товаров.",409)
        if section=="products":
            parents = data.get("cardOptions",{}).get("parents",{})
            require(not any(parents.get(p["id"])==uid and not p.get("archived") for p in other),
                    "Сначала проверь активные модификации.",409)
        archive_stock_check(data, section, previous)
        require(uid!=data['main'],'Основной склад нельзя архивировать')
        if section=='stores':
            require(not previous['count'],'Сначала освободи склад от активных ячеек',409)
        if section=='products':
            require(data['balances'].get(uid)==0 or previous['kind']=='service',
                    'Для архива нужен подтверждённый нулевой остаток',409)
        for d in docs:
            require(not any(uid in (i['product'],i['slot']) for i in d['items']),
                    'Есть принятый товар. Для архива требуется нулевой остаток.',409)
        for o in data['orders']:
            require(uid not in (o['store'],o['supplier']) and all(l['product']!=uid for l in o['lines']),
                    'Карточка используется в заказе поставщику',409)
    commit(db,section,result,body.version,actor)


def supply(db, data, body, actor):
    uid = str(body.id)
    for row in data['orders']:
        require(row['id']!=uid,'Основание уже создано. Обнови список.',409)
        require(norm(row['number'])!=norm(body.number) or row['supplier']!=str(body.supplier),
                'Заказ с таким номером у поставщика уже существует',409)
    get(data['companies'],str(body.supplier))
    store=get(data['stores'],str(body.store))
    require(store['count'],'На этом складе пока нет ячеек. Сначала добавь ячейку.')
    lines=[]
    for n, line in enumerate(body.lines):
        p=get(data['products'],str(line.product))
        require(data.get("stockReport",{}).get("units",{}).get(p["id"],"шт"),
                "В МойСклад не указана единица измерения для "+p["name"]+". Сначала требуется сверка.")
        require(p['kind']!='service' and p['barcodes'],'Выбери складской товар со штрихкодом')
        require(not any(r['product']==p['id'] for r in lines),'Объедини одинаковые товары в одну строку')
        lines.append(dict(id=f'{uid}-{n}',product=p['id'],qty=line.qty))
    row=dict(id=uid,number=body.number,store=store['id'],supplier=str(body.supplier),
             date=body.date.isoformat(),lines=lines,local=True,note=body.note.strip())
    commit(db,'orders',row,0,actor)
