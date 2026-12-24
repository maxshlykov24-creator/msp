"""Изолированная проверка склада. Сервер не подключается к МойСклад."""
import gzip
import json
import hashlib
import time
import secrets
from contextvars import ContextVar
import review_catalog as catalog
import os
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.middleware.gzip import GZipMiddleware
from pydantic import BaseModel, Field, ConfigDict
from typing import Literal, Optional, Union
from collections import defaultdict
from pydantic import StrictInt, StrictFloat

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web" / "review"
DATA = ROOT / "data"
DB = Path(os.environ.get("LUK_REVIEW_DB", DATA / "review.sqlite"))
SOURCE = Path(os.environ.get("LUK_REVIEW_SOURCE",DATA / "review-source.json"))
def read_snapshot(path):
    raw = path.read_bytes()
    if raw.startswith(b"\x1f\x8b"):
        raw = gzip.decompress(raw)
    return json.loads(raw)


snapshot = read_snapshot(SOURCE)
orders = {o["id"]: o for o in snapshot["orders"]}
products = {p["id"]: p for p in snapshot["products"]}
slots = {s["id"]: s for s in snapshot["slots"]}
# Freeze the labels from the same catalogue as the historical extract.
# Only the difference of a verified historical correction can affect balances.
def history_labels():
    stores = {s["id"]:s["name"] for s in snapshot["stores"]}
    for doc in snapshot.get("archiveDocs",{}).get("docs",[]):
        stamp = snapshot.get("stockReport", {}).get("time", "").split("–")[0]
        doc["inOpening"] = bool(doc["posted"] and stamp and doc["created"] <
                                datetime.strptime(stamp[:18], "%d.%m.%Y в %H:%M").strftime("%Y-%m-%d %H:%M"))
        doc.update(srcName=stores.get(doc["src"]), dstName=stores.get(doc["dst"]))
        for item in doc["items"]:
            p = products[item["product"]]
            item.update(label=p["article"] or p["name"], name=p["name"], article=p["article"],
                        sourceName=slots.get(item["source"],{}).get("name"),
                        targetName=slots.get(item["target"],{}).get("name"))


history_labels()
PLAIN_STORES = {s["id"] for s in snapshot["stores"] if not s["count"]}
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(GZipMiddleware,minimum_size=1800,compresslevel=3)


class Item(BaseModel):
    line: str
    barcode: str = Field(min_length=1, max_length=150)
    qty: int = Field(strict=True, ge=1, le=10000000)
    batch: str = Field(min_length=1, max_length=60)
    slot: str
    address: str = Field(min_length=1, max_length=120)


class Receipt(BaseModel):
    note: str = Field(default="", max_length=500)
    serial: int = Field(default=0,ge=0)
    request: UUID
    order: str
    revision: int = Field(ge=0)
    items: list[Item] = Field(min_length=1, max_length=500)
    shortages: list[str] = Field(default_factory=list, max_length=500)


def connection():
    db = sqlite3.connect(DB, timeout=8)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    return db


def init():
    with closing(connection()) as db, db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS receipts (
                id INTEGER PRIMARY KEY, request TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
                purchase TEXT NOT NULL, created TEXT NOT NULL, shortages TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS movements (
                id INTEGER PRIMARY KEY, receipt INTEGER NOT NULL REFERENCES receipts(id),
                line TEXT NOT NULL, product TEXT NOT NULL, batch TEXT NOT NULL,
                slot TEXT NOT NULL, qty INTEGER NOT NULL CHECK(qty>0),
                barcode TEXT NOT NULL, before REAL, after REAL
            );
        """)
        catalog.schema(db)
    DB.chmod(0o600)


init()



USERS = os.environ.get("LUK_REVIEW_USERS")
ACCOUNTS = json.loads(Path(USERS).read_text()) if USERS else {}
if USERS and not ACCOUNTS:
    raise RuntimeError("Нет пользователей стенда")
sessions = {}
attempts = {}
actor = ContextVar("operator",default="local")
cookie_name = "__Secure-lukreview"
cookie_path = "/lukdecor/"


class Login(BaseModel):
    login: str = Field(max_length=60)
    password: str = Field(max_length=200)


def verify(password, row):
    return hashlib.scrypt(password.encode(),salt=bytes.fromhex(row["salt"]),n=16384,r=8,p=1).hex()


@app.post("/api/login")
async def login(body: Login,request: Request):
    if not USERS:
        raise HTTPException(403,"Вход недоступен")
    t=time.monotonic()
    ip=request.client.host
    tries=attempts[ip]=[s for s in attempts.get(ip,[]) if s>t-60]
    if len(tries)>=10:
        raise HTTPException(429,"Слишком много попыток. Подожди минуту.")
    tries.append(t)
    user=body.login.strip().lower()
    row=ACCOUNTS.get(user,next(iter(ACCOUNTS.values())))
    if not secrets.compare_digest(verify(body.password,row),row["hash"]) or user not in ACCOUNTS:
        raise HTTPException(401,"Проверь логин и пароль")
    attempts.pop(ip,None)
    token=secrets.token_urlsafe(40)
    for k in [k for k,(_,end) in sessions.items() if end<t]:
        sessions.pop(k,None)
    sessions[token]=(user,t+43200)
    result=JSONResponse({"user":user})
    result.set_cookie(cookie_name,token,path=cookie_path,max_age=43200,
                      httponly=True,secure=True,samesite="strict")
    return result


@app.post("/api/logout")
async def logout(request: Request):
    sessions.pop(request.cookies.get(cookie_name),None)
    result=JSONResponse({"ok":True})
    result.delete_cookie(cookie_name,path=cookie_path,secure=True,httponly=True,samesite="strict")
    return result


@app.middleware("http")
async def scope(request: Request, call_next):
    origin = request.headers.get("origin")
    public = "https://origin.ms-p.ru"
    allowed = public if USERS else str(request.base_url).rstrip("/")
    if (USERS and request.url.hostname!="origin.ms-p.ru") or (
            not USERS and request.url.hostname not in {"localhost","127.0.0.1"}):
        return JSONResponse({"detail":"Доступ закрыт"},403)
    if request.method == "POST":
        if request.headers.get("x-review")!="receipt" or (origin!=allowed and (USERS or origin)):
            return JSONResponse({"detail":"Обнови страницу и повтори вход"},403)
    current="local"
    if USERS and request.url.path not in ("/","/review.css","/review.js","/api/login"):
        current, end=sessions.get(request.cookies.get(cookie_name),("",0))
        if not current or end<time.monotonic() or request.headers.get("x-review-user",current)!=current:
            return JSONResponse({"detail":"Войди в склад"},401,headers={"Cache-Control":"no-store"})
    token=actor.set(current)
    try:
        result=await call_next(request)
    finally:
        actor.reset(token)
    result.headers["Cache-Control"] = "no-store"
    result.headers["Content-Security-Policy"] = (
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
        "frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
    result.headers["Referrer-Policy"] = "no-referrer"
    result.headers["X-Content-Type-Options"] = "nosniff"
    return result


@app.get("/")
def index():
    return FileResponse(WEB / "index.html")


@app.get("/review.css")
def css():
    return FileResponse(WEB / "review.css")


@app.get("/review.js")
def script():
    return FileResponse(WEB / "review.js")


# Files are served by the authenticated application, never by a public static mount.
MEDIA = Path(os.environ.get("LUK_REVIEW_MEDIA",
             (DB.parent if os.environ.get("LUK_REVIEW_USERS") else DATA) / "catalog-media"))


def photo_index(root):
    entries = {}
    index = root / "index.json"
    if not index.exists():
        return entries
    for pid, images in json.loads(index.read_text()).items():
        if pid not in products or not images:
            raise ValueError("Неверный товар в фотокаталоге")
        by_id = {}
        for image in images:
            iid = str(UUID(image["id"]))
            if iid != image["id"] or iid in by_id:
                raise ValueError("Неверный идентификатор фотографии")
            for kind in ("original","thumb"):
                meta = image[kind]
                file = root / (iid+"."+kind)
                if (meta["mime"] not in ("image/jpeg","image/png","image/webp") or file.is_symlink()
                        or not file.is_file() or file.stat().st_size!=meta["size"]):
                    raise ValueError("Неполный фотокаталог")
            by_id[iid] = image
        entries[pid] = by_id
    return entries


PHOTOS = photo_index(MEDIA)


@app.get("/api/photos/{product}/{image}/{size}")
def photo(product: UUID, image: UUID, size: Literal["thumb","original"]):
    pair = PHOTOS.get(str(product),{}).get(str(image))
    if not pair:
        raise HTTPException(404,"Фотография не найдена для этого товара")
    file = MEDIA / (str(image)+"."+size)
    if file.is_symlink() or not file.is_file() or file.stat().st_size!=pair[size]["size"]:
        raise HTTPException(404,"Файл фотографии недоступен")
    return FileResponse(file,media_type=pair[size]["mime"],
                        headers={"Content-Encoding":"identity","Cross-Origin-Resource-Policy":"same-origin"})


def price_access():
    name = actor.get()
    if not USERS:
        return name=="local", name=="local"
    role = ACCOUNTS.get(name,{}).get("role", "director" if name in ("max","damir") else "")
    edit = role in ("admin","director")
    return edit or role in ("buyer","accountant"), edit


def visible_product(p, read_buy):
    spec = p.get("spec",{})
    if read_buy or "buy" not in spec.get("prices",{}):
        return p
    prices = {k:v for k,v in spec["prices"].items() if k!="buy"}
    return dict(p,spec=dict(spec,prices=prices))


def visible_catalog(data):
    read_buy, can_edit = price_access()
    if "cardOptions" in data:
        options = data["cardOptions"]
        names = {k:v for k,v in options["prices"].items() if read_buy or k!="buy"}
        data["cardOptions"] = dict(options,prices=names,editPrices=can_edit,
                                  lockedUnits=sorted(catalog.locked_units(data)))
    if not read_buy:
        data["products"] = [visible_product(p,False) for p in data["products"]]
    return data


@app.get("/api/source")
def source():
    with closing(connection()) as db:
        db.execute('BEGIN')
        return visible_catalog(catalog.materialize(db,snapshot))


def state(db):
    me=actor.get()
    report=db.execute('SELECT payload FROM reports WHERE actor=?',(me,)).fetchone()
    data, docs = catalog.materialize(db,snapshot), documents(db)
    if any(d.get("correction") for d in data["operations"]+data.get("archiveDocs",{}).get("docs",[])):
        recalculate(data, docs)
    data['photos'] = {pid:list(items) for pid,items in PHOTOS.items()}
    data['plainStores'] = sorted(PLAIN_STORES)
    data['defectStore'] = DEFECT_STORE
    data['fractionalUnits'] = FRACTIONAL_UNITS
    return dict(source=visible_catalog(data),docs=docs,user=me,lots=stock_state(data,docs),rights=permissions(),reasons=REASONS,
                report=json.loads(report[0]) if report else None)


@app.get("/api/state")
def common_state():
    with closing(connection()) as db:
        db.execute('BEGIN')
        return state(db)


@app.get("/api/serial")
def serial():
    with closing(connection()) as db:
        row=db.execute("""SELECT (SELECT COUNT(*) FROM receipts),
                        (SELECT COALESCE(MAX(seq),0) FROM revisions WHERE kind!='operations'),
                        (SELECT COUNT(*) FROM revisions WHERE kind='operations')""").fetchone()
        return list(row) if row[2] else list(row[:2])


@app.post("/api/catalog")
def edit(body: catalog.Edit):
    with closing(connection()) as db,db:
        db.execute('BEGIN IMMEDIATE')
        data=catalog.materialize(db,snapshot)
        catalog.update(db,data,documents(db),body,actor.get(),can_price=price_access()[1])
        return state(db)


@app.post("/api/supply")
def create_supply(body: catalog.Supply):
    with closing(connection()) as db,db:
        db.execute('BEGIN IMMEDIATE')
        catalog.supply(db,catalog.materialize(db,snapshot),body,actor.get())
        return state(db)


@app.get("/api/changes/{section}/{uid}")
def changes(section:str,uid:str):
    with closing(connection()) as db:
        rows=db.execute('SELECT changed,actor,version,payload FROM revisions WHERE kind=? AND uid=? ORDER BY seq DESC',(section,uid))
        history=[dict(changed=r['changed'],actor=r['actor'],version=r['version'],record=json.loads(r['payload'])) for r in rows]
        if section in ('products','slots','companies','stores'):
            first=next((r for r in snapshot[section] if r['id']==uid),None)
            if first:
                history.append(dict(changed=snapshot["time"],actor="МойСклад",version=0,record=first))
        if section=="products":
            read_buy, _ = price_access()
            for change in history:
                change["record"] = visible_product(change["record"],read_buy)
        return history


class Report(BaseModel):
    comment:str=Field(max_length=4000)
    status:list[str]=Field(min_length=6,max_length=6)
    serial:int
    count:int


@app.post("/api/report")
def review_report(body:Report):
    with closing(connection()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        catalog.require(all(s in ("","Совпало","Замечание") for s in body.status),"Проверь отметки")
        catalog.require("Замечание" not in body.status or body.comment.strip(),"Опиши замечание")
        catalog.require(body.count or body.status[-1]!="Совпало","Сначала проведи приёмку")
        catalog.require(body.count==db.execute("SELECT COUNT(*) FROM receipts").fetchone()[0] and
                        body.serial==db.execute("SELECT COALESCE(MAX(seq),0) FROM revisions WHERE kind!='operations'").fetchone()[0],
                        "Данные изменились. Сохрани текст замечания и обнови страницу.",409)
        db.execute("INSERT OR REPLACE INTO reports(actor,payload,updated) VALUES(?,?,?)",
                    (actor.get(),body.model_dump_json(),catalog.now()))
        return {"ok":True}


def documents(db, original=False):
    rows = {}
    for r in db.execute("SELECT id, purchase, created, shortages, payload FROM receipts ORDER BY id DESC"):
        rows[r["id"]] = dict(id=r["id"], order=r["purchase"], created=r["created"],
                             shortages=json.loads(r["shortages"]), items=[],
                             note=json.loads(r["payload"]).get("note","").strip())
    for row in db.execute("SELECT * FROM movements ORDER BY id"):
        rows[row["receipt"]]["items"].append(dict(row))
    for r in db.execute("SELECT * FROM proofs"):
        rows[r['receipt']].update(actor=r['actor'],labels=json.loads(r['labels']))
    if original:
        return list(rows.values())
    for r in db.execute("SELECT * FROM revisions WHERE kind='amendments' AND uid LIKE 'supply:%' ORDER BY seq"):
        record = json.loads(r['payload'])['record']
        rows[record['id']] = dict(record, revision=r['version'])
    return list(rows.values())


@app.get("/api/receipts")
def history():
    with closing(connection()) as db:
        db.execute("BEGIN")
        return documents(db)


# The same append-only document journal as purchase orders. A transfer and both
# signed legs share a single immutable record, transaction and idempotency key.
DEFECT_STORE = "0e2afae3-f012-11ee-0a80-16c9003d63fd"
FRACTIONAL_UNITS = ("кг", "м", "м2", "пог. м")
REASONS = {
    "move": [],
    "enter": ["Начальные остатки", "Безвозмездное поступление", "Возврат материалов", "Другое основание"],
    "loss": ["Расход материалов", "Утилизация брака", "Выдача на производство каталогов", "Образцы", "Другое основание"],
}
PREFIX = {"move": "ПМ", "enter": "ОП", "loss": "СП"}


def permissions():
    user = actor.get()
    if not USERS and user == "local":
        return list(PREFIX)
    configured = ACCOUNTS.get(user, {}).get("operations", list(PREFIX) if user in ("damir", "max") else [])
    return [k for k in PREFIX if k in configured]


class Scan(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    store: UUID
    slot: UUID
    scan: str = Field(min_length=1, max_length=350)


class StockLine(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    product: UUID
    barcode: str = Field(default="", max_length=150)
    manual: bool = False
    batch: str = Field(max_length=60)
    qty: Union[StrictInt, StrictFloat] = Field(gt=0, le=10000000)


class Operation(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    id: UUID
    kind: Literal["move", "enter", "loss"]
    serial: int = Field(ge=0, strict=True)
    receipts: int = Field(ge=0, strict=True)
    sequence: int = Field(ge=0, strict=True)
    source: Optional[Scan] = None
    target: Optional[Scan] = None
    status: str = Field(default="", max_length=100)
    reason: str = Field(default="", max_length=100)
    note: str = Field(default="", max_length=500)
    lines: list[StockLine] = Field(min_length=1, max_length=500)


def checked_place(data, address, sending=False):
    store = catalog.get(data["stores"], str(address.store))
    sid, uid = store["id"], str(address.slot)
    if sid == uid:
        # A warehouse may receive its first real slot after accumulating unplaced stock.
        catalog.require(not store["count"] or (sending and sid in PLAIN_STORES), "На складе есть ячейки. Нужен скан ячейки.")
        cell = store
    else:
        cell = catalog.get(data["slots"], uid)
        catalog.require(cell["store"] == sid, "Ячейка находится на другом складе.")
    expected = cell.get("barcode") or cell["name"]
    catalog.require(expected and address.scan == expected, "Скан не совпадает с выбранным адресом.")
    if sid != uid:
        catalog.require(sum(1 for s in data["slots"] if s["store"] == sid and not s.get("archived")
                            and (s.get("barcode") or s["name"]) == expected) == 1, "Адрес неоднозначен.")
    return dict(store=sid, slot=uid, scan=address.scan, name=cell["name"], warehouse=store["name"])


def stock_book(data, docs):
    """Quantities by source document. Opening balances never acquire a factory number."""
    report = data.get("stockReport", {})
    buckets = defaultdict(dict)
    delta = defaultdict(int)
    age = {"opening": (-1, 0)}
    def apply(item, origin, amount, store):
        key = (item["product"], item["slot"], item["batch"])
        lot = buckets[key]
        lot[origin] = round(lot.get(origin, 0) + amount, 6)
        delta[item["product"],store] += amount

    for sid, content in report.get("slots", {}).items():
        for pid, n in content.items():
            if n:
                buckets[pid,sid,""]["opening"] = n
    # The source has no slots for some warehouses. Keep their address distinct
    # from the cells of an addressed warehouse, even after catalogue changes.
    for idx, sid in enumerate(report.get("stores", [])):
        if sid in PLAIN_STORES:
            for pid, row in report["values"].items():
                if row[idx][0]:
                    buckets[pid,sid,""]["opening"] = row[idx][0]
    for d in data.get("archiveDocs", {}).get("docs", []):
        for item in d.get("correction", []):
            apply(item, "opening", item["qty"], item["store"])
    order_stores = {o["id"]:o["store"] for o in data["orders"]}
    for d in reversed(docs):
        origin = "r" + str(d["id"])
        age[origin] = (d["id"], 0)
        store = order_stores[d["order"]]
        for item in d["items"]:
            apply(item, origin, item["qty"], store)
    for index, op in enumerate(data["operations"], 1):
        age[op["id"]] = (op["receipts"], index)
        for item in op["items"]:
            sign = 1 if item["qty"] > 0 else -1
            for origin, n in item["origins"].items():
                apply(item, origin, n * sign, item["store"])
    return buckets, delta, age


def stock_state(data, docs):
    buckets, _, _ = stock_book(data, docs)
    return [dict(product=p, slot=s, batch=b, count=round(sum(parts.values()),6),
                 origins={key:n for key,n in parts.items() if n > 0})
            for (p,s,b),parts in buckets.items() if round(sum(parts.values()),6) != 0]


def make_operation(data, docs, body):
    require = catalog.require
    kind = body.kind
    require(not body.status or body.status in data.get("context",{}).get("states",{}).get(kind,[]),
            "Недоступный статус документа.")
    require((bool(body.source),bool(body.target)) == (kind!="enter",kind!="loss"),
            "Проверь адреса документа.")
    # Independent picks do not invalidate one another. Recheck intersecting
    # warehouse/SKU balances and any new mixing at a planned destination.
    pids = {str(line.product) for line in body.lines}
    stores = {str(a.store) for a in (body.source,body.target) if a}
    destination = str(body.target.slot) if body.target else None
    def intersects(i, sid):
        return (i["product"] in pids and sid in stores) or i["slot"] == destination
    order_store = {o["id"]:o["store"] for o in data["orders"]}
    changed = any(intersects(i, i["store"]) for op in data["operations"][body.sequence:] for i in op["items"])
    changed |= any(intersects(i,order_store[d["order"]]) for d in docs if d["id"] > body.receipts for i in d["items"])
    require(body.serial == data["serial"] and body.receipts <= len(docs) and
            body.sequence <= len(data["operations"]) and not changed,
            "Данные изменились. Обнови страницу и проверь строки черновика.", 409)
    src = checked_place(data, body.source, sending=True) if body.source else None
    dst = checked_place(data, body.target) if body.target else None
    require(not (src and dst and src["slot"] == dst["slot"]), "Выбери другой адрес назначения.")
    require(body.reason in (REASONS[kind] or [""]), "Укажи основание операции.")
    require(body.reason != "Другое основание" or body.note, "Опиши основание операции.")
    if body.reason == "Утилизация брака":
        require(src["store"] == DEFECT_STORE, "Сначала перемести товар на склад брака.")
    buckets, delta, age = stock_book(data, docs)
    report = data.get("stockReport", {})
    products = {p["id"]:p for p in data["products"] if not p.get("archived")}
    products_by_code = defaultdict(list)
    for p in products.values():
        for code in p["barcodes"]:
            products_by_code[code].append(p["id"])
    cell_qty = defaultdict(float)
    for (pid,slot,_),parts in buckets.items():
        cell_qty[pid,slot] += sum(parts.values())
    number = sum(d["kind"] == kind for d in data["operations"]) + 1
    doc = dict(id=str(body.id), kind=kind, number=f"{PREFIX[kind]}-{number:04d}",
               source=src, target=dst, receipts=len(docs), reason=body.reason, status=body.status,
               note=body.note, items=[], digest=hashlib.sha256(body.model_dump_json().encode()).hexdigest())

    def balance(pid,sid):
        start = catalog.opening(data, products[pid], sid)
        require(start is not None, "Нет проверенного остатка по складу.",409)
        return round(start + delta[pid,sid],6)

    for i, line in enumerate(body.lines, 1):
        pid, batch, n = str(line.product), line.batch, line.qty
        p = products.get(pid)
        require(p and p["kind"] != "service" and
                ((line.manual and not line.barcode) or (not line.manual and products_by_code[line.barcode] == [pid])),
                f"Строка {i}. Проверь товар и штрихкод.")
        unit = report.get("units", {}).get(pid, "шт" if p.get("local") else "")
        require(unit, f"Строка {i}. Единица измерения не подтверждена.")
        require(round(n,3) == n and (unit in FRACTIONAL_UNITS or int(n) == n),
                f"Строка {i}. Проверь точность количества для {unit}.")
        require(batch.isprintable() and (src or batch), f"Строка {i}. Укажи фабричную партию.")
        origins = {}
        def leg(place, change):
            sid, slot = place["store"], place["slot"]
            before = balance(pid,sid)
            placed = cell_qty[pid,slot]
            delta[pid,sid] += change
            cell_qty[pid,slot] = round(placed + change,6)
            doc["items"].append(dict(line=i, store=sid, slot=slot, product=pid,
                article=p["article"], label=p["article"] or p["code"] or p["name"], name=p["name"], unit=unit,
                batch=batch, barcode=line.barcode, manual=line.manual, qty=change, origins=origins,
                before=before, after=balance(pid,sid), cellBefore=placed, cellAfter=cell_qty[pid,slot]))
        if src:
            sid, slot = src["store"], src["slot"]
            reserve = 0 if p.get("local") or catalog.get(data["stores"],sid).get("local") else None
            if pid in report.get("values", {}) and sid in report["stores"]:
                reserve = report["values"][pid][report["stores"].index(sid)][1]
            require(reserve is not None and reserve >= 0, f"Строка {i}. Требуется сверка резерва.",409)
            require(round(balance(pid,sid) - reserve,6) >= n, f"Строка {i}. Не хватает свободного остатка с учётом резерва.",409)
            parts = buckets[pid,slot,batch]
            require(round(min(cell_qty[pid,slot],sum(parts.values())),6) >= n,
                    f"Строка {i}. Недостаточно товара этой партии по исходному адресу.",409)
            left = n
            for origin in sorted(parts, key=age.get):
                take = min(left, parts[origin])
                if take > 0:
                    origins[origin] = take
                    parts[origin] = round(parts[origin] - take, 6)
                    left = round(left - take, 6)
                if not left:
                    break
            require(not left, "Нужна сверка источников партии.",409)
            leg(src,-n)
        else:
            origins[doc["id"]] = n
        if dst:
            require(cell_qty[pid,dst["slot"]] >= 0, f"Строка {i}. В месте назначения минус. Сначала сверь адрес.",409)
            leg(dst,n)
    return doc


@app.post("/api/operations")
def post_operation(body: Operation):
    catalog.require(body.id.version == 4 and not any(h['id'] == str(body.id)
                    for h in snapshot.get("archiveDocs",{}).get("docs",[])),
                    "Недопустимый идентификатор нового документа.")
    catalog.require(body.kind in permissions(), "Нет права провести этот документ.", 403)
    with closing(connection()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        data = catalog.materialize(db,snapshot)
        old = next((d for d in data["operations"] if d["id"] == str(body.id)),None)
        if old:
            catalog.require(old["actor"] == actor.get() and old["digest"] == hashlib.sha256(
                body.model_dump_json().encode()).hexdigest(), "Этот документ уже проведён с другими данными.",409)
        else:
            doc = make_operation(data,documents(db),body)
            catalog.commit(db,"operations",doc,0,actor.get())
        return state(db)


def check_receipt(body, docs, data):
    orders={r["id"]:r for r in data["orders"]}
    products={r["id"]:r for r in data["products"]}
    slots={r["id"]:r for r in data["slots"]}
    order = orders.get(body.order)
    if not order:
        raise HTTPException(422, "Заказ отсутствует в выборке")
    related = [d for d in docs if d["order"] == body.order]
    if len(related) != body.revision:
        raise HTTPException(409, "Заказ изменён в другой вкладке. Обнови страницу и проверь остаток заказа.")
    by_line = {line["id"]: line for line in order["lines"]}
    left = {key: line["qty"] for key, line in by_line.items()}
    balances = {p["id"]:catalog.opening(data,p,order["store"]) for p in data["products"]}
    catalog.require(body.serial==data["serial"],"Справочники изменились. Обнови страницу и сверь данные перед проведением.",409)
    _, delta, _ = stock_book(data,docs)
    for pid, opening in balances.items():
        if opening is not None:
            balances[pid] = round(opening + delta[pid,order["store"]],6)
    for doc in related:
        for item in doc["items"]:
            left[item["line"]] -= item["qty"]
        for line in doc["shortages"]:
            left[line] = 0
    movements = []
    for item in body.items:
        if item.line not in by_line:
            raise HTTPException(422, "Товар отсутствует в заказе")
        pid = by_line[item.line]["product"]
        if item.barcode not in products[pid]["barcodes"]:
            raise HTTPException(422, "Штрихкод не соответствует товару")
        slot = slots.get(item.slot)
        if not slot or slot.get("archived") or not item.address.strip() or slot["store"] != order["store"] or item.address not in (slot["name"], slot["barcode"]):
            raise HTTPException(422, "Нужна ячейка склада приёмки")
        if not item.batch.strip():
            raise HTTPException(422, "Укажи фабричную партию")
        left[item.line] -= item.qty
        if left[item.line] < 0:
            raise HTTPException(409, "Количество превышает остаток по заказу")
        # An absent report row is unknown. Preserve it instead of inventing a zero.
        before = balances.get(pid)
        after = None if before is None else before + item.qty
        balances[pid] = after
        movements.append((item.line, pid, item.batch.strip(), item.slot, item.qty, item.barcode, before, after))
    catalog.require(len(body.shortages)==len(set(body.shortages)),"Недовоз отмечен дважды")
    gaps = {}
    for line in body.shortages:
        if left.get(line, 0) <= 0:
            raise HTTPException(422, "Проверь отмеченный недовоз")
        gaps[line] = left[line]
    return movements, gaps


@app.post("/api/receipts")
def post(body: Receipt):
    key = str(body.request)
    payload = body.model_dump_json(exclude={"note"} if not body.note else set())
    with closing(connection()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        past = db.execute("SELECT id, payload FROM receipts WHERE request=?", (key,)).fetchone()
        if past:
            if past["payload"] != payload:
                raise HTTPException(409, "Этот запрос уже обработан с другими данными")
            return {"id": past["id"], **state(db)}
        data=catalog.materialize(db,snapshot)
        movements, gaps = check_receipt(body,documents(db),data)
        now = datetime.now(ZoneInfo("Europe/Moscow")).strftime("%d.%m.%Y %H:%M")
        rid = db.execute("INSERT INTO receipts(request,payload,purchase,created,shortages) VALUES(?,?,?,?,?)",
                         (key, payload, body.order, now, json.dumps(gaps))).lastrowid
        db.executemany("""
            INSERT INTO movements(receipt,line,product,batch,slot,qty,barcode,before,after)
            VALUES(?,?,?,?,?,?,?,?,?)
        """, [(rid, *movement) for movement in movements])
        order=catalog.get(data["orders"],body.order)
        involved={r["product"] for r in order["lines"]}
        used={r.slot for r in body.items}
        labels=dict(
            store=catalog.get(data["stores"],order["store"])['name'],
            supplier=catalog.get(data["companies"],order["supplier"])['name'],
            products={p["id"]:p["article"] or p["code"] or p["name"] for p in data["products"] if p["id"] in involved},
            slots={s["id"]:s["name"] for s in data["slots"] if s["id"] in used})
        db.execute("INSERT INTO proofs(receipt,actor,labels) VALUES(?,?,?)",
                   (rid,actor.get(),json.dumps(labels,ensure_ascii=False)))
        return {"id":rid, **state(db)}


# Amendments are append-only. Reading the latest version never changes the initial
# document, moves the original posting time or re-applies the whole imported record.
class RevisedLine(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    product: UUID
    qty: Union[StrictInt, StrictFloat] = Field(gt=0, le=10000000)
    batch: str = Field(default="", max_length=60)
    source: Optional[UUID] = None
    target: Optional[UUID] = None


class Amendment(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request: UUID
    revision: int = Field(ge=0, strict=True)
    status: Optional[str] = Field(default=None, max_length=100)
    note: Optional[str] = Field(default=None, max_length=500)
    lines: Optional[list[RevisedLine]] = Field(default=None, min_length=1, max_length=500)
    src: Optional[UUID] = None
    dst: Optional[UUID] = None
    reason: Optional[str] = Field(default=None, max_length=100)
    serial: Optional[int] = None
    receipts: Optional[int] = None
    sequence: Optional[int] = None


def lookup(data, docs, kind, uid):
    if kind == 'supply':
        group = docs
    elif kind == 'purchaseorder':
        group = data['orders']
    else:
        group = data['operations'] + data.get("archiveDocs", {}).get("docs", [])
    found = next((r for r in group if str(r['id']) == uid and r.get('kind',kind) == kind), None)
    catalog.require(found is not None, "Документ не найден.", 404)
    return found


def base_document(db, kind, uid):
    if kind == "supply":
        records = documents(db, original=True)
    else:
        records = []
    initial = dict(snapshot, operations=[])
    if kind == "purchaseorder":
        initial["orders"] = [dict(o, **snapshot.get("context",{}).get("orders",{}).get(o["id"],{}))
                             for o in snapshot["orders"]]
    category = "orders" if kind == "purchaseorder" else "operations"
    row = db.execute("SELECT * FROM revisions WHERE kind=? AND uid=? AND version=1",(category,uid)).fetchone()
    if row and kind != 'supply':
        initial[category] = [dict(json.loads(row["payload"]), updated=row["changed"], actor=row["actor"], version=1)]
    return lookup(initial, records, kind, uid)


@app.get("/api/document/{kind}/{uid}")
def document_history(kind: str, uid: str):
    with closing(connection()) as db:
        db.execute("BEGIN")
        original = base_document(db,kind,uid)
        result = [dict(record=original, actor=original.get("actor"), version=0,
                       changed=original.get("updated") or original.get("created") or original.get("date"))]
        for row in db.execute("SELECT * FROM revisions WHERE kind='amendments' AND uid=? ORDER BY seq", (kind+":"+uid,)):
            result.append(dict(record=json.loads(row["payload"])["record"], actor=row["actor"],
                               version=row["version"], changed=row["changed"]))
        return result


def signed_archive(doc):
    for i in doc["items"]:
        for wh, side, sign in (("src","source",-1),("dst","target",1)):
            if doc[wh]:
                yield (i["product"],doc[wh],i[side] or doc[wh]), sign*i["qty"]


def amend_archive(data, original, old, body):
    require = catalog.require
    kind = old['kind']
    src, dst = str(body.src or ""), str(body.dst or "")
    require((bool(src),bool(dst))==(kind!="enter",kind!="loss"), "Проверь склады.")
    result = dict(old, src=src, dst=dst, items=[])
    for sid, field in ((src,"srcName"), (dst,"dstName")):
        if sid:
            result[field] = catalog.get(data["stores"],sid)["name"]
    for ix, line in enumerate(body.lines):
        pid = str(line.product)
        p = catalog.get(data["products"],pid)
        qty = line.qty
        unit = data["stockReport"]["units"].get(pid, "шт" if p.get("local") else "")
        require(unit and p["kind"] != "service" and not line.batch and round(qty,3) == qty and
                (unit in FRACTIONAL_UNITS or int(qty)==qty), f"Строка {ix+1}. Проверь товар и количество.")
        row = dict(product=pid,qty=qty,label=p["article"] or p["name"],article=p["article"],name=p["name"])
        for sid, side in ((src,"source"),(dst,"target")):
            cell = str(getattr(line,side) or "")
            require(not cell or sid, "Лишний адрес.")
            if cell:
                slot = catalog.get(data["slots"],cell)
                require(slot["store"]==sid,"Ячейка не принадлежит складу.")
                row[side+"Name"] = slot["name"]
            elif sid and catalog.get(data["stores"],sid)["count"]:
                # Missing placement in the original is not permission to create a new one.
                field = "src" if side == "source" else "dst"
                require(any(i['product']==pid and not i[side] and old[field]==sid for i in old["items"]),
                        f"Строка {ix+1}. Выбери адрес на складе.")
            row[side] = cell
        require(src != dst or row["source"] != row["target"], "Исходный и конечный адрес совпадают.")
        prev = old["items"][ix] if ix < len(old["items"]) else {}
        if prev.get("id") and prev["product"] == pid:
            row["id"] = prev["id"]
        result["items"].append(row)
    diff = defaultdict(float)
    if original.get("inOpening"):
        for doc, sign in ((original,-1),(result,1)):
            for key,n in signed_archive(doc):
                diff[key] += sign*n
    result["correction"] = [dict(product=pid,store=s,slot=a,batch="",qty=round(n,6))
                            for (pid,s,a),n in diff.items() if round(n,6)]
    return result


def amend_local(data, docs, old, body):
    kind = old["kind"]
    def address(key,store):
        addresses = {getattr(l,key) for l in body.lines}
        if not store:
            catalog.require(addresses=={None}, "Лишний адрес.")
            return None
        catalog.require(len(addresses)==1, "Выбери один адрес для всех строк.")
        slot = str(next(iter(addresses)) or store)
        cell = catalog.get(data["stores" if slot==str(store) else "slots"],slot)
        return Scan(store=store,slot=slot,scan=cell.get("barcode") or cell["name"])
    # Validate the replacement at the original position in the posting sequence.
    prefix = data["operations"][:data["operations"].index(old)]
    earlier = [r for r in docs if r["id"]<=old["receipts"]]
    rows = []
    for ix,l in enumerate(body.lines,1):
        prev = next((i for i in old["items"] if i["line"]==ix and i["product"]==str(l.product)),{})
        code = prev.get("barcode","")
        if code not in catalog.get(data["products"],str(l.product))["barcodes"]:
            code = ""
        rows.append(StockLine(product=l.product,barcode=code,manual=not code,qty=l.qty,batch=l.batch))
    replacement = Operation(id=old["id"],kind=kind,serial=data["serial"],sequence=len(prefix),
                            receipts=len(earlier),source=address("source",body.src),target=address("target",body.dst),
                            reason=body.reason if body.reason is not None else old["reason"],
                            note=old.get("note","") if body.note is None else body.note,lines=rows)
    new = make_operation(dict(data, operations=prefix),earlier,replacement)
    return dict(old, items=new["items"],source=new["source"],target=new["target"],
                reason=new["reason"],correction=True)


def recalculate(data, docs):
    """Recompute display balances in posting order. Never mutate initial snapshot rows."""
    report = data.get("stockReport",{})
    goods = {p['id']:p for p in data["products"]}
    warehouses = {o["id"]:o["store"] for o in data["orders"]}
    qty, cells = {}, {}
    def step(i, sid):
        pid, slot = i["product"], i["slot"]
        if (pid,sid) not in qty:
            qty[pid,sid] = catalog.opening(data,goods[pid],sid)
        before = qty[pid,sid]
        if before is None:
            return
        start = before if sid==slot and sid in PLAIN_STORES else report.get("slots",{}).get(slot,{}).get(pid,0)
        prev = cells.get((pid,slot),start)
        cells[pid,slot] = round(prev+i["qty"],6)
        qty[pid,sid] = round(before+i["qty"],6)
        i.update(before=before,after=qty[pid,sid],cellBefore=prev,cellAfter=cells[pid,slot])
    for d in data.get("archiveDocs",{}).get("docs",[]):
        for i in d.get("correction",[]):
            step(i,i["store"])
    receipts = list(reversed(docs))
    n = 0
    for d in [*data["operations"],dict(receipts=len(docs),items=[])]:
        while n < d["receipts"]:
            receipt = receipts[n]
            for i in receipt["items"]:
                step(i,warehouses[receipt["order"]])
            n += 1
        for i in d["items"]:
            step(i,i["store"])


def verify_replacement(before, after, docs, new):
    # The origin of every outbound pick must still exist. This also protects
    # transfers out of a lot that has already been used by a subsequent loss.
    prev, delta0, _ = stock_book(before,docs)
    current, delta, _ = stock_book(after,docs)
    report = after["stockReport"]
    def safe(ok):
        catalog.require(ok, "Недостаточно свободного остатка или товар уже использован в другом документе. Проверь движения.",409)
    for key in set(prev)|set(current):
        for origin,n in current[key].items():
            safe(n >= min(0,prev[key].get(origin,0)))
    goods = {p["id"]:p for p in after["products"]}
    for pid,sid in set(delta)|set(delta0):
        if round(delta[pid,sid]-delta0[pid,sid],6) >= 0:
            continue
        start = catalog.opening(after,goods[pid],sid)
        reserve = (report["values"][pid][report["stores"].index(sid)][1]
                   if pid in report["values"] and sid in report["stores"] else 0)
        safe(start is not None and reserve >= 0 and round(start + delta[pid,sid]-reserve,6)>=0)
    recalculate(before,docs)
    recalculate(after,docs)
    for previous,following in zip(before["operations"],after["operations"]):
        if following["id"] == new["id"]:
            continue
        for a,b in zip(previous["items"],following["items"]):
            if b["qty"] < 0 and b["after"] < a["after"]:
                pid,sid = b["product"],b["store"]
                reserve = (report["values"][pid][report["stores"].index(sid)][1]
                           if pid in report["values"] and sid in report["stores"] else 0)
                safe(b["after"] >= reserve)
            safe(b["cellAfter"] >= min(a["cellAfter"],0))


@app.post("/api/document/{kind}/{uid}")
def amend(kind: str, uid: str, body: Amendment):
    require = catalog.require
    if kind in PREFIX:
        require(kind in permissions(),"Нет прав на изменение документа.",403)
    else:
        require(kind in ("supply","purchaseorder") and (not USERS or actor.get() in ("max","damir")),
                "Нет прав на изменение документа.",403)
    key = kind+":"+uid
    digest = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
    with closing(connection()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        data, docs = catalog.materialize(db,snapshot), documents(db)
        old = lookup(data,docs,kind,uid)
        for r in db.execute("SELECT actor,payload FROM revisions WHERE kind='amendments' AND uid=?", (key,)):
            rec = json.loads(r["payload"])
            if rec["request"]==str(body.request):
                require(r["actor"]==actor.get() and rec["digest"]==digest, "Повтор с другими данными.",409)
                return state(db)
        require(body.revision==old.get("revision",0),"Документ уже изменили. Обнови данные и сверь новую версию.",409)
        new = dict(old)
        if body.lines is not None:
            require(kind in PREFIX,"В этом документе недоступно изменение строк.")
            require((body.serial,body.receipts,body.sequence)==(data["serial"],len(docs),len(data["operations"])),
                    "Склад изменился. Обнови данные и повтори проверку.",409)
            if "posted" in old:
                new = amend_archive(data,base_document(db,kind,uid),old,body)
            else:
                new = amend_local(data,docs,old,body)
        if body.status is not None and body.status != old.get("status",""):
            require(body.status in data.get("context",{}).get("states",{}).get(kind,[]), "Статус не использовался для этого вида документа.")
            new["status"] = body.status
        if body.note is not None:
            require(new.get("reason")!="Другое основание" or body.note,"Укажи комментарий к основанию.")
            new["note"] = body.note
        require(new!=old,"Нет изменений.")
        new.pop("revision",None)
        payload = dict(id=key,request=str(body.request),digest=digest,record=new)
        catalog.commit(db,"amendments",payload,body.revision,actor.get())
        if body.lines is not None:
            verify_replacement(data,catalog.materialize(db,snapshot),docs,new)
        return state(db)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8776, access_log=False)
