"""Коды маркировки: сколько их нужно площадке и передача того, что просканировал склад.

Момент сканирования диктуют сами площадки, и он у них разный:

* **Ozon** принимает экземпляры только пока отправление в `awaiting_packaging`,
  то есть **до** «Собрано». Цепочка: `v6 create-or-get` (сколько кодов нужно и
  какие `exemplar_id` заводить) → `v5 validate` → `v6 set` → `v5 status` до
  `ship_available`, и только потом `ship`.
* **Wildberries** наоборот: задание должно быть уже в поставке (статус
  `confirm`), тогда работает `PUT /api/v3/orders/{id}/meta/sgtin`.

Обе точки — это вкладка «На сборке», поэтому кнопка КиЗ живёт там.

Разделитель групп GS в коде передаём живым символом `\\x1d`: в JSON он уедет
как `\\u001d`, ровно как просит WB. Криптохвост оставляем как отдал сканер —
обрезать его нельзя, проверку кода делает площадка.
"""

import re
import json
import logging
import uuid
from collections import defaultdict

import wb_kiz_control as wb_marks

log = logging.getLogger(__name__)

import gtin_pairs
from db import get_setting, get_client_by_id, get_shipments_by_ids, get_cabinet, list_shipment_marks, replace_shipment_marks, run_lock, shipment_items
from net import OZON_BASE, WB_BASE, ozon_headers, req, wb_headers
from shipments_pull import gtin_of

OZON_CREATE = OZON_BASE + "/v6/fbs/posting/product/exemplar/create-or-get"
OZON_VALIDATE = OZON_BASE + "/v5/fbs/posting/product/exemplar/validate"
OZON_SET = OZON_BASE + "/v6/fbs/posting/product/exemplar/set"
OZON_STATUS = OZON_BASE + "/v5/fbs/posting/product/exemplar/status"
WB_META = WB_BASE + "/api/marketplace/v3/orders/meta"
WB_SGTIN = WB_BASE + "/api/v3/orders/%s/meta/sgtin"

# decision у WB: маркировка уже принята площадкой. sgtinIntroduced в описании
# метода не значится, но живые задания отдают именно его — код введён в оборот
WB_DONE = ("filled", "deadlineExceeded", "sgtinIntroduced", "sgtinSoldB2B")
# decision у WB: код нужен либо не прошёл проверку
WB_WANT = (
    "required",
    "sgtinInvalidFormat",
    "sgtinInvalidPattern",
    "sgtinNoGS",
    "sgtinHasInvalidSymbols",
    "sgtinHasNonLatinSymbols",
    "sgtinNotFound",
    "sgtinEmitted",
    "sgtinApplied",
    "sgtinWrittenOff",
    "sgtinRetired",
    "sgtinDisaggregated",
    "sgtinAppliedNotPaid",
)
WB_DECISION_RU = {
    "filled": "код закреплён за заданием",
    "deadlineExceeded": "принято, срок проверки истёк",
    "sgtinIntroduced": "код введён в оборот",
    "sgtinSoldB2B": "код допущен к повторной продаже",
    "optional": "не обязательно",
    "pending": "на проверке у площадки",
    "required": "нужен код",
    "sgtinInvalidFormat": "неверный формат кода",
    "sgtinInvalidPattern": "нарушена структура кода",
    "sgtinNoGS": "в коде отсутствует разделитель",
    "sgtinHasInvalidSymbols": "в коде недопустимые символы",
    "sgtinHasNonLatinSymbols": "в коде есть нелатинские символы",
    "sgtinNotFound": "кода нет в Честном знаке",
    "sgtinEmitted": "код только эмитирован",
    "sgtinApplied": "не пройден ввод в оборот",
    "sgtinWrittenOff": "код списан",
    "sgtinRetired": "код выбыл",
    "sgtinDisaggregated": "код расформирован",
    "sgtinAppliedNotPaid": "код не оплачен",
}


class KizError(ValueError):
    pass


# Что рисует ЙЦУКЕН, и какую латинскую клавишу сканер на самом деле жал.
# Знаки вроде «.» и «"» тоже из этой раскладки: точка на слэше, кавычка на Shift+2.
_RU_LAYOUT = "йцукенгшщзхъфывапролджэячсмитьбю.ёЙЦУКЕНГШЩЗХЪФЫВАПРОЛДЖЭЯЧСМИТЬБЮ,Ё\"№;:?/"
_EN_LAYOUT = "qwertyuiop[]asdfghjkl;'zxcvbnm,./`QWERTYUIOP{}ASDFGHJKL:\"ZXCVBNM<>?~@#$^&|"
_RU_TO_EN = dict(zip(_RU_LAYOUT, _EN_LAYOUT))


def layout_to_en(text):
    """Вернуть латиницу, если строку набрали при русской раскладке.

    Без кириллицы не трогаем: английский скан и так верный, а «.» в нём это точка,
    не слэш. GS и цифры в карте нет.
    """
    if not re.search(r"[А-Яа-яЁё№]", text):
        return text
    return "".join(_RU_TO_EN.get(ch, ch) for ch in text)


def clean_code(raw):
    """Код как отдал сканер. Режем переводы строк, краевые пробелы и чужую раскладку."""
    text = str(raw or "").replace("\r", "").replace("\n", "").strip()
    text = layout_to_en(text)
    # часть сканеров и ручной ввод отдают GS экранированной последовательностью
    for esc in ("\\u001d", "\\u001D", "\\x1d", "\\x1D"):
        text = text.replace(esc, "\x1d")
    return text


def clean_codes(raw_list):
    out = []
    for raw in raw_list or []:
        code = clean_code(raw)
        if code and code not in out:
            out.append(code)
    return out


def normalize_wb_code(code):
    """Восстановить GS только в однозначном полном формате 01/21/91/92.

    HID-сканер может передать GS как Ctrl+], который обычный input теряет.
    Длины полей здесь фиксированы: GTIN 14, серия 13, ключ 4, подпись 44.
    Не ищем 91/92 внутри серии и не достраиваем отсутствующий криптохвост.
    """
    code = clean_code(code)
    if code.startswith("]d2"):
        code = code[3:]
    match = re.fullmatch(r"(01\d{14}21[^\x1d]{13})\x1d?(91[^\x1d]{4})\x1d?(92[^\x1d]{44})", code)
    if match:
        return "\x1d".join(match.groups())
    # Official short toy marking: serial 6 + GS + AI 93 + verification 4.
    short = re.fullmatch(r"(01\d{14}21[^\x1d]{6})\x1d?(93[^\x1d]{4})", code)
    return "\x1d".join(short.groups()) if short else code


def _row(ship_id):
    try:
        rows = get_shipments_by_ids([ship_id])
    except ValueError as exc:
        raise KizError(str(exc)) from exc
    if not rows:
        raise KizError("отправление не найдено")
    return rows[0]


def _cab(row):
    cab = get_cabinet(row["cabinet_id"])
    if not cab or not cab["token"]:
        raise KizError("у кабинета нет токена")
    return cab


def _pair_who(row, cab):
    """Код клиента и номер кабинета Ozon. Чужой кабинет в список не попадает."""
    client = get_client_by_id(row["client_id"]) if row is not None else None
    code = client["code"] if client else ""
    ext = ""
    if cab is not None and "client_id_ext" in (cab.keys() if hasattr(cab, "keys") else ()):
        ext = cab["client_id_ext"] or ""
    return code, ext


def _fail(r, what):
    raise KizError("%s: площадка ответила %s. %s" % (what, r.status_code, (r.text or "")[:300]))


# --- Ozon ---------------------------------------------------------------


def _ozon_create(cab, posting):
    heads = ozon_headers(cab["client_id_ext"], cab["token"])
    r = req("POST", OZON_CREATE, headers=heads, json={"posting_number": posting})
    if r.status_code != 200:
        _fail(r, "Ozon не отдал список экземпляров")
    try:
        return r.json() or {}
    except ValueError:
        raise KizError("Ozon вернул нераспознанный ответ по экземплярам")


def _ozon_product_info(row, data):
    items = shipment_items(row)
    by_id = {str(i.get('product_id')): i for i in items if i.get('product_id')}
    products = data.get('products') or []
    if len(products) != len(items) or len({str(p.get('product_id')) for p in products if isinstance(p, dict)}) != len(products):
        raise KizError('Ozon не отдал полный состав экземпляров. Обнови отправления и попробуй снова.')
    if data.get("posting_number") not in (None, row["ext_id"]):
        raise KizError("Ozon вернул экземпляры другого отправления")
    out = []
    for prod in products:
        if not isinstance(prod, dict) or not prod.get('product_id'):
            raise KizError('Ozon не отдал полный состав экземпляров')
        item = by_id.get(str(prod.get('product_id')))
        if item is None and len(products) == 1 and len(items) == 1 and not items[0].get('product_id'):
            item = items[0]
        if item is None:
            raise KizError('Состав отправления изменился. Обнови отправления и открой КиЗ заново.')
        if prod.get('quantity') != int(item.get('qty') or 0):
            raise KizError('Количество товара изменилось. Обнови отправления и открой КиЗ заново.')
        examples = prod.get("exemplars")
        if examples in (None, []) and not _ozon_mark_available(prod) and not any(
                v is True and k.endswith("_needed") for k, v in prod.items()):
            prod["exemplars"] = examples = []
        elif not isinstance(examples, list) or len(examples) != int(prod["quantity"]):
            raise KizError("Ozon вернул неполный список экземпляров товара")
        ids = {str(ex.get("exemplar_id") or "") for ex in examples if isinstance(ex, dict)}
        if "" in ids or len(ids) != len(examples):
            raise KizError("Ozon не подтвердил номера экземпляров товара")
        out.append((prod, item))
    return out


def _ozon_mark_available(prod):
    # Явный запрет площадки важнее локального признака маркируемого товара.
    return bool(prod.get("is_mandatory_mark_needed") or prod.get("is_mandatory_mark_possible"))


OZON_MARK_UNAVAILABLE = (
    "Ozon не требует и не принимает КиЗ по этим товарам. "
    "Сканирование для них не нужно."
)


def _sentence(text):
    text = str(text or "").strip()
    if not text:
        return ""
    return text[0].upper() + text[1:]


def _park_ozon(row, status):
    """Записать живой статус Ozon, чтобы заказ ушёл со вкладки «На сборке».

    Список отправлений иногда отстаёт. Проверка КиЗ и «Собрано» уже спросили
    площадку точечно: этого достаточно, чтобы не оставлять оператору ошибку
    про статус, с которым работать нельзя.
    """
    import statuses
    from db import set_shipment_status, set_work_state

    group = statuses.OZON.get(str(status or "").strip().lower())
    if not group or group == statuses.NEW:
        return ""
    text = statuses.ru(status)
    keys = row.keys() if hasattr(row, "keys") else ()
    work = str(row["work_state"] or "") if "work_state" in keys else ""
    # «Собрано» само держит вкладку «Ожидают отгрузки».
    # Во «Отгружены» такой заказ переводит кнопка «Отгружено».
    if group == statuses.SHIPPED and work == statuses.READY:
        set_shipment_status(row["id"], text, group)
        return _sentence(text) + ". Остаётся в «Ожидают отгрузки» до кнопки «Отгружено»."
    clear = group in (statuses.CANCELLED, statuses.DELIVERED, statuses.PICKUP) or (
        group == statuses.SHIPPED and work == statuses.ASSEMBLING
    )
    set_shipment_status(row["id"], text, group, clear_work=clear)
    if group == statuses.READY and work == statuses.ASSEMBLING:
        set_work_state([row["id"]], statuses.READY)
    tab = statuses.GROUP_LABELS.get(group, "")
    if not tab:
        return _sentence(text)
    return "%s. Перенёс в «%s»." % (_sentence(text), tab)


def _ozon_edit_note(row, cab):
    r = req("POST", "https://api-seller.ozon.ru/v3/posting/fbs/get",
            headers=ozon_headers(cab["client_id_ext"], cab["token"]),
            json={"posting_number": row["ext_id"]})
    if r.status_code != 200:
        _fail(r, "Не удалось проверить статус Ozon")
    result = r.json().get("result") or {}
    status = result.get("status")
    if not status or result.get("posting_number") != row["ext_id"]:
        raise KizError("Ozon не подтвердил статус отправления. Повтори проверку.")
    parked = _park_ozon(row, status)
    if parked:
        return parked
    if status == "cancelled":
        return "Заказ отменён в Ozon. Сканирование не требуется."
    if status != "awaiting_packaging":
        return "Отправление уже не ожидает сборки в Ozon (" + status + "). Сканирование пропущено."
    return ""


def _ozon_exemplar(ex):
    """Представление экземпляра для set и для сравнения повторного чтения."""
    body = {k: ex[k] for k in ("exemplar_id", "weight", "gtd", "rnpt", "is_gtd_absent", "is_rnpt_absent")
            if ex.get(k) is not None}
    known = {"exemplar_id", "weight", "gtd", "rnpt", "is_gtd_absent", "is_rnpt_absent",
             "marks", "imei", "jw_uin", "seal_number", "mandatory_mark"}
    if any(k not in known and v not in (None, "", [], False) for k, v in ex.items()):
        raise KizError("В Ozon появился дополнительный реквизит экземпляра. Сверь данные в кабинете.")
    marks = []
    for m in ex.get("marks") or []:
        if not isinstance(m, dict) or not m.get("mark_type") or not isinstance(m.get("mark"), str) or not m["mark"]:
            raise KizError("Ozon вернул неполные реквизиты экземпляра")
        marks.append((m["mark_type"], m["mark"]))
    for key in ("imei", "jw_uin", "seal_number", "mandatory_mark"):
        raw = ex.get(key)
        if raw:
            values = raw if isinstance(raw, list) else [raw]
            for value in values:
                if not isinstance(value, str):
                    raise KizError("Ozon вернул неизвестный формат реквизита " + key)
                if (key, value) not in marks:
                    marks.append((key, value))
    body["marks"] = [{"mark_type": k, "mark": v} for k, v in sorted(marks)]
    return body


def _ozon_fields_note(prod, body):
    marks = {m["mark_type"] for m in body["marks"]}
    fields = {
        "is_gtd_needed": bool(body.get("gtd") or body.get("is_gtd_absent")),
        "is_rnpt_needed": bool(body.get("rnpt") or body.get("is_rnpt_absent")),
        "is_weight_needed": bool(body.get("weight")),
        "is_jw_uin_needed": "jw_uin" in marks,
        "is_imei_needed": "imei" in marks,
        "is_seal_number_needed": "seal_number" in marks,
    }
    absent = [field for field, value in prod.items() if value is True and field.endswith(("_needed", "_required"))
              and field != "is_mandatory_mark_needed" and not fields.get(field)]
    return "Заполни реквизиты экземпляра в Ozon: " + ", ".join(absent) if absent else ""


def _ozon_state(row, cab):
    r = req("POST", OZON_STATUS, headers=ozon_headers(cab["client_id_ext"], cab["token"]),
            json={"posting_number": row["ext_id"]})
    if r.status_code != 200:
        _fail(r, "Ozon не подтвердил результат проверки экземпляров")
    data = r.json() or {}
    if not isinstance(data, dict):
        raise KizError("Ozon не подтвердил результат проверки экземпляров")
    if data.get("posting_number") not in (None, row["ext_id"]):
        raise KizError("Ozon вернул статус другого отправления")
    return str(data.get("status") or "")


def _ozon_snapshot(products):
    return {(str(p["product_id"]), str(ex["exemplar_id"])): _ozon_exemplar(ex)
            for p in products for ex in p["exemplars"]}


def _ozon_reconcile(row, cab, reserved, products, state=None):
    if state is None:
        state = _ozon_state(row, cab)
    if state != "ship_available" and not (state == "ship_not_available" and reserved.get("products") and not reserved["expected"]):
        return False
    expected = reserved.get("products")
    if not expected:
        # Старые резервы не хранят назначение. Однозначно только задание в одну штуку.
        codes = [m["mark"] for p in products for ex in p["exemplars"]
                 for m in _ozon_exemplar(ex)["marks"] if m["mark_type"] == "mandatory_mark"]
        return sum(len(p["exemplars"]) for p in products) == 1 and wb_marks.matches(reserved, codes)
    return _ozon_snapshot(expected) == _ozon_snapshot(products)


def _ozon_plan(row, cab):
    state_note = _ozon_edit_note(row, cab)
    if state_note:
        return {"need": 0, "have": 0, "products": [], "note": state_note,
                "can_submit": False, "skip_scan": True, "state_blocked": True}
    data = _ozon_create(cab, row["ext_id"])
    need = 0
    have = 0
    products = []
    remote_marks = []
    for prod, item in _ozon_product_info(row, data):
        if not isinstance(prod, dict):
            continue
        qty = int(float(prod.get("quantity") or 0))
        required = bool(prod.get('is_mandatory_mark_needed'))
        marked = _ozon_mark_available(prod)
        filled = 0
        for raw in prod["exemplars"]:
            ex = _ozon_exemplar(raw)
            if any((m or {}).get("mark") and m.get("mark_type") == "mandatory_mark" for m in (ex.get("marks") or [])):
                filled += 1
            for mark in ex.get('marks') or []:
                if mark.get('mark') and mark.get('mark_type') == 'mandatory_mark':
                    remote_marks.append({'code': mark['mark'], 'gtin': gtin_of(mark['mark']), 'article': item.get('article') or ''})
        if required:
            need += qty
        have += filled
        products.append(
            {
                "product_id": prod.get("product_id"),
                "quantity": qty,
                "marked": marked,
                "required": required,
                "article": item.get('article') or '',
                "name": item.get('name') or '',
                "gtin": item.get('gtin') or '',
                "filled": filled,
            }
        )
    available = any(p['marked'] for p in products)
    blocked = [p['article'] or p['name'] for p in products if not p['marked']]
    note = ""
    if not available:
        note = "Ozon не требует КиЗ. Сканирование пропущено."
    if available and not need:
        note = "Ozon разрешает КиЗ, но не требует его. Можно отсканировать код вручную."
    if blocked and available:
        note += " Без КиЗ: " + "; ".join(blocked) + "."
    return {"need": need, "have": have, "products": products, "note": note, "can_submit": available, "skip_scan": not need, '_remote_marks': remote_marks, '_remote_products': data['products']}


def _check_ozon_validation(checked, codes, articles):
    """Ошибки бывают у товара, экземпляра и марки; HTTP 200 не означает успех."""
    bad, verified = [], set()
    for prod in checked.get('products') or []:
        article = articles.get(prod.get('product_id'), str(prod.get('product_id') or 'товар'))
        if prod.get('valid') is False or prod.get('error'):
            bad.append('%s: %s' % (article, (OZON_MARK_UNAVAILABLE + ' (MANDATORY_MARK_REDUNDANT)' if prod.get('error') == 'MANDATORY_MARK_REDUNDANT' else prod.get('error')) or 'товар не прошёл проверку'))
        for number, ex in enumerate(prod.get('exemplars') or [], 1):
            if ex.get('valid') is False or ex.get('errors'):
                bad.append('%s, экземпляр %s: %s' % (article, number,
                    ', '.join(map(str, ex.get('errors') or [])) or 'экземпляр не прошёл проверку'))
            for mark in ex.get('marks') or []:
                if mark.get('valid') is False or mark.get('errors'):
                    bad.append('%s, код %s: %s' % (article, number,
                        ', '.join(map(str, mark.get('errors') or [])) or 'код не принят'))
                elif mark.get('valid') is True:
                    verified.add(mark.get('mark'))
    if bad:
        raise KizError('Ozon не принял коды: ' + '; '.join(bad))
    if verified != set(codes):
        raise KizError('Ozon не подтвердил проверку всех кодов, передача остановлена')


def _ozon_submit(row, cab, codes, assignments=None):
    """Экземпляры Ozon: сначала проверка кодов, потом set, потом ждём ship_available."""
    if row['status_group'] != 'new':
        raise KizError('Ozon принимает КиЗ до сборки. Обнови статус отправления.')
    state_note = _ozon_edit_note(row, cab)
    if state_note:
        raise KizError(state_note)
    heads = ozon_headers(cab["client_id_ext"], cab["token"])
    data = _ozon_create(cab, row["ext_id"])
    info = _ozon_product_info(row, data)
    pools, articles, gtins, required = {}, {}, {}, {}
    pair_code, pair_ext = _pair_who(row, cab)
    for prod, item in info:
        pid = int(prod['product_id'])
        must = bool(prod.get('is_mandatory_mark_needed'))
        if not _ozon_mark_available(prod):
            continue
        pools[pid] = [ex for ex in prod.get('exemplars') or [] if isinstance(ex, dict) and ex.get('exemplar_id')]
        articles[pid] = item.get('article') or str(pid)
        bound, conflict = gtin_pairs.bind_gtin(pair_code, pair_ext, articles[pid], item.get('gtin'))
        if conflict:
            raise KizError(conflict)
        if must and gtin_pairs.applies(pair_code, pair_ext) and not (bound or gtin_pairs.digits14(item.get("gtin"))):
            raise KizError("Нет подтверждённого GTIN для обязательной маркировки артикула " + articles[pid])
        if bound:
            gtins[pid] = bound
        else:
            gtins[pid] = str(item.get('gtin') or '').zfill(14) if item.get('gtin') else ''
        required[pid] = int(prod.get('quantity') or 0) if must else 0
    if not pools:
        raise KizError(OZON_MARK_UNAVAILABLE if info else "Ozon вернул пустой состав отправления. Обнови отправления и открой КиЗ заново.")
    explicit = {}
    for assignment in assignments or []:
        code = normalize_wb_code(assignment.get('code'))
        try:
            pid = int(assignment.get('product_id'))
        except (TypeError, ValueError):
            raise KizError('Не выбран артикул кода маркировки')
        if code in explicit and explicit[code] != pid:
            raise KizError('Один код назначен разным артикулам')
        explicit[code] = pid
    slots, counts, saved = [], {}, []
    for code in codes:
        gtin = gtin_of(code)
        matched = [pid for pid, value in gtins.items() if value and value == gtin]
        pid = explicit.get(code)
        if pid is None:
            pid = matched[0] if len(matched) == 1 else next(iter(pools)) if len(pools) == 1 else None
        if pid not in pools:
            raise KizError('Для каждого кода выбери его артикул. Порядок сканирования не определяет товар.')
        # Список подставляется выше. Здесь та же проверка, но с понятным текстом
        # и до validate: чужой номер и номер от другого артикула списка не уходят.
        stop = gtin_pairs.scan_stop(pair_code, pair_ext, articles[pid], gtin)
        if stop:
            raise KizError(stop)
        if gtins[pid] and gtin != gtins[pid]:
            raise KizError('Код не относится к выбранному артикулу %s' % articles[pid])
        index = counts.get(pid, 0)
        if index >= len(pools[pid]):
            raise KizError('Кодов больше, чем экземпляров артикула %s' % articles[pid])
        counts[pid] = index + 1
        slots.append((pid, pools[pid][index]))
        saved.append({'code': code, 'gtin': gtin, 'article': articles[pid]})
    for pid, qty in required.items():
        if counts.get(pid, 0) < qty:
            raise KizError('Артикул %s: нужно %s кодов, внесено %s' % (articles[pid], qty, counts.get(pid, 0)))

    validation = {}
    for (pid, ex), code in zip(slots, codes):
        validation.setdefault(pid, {'product_id': pid, 'exemplars': []})['exemplars'].append(
            {'exemplar_id': ex['exemplar_id'], 'marks': [{'mark': code, 'mark_type': 'mandatory_mark'}]})
    r = req(
        "POST",
        OZON_VALIDATE,
        headers=heads,
        json={
            "posting_number": row["ext_id"],
            "products": list(validation.values()),
        },
    )
    if r.status_code == 200:
        try:
            checked = r.json() or {}
        except ValueError:
            checked = {}
        _check_ozon_validation(checked, codes, articles)
    else:
        _fail(r, 'Ozon не проверил коды, передача остановлена')

    assigned = {(pid, str(ex["exemplar_id"])): code for (pid, ex), code in zip(slots, codes)}
    products = []
    previous = set()
    for prod, item in info:
        examples = []
        for ex in prod["exemplars"]:
            body = _ozon_exemplar(ex)
            for mark in body["marks"]:
                if mark["mark_type"] == "mandatory_mark":
                    previous.add(wb_marks.identity(mark["mark"]))
            note = _ozon_fields_note(prod, body)
            if note:
                raise KizError((item.get("article") or str(prod["product_id"])) + ": " + note)
            code = assigned.get((int(prod["product_id"]), str(ex["exemplar_id"])))
            if code:
                body["marks"] = [m for m in body["marks"] if m["mark_type"] != "mandatory_mark"]
                body["marks"].append({"mark_type": "mandatory_mark", "mark": code})
            examples.append(body)
        products.append({"product_id": prod["product_id"], "exemplars": examples})

    prior = wb_marks.reservation(row)
    previous.update((prior or {}).get("held") or [])
    wb_marks.reserve(row, codes, previous, products)
    r = req("POST", OZON_SET, headers=heads,
            json={"posting_number": row["ext_id"], "products": products}, retry_safe=False)
    if r.status_code != 200:
        if 400 <= r.status_code < 500 and r.status_code not in (408, 409, 429) and not prior:
            wb_marks.release(row)
        _fail(r, "Ozon не принял коды маркировки")
    state = _ozon_state(row, cab)
    if state == "ship_not_available":
        raise KizError("Ozon отклонил маркировку. Сверь экземпляры перед исправлением.")
    if state == "ship_available":
        fresh = _ozon_create(cab, row["ext_id"])
        fresh_info = _ozon_product_info(row, fresh)
        if _ozon_snapshot(products) == _ozon_snapshot(fresh["products"]):
            saved = [{"code": m["mark"], "gtin": gtin_of(m["mark"]), "article": item.get("article") or ""}
                     for prod, item in fresh_info for ex in prod["exemplars"]
                     for m in _ozon_exemplar(ex)["marks"] if m["mark_type"] == "mandatory_mark"]
            return {"sent": len(codes), "state": state, "notes": ["Ozon подтвердил коды по экземплярам."], "_saved": saved, "_verified": products}
    return {"sent": 0, "state": "validation_in_process",
            "notes": ["Коды отправлены. Ожидаем подтверждения экземпляров от Ozon. Обнови КиЗ перед сборкой."]}


# --- Wildberries --------------------------------------------------------


def _wb_meta(cab, ext_id):
    r = req("POST", WB_META, headers=wb_headers(cab["token"]), json={"orders": [int(ext_id)]})
    if r.status_code != 200:
        _fail(r, "WB не отдал метаданные задания")
    try:
        data = r.json() or {}
    except ValueError:
        raise KizError("WB вернул нераспознанный ответ по метаданным")
    for order in data.get("orders") or []:
        if str(order.get("id")) == str(ext_id):
            return order
    return {}


def _wb_sgtin(order):
    for item in order.get("metaDetails") or []:
        if (item or {}).get("key") == "sgtin":
            return item
    return None


def _wb_meta_many(cab, ext_ids):
    """Метаданные пачкой. WB принимает список заказов одним запросом."""
    heads = wb_headers(cab["token"])
    found = {}
    ids = []
    for ext in ext_ids:
        try:
            ids.append(int(ext))
        except (TypeError, ValueError):
            continue
    for start in range(0, len(ids), 100):
        chunk = ids[start:start + 100]
        r = req("POST", WB_META, headers=heads, json={"orders": chunk})
        if r.status_code != 200:
            _fail(r, "WB не отдал метаданные заданий")
        try:
            data = r.json() or {}
        except ValueError:
            raise KizError("WB вернул нераспознанный ответ по метаданным")
        for order in data.get("orders") or []:
            found[str(order.get("id"))] = order
    return found


def _wb_audit(row, stage, **details):
    try:
        wb_marks.audit(row, stage, **details)
    except OSError as exc:
        log.error("WB marking audit unavailable order=%s errno=%s", row["ext_id"], exc.errno)
        raise KizError("Не удалось записать проверку КиЗ в журнал. Повтори проверку.") from exc


def wb_dispatch_gap(rows, stage="preflight", attempt=None):
    grouped = {}
    for row in rows:
        if row["marketplace"] == "wb" and row["kind"] == "fbs":
            grouped.setdefault(row["cabinet_id"], []).append(row)
    problems = []
    for cab_id, group in grouped.items():
        cab = _cab(group[0])
        orders = _wb_meta_many(cab, [row["ext_id"] for row in group])
        observed = {ext: wb_marks.values(_wb_sgtin(o)) for ext, o in orders.items()}
        codes = [v for marks in observed.values() for v in marks]
        checks = None
        if codes:
            checks = wb_marks.Checks(cab_id, codes, normalize_wb_code)
        local_codes = defaultdict(list)
        for mark in list_shipment_marks([r["id"] for r in group]):
            local_codes[mark["shipment_id"]].append(mark["code"])
        batch = attempt or uuid.uuid4().hex
        # Capture the decision and the value from the SAME response, before any
        # secondary request (which could time out or observe a later decision).
        for row in group:
            ext = str(row["ext_id"])
            item = _wb_sgtin(orders.get(ext, {}))
            if item or local_codes[row["id"]] or product_marked(row):
                _wb_audit(row, stage, item=item or {}, local=local_codes[row["id"]], attempt=batch)
        if checks:
            issue = checks.verify_owners(cab, dict(observed), _wb_meta_many, _wb_sgtin, normalize_wb_code)
            if issue:
                problems.append(issue)
        for row in group:
            ext = str(row["ext_id"])
            who = "%s (%s)" % (ext, row["article"] or "")
            if wb_marks.outstanding(row):
                problems.append("%s: есть неподтверждённая отправка КиЗ. Обнови статус и сверь точный код." % who)
                continue
            if ext not in orders:
                problems.append("%s: WB не отдал данные по заданию." % who)
                continue
            details = orders[ext].get("metaDetails")
            if not isinstance(details, list):
                problems.append("%s: WB не подтвердил список реквизитов задания." % who)
                continue
            required_fields = set(json.loads(get_setting("wb-required:%s:%s" % (cab_id, ext)) or "[]"))
            missing_fields = required_fields - {f.get("key") for f in details}
            if missing_fields:
                problems.append("%s: WB не вернул обязательные реквизиты %s." % (who, ", ".join(sorted(missing_fields))))
            for field in details:
                if field.get("key") in required_fields and not field.get("value"):
                    problems.append("%s: заполни реквизит %s в кабинете WB." % (who, field["key"]))
                if field.get("key") == "sgtin":
                    continue
                decision = field.get("decision")
                if decision not in ("optional", "filled") and not (
                    field.get("key") == "uin" and decision in ("uinMaySell", "deadlineExceeded")
                ):
                    problems.append("%s: проверь реквизит %s в кабинете WB (%s)." %
                                    (who, field.get("key") or "без названия", decision or "нет статуса"))
            item = _wb_sgtin(orders[ext]) or {}
            decision = str(item.get("decision") or "")
            marks = [normalize_wb_code(v) for v in observed[ext]]
            if decision in WB_DONE or decision == "optional" or not item:
                issue = checks.issue(row, marks) if checks and marks else ""
                issue = issue or wb_marks.other_assignments(row, marks, normalize_wb_code)
                if not issue and (product_marked(row) or decision in WB_DONE):
                    if not item:
                        issue = "В карточке WB включена маркировка, но в этом задании нет поля для КиЗ. Попроси продавца сверить карточку с документами. Если маркировка нужна, обратись в поддержку WB с номером задания."
                    elif decision == "optional" and not marks:
                        issue = "В карточке WB включена маркировка, а в задании нет КиЗ. Отсканируй код с упаковки. Если кода нет, попроси продавца сверить карточку с документами на товар."
                    elif len(marks) != max(1, int(row["qty"] or 1)):
                        issue = "Количество КиЗ у WB не совпадает с количеством товара. Сверь упаковки."
                if issue:
                    problems.append("%s: %s" % (who, issue))
            elif decision == "pending":
                problems.append("%s: WB ещё проверяет КиЗ. Обнови статус перед отгрузкой." % who)
            elif decision == "required":
                problems.append(("%s: WB ещё не зачёл КиЗ. Обнови статус задания." if marks else
                                 "%s: товар без КиЗ. Отсканируй код с упаковки.") % who)
            else:
                why = WB_DECISION_RU.get(decision, decision or "статус неизвестен")
                problems.append("%s: WB не принял КиЗ (%s). Сверь маркировку упаковки." % (who, why))
    if not problems:
        return ""
    shown = " ".join(problems[:6])
    if len(problems) > 6:
        shown += " И ещё %s." % (len(problems) - 6)
    return "Передача поставки остановлена. " + shown


def product_marked(row):
    """Карточка в нашем каталоге помечена как маркируемая.

    Это сильнее ответа площадки. WB часто пишет optional по заказу, у которого
    в карточке needKiz, и без нашей проверки такой товар уезжает без кода.
    """
    if "marketplace" in row.keys() and row["marketplace"] == "wb":
        return wb_marks.marking_required(row)
    from db import find_cache

    keys = row.keys() if hasattr(row, "keys") else ()
    client_id = row["client_id"] if "client_id" in keys else None
    if not client_id:
        return False
    barcode = (row["barcode"] or "") if "barcode" in keys else ""
    article = (row["article"] or "") if "article" in keys else ""
    hits = find_cache(client_id, barcode=barcode or None, article=article or None)
    for hit in hits:
        if "need_kiz" in hit.keys() and hit["need_kiz"]:
            return True
    return False


def missing_mark_note(rows, moved=None, bindings=None):
    """Текст отказа, если маркированный товар идёт дальше без кодов. Пусто, если можно.

    `moved` собирает отправления, которые Ozon уже увёл со сборки. Их статус
    записан, в сборку они больше не идут и весь проход из-за них не останавливается.
    """
    missing = []
    wrong = []
    for row in rows:
        if dict(row).get('marketplace') == 'ozon' and dict(row).get('kind') == 'fbs':
            # Источник требований и уже принятых кодов — Ozon, не кеш каталога.
            # При недоступности API сборку не продолжаем вслепую.
            cab = _cab(row)
            remote = _ozon_plan(row, cab)
            if remote.get('state_blocked'):
                line = str(row['ext_id']) + ': ' + remote['note']
                if moved is not None:
                    moved.append({"id": row["id"], "note": line})
                    continue
                raise KizError(line)
            if bindings is not None and "_remote_products" in remote:
                products = remote["_remote_products"]
                bindings[row["id"]] = sorted([int(p["product_id"]), str(ex["exemplar_id"]), m["mark"]]
                    for p in products for ex in p["exemplars"] for m in _ozon_exemplar(ex)["marks"]
                    if m["mark_type"] == "mandatory_mark")
            pair_code, pair_ext = _pair_who(row, cab)
            for mark in remote.get('_remote_marks') or []:
                note = gtin_pairs.ship_stop(
                    pair_code, pair_ext, mark.get('article') or '', mark.get('gtin') or '')
                if note:
                    wrong.append('%s: %s' % (row['ext_id'], note))
            codes = [m["code"] for m in remote.get("_remote_marks", [])]
            units = [wb_marks.identity(normalize_wb_code(code)) for code in codes]
            issue = "Один КиЗ указан у нескольких экземпляров." if len(units) != len(set(units)) else ""
            issue = issue or wb_marks.other_assignments(row, codes, normalize_wb_code)
            for prod in remote.get("_remote_products") or []:
                for ex in prod["exemplars"]:
                    issue = issue or _ozon_fields_note(prod, _ozon_exemplar(ex))
            expected_gtin = {p["article"]: p.get("gtin") for p in remote["products"] if p.get("gtin")}
            for mark in remote.get("_remote_marks") or []:
                expected = expected_gtin.get(mark["article"])
                if expected and gtin_pairs.digits14(expected) != gtin_pairs.digits14(mark["gtin"]):
                    issue = issue or "GTIN экземпляра расходится с артикулом " + mark["article"]
            reserved = wb_marks.reservation(row)
            observed = remote.get("_remote_products") or []
            if reserved:
                if not observed or not _ozon_reconcile(row, cab, reserved, observed):
                    issue = issue or "Обнови КиЗ и сверь отправленные коды Ozon."
            else:
                confirmed = wb_marks.confirmed_ozon(row)
                if confirmed and _ozon_snapshot(confirmed) != _ozon_snapshot(observed):
                    issue = issue or "Реквизиты экземпляров изменились после передачи. Сверь КиЗ в Ozon."
            if issue:
                wrong.append("%s: %s" % (row["ext_id"], issue))
            for product in remote['products']:
                if product["required"] and gtin_pairs.applies(pair_code, pair_ext) and not (
                        gtin_pairs.listed_gtin(pair_code, pair_ext, product["article"]) or gtin_pairs.digits14(product.get("gtin"))):
                    wrong.append("%s: нет подтверждённого GTIN для %s." % (row["ext_id"], product["article"]))
                if product['required'] and product['filled'] < product['quantity']:
                    missing.append('%s: %s из %s' % (
                        product['article'], product['filled'], product['quantity']))
            continue
        keys = row.keys() if hasattr(row, "keys") else ()
        if "kind" in keys and str(row["kind"] or "") != "fbs":
            continue
        if not product_marked(row):
            continue
        qty = max(1, int(float(row["qty"] or 1)))
        have = int(row["marks_count"] or 0) if "marks_count" in keys else 0
        if have >= qty:
            continue
        label = (row["article"] or "") if "article" in keys else ""
        if not label and "ext_id" in keys:
            label = str(row["ext_id"])
        missing.append("%s: %s из %s" % (label or "заказ", have, qty))
    parts = []
    if wrong:
        shown = ", ".join(wrong[:6])
        if len(wrong) > 6:
            shown += " и ещё %s" % (len(wrong) - 6)
        parts.append(shown)
    if missing:
        shown = ", ".join(missing[:6])
        if len(missing) > 6:
            shown += " и ещё %s" % (len(missing) - 6)
        parts.append("Маркированный товар без КиЗ не пропускаем. " + shown)
    return " ".join(parts)


def _wb_status(row, cab):
    # A previous PUT may have succeeded before the reply or local commit was lost.
    with run_lock(name="wb-kiz-cab-%d" % row["cabinet_id"]):
        item = _wb_sgtin(_wb_meta(cab, row["ext_id"])) or {}
        _wb_audit(row, "status", item=item)
        saved = wb_marks.reservation(row)
        values = wb_marks.values(item)
        decision = item.get("decision")
        if wb_marks.matches(saved, values):
            if decision in (*WB_DONE, "pending", "optional", "required"):
                replace_shipment_marks(row["id"], [
                    {"code": v, "gtin": gtin_of(v), "article": row["article"]} for v in values
                ])
                wb_marks.release(row)
            elif decision in WB_WANT:
                wb_marks.release(row)
        return item


def _wb_plan(row, cab):
    item = _wb_status(row, cab)
    marked = product_marked(row)
    if not item:
        # слота sgtin нет: WB код не примет. Маркированную карточку всё равно не прячем.
        if marked:
            qty = max(1, int(float(row["qty"] or 1)))
            return {
                "need": qty,
                "have": 0,
                "products": [],
                "can_submit": False,
                "note": "Товар с маркировкой, но WB не принимает код по этому заданию.",
            }
        return {"need": 0, "have": 0, "products": [], "can_submit": False, "note": "WB не запрашивает коды по этому заданию."}
    decision = str(item.get("decision") or "")
    remote_codes = wb_marks.values(item)
    have = len(remote_codes)
    qty = max(1, int(float(row["qty"] or 1)))
    need = qty if decision in WB_WANT else 0
    note = WB_DECISION_RU.get(decision, decision)
    if decision in WB_DONE:
        note = "WB уже принял коды: %s." % note
    elif decision in ("optional", "required") and have:
        note = "WB сохранил КиЗ. Обнови статус перед отгрузкой."
        need = 0
    elif decision == "pending":
        note = "WB проверяет ранее отправленные коды."
    elif decision == "optional" and marked:
        # площадка отгрузку без кода пропустит, склад так делать не должен
        need = qty
        note = "Товар с маркировкой: код обязателен у нас, даже если WB его не требует."
    elif decision == "optional":
        note = "WB не требует код по этому заданию, но примет его."
    else:
        note = "WB: %s." % note
    can_submit = decision in (*WB_WANT, "optional") and not (have and decision in ("optional", "required"))
    if wb_marks.outstanding(row):
        note += " Осталась неподтверждённая отправка. Сверь КиЗ упаковки и значение у WB."
    manual = can_submit and not wb_marks.catalog_gtins(row)
    if manual:
        note += " В карточке WB нет товарного GTIN. Перед отправкой сверь артикул на упаковке."
    return {"need": need, "have": have, "products": [], "note": note, "decision": decision,
            "wb_codes": remote_codes, "manual_gtin_check": manual, "can_submit": can_submit}


def _wb_submit(row, cab, codes, gtin_checked=False):
    attempt = uuid.uuid4().hex
    item = _wb_sgtin(_wb_meta(cab, row["ext_id"]))
    _wb_audit(row, "scan", sent=codes, item=item or {}, attempt=attempt)
    if not item:
        raise KizError("WB не принимает коды по этому заданию: в метаданных нет sgtin")
    decision = str(item.get("decision") or "")
    remote = wb_marks.values(item)
    if decision in WB_DONE or decision == "pending" or (remote and decision in ("required", "optional")):
        raise KizError("WB уже принял код или проверяет его. Обнови статус задания.")
    if decision not in (*WB_WANT, "optional"):
        raise KizError("Статус КиЗ у WB неизвестен. Обнови статус задания.")
    for code in codes:
        # У длинного КиЗ серийный номер переменной длины. Без живых GS перед
        # группами 91 и 92 WB получает строку, но затем отвергает её формат.
        if not (re.fullmatch(r"01\d{14}21[^\x1d]+\x1d91[^\x1d]+\x1d92[^\x1d]+", code) or
                re.fullmatch(r"01\d{14}21[^\x1d]{6}\x1d93[^\x1d]{4}", code)):
            raise KizError("Не удалось распознать полный КиЗ. Отсканируй заново: нужны серийный номер и криптохвост целиком")
    if len(codes) != max(1, int(row["qty"] or 1)):
        raise KizError("Количество КиЗ не совпадает с количеством товара в задании.")
    checks = wb_marks.Checks(row["cabinet_id"], codes, normalize_wb_code)
    issue = checks.verify_owners(cab, {str(row["ext_id"]): remote}, _wb_meta_many, _wb_sgtin, normalize_wb_code)
    issue = issue or checks.issue(row, codes)
    if issue:
        raise KizError(issue)
    if not checks.expected_gtins(row):
        if gtin_checked is not True:
            raise KizError("В карточке WB нет товарного GTIN. Обнови окно КиЗ и подтверди сверку артикула с упаковкой.")
        _wb_audit(row, "manual_gtin_checked", sent=codes, attempt=attempt)
    reserved = wb_marks.reservation(row)
    pending = set(reserved["held"]) if reserved else set()
    replacing_rejected = decision in WB_WANT and decision != "required"
    if pending and not replacing_rejected and not wb_marks.matches(reserved, codes):
        raise KizError("Есть неподтверждённая отправка другого КиЗ. Обнови статус и сверь задание в WB.")
    _wb_audit(row, "submit", sent=codes, attempt=attempt)
    wb_marks.reserve(row, codes, pending)
    try:
        r = req("PUT", WB_SGTIN % row["ext_id"], headers=wb_headers(cab["token"]),
                json={"sgtins": codes}, retry_safe=False, allow_redirects=False)
    except Exception:
        _wb_audit(row, "put_unknown", attempt=attempt)
        raise KizError("Нет подтверждения передачи. Обнови статус КиЗ перед повтором.") from None
    _wb_audit(row, "put_response", status=r.status_code, attempt=attempt)
    if r.status_code not in (200, 204):
        if not pending and 400 <= r.status_code < 500 and r.status_code != 408:
            wb_marks.release(row)
        raise KizError("WB не подтвердил передачу КиЗ (HTTP %s). Обнови статус." % r.status_code)
    try:
        item = _wb_sgtin(_wb_meta(cab, row["ext_id"])) or {}
    except (KizError, OSError):
        _wb_audit(row, "readback_unavailable", attempt=attempt)
        raise KizError("КиЗ передан, ответ проверки недоступен. Обнови статус задания.") from None
    _wb_audit(row, "after_submit", item=item, sent=codes, attempt=attempt)
    decision = str(item.get("decision") or "")
    matches = sorted(wb_marks.values(item)) == sorted(codes)
    if decision in WB_WANT and decision != "required":
        if matches:
            wb_marks.release(row)
        elif wb_marks.values(item):
            raise KizError("WB вернул отказ для другого КиЗ. Обнови статус задания.")
        raise KizError("WB не подтвердил код: %s. Проверь маркировку упаковки." % WB_DECISION_RU.get(decision, decision))
    if decision not in (*WB_DONE, "pending", "optional", "required") or not matches:
        raise KizError("WB пока не подтвердил переданные КиЗ. Обнови статус задания.")
    note = "WB сохранил КиЗ. Обнови статус перед отгрузкой."
    if decision in WB_DONE:
        note = "WB: %s." % WB_DECISION_RU.get(decision, decision)
    if not checks.expected_gtins(row):
        note += " В карточке не указан товарный GTIN. Сверь артикул на упаковке."
    return {"sent": len(codes), "state": decision, "notes": [note]}


# --- наружу -------------------------------------------------------------


def plan(ship_id):
    with run_lock(name="kiz-%s" % int(ship_id)):
        return _plan_locked(ship_id)


def _plan_locked(ship_id):
    """Сколько кодов ждёт площадка по этому отправлению и что уже принято."""
    row = _row(ship_id)
    cab = _cab(row)
    if row["kind"] != "fbs":
        raise KizError("коды маркировки вводим только по FBS")
    if row["marketplace"] == "ozon":
        out = _ozon_plan(row, cab)
    elif row["marketplace"] == "wb":
        out = _wb_plan(row, cab)
    else:
        raise KizError("неизвестная площадка %s" % row["marketplace"])
    remote_marks = out.pop('_remote_marks', [])
    products = out.pop("_remote_products", [])
    reserved = wb_marks.reservation(row) if row["marketplace"] == "ozon" else None
    if reserved:
        state = _ozon_state(row, cab) if products else ""
        if products and _ozon_reconcile(row, cab, reserved, products, state):
            replace_shipment_marks(row["id"], remote_marks)
            wb_marks.confirmed_ozon(row, products)
            wb_marks.release(row)
        else:
            out["pending"] = state != "ship_not_available"
            if out["pending"]:
                out["can_submit"] = False
            out["note"] = "Есть неподтверждённое изменение. Сверь экземпляры в Ozon и обнови КиЗ."
    elif remote_marks:
        confirmed = wb_marks.confirmed_ozon(row) if row["marketplace"] == "ozon" else None
        if confirmed and _ozon_snapshot(confirmed) != _ozon_snapshot(products):
            out["note"] = "Ozon вернул изменённые реквизиты экземпляров. Сверь назначение кодов."
        else:
            replace_shipment_marks(row["id"], remote_marks)


    saved = [r["code"] for r in list_shipment_marks([row["id"]])]
    if "wb_codes" in out:
        remote_codes = out.pop("wb_codes")
        saved = remote_codes if not out["can_submit"] else []
    assignments = []
    if row['marketplace'] == 'ozon':
        for mark in list_shipment_marks([row['id']]):
            matches = [p for p in out['products'] if p['article'] == mark['article']]
            if len(matches) == 1:
                assignments.append({'code': mark['code'], 'product_id': matches[0]['product_id']})
    out.update(
        {
            "id": row["id"],
            "ext_id": row["ext_id"],
            "marketplace": row["marketplace"],
            "article": row["article"] or "",
            "name": row["name"] or "",
            "qty": int(float(row["qty"] or 1)),
            "marks": int(row["marks_count"] or 0),
            # уже просканированное показываем снова: повторная отправка затирает
            # прежний набор целиком, и пустой список стёр бы принятые коды
            "codes": saved,
            "assignments": assignments,
        }
    )
    return out


def clear_ozon_marks(ship_id):
    """Явное удаление пользователем: сохраняем прочие данные экземпляров и сверяем Ozon."""
    try:
        with run_lock(name="kiz-%s" % int(ship_id), blocking=False):
            row = _row(ship_id)
            if row['marketplace'] != 'ozon' or row['kind'] != 'fbs':
                raise KizError('Удаление доступно только для КиЗ Ozon FBS')
            cab = _cab(row)
            note = _ozon_edit_note(row, cab)
            if note:
                raise KizError(note)
            data = _ozon_create(cab, row['ext_id'])
            products = []
            previous = set()
            for prod, item in _ozon_product_info(row, data):
                examples = []
                for ex in prod["exemplars"]:
                    body = _ozon_exemplar(ex)
                    previous.update(wb_marks.identity(m["mark"]) for m in body["marks"]
                                    if m["mark_type"] == "mandatory_mark")
                    body["marks"] = [m for m in body["marks"] if m["mark_type"] != "mandatory_mark"]
                    examples.append(body)
                products.append({"product_id": prod["product_id"], "exemplars": examples})
            prior = wb_marks.reservation(row)
            if prior:
                if _ozon_reconcile(row, cab, prior, data["products"]):
                    wb_marks.release(row)
                elif _ozon_state(row, cab) not in ("ship_available", "ship_not_available"):
                    raise KizError("Ozon ещё не подтвердил отправленные КиЗ. Обнови статус перед удалением.")
                elif not previous and not products:
                    raise KizError("Сверь отклонённые экземпляры в Ozon перед новой передачей.")
            if previous or prior:
                wb_marks.reserve(row, [], previous.union((prior or {}).get("held", [])), products)
                r = req("POST", OZON_SET, headers=ozon_headers(cab["client_id_ext"], cab["token"]),
                        json={"posting_number": row["ext_id"], "products": products}, retry_safe=False)
                if r.status_code != 200:
                    _fail(r, "Ozon не подтвердил удаление КиЗ")
                fresh = _ozon_create(cab, row["ext_id"])
                _ozon_product_info(row, fresh)
                if not _ozon_reconcile(row, cab, wb_marks.reservation(row), fresh["products"]):
                    raise KizError("Ozon ещё не подтвердил удаление. Обнови проверку КиЗ.")


            replace_shipment_marks(row['id'], [])
            wb_marks.confirmed_ozon(row, products)
            wb_marks.release(row)
            return {'removed': True}
    except BlockingIOError:
        raise KizError('Коды этого задания уже изменяются. Дождись результата.')


def submit(ship_id, raw_codes, assignments=None, gtin_checked=False):
    try:
        with run_lock(name="kiz-%s" % int(ship_id), blocking=False):
            return _submit(ship_id, raw_codes, assignments, gtin_checked)
    except BlockingIOError:
        raise KizError("Код этого задания уже отправляется. Дождись результата.")
    except KizError as exc:
        # В журнале только причина и ID. Полный КиЗ и криптохвост не записываем.
        reason = str(exc)
        for raw in raw_codes or []:
            for code in (str(raw or ''), clean_code(raw), normalize_wb_code(raw)):
                if code:
                    reason = reason.replace(json.dumps(code, ensure_ascii=False)[1:-1], '[КиЗ]')
                    reason = reason.replace(json.dumps(code)[1:-1], '[КиЗ]')
                    reason = reason.replace(code, '[КиЗ]')
                    reason = reason.replace(code[:20], '[КиЗ]')
        reason = re.sub(r'01\d{14}21[^\s,;]*', '[КиЗ]', reason)
        log.warning('kiz_rejected shipment_id=%s reason=%s', ship_id, reason[:600])
        raise


def _submit(ship_id, raw_codes, assignments=None, gtin_checked=False):
    """Передать коды на площадку и записать их себе — но только после её «да»."""
    codes = clean_codes([normalize_wb_code(code) for code in raw_codes or []])
    if not codes:
        raise KizError("нет кодов для передачи")
    row = _row(ship_id)
    cab = _cab(row)
    if row["kind"] != "fbs":
        raise KizError("коды маркировки вводим только по FBS")
    with wb_marks.lock_units(codes):
        issue = wb_marks.other_assignments(row, codes, normalize_wb_code)
        if issue:
            raise KizError(issue)
        if row["marketplace"] == "wb":
            with run_lock(name="wb-kiz-cab-%d" % row["cabinet_id"]):
                result = _wb_submit(row, cab, codes, gtin_checked)
                replace_shipment_marks(row["id"], [
                    {"code": v, "gtin": gtin_of(v), "article": row["article"]} for v in codes
                ])
                wb_marks.release(row)
                return result
        if row["marketplace"] != "ozon":
            raise KizError("неизвестная площадка %s" % row["marketplace"])
        if wb_marks.reservation(row) and _ozon_state(row, cab) != "ship_not_available":
            raise KizError("Есть неподтверждённая передача в Ozon. Открой КиЗ и сверь результат перед повтором.")
        result = _ozon_submit(row, cab, codes, assignments)
        if "_saved" in result:
            replace_shipment_marks(row["id"], result.pop("_saved"))
            wb_marks.confirmed_ozon(row, result.pop("_verified"))
            wb_marks.release(row)
        return result
