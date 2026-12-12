"""Ночная сверка статусов: что ждёт отгрузки и что уже уехало.

Днём выгрузка тянет окно целиком и статусы приходят вместе с заданиями. Но у
двух групп статус живёт дальше нашего последнего прохода: «Ожидают отгрузки» и
«Отгружены». Заказ мог уехать, доставиться или отмениться, а у нас держится
складская отметка — и он остаётся на вкладке, где его уже нет на площадке.

Сверяем раз в сутки, ночью: заказы FBS обеих площадок и поставки WB. Наружу
ничего не пишем, только читаем и правим свою базу.
"""

import statuses as statuses_mod
from db import (
    SHIP_KEEP_DAYS,
    get_setting,
    set_setting,
    init_db,
    list_cabinets,
    list_open_shipments,
    run_lock,
    set_shipment_status,
    set_shipment_scanit,
    record_sync,
    lock_name,
    prune_old_shipments,
)
from net import OZON_BASE, ozon_headers, req
from orders_pull import ozon_list, since_days
from shipments_pull import pull_ozon_get, wb_statuses

# Площадка ушла вперёд — складская отметка больше не главная
DONE = (statuses_mod.SHIPPED, statuses_mod.PICKUP, statuses_mod.DELIVERED, statuses_mod.CANCELLED)
WATCH = ("new", "assembling", "ready", "shipped", "pickup")
# Потолок на одиночные запросы: те, кого не было в списке площадки, спрашиваем
# поштучно, и упереться в это на всю ночь не хочется
OZON_CAP = 300


def _changed(row, status, group):
    return (row["status"] or "") != (status or "") or (row["status_group"] or "") != (group or "")


def check_wb(cab, live=False, status_cache=None):
    fresh_saved = 0
    if live and status_cache is None:
        import json
        from db import get_setting, get_client_by_id
        health = json.loads(get_setting('sync:%s:fbs' % cab['id']) or '{}')
        # Only connected, previously verified FBS cabinets enter the quick poll.
        # Inaccessible/never-connected cabinets are not probed by this new path.
        if health.get('success'):
            from orders_pull import pull_wb_new
            from shipments_pull import stage_wb_new
            fresh = pull_wb_new(cab['token'], strict=True)
            fresh_saved = stage_wb_new(get_client_by_id(cab['client_id']), cab, fresh)
            record_sync(cab['id'], 'fbs_new', count=len(fresh))
    rows = list_open_shipments(cab["id"], kind="fbs", groups=WATCH)
    if not rows:
        return 0, 0
    ids = [str(r["ext_id"]) for r in rows]
    # Ответы этого же ручного прохода используем повторно, но складские
    # отметки всё равно сверяем. Старые рабочие заказы добираем у площадки.
    found = {i: status_cache[i] for i in ids if i in (status_cache or {})}
    missing = [i for i in ids if i not in found]
    if missing:
        found.update(wb_statuses(cab["token"], missing, strict=True))
    if not found:
        return len(rows), 0
    fixed = 0
    for row in rows:
        info = found.get(str(row["ext_id"]))
        if not info:
            continue
        status = statuses_mod.wb_text(info.get("supplier"), info.get("wb"))
        group = statuses_mod.wb_group(info.get("supplier"), info.get("wb"))
        stale = _changed(row, status, group) or (group in DONE and (row["work_state"] or ""))
        if not stale:
            continue
        set_shipment_status(row["id"], status, group, clear_work=group in DONE and not (
            row["work_state"] == "ready" and info.get("wb") == "waiting" and info.get("supplier") == "complete"))
        fixed += 1
    return len(rows), fixed + fresh_saved


def clear_ozon_work(row, group):
    # Отметку «готово к отгрузке» снимает склад или конечный статус площадки.
    return group in DONE and not (group == statuses_mod.SHIPPED and row["work_state"] == statuses_mod.READY)


def check_ozon_live(cab, status_cache=None):
    """Сверка заказов, которые склад ещё держит в работе. Список FBS не трогаем.

    Список раз в пять минут по всем кабинетам и закрыл метод: Ozon перестал
    отдавать новые заказы. Точечный запрос одного отправления в этот лимит не входит.
    """
    import time

    rows = list_open_shipments(cab["id"], kind="fbs", groups=("new", "assembling", "ready"))
    cursor_key = "ozon-live:cursor:%s" % cab["id"]
    rotate = len(rows) > 15
    if rotate:
        rows = sorted(rows, key=lambda r: r["id"])
        cursor = int(get_setting(cursor_key) or 0)
        rows = ([r for r in rows if r["id"] > cursor] +
                [r for r in rows if r["id"] <= cursor])[:15]
    if not rows:
        return 0, 0
    headers = ozon_headers(cab["client_id_ext"], cab["token"])
    fixed = 0
    incomplete = []
    for row in rows:
        result = (status_cache or {}).get(str(row["ext_id"]))
        if result is None:
            time.sleep(0.4)
            r = req(
                "POST",
                OZON_BASE + "/v3/posting/fbs/get",
                headers=headers,
                json={"posting_number": row["ext_id"]},
            )
            if r.status_code == 429:
                raise RuntimeError("Ozon: точечная проверка, HTTP 429")
            if r.status_code != 200:
                incomplete.append("HTTP %s" % r.status_code)
                continue
            result = (r.json() or {}).get("result") or {}
        if rotate:
            set_setting(cursor_key, str(row["id"]))
        raw = result.get("status") or ""
        if result.get("posting_number") != row["ext_id"] or raw not in statuses_mod.OZON:
            incomplete.append("номер или статус не подтверждён")
            continue
        qr_updated = set_shipment_scanit(row['id'], result.get('scanit'))
        status = statuses_mod.ru(raw)
        group = statuses_mod.ozon_group(raw)
        track = result.get("tracking_number") or row["track"] or ""
        if not _changed(row, status, group) and not (clear_ozon_work(row, group) and row["work_state"]):
            if not (group == statuses_mod.READY and (row["work_state"] or "") == statuses_mod.ASSEMBLING):
                fixed += qr_updated
                continue
        set_shipment_status(row["id"], status, group, clear_work=clear_ozon_work(row, group), track=track)
        if group == statuses_mod.READY and (row["work_state"] or "") == statuses_mod.ASSEMBLING:
            from db import set_work_state

            set_work_state([row["id"]], statuses_mod.READY)
        fixed += 1
    if incomplete:
        raise RuntimeError("Ozon: не сверено %s отправлений (%s)" % (len(incomplete), ", ".join(sorted(set(incomplete)))))
    return len(rows), fixed


def check_ozon(cab, live=False, status_cache=None):
    """Ночью статусы одним списком. Днём список не зовём: он уже отказывал.

    В работе и в пути у площадок больше четырёх тысяч отправлений. Ручка `get`
    отдаёт одно за запрос, а `list` — сотню. Днём хватает точечной сверки тех,
    кто ещё на сборке.
    """
    if live:
        return check_ozon_live(cab, status_cache=status_cache)
    from db import get_client_by_id
    from shipments_pull import same_ozon, handle_ozon
    client = get_client_by_id(cab['client_id'])
    rows = list_open_shipments(cab["id"], kind="fbs", groups=WATCH)
    if not rows:
        return 0, 0
    headers = ozon_headers(cab["client_id_ext"], cab["token"])
    listed = ozon_list(OZON_BASE + "/v4/posting/fbs/list", headers, since_days(SHIP_KEEP_DAYS), strict=True)
    found = {}
    for post in listed:
        if isinstance(post, dict) and post.get("posting_number"):
            found[str(post["posting_number"])] = post
    fixed = 0
    late = 0
    incomplete = False
    for row in rows:
        post = found.get(str(row["ext_id"]))
        if post is None:
            if late >= OZON_CAP:
                incomplete = True
                continue
            late += 1
            try:
                post = pull_ozon_get(headers, "fbs", str(row["ext_id"]), strict=True) or {}
            except Exception as exc:
                incomplete = True
                print("ozon %s не ответил: %s" % (row["ext_id"], exc))
                continue
        raw = (post or {}).get("status") or ""
        if not raw or raw not in statuses_mod.OZON:
            incomplete = True
            continue
        status = statuses_mod.ru(raw)
        group = statuses_mod.ozon_group(raw)
        track = post.get("tracking_number") or row["track"] or ""
        stale = (
            _changed(row, status, group)
            or track != (row["track"] or "")
            or (clear_ozon_work(row, group) and row["work_state"])
        )
        try:
            composition_changed = not same_ozon(row, post)
            if composition_changed:
                handle_ozon(client, cab, 'fbs', [post], headers)
        except (ValueError, RuntimeError):
            incomplete = True
            continue
        if not stale:
            fixed += int(composition_changed)
            continue
        set_shipment_status(row["id"], status, group, clear_work=clear_ozon_work(row, group), track=track)
        fixed += 1
    if incomplete:
        raise RuntimeError("Ozon: часть рабочих отправлений не удалось сверить")
    return len(rows), fixed


def check_supplies():
    """Поставки WB: состав, точка сдачи, закрытые на площадке."""
    import supply_flow

    try:
        return supply_flow.sync_open()
    except Exception as exc:
        print("поставки WB: %s" % exc)
        return {"found": 0, "notes": [str(exc)]}


def run(blocking=True):
    init_db()
    with run_lock(blocking=blocking):
        return _run()


def _run(client_id=None, live=False, status_cache=None):
    seen, fixed, notes = 0, 0, []
    for cab in list_cabinets():
        if not cab["active"] or not cab["token"] or (client_id and cab["client_id"] != int(client_id)):
            continue
        if cab["marketplace"] not in ("wb", "ozon"):
            continue
        try:
            with run_lock(name=lock_name(cab["client_id"]), blocking=False):
                check = check_wb if cab["marketplace"] == "wb" else check_ozon
                cached = (status_cache or {}).get(cab["id"])
                n, k = check(cab, live=live, status_cache=cached) if cached is not None else check(cab, live=live)
                record_sync(cab["id"], "statuses", count=n)
        except BlockingIOError:
            continue
        except Exception as exc:
            err = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
            record_sync(cab["id"], "statuses", error=err)
            notes.append("Кабинет %s: %s" % (cab["id"], err))
            continue
        seen += n
        fixed += k
    prune_old_shipments()
    if not live:
        check_supplies()
    print("сверка: проверено %s, поправлено %s, ошибок %s" % (seen, fixed, len(notes)), flush=True)
    return {"seen": seen, "fixed": fixed, "notes": notes}


def run_live(client_id=None, status_cache=None):
    init_db()
    with run_lock(name="ff-live-statuses", blocking=False):
        return _run(client_id=client_id, live=True, status_cache=status_cache)


if __name__ == "__main__":
    print(run())
