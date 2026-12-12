"""Панель фулфилмента: приёмка, учёт, счета. Вместо Google Таблиц."""

import base64
import hashlib
import hmac
import io
import os
import threading
import time
from urllib.parse import quote

from fastapi import BackgroundTasks, Body, Cookie, FastAPI, HTTPException, Query, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from ms import order_app_url
from db import (
    assembly_counts,
    sync_health,
    catalog_card,
    delete_intake_row,
    delete_intake_rows,
    find_wb_supplies,
    get_cabinet,
    get_invoice,
    get_shipments_by_ids,
    init_db,
    list_assembly,
    list_assembly_supply_exts,
    list_clients,
    list_cabinets,
    list_intake,
    list_invoice_positions,
    list_invoices,
    list_shipments,
    list_supplies,
    list_supply_shipments,
    list_wb_boxes,
    list_wb_supplies,
    overview_stats,
    set_work_state,
    settle_delivered_orders,
    status_label,
)
from db import QUEUE_STATES
from net import env_opt

APP_DIR = os.path.dirname(os.path.abspath(__file__))
UI_DIR = os.path.join(APP_DIR, "webui")
DAY = 86400

app = FastAPI(title="ff-panel", docs_url=None, redoc_url=None)
_lock = threading.Lock()

if os.path.isdir(UI_DIR):
    app.mount("/ui", StaticFiles(directory=UI_DIR), name="ui")



def checked_day(raw):
    from account import calculation_end
    try:
        return calculation_end(raw)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


def secret():
    value = env_opt("FF_SECRET") or env_opt("FF_WEB_TOKEN")
    if not value:
        raise HTTPException(status_code=503, detail="Ключ сессии не настроен")
    return value.encode()


def col(row, name, default=""):
    """Колонка строки, которой может не быть: запросы отдают разный набор полей."""
    if row is None:
        return default
    return (row[name] if name in row.keys() else default) or default


def dropoff_of(row):
    """Куда везти, габарит и предупреждение по точке сдачи — одним набором.

    Адрес берём от выбранной точки, а не из габарита: в карточке поставки WB
    отдаёт только её id, адрес лежит в справочнике `wb_points`.
    """
    import statuses
    from supply_flow import point_address

    flag = col(row, "pickup_allowed")
    point = col(row, "shipping_point")
    cargo = col(row, "cargo_type")
    return {
        "office": statuses.dropoff(cargo, flag, point, point_address(point)),
        "pickup": statuses.to_pickup(cargo, flag, point),
        "cargo": statuses.cargo_label(cargo, flag, point),
        "warn": statuses.dropoff_warning(col(row, "state", "open"), flag, point),
        "point_id": str(point or ""),
        "shipping_dt": col(row, "shipping_dt"),
    }


def users():
    """FF_USERS=глеб:пароль,максим:пароль"""
    out = {}
    for part in env_opt("FF_USERS").split(","):
        if ":" not in part:
            continue
        login, password = part.split(":", 1)
        login = login.strip()
        if login and password.strip():
            out[login.lower()] = password.strip()
    return out


def sign(login, until):
    body = "%s|%s" % (login, until)
    mac = hmac.new(secret(), body.encode(), hashlib.sha256).hexdigest()[:32]
    raw = "%s|%s" % (body, mac)
    return base64.urlsafe_b64encode(raw.encode()).decode()


def unsign(token):
    try:
        raw = base64.urlsafe_b64decode((token or "").encode()).decode()
        login, until, mac = raw.split("|")
    except Exception:
        return None
    if not hmac.compare_digest(mac, hmac.new(secret(), ("%s|%s" % (login, until)).encode(), hashlib.sha256).hexdigest()[:32]):
        return None
    if not until.isascii() or not until.isdecimal() or len(until) > 12 or int(until) < int(time.time()):
        return None
    return login


def who(session):
    login = unsign(session)
    if not login or login not in users():
        raise HTTPException(status_code=401, detail="нужен вход")
    return login


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/")
def index():
    path = os.path.join(UI_DIR, "index.html")
    if not os.path.exists(path):
        return JSONResponse({"ok": False, "msg": "панель не собрана"}, status_code=500)
    return FileResponse(path)


@app.post("/api/login")
def login(resp: Response, data: dict = Body(...)):
    table = users()
    name = str(data.get("login") or "").strip().lower()
    password = str(data.get("password") or "")
    if not table:
        raise HTTPException(status_code=500, detail="не заданы пользователи")
    if name not in table or not hmac.compare_digest(table[name].encode(), password.encode()):
        raise HTTPException(status_code=401, detail="неверный логин или пароль")
    token = sign(name, int(time.time()) + 30 * DAY)
    resp.set_cookie("ff_session", token, max_age=30 * DAY, httponly=True, secure=True, samesite="lax")
    return {"ok": True, "login": name}


@app.post("/api/logout")
def logout(resp: Response):
    resp.delete_cookie("ff_session")
    return {"ok": True}


@app.get("/api/me")
def me(ff_session: str = Cookie(default="")):
    return {"login": who(ff_session)}


@app.get("/api/clients")
def clients(ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    active_cabs = {}
    for cab in list_cabinets():
        if cab["active"]:
            active_cabs[cab["client_id"]] = active_cabs.get(cab["client_id"], 0) + 1
    out = []
    for row in list_clients():
        if not row["active"]:
            continue
        out.append(
            {
                "id": row["id"],
                "code": row["code"],
                "name": row["name"],
                "tariff_storage": row["tariff_storage"],
                "tariff_pick": row["tariff_pick"],
                "active_cabinets": active_cabs.get(row["id"], 0),
            }
        )
    return {"clients": out}


@app.get("/api/clients/lookup")
def client_lookup(inn: str, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from agents_sync import lookup_company
    try:
        return {"ok": True, **lookup_company(inn)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception:
        raise HTTPException(status_code=503, detail="Не удалось проверить ИНН. Повтори поиск перед созданием")


@app.post("/api/clients")
def client_create(data: dict, background_tasks: BackgroundTasks, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from agents_sync import onboard_client, warm_onboard_catalog
    try:
        result = onboard_client(data)
        if result.get("id"):
            import json
            from db import set_setting
            set_setting("client:catalog-job:%s" % result["id"], json.dumps({"state": "queued"}))
            background_tasks.add_task(warm_onboard_catalog, result["id"])
        return {"ok": True, **result}
    except BlockingIOError:
        raise HTTPException(status_code=409, detail="Сейчас обновляются клиенты. Сохрани форму и повтори добавление после обновления")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception:
        raise HTTPException(status_code=503, detail="Создание не подтверждено. Данные формы сохранены. Повтори поиск по ИНН: если карточка появилась, выбери её и заверши подключение")


@app.get("/api/clients/{client_id}/catalog-status")
def client_catalog_status(client_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    import json
    from db import get_setting, get_client_by_id
    if not get_client_by_id(client_id):
        raise HTTPException(status_code=404, detail="контрагент не найден")
    return {"ok": True, **json.loads(get_setting("client:catalog-job:%s" % client_id) or '{"state":"unknown"}')}


@app.get("/api/overview")
def overview(
    client_id: int = 0,
    date_from: str = "",
    date_to: str = "",
    ff_session: str = Cookie(default=""),
):
    who(ff_session)
    init_db()
    from account import lot_rows, totals

    stock = totals(lot_rows(client_id=client_id or None))
    data = overview_stats(client_id=client_id or None, day_from=date_from, day_to=date_to)
    return {"stock": stock, **data}


@app.get("/api/intake")
def intake_list(ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from ms import TRACKING_LABELS

    rows = [
        {
            "id": r["id"],
            "client_id": r["client_id"],
            "client": r["client_name"],
            "barcode": r["barcode"],
            "article": r["article"],
            "name": r["name"],
            "marketplace": r["marketplace"],
            "gtin": r["gtin"],
            "tracking": r["tracking_type"],
            "liters": r["liters"],
            "dims": (r["dims"] if "dims" in r.keys() else "") or "",
            "pick_rate": r["pick_rate"] if "pick_rate" in r.keys() else None,
            "tariff": r["tariff"] if "tariff" in r.keys() else None,
            "qty": r["qty"],
            "state": r["state"],
            "note": r["note"],
            "supply_id": r["supply_id"] if "supply_id" in r.keys() else None,
            "supply": (r["supply_number"] if "supply_number" in r.keys() else "") or "",
        }
        for r in list_intake(states=QUEUE_STATES)
    ]
    return {"rows": rows, "kinds": TRACKING_LABELS}


@app.post("/api/intake/registry")
def intake_registry(data: dict = Body(...), ff_session: str = Cookie(default="")):
    login = who(ff_session)
    init_db()
    from intake import add_registry

    raw = base64.b64decode(data.get("content") or "")
    if not raw:
        raise HTTPException(status_code=400, detail="пустой файл")
    try:
        res = add_registry(
            data.get("client_id"),
            data.get("filename") or "",
            raw,
            author=login,
            refresh=bool(data.get("refresh", True)),
            pick_rate=data.get("pick_rate", data.get("tariff")),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"ok": True, **res}


@app.get("/api/intake/{row_id}/candidates")
def intake_candidates(row_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from intake import candidates

    try:
        return {"rows": candidates(row_id)}
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.post("/api/intake/{row_id}/resolve")
def intake_resolve(row_id: int, data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from intake import resolve

    try:
        row = resolve(row_id, data.get("barcode"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {
        "ok": True,
        "row": {
            "id": row["id"],
            "barcode": row["barcode"],
            "article": row["article"],
            "name": row["name"],
            "marketplace": row["marketplace"],
            "gtin": row["gtin"],
            "tracking": row["tracking_type"],
            "state": row["state"],
            "note": row["note"],
        },
    }


@app.get("/api/supplies")
def supplies(client_id: int = 0, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    return {
        "rows": [
            {
                "id": r["id"],
                "client": r["client"],
                "number": r["number"] or "",
                "contract": r["contract"] or "",
                "planned_at": r["planned_at"] or "",
                "contact": r["contact"] or "",
                "carrier": r["carrier"] or "",
                "car_plate": r["car_plate"] or "",
                "places": r["places"] or "",
                "marking": r["marking"] or "",
                "rows_total": r["rows_total"],
                "qty_total": r["qty_total"],
                "open_rows": r["open_rows"],
                "created": (r["created_at"] or "")[:16].replace("T", " "),
                "author": r["author"] or "",
            }
            for r in list_supplies(client_id=client_id or None)
        ]
    }


@app.post("/api/intake")
def intake_add(data: dict = Body(...), ff_session: str = Cookie(default="")):
    login = who(ff_session)
    init_db()
    from intake import add_many

    text = data.get("text") or data.get("barcode") or ""
    if data.get("barcodes"):
        text = "\n".join(str(x) for x in data.get("barcodes"))
    try:
        res = add_many(
            data.get("client_id"),
            text,
            liters=data.get("liters"),
            kind=data.get("kind") or "",
            author=login,
            refresh=bool(data.get("refresh", True)),
            pick_rate=data.get("pick_rate", data.get("tariff")),
            qty=data.get("qty"),
            count=bool(data.get("count")),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"ok": True, **res}


@app.post("/api/intake/file")
def intake_file(data: dict = Body(...), ff_session: str = Cookie(default="")):
    login = who(ff_session)
    init_db()
    from intake import add_many, parse_file

    raw = base64.b64decode(data.get("content") or "")
    codes = parse_file(data.get("filename") or "", raw)
    if not codes:
        raise HTTPException(status_code=400, detail="в файле нет позиций")
    try:
        res = add_many(
            data.get("client_id"),
            codes,
            liters=data.get("liters"),
            kind=data.get("kind") or "",
            author=login,
            refresh=True,
            pick_rate=data.get("pick_rate", data.get("tariff")),
            qty=data.get("qty"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"ok": True, **res}


@app.patch("/api/intake/{row_id}")
def intake_patch(row_id: int, data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from intake import patch

    try:
        row = patch(
            row_id,
            liters=data.get("liters"),
            kind=data.get("kind"),
            gtin=data.get("gtin"),
            pick_rate=data.get("pick_rate", data.get("tariff")),
            qty=data.get("qty"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {
        "ok": True,
        "row": {
            "id": row["id"],
            "state": row["state"],
            "note": row["note"],
            "gtin": row["gtin"],
            "tracking": row["tracking_type"],
            "liters": row["liters"],
            "dims": (row["dims"] if "dims" in row.keys() else "") or "",
            "pick_rate": row["pick_rate"] if "pick_rate" in row.keys() else None,
            "tariff": row["tariff"] if "tariff" in row.keys() else None,
            "qty": row["qty"],
        },
    }


@app.delete("/api/intake/{row_id}")
def intake_drop(row_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    delete_intake_row(row_id)
    return {"ok": True}


@app.post("/api/intake/drop")
def intake_drop_many(data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    ids = data.get("ids") if isinstance(data, dict) else None
    if not isinstance(ids, list):
        raise HTTPException(400, "нужен список позиций")
    return {"ok": True, "deleted": delete_intake_rows(ids)}


@app.post("/api/intake/run")
def intake_run(data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    try:
        client_id = int(data.get("client_id") or 0)
    except (TypeError, ValueError):
        client_id = 0
    if not client_id or not any(row["id"] == client_id for row in list_clients()):
        raise HTTPException(status_code=400, detail="выбери контрагента для создания товаров")
    if not _lock.acquire(blocking=False):
        return {"ok": False, "msg": "уже идёт обработка"}
    try:
        init_db()
        from intake import run

        try:
            res = run(blocking=False, client_id=client_id)
        except BlockingIOError:
            return {"ok": False, "msg": "уже идёт обработка"}
        return {"ok": True, **res}
    except Exception as exc:
        return {"ok": False, "msg": str(exc)}
    finally:
        _lock.release()


@app.post("/api/lots/accept")
def lots_accept(ff_session: str = Cookie(default="")):
    """Ручная сверка с МойСклад: какие партии уже приняли на склад."""
    who(ff_session)
    init_db()
    from accept import run

    try:
        res = run(blocking=False)
    except BlockingIOError:
        return {"ok": False, "msg": "уже идёт проверка"}
    except Exception as exc:
        return {"ok": False, "msg": str(exc)}
    return {"ok": True, **res}


def marked_flag(raw):
    val = (raw or "").strip().lower()
    if val in ("yes", "1", "marked"):
        return True
    if val in ("no", "0", "unmarked"):
        return False
    return None


@app.get("/api/lots")
def lots(client_id: int = 0, q: str = "", marked: str = "", date_to: str = "", ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from account import _lot_rows, totals, group_rows, ledger_status
    from db import run_lock

    with run_lock('billing'):
        rows = group_rows(_lot_rows(client_id=client_id or None, query=q,
                                    marked=marked_flag(marked), date_to=checked_day(date_to)))
        status = ledger_status(client_id, date_to)
        client_errors = {} if client_id else {
            cid: ledger_status(cid, date_to)['sync_error'] for cid in {r['client_id'] for r in rows}}
    return {"rows": rows, "totals": totals(rows), "client_errors": client_errors, **status}


@app.get("/api/ledger/sync-status")
def ledger_sync_status(ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from db import get_setting
    # Только завершённая сверка всего учёта, не дата движения или попытки запроса.
    return {"last_sync": get_setting("ledger:last_success") or "", "error": get_setting("ledger:last_error") or "", "summary": __import__("json").loads(get_setting("ledger:summary") or "{}")}


@app.get("/api/lots/{lot_id}/product")
def lot_product_card(lot_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    from account import lot_product
    try:
        return lot_product(lot_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/lots/{lot_id}/product")
def lot_product_save(lot_id: int, data: dict = Body(...), ff_session: str = Cookie(default="")):
    actor = who(ff_session)
    from account import ProductSaveBusy, save_lot_product
    try:
        return save_lot_product(lot_id, data, actor)
    except ProductSaveBusy:
        return JSONResponse({"code": "product_save_busy", "detail": "Ожидаем завершения текущей операции."},
                            status_code=423, headers={"Retry-After": "3"})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/calendar")
def calendar_view(
    client_id: int = 0,
    q: str = "",
    date_from: str = "",
    date_to: str = "",
    ff_session: str = Cookie(default=""),
):
    who(ff_session)
    init_db()
    from account import as_day, calendar

    try:
        return calendar(client_id=client_id or None, query=q, date_from=as_day(date_from), date_to=checked_day(date_to))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/calendar.xlsx")
def calendar_export(
    client_id: int = 0,
    q: str = "",
    date_from: str = "",
    date_to: str = "",
    ff_session: str = Cookie(default=""),
):
    who(ff_session)
    init_db()
    from account import as_day
    from export_xlsx import build_calendar

    try:
        name, raw = build_calendar(client_id=client_id or None, query=q, date_from=as_day(date_from), date_to=checked_day(date_to))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return xlsx_file(name, raw)


@app.post("/api/invoice/preview")
def invoice_preview(data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from billing import preview

    try:
        return {"ok": True, **preview(data.get("lot_ids") or [], required_invoice_day(data))}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/invoice")
def invoice_create(data: dict = Body(...), ff_session: str = Cookie(default="")):
    login = who(ff_session)
    init_db()
    from billing import create

    try:
        return {"ok": True, **create(data.get("lot_ids") or [], login, required_invoice_day(data), data.get("revision", ""))}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


def required_invoice_day(data):
    value = data.get("date_to")
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Укажи дату окончания расчёта перед выставлением счёта.")
    from account import calculation_end
    return calculation_end(value).isoformat()


def ru_day(iso):
    text = str(iso or "")[:10]
    if len(text) != 10:
        return ""
    return "%s.%s.%s" % (text[8:10], text[5:7], text[:4])


def period_label(row):
    keys = row.keys()
    a = ru_day(row["period_from"]) if "period_from" in keys else ""
    b = ru_day(row["period_to"]) if "period_to" in keys else ""
    if a and b:
        return "%s — %s" % (a, b)
    return a or b or "—"


@app.get("/api/invoices")
def invoices(client_id: int = 0, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from billing import payment_state
    rows = [
        {
            **payment_state(r),
            "id": r["id"],
            "client": r["client_name"],
            "number": r["ms_number"],
            "ms_id": r["ms_invoice_id"],
            "storage": r["storage"],
            "total": r["total"],
            "positions": r["lots_count"],
            "period": period_label(r),
            "created": (r["created_at"] or "")[:16].replace("T", " "),
            "author": r["author"],
        }
        for r in list_invoices(client_id=client_id or None)
    ]
    return {"rows": rows}


@app.get("/api/invoices/{invoice_id}")
def invoice_detail(invoice_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from billing import invoice_data
    try:
        result = invoice_data(invoice_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    result["invoice"]["period"] = period_label(result["invoice"])
    for row in result["positions"]:
        row["period"] = period_label(row)
    return result


@app.post("/api/invoices/sync")
def invoices_sync(data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    from billing import sync_invoices
    try:
        return {"ok": True, **sync_invoices(int(data.get("client_id") or 0) or None)}
    except BlockingIOError:
        return {"ok": False, "msg": "сверка счетов уже идёт"}


@app.get("/api/invoices/{invoice_id}/report.xlsx")
def invoice_report(invoice_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    from export_xlsx import build_invoice
    return xlsx_file(*build_invoice(invoice_id))


@app.get("/api/invoices/{invoice_id}/document.xlsx")
def invoice_document(invoice_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from export_xlsx import build_invoice_document
    if not get_invoice(invoice_id):
        raise HTTPException(status_code=404, detail="счёт не найден")
    try:
        return xlsx_file(*build_invoice_document(invoice_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/export.xlsx")
def export(client_id: int = 0, q: str = "", marked: str = "", date_to: str = "", ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from export_xlsx import build

    name, data = build(client_id=client_id or None, query=q, marked=marked_flag(marked), date_to=checked_day(date_to))
    return xlsx_file(name, data)


def require_warehouse_shipments(ids):
    if not isinstance(ids, list) or any(type(i) is not int or i <= 0 for i in ids):
        raise HTTPException(status_code=400, detail="Некорректный выбор отправлений. Обнови список.")
    try:
        rows = get_shipments_by_ids(ids)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if len(rows) != len(set(ids)):
        raise HTTPException(status_code=400, detail="Часть выбранных заказов уже недоступна. Обнови список.")
    if any(r['kind'] != 'fbs' for r in rows):
        raise HTTPException(status_code=400, detail="Покупательские FBO-заказы обрабатывает маркетплейс. Складские действия недоступны.")


@app.post("/api/assembly/labels")
def assembly_labels(data: dict = Body(...), ff_session: str = Cookie(default="")):
    """Один PDF с этикетками на выбранные отправления."""
    who(ff_session)
    init_db()
    import labels as labels_mod

    ids = data.get("ids") or []
    if not ids:
        raise HTTPException(status_code=400, detail="не выбраны отправления")
    require_warehouse_shipments(ids)
    mode = str(data.get("mode") or labels_mod.MODE_POSTING)
    import supply_flow

    try:
        pdf, notes, pages = supply_flow.print_assembly(ids, mode)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except labels_mod.LabelError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    name = "Этикетки_%s_%s.pdf" % (len(ids), time.strftime("%Y-%m-%d_%H-%M"))
    headers = {
        "Content-Disposition": "attachment; filename*=UTF-8''%s" % quote(name),
        # заметки отдаём заголовком: тело занято файлом, а оператору важно узнать,
        # если часть этикеток площадка не отдала
        "X-Label-Pages": str(pages),
        "X-Label-Notes": quote("; ".join(notes)),
    }
    return StreamingResponse(io.BytesIO(pdf), media_type="application/pdf", headers=headers)


def xlsx_file(name, data):
    quoted = quote(name)
    return StreamingResponse(
        io.BytesIO(data),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": "attachment; filename*=UTF-8''%s" % quoted},
    )


@app.get("/api/shipments")
def shipments_list(
    client_id: int = 0,
    q: str = "",
    mp: str = "",
    kind: str = "",
    marked: str = "",
    date_from: str = "",
    date_to: str = "",
    ff_session: str = Cookie(default=""),
):
    who(ff_session)
    init_db()
    rows = list_shipments(
        client_id=client_id or None,
        marketplace=mp,
        kind=kind,
        marked=marked_flag(marked),
        day_from=date_from,
        day_to=date_to,
        query=q,
    )
    out = []
    qty = 0
    marks = 0
    for r in rows:
        qty += float(r["qty"] or 0)
        marks += int(r["marks_count"] or 0)
        issue = r["order_error"] or r["order_result"] or "" if r["order_result"] not in ("ok", None) else ""
        ms_id = r["ms_order_id"] if not issue else None
        out.append(
            {
                "id": r["id"],
                "client": r["client_name"],
                "marketplace": r["marketplace"],
                "kind": r["kind"],
                "ext_id": r["ext_id"],
                "status": status_label(r["status"]),
                "shipped": (r["shipped_at"] or "")[:10],
                "article": r["article"],
                "barcode": r["barcode"],
                "name": r["name"],
                "qty": r["qty"],
                "marks": r["marks_count"],
                "ms_order_id": ms_id or "",
                "ms_issue": issue,
                "ms_url": order_app_url(ms_id),
            }
        )
    return {
        "rows": out,
        "totals": {
            "positions": len(out),
            "qty": round(qty, 3),
            "marks": marks,
            "without": sum(1 for r in out if not r["marks"]),
        },
    }


@app.get("/api/assembly")
def assembly(
    client_id: int = 0,
    group: str = "",
    mp: str = "",
    kind: str = "",
    article: str = "",
    q: str = "",
    since: str = "",
    until: str = "",
    ff_session: str = Cookie(default=""),
):
    who(ff_session)
    init_db()
    import statuses

    # Сданная поставка не должна оставаться во вкладке «На сборке», даже если
    # статус заданий ещё не догнал карточку. Это своя база, наружу не ходим.
    settle_delivered_orders()

    # Поставки с площадкой сверяет воркер (job_supplies каждые 5 минут). Здесь
    # только чтение своей базы: сверка стояла прямо в запросе, и каждая смена
    # статуса ждала ответа WB — с этой ноды рукопожатие часто не проходит вовсе,
    # и вкладка висела на «Загружаю вкладку…» до таймаута в 30 секунд.
    filters = dict(
        client_id=client_id or None, marketplace=mp, kind=kind, article=article, query=q, since=since, until=until
    )
    counts, total = assembly_counts(**filters)
    # без потолка строк: галка в шапке берёт всю вкладку с текущим фильтром,
    # а не первую сотню. Счётчик вкладки и таблица должны совпадать.
    rows = list_assembly(group=group, **filters)
    from db import shipment_items
    out = []
    qty = 0.0
    for r in rows:
        qty += float(r["qty"] or 0)
        out.append(
            {
                "id": r["id"],
                "client": r["client_name"],
                "marketplace": r["marketplace"],
                "kind": r["kind"],
                "ext_id": r["ext_id"],
                "status": r["status"] or "",
                "group": r["eff_group"] or "",
                "work": r["work_state"] or "",
                "accepted": (r["accepted_at"] or "").replace("T", " "),
                "deadline": (r["deadline_at"] or "").replace("T", " "),
                "article": r["article"] or "",
                "name": r["name"] or "",
                "qty": r["qty"],
                "items": shipment_items(r),
                "track": r["track"] or "",
                "warehouse": r["warehouse"] or "",
                "image": r["image"] or "",
                "marks": r["marks_count"],
                "supply": (r["supply_ext"] if "supply_ext" in r.keys() else "") or "",
                "box": (r["trbx_ext"] if "trbx_ext" in r.keys() else "") or "",
                # адрес сдачи приходит от поставки: у задания вне поставки точки
                # ещё нет, и выдумывать её по габариту нельзя
                "office": col(r, "office"),
                "cargo": statuses.cargo_kind(col(r, "cargo_type")),
                "ms_order_id": r["ms_order_id"] or "",
                "ms_url": order_app_url(r["ms_order_id"]),
            }
        )
    # Поставки WB отдельным списком: строка поставки нужна даже если её
    # задания на другой вкладке (часть ещё собирают, часть уже ждут отгрузку).
    supplies = []
    ext_ids = {r["supply"] for r in out if r["supply"]}
    if group != "new":
        ext_ids.update(list_assembly_supply_exts(group=group, **filters))
    for s in find_wb_supplies(ext_ids):
        members = list_supply_shipments(s["cabinet_id"], s["ext_id"])
        supplies.append(
            {
                "id": s["id"],
                "ext_id": s["ext_id"],
                "client": s["client_name"],
                "name": s["name"] or "",
                "state": s["state"],
                "orders": s["orders"],
                "qty": sum(float(m["qty"] or 0) for m in members),
                "boxes": s["boxes"],
                "loose": s["loose"],
                "ship_ids": [r["id"] for r in members],
                **dropoff_of(s),
                "created": (s["created_at"] or "")[:16].replace("T", " "),
            }
        )
    return {
        "rows": out,
        "supplies": supplies,
        "sync": sync_health(client_id=client_id or None, marketplace=mp),
        "groups": [
            {"code": code, "label": label, "count": counts.get(code, 0)}
            for code, label in statuses.GROUPS
        ],
        "totals": {"positions": len(out), "qty": round(qty, 3), "all": total},
        "fallback": False,
    }


def _picking_scope(rows, supplies):
    """Отмеченные поставки сужают лист. Пустой список — вся текущая выборка."""
    wanted = {str(s).strip() for s in (supplies or []) if str(s).strip()}
    if not wanted:
        return rows
    return [r for r in rows if str(r["supply_ext"] or "") in wanted]


@app.get("/api/assembly/picking.pdf")
@app.get("/api/assembly/picking.xlsx")
def assembly_picking(
    client_id: int = 0,
    group: str = "",
    mp: str = "",
    kind: str = "",
    article: str = "",
    q: str = "",
    since: str = "",
    until: str = "",
    supply: list[str] = Query(default=[]),
    ff_session: str = Cookie(default=""),
):
    """Лист подбора по текущей выборке «Заказов»: PDF A4 сразу на печать.

    Галочка на поставке сужает лист до неё. Если ни одна поставка не отмечена,
    берём весь фильтр вкладки. Старый адрес .xlsx отдаёт тот же PDF.
    """
    who(ff_session)
    init_db()
    from picking_pdf import build_picking_pdf

    rows = _picking_scope(list_assembly(
        client_id=client_id or None, group=group, marketplace=mp, kind=kind,
        article=article, query=q, since=since, until=until,
    ), supply)
    names = {r["client_name"] for r in rows}
    name, raw, pages = build_picking_pdf(rows, who=names.pop() if len(names) == 1 else "")
    return StreamingResponse(
        io.BytesIO(raw),
        media_type="application/pdf",
        headers={
            "Content-Disposition": "inline; filename*=UTF-8''%s" % quote(name),
            "X-Label-Pages": str(pages),
        },
    )


@app.post("/api/assembly/work")
def assembly_work(data: dict = Body(...), ff_session: str = Cookie(default="")):
    """Складская отметка: на сборке, собрано, отгружено. Площадку не трогает."""
    who(ff_session)
    init_db()
    ids = data.get("ids") or []
    if not ids:
        raise HTTPException(status_code=400, detail="не выбраны отправления")
    require_warehouse_shipments(ids)
    state = str(data.get("state") or "")
    import statuses

    if state and state not in statuses.GROUP_CODES:
        raise HTTPException(status_code=400, detail="неизвестное состояние %s" % state)
    return {"ok": True, "changed": set_work_state(ids, state)}


@app.post("/api/assembly/take")
def assembly_take(data: dict = Body(...), ff_session: str = Cookie(default="")):
    """«Взять в сборку»: WB уходит в поставку, Ozon получает складскую отметку.

    Своего «взять» у WB нет. Открытой поставки нет — создаём новую. Открытая
    есть — без выбора склада ничего не пишем, в ответе список, куда добавить.
    `preview` только смотрит этот список.
    """
    login = who(ff_session)
    init_db()
    import supply_flow

    ids = data.get("ids") or []
    if not ids:
        raise HTTPException(status_code=400, detail="не выбраны отправления")
    require_warehouse_shipments(ids)
    raw_choices = data.get("choices")
    choices = raw_choices if isinstance(raw_choices, dict) else None
    try:
        return {
            "ok": True,
            **supply_flow.take(ids, author=login, choices=choices, preview=bool(data.get("preview"))),
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/marking/conflicts")
def marking_conflicts(ff_session: str = Cookie(default="")):
    who(ff_session)
    import kiz
    return {"groups": kiz.wb_marks.review_conflicts(kiz.normalize_wb_code)}


@app.get("/api/assembly/{ship_id}/kiz")
def assembly_kiz_plan(ship_id: int, ff_session: str = Cookie(default="")):
    """Сколько кодов маркировки ждёт площадка по этому отправлению."""
    who(ff_session)
    init_db()
    import kiz

    try:
        return {"ok": True, **kiz.plan(ship_id)}
    except kiz.KizError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/assembly/{ship_id}/kiz/clear")
def assembly_kiz_clear(ship_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    import kiz
    try:
        return {"ok": True, **kiz.clear_ozon_marks(ship_id)}
    except kiz.KizError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


def _kiz_scan_diagnostic(ship_id, data):
    """Log bounded numeric trace only. Never log key text, marks or clipboard."""
    import json
    import logging
    import uuid
    trace = data.get("scan_trace")
    trace = trace if isinstance(trace, dict) else {}
    def number(value):
        return max(-1, min(60000, value)) if type(value) is int else -1
    events = trace.get("events")
    events = events if isinstance(events, list) else []
    safe = [[number(v) for v in row[:10]] for row in events[-800:] if isinstance(row, list)]
    codes = data.get("codes")
    codes = codes if isinstance(codes, list) else []
    shapes = [{"length": len(code), "gs": [i for i, ch in enumerate(code) if ch == "\x1d"][:8],
               "cr": code.count("\r"), "lf": code.count("\n"),
               "controls": [[i, ord(ch)] for i, ch in enumerate(code) if ord(ch) < 32 or ord(ch) == 127][:20],
               "non_ascii": [[i, ord(ch)] for i, ch in enumerate(code) if ord(ch) > 127][:20],
               "spaces": [i for i, ch in enumerate(code) if ch == " "][:20],
               "ai91": [i for i in range(len(code)) if code.startswith("91", i)][:10],
               "ai92": [i for i in range(len(code)) if code.startswith("92", i)][:10]}
              for code in codes[:20] if isinstance(code, str)]
    diagnostic_id = uuid.uuid4().hex[:12]
    payload = json.dumps({
        "id": diagnostic_id, "ship_id": ship_id, "version": number(trace.get("version")),
        "events": safe, "shapes": shapes}, separators=(",", ":"))
    logging.getLogger(__name__).warning("kiz_scan_diagnostic %s", payload)
    # /data is a persistent volume; container stdout disappears on recreation.
    try:
        from logging.handlers import RotatingFileHandler
        logger = logging.getLogger("kiz.scan.persistent")
        with _lock:
            if not logger.handlers:
                path = os.path.join(os.path.dirname(os.environ.get("FF_DB", "/data/ff.db")), "kiz-diagnostics.log")
                handler = RotatingFileHandler(path, maxBytes=2 * 1024 * 1024, backupCount=3, encoding="utf-8")
                os.chmod(path, 0o600)
                handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
                logger.addHandler(handler)
                logger.propagate = False
        logger.warning(payload)
    except Exception:
        logging.getLogger(__name__).exception("kiz_diagnostic_persist_failed id=%s", diagnostic_id)
    return diagnostic_id


@app.post("/api/assembly/{ship_id}/kiz")
def assembly_kiz_submit(ship_id: int, data: dict = Body(...), ff_session: str = Cookie(default="")):
    """Передать на площадку коды, которые склад просканировал."""
    who(ff_session)
    init_db()
    import kiz

    try:
        return {"ok": True, **kiz.submit(ship_id, data.get("codes") or [], data.get('assignments'),
                                         gtin_checked=data.get("gtin_checked") is True)}
    except kiz.KizError as exc:
        diagnostic_id = _kiz_scan_diagnostic(ship_id, data)
        raise HTTPException(status_code=400, detail=str(exc) + " · Диагностика: " + diagnostic_id)


def pdf_file(name, data, notes=(), pages=0):
    return StreamingResponse(
        io.BytesIO(data),
        media_type="application/pdf",
        headers={
            "Content-Disposition": "attachment; filename*=UTF-8''%s" % quote(name),
            "X-Label-Pages": str(pages),
            "X-Label-Notes": quote("; ".join(notes)),
        },
    )


@app.post("/api/assembly/ship")
def assembly_ship(data: dict = Body(...), ff_session: str = Cookie(default="")):
    """«Собрано»: Ozon переводим на площадке, WB отмечаем складом.

    Дробление у Ozon включено: каждое грузовое место становится отдельным
    отправлением, а склад клеит по одной наклейке на единицу товара. До этого
    шага площадка этикетку отправления не отдаёт.
    """
    who(ff_session)
    init_db()
    import supply_flow

    ids = data.get("ids") or []
    if not ids:
        raise HTTPException(status_code=400, detail="не выбраны отправления")
    require_warehouse_shipments(ids)
    try:
        return {
            "ok": True,
            **supply_flow.assemble(
                ids, split=bool(data.get("split", True)), boxes=int(data.get("boxes") or 0)
            ),
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/wb/supplies")
def wb_supplies(client_id: int = 0, state: str = "", sync: int = 1, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    import supply_flow

    notes = []
    if sync:
        # поставку могли создать руками в ЛК — например чтобы выбрать точку ПВЗ,
        # которую через API не задать. Без этой сверки она нам не видна
        try:
            notes = supply_flow.sync_open(client_id=client_id or None)["notes"]
        except Exception as exc:
            notes = ["сверка с площадкой не прошла: %s" % exc]
    return {
        "rows": [
            {
                "id": r["id"],
                "client_id": r["client_id"],
                "client": r["client_name"],
                "ext_id": r["ext_id"],
                "name": r["name"] or "",
                "state": r["state"],
                "boxes": r["boxes"],
                "orders": r["orders"],
                "loose": r["loose"],
                "created": (r["created_at"] or "")[:16].replace("T", " "),
                "delivered": (r["delivered_at"] or "")[:16].replace("T", " "),
                "author": r["author"] or "",
                **dropoff_of(r),
            }
            for r in list_wb_supplies(client_id=client_id or None, state=state)
        ],
        "notes": notes,
    }


@app.post("/api/wb/supplies")
def wb_supply_create(data: dict = Body(...), ff_session: str = Cookie(default="")):
    login = who(ff_session)
    init_db()
    import supply_flow

    if not data.get("client_id"):
        raise HTTPException(status_code=400, detail="выбери контрагента")
    try:
        return {"ok": True, **supply_flow.create_supply(data["client_id"], data.get("name") or "", login)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.get("/api/wb/supplies/{supply_id}")
def wb_supply_detail(supply_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from db import get_wb_supply

    supply = get_wb_supply(supply_id)
    if not supply:
        raise HTTPException(status_code=404, detail="поставка не найдена")
    rows = list_supply_shipments(supply["cabinet_id"], supply["ext_id"])
    return {
        "supply": {
            "id": supply["id"],
            "client_id": supply["client_id"],
            "client": supply["client_name"],
            "ext_id": supply["ext_id"],
            "name": supply["name"] or "",
            "state": supply["state"],
            "created": (supply["created_at"] or "")[:16].replace("T", " "),
            "delivered": (supply["delivered_at"] or "")[:16].replace("T", " "),
            **dropoff_of(supply),
        },
        "boxes": [
            {"id": b["id"], "ext_id": b["ext_id"], "orders": b["orders"]}
            for b in list_wb_boxes(supply["id"])
        ],
        "rows": [
            {
                "id": r["id"],
                "ext_id": r["ext_id"],
                "status": r["status"] or "",
                "article": r["article"] or "",
                "name": r["name"] or "",
                "qty": r["qty"],
                "image": r["image"] or "",
                "box": (r["trbx_ext"] or ""),
            }
            for r in rows
        ],
    }


@app.get("/api/wb/shipping-points")
def wb_shipping_points(
    client_id: int = 0,
    city: str = "",
    cargo: str = "1",
    q: str = "",
    refresh: int = 0,
    ff_session: str = Cookie(default=""),
):
    """Пункты отгрузки для выбора точки сдачи. Справочник кэширован в базе."""
    who(ff_session)
    init_db()
    import supply_flow

    try:
        return {"ok": True, **supply_flow.points(client_id or None, city, cargo, q, bool(refresh))}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/wb/supplies/{supply_id}/dropoff")
def wb_supply_dropoff(supply_id: int, data: dict = Body(...), ff_session: str = Cookie(default="")):
    """Выбрать точку сдачи поставки. `remember` делает её точкой по умолчанию контрагента."""
    who(ff_session)
    init_db()
    import supply_flow

    try:
        return {
            "ok": True,
            **supply_flow.set_dropoff(
                supply_id,
                data.get("point_id"),
                date=data.get("date") or "",
                remember=bool(data.get("remember")),
            ),
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/wb/supplies/{supply_id}/refresh")
def wb_supply_refresh(supply_id: int, ff_session: str = Cookie(default="")):
    """Перечитать поставку с площадки: состав, короба, выбранную точку сдачи."""
    login = who(ff_session)
    init_db()
    import supply_flow
    from db import get_wb_supply

    supply = get_wb_supply(supply_id)
    if not supply:
        raise HTTPException(status_code=404, detail="поставка не найдена")
    try:
        return {"ok": True, **supply_flow.refresh_from_wb(supply["cabinet_id"], supply["ext_id"], login)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/wb/supplies/{supply_id}/orders")
def wb_supply_orders(supply_id: int, data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    import supply_flow

    try:
        return {"ok": True, **supply_flow.add_orders(supply_id, data.get("ids") or [])}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/wb/supplies/{supply_id}/boxes")
def wb_supply_boxes(supply_id: int, data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    import supply_flow

    try:
        return {"ok": True, **supply_flow.make_boxes(supply_id, data.get("amount") or 1)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/wb/boxes/{box_id}/orders")
def wb_box_fill(box_id: int, data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    import supply_flow

    ids = data.get("ids") or []
    try:
        if data.get("take"):
            return {"ok": True, **supply_flow.empty_box(box_id, ids)}
        return {"ok": True, **supply_flow.fill_box(box_id, ids)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.delete("/api/wb/boxes/{box_id}")
def wb_box_drop(box_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    import supply_flow

    try:
        return supply_flow.drop_box(box_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.get("/api/wb/supplies/{supply_id}/preflight")
def wb_supply_preflight(supply_id: int, ff_session: str = Cookie(default="")):
    """Что покажем в окне «точно передаём?» перед необратимым шагом."""
    who(ff_session)
    init_db()
    import supply_flow

    try:
        return supply_flow.preflight(supply_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.post("/api/wb/supplies/{supply_id}/deliver")
def wb_supply_deliver(supply_id: int, data: dict = Body(None), ff_session: str = Cookie(default="")):
    """Передать поставку в доставку. Необратимо, поэтому только с confirm."""
    who(ff_session)
    init_db()
    import supply_flow

    body = data or {}
    try:
        return {
            "ok": True,
            **supply_flow.deliver(supply_id, confirm=bool(body.get("confirm")), force=bool(body.get("force"))),
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@app.post("/api/wb/supplies/{supply_id}/labels")
def wb_supply_labels(supply_id: int, data: dict = Body(None), ff_session: str = Cookie(default="")):
    """Печать из окна поставки: те же этикетки, плюс QR грузоместа."""
    who(ff_session)
    init_db()
    import labels as labels_mod
    import supply_flow

    body = data or {}
    mode = str(body.get("mode") or labels_mod.MODE_POSTING)
    try:
        pdf, notes, pages = supply_flow.print_labels(
            supply_id, body.get("ids") or [], mode, body.get("box_ids") or []
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except labels_mod.LabelError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return pdf_file("Этикетки_поставка_%s.pdf" % time.strftime("%Y-%m-%d_%H-%M"), pdf, notes, pages)


@app.post("/api/wb/supplies/{supply_id}/boxes.pdf")
def wb_supply_boxes_pdf(supply_id: int, data: dict = Body(None), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    import supply_flow

    try:
        pdf, notes, pages = supply_flow.boxes_pdf(supply_id, (data or {}).get("box_ids") or [])
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return pdf_file("QR_грузомест_%s.pdf" % time.strftime("%Y-%m-%d_%H-%M"), pdf, notes, pages)


@app.post("/api/wb/supplies/{supply_id}/qr.pdf")
def wb_supply_qr_pdf(supply_id: int, ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    import supply_flow

    try:
        pdf, notes, pages = supply_flow.supply_pdf(supply_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return pdf_file("QR_поставки_%s.pdf" % time.strftime("%Y-%m-%d_%H-%M"), pdf, notes, pages)


@app.post("/api/shipments/sync")
def shipments_sync(data: dict = Body(None), ff_session: str = Cookie(default="")):
    """Кнопка «Обновить отправления»: складские FBS выбранного контрагента.

    Общего замка здесь нет: он держал кнопку, пока воркер шёл по чужому клиенту.
    Замок на контрагента берёт сам проход, поэтому два склада не топчутся, а
    разные клиенты обновляются независимо.
    """
    who(ff_session)
    try:
        from shipments_pull import run

        days = min(14, max(1, int((data or {}).get("days") or 14)))
        client_id = int((data or {}).get("client_id") or 0) or None
        started = time.monotonic()
        status_cache = {}
        # FBO скрыты от склада; полная история по-прежнему идёт в фоне.
        # Кэш живёт только в этом запросе и не отдаётся браузеру.
        res = run(days=days, blocking=False, client_id=client_id, fbs_only=True, status_cache=status_cache)
        pulled = time.monotonic()
        import night_check, supply_flow
        try:
            checked = night_check.run_live(client_id=client_id, status_cache=status_cache)
            res["errors"].extend(checked["notes"])
        except BlockingIOError:
            res["notes"].append("Оперативная сверка уже выполняется")
        checked_at = time.monotonic()
        supplies = supply_flow.sync_open(client_id=client_id)
        res["errors"].extend(supplies["notes"])
        res["partial"] = bool(res["errors"])
        finished = time.monotonic()
        res["timings"] = {"shipments": round(pulled-started, 2),
                          "statuses": round(checked_at-pulled, 2),
                          "supplies": round(finished-checked_at, 2),
                          "total": round(finished-started, 2)}
        print("Обновить отправления: клиент=%s время=%s" % (client_id or "все", res["timings"]), flush=True)
        return {"ok": True, **res}
    except BlockingIOError:
        return {"ok": False, "msg": "этот контрагент уже обновляется, подожди"}
    except Exception as exc:
        return {"ok": False, "msg": str(exc)}


@app.post("/api/shipments/marks.xlsx")
def shipments_marks(data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from export_xlsx import build_marks

    ids = data.get("ids") or []
    if not ids:
        raise HTTPException(status_code=400, detail="не выбраны отправления")
    require_warehouse_shipments(ids)
    name, raw = build_marks(ids)
    return xlsx_file(name, raw)


@app.post("/api/shipments/report.xlsx")
def shipments_report(data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from export_xlsx import build_ships

    ids = data.get("ids") or []
    if not ids:
        raise HTTPException(status_code=400, detail="не выбраны отправления")
    require_warehouse_shipments(ids)
    name, raw = build_ships(ids)
    return xlsx_file(name, raw)


@app.get("/api/shipments/weekly.xlsx")
def shipments_weekly(
    client_id: int = 0,
    date_from: str = "",
    date_to: str = "",
    ff_session: str = Cookie(default=""),
):
    """Недельный отчёт клиенту: артикулы по строкам, дни по столбцам.

    Контрагент обязателен: отчёт уходит клиенту, и мешать в нём чужие артикулы
    нельзя.
    """
    who(ff_session)
    init_db()
    from db import shipped_by_day
    from export_xlsx import build_weekly

    if not client_id:
        raise HTTPException(status_code=400, detail="выбери контрагента: отчёт собирается по одному")
    if not date_from or not date_to:
        raise HTTPException(status_code=400, detail="нужен период: с какого по какое число")
    client = next((c for c in list_clients() if c["id"] == client_id), None)
    rows = shipped_by_day(client_id, date_from[:10], date_to[:10])
    try:
        name, raw = build_weekly(client["name"] if client else "", date_from[:10], date_to[:10], rows)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return xlsx_file(name, raw)


@app.post("/api/lots/report.xlsx")
def lots_report(data: dict = Body(...), ff_session: str = Cookie(default="")):
    who(ff_session)
    init_db()
    from export_xlsx import build_client_stock

    ids = data.get("ids") or []
    if not ids:
        raise HTTPException(status_code=400, detail="не выбраны позиции")
    try:
        name, raw = build_client_stock(ids, date_to=checked_day(data.get("date_to") or ""))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return xlsx_file(name, raw)


@app.post("/api/agents/sync")
def agents_sync(ff_session: str = Cookie(default="")):
    who(ff_session)
    if not _lock.acquire(blocking=False):
        return {"ok": False, "msg": "уже идёт обработка"}
    try:
        init_db()
        from agents_sync import run

        try:
            notes = run(blocking=False)
        except BlockingIOError:
            return {"ok": False, "msg": "уже идёт обработка"}
        return {"ok": True, "notes": [list(n) for n in notes]}
    except Exception as exc:
        return {"ok": False, "msg": str(exc)}
    finally:
        _lock.release()
