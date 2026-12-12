"""Действие «Собрать» на площадке.

Ozon: `/v4/posting/fbs/ship` переводит отправление из «Ожидает упаковки» в
«Ожидает отгрузки» и только после этого площадка отдаёт этикетку. В теле метода
передаются грузовые места (`packages`); **каждое место становится отдельным
отправлением**. Сергей собирает по одной единице товара на наклейку, поэтому по
умолчанию дробим многотоварные и многоштучные заказы на единицы.

Wildberries: отдельного «собрать» в API нет. Задание уходит в статус `confirm`
(«На сборке») в момент добавления в поставку — это делает `wb_supply`.
"""

import hashlib
import json

from net import OZON_BASE, ozon_headers, req

OZON_SHIP = OZON_BASE + "/v4/posting/fbs/ship"


class PackError(Exception):
    pass





def packages(products, split=True):
    """Грузовые места. При дроблении — по одной единице в место.

    Ozon сверяет сумму количеств с составом отправления: если не совпадёт,
    метод вернёт ошибку и статус не изменится.
    """
    if not split:
        return [{"products": list(products)}]
    out = []
    for prod in products:
        for _ in range(max(1, int(prod["quantity"]))):
            out.append({"products": [{"product_id": prod["product_id"], "quantity": 1}]})
    return out


def _shipment_units(detail):
    from shipments_pull import ozon_composition
    products = ozon_composition(detail.get("products"))
    quantities = {p["product_id"]: p["qty"] for p in products}
    marks = []
    for prod in (detail.get("product_exemplars") or {}).get("products") or []:
        sku = int(prod["sku"])
        if sku not in quantities:
            raise PackError("Ozon вернул экземпляр неизвестного SKU")
        for ex in prod.get("exemplars") or []:
            if ex.get("mandatory_mark"):
                if not ex.get("exemplar_id") or not isinstance(ex["mandatory_mark"], str):
                    raise PackError("Ozon не подтвердил экземпляр с КиЗ")
                marks.append([sku, str(ex["exemplar_id"]), ex["mandatory_mark"]])
    return quantities, sorted(marks)


def _split_path(cab, posting):
    import wb_kiz_control as ledger
    key = hashlib.sha256(str(posting).encode()).hexdigest()
    return ledger.private_dir("ozon-assembly") / ("%s-%s.json" % (cab["id"], key))


def verify_split(cab, state):
    from shipments_pull import pull_ozon_get
    heads = ozon_headers(cab["client_id_ext"], cab["token"])
    posting = state["posting"]
    numbers = state.get("numbers")
    if not numbers:
        original = pull_ozon_get(heads, "fbs", posting, strict=True)
        if original.get("posting_number") != posting:
            raise PackError("Ozon не подтвердил родительское отправление")
        related = original.get("related_postings") or {}
        numbers = related.get("related_posting_numbers") if isinstance(related, dict) else []
        if not numbers and len(state["packages"]) == 1:
            numbers = [posting]
    if (not isinstance(numbers, list) or len(numbers) != len(state["packages"]) or
            any(not isinstance(n, str) or not n for n in numbers) or len(set(numbers)) != len(numbers)):
        raise PackError("Ожидает подтверждения состава отправлений Ozon. Повторная сборка остановлена.")
    expected = sorted(sorted((p["product_id"], p["quantity"]) for p in box["products"]) for box in state["packages"])
    observed, marks = [], []
    for number in numbers:
        detail = pull_ozon_get(heads, "fbs", number, strict=True)
        if detail.get("posting_number") != number or detail.get("status") not in (
                "awaiting_deliver", "awaiting_registration", "acceptance_in_progress", "delivering", "driver_pickup", "delivered"):
            raise PackError("Ozon ещё не подтвердил сборку отправления " + number)
        parent = detail.get("parent_posting_number")
        if number != posting and (parent and parent != posting or not parent and not state.get("numbers")):
            raise PackError("Ozon не подтвердил родительское отправление для " + number)
        quantities, child_marks = _shipment_units(detail)
        observed.append(sorted(quantities.items()))
        marks.extend(child_marks)
    if sorted(observed) != expected or sorted(marks) != state["marks"]:
        raise PackError("После сборки Ozon вернул другой состав, количество или назначение КиЗ. Сверь отправления.")
    return numbers


def ship_ozon(cab, posting, split=True):
    """Собрать отправление. Возвращает (список номеров после сборки, заметки)."""
    from shipments_pull import pull_ozon_get
    import wb_kiz_control as ledger
    notes = []
    path = _split_path(cab, posting)
    done = ledger.private_dir("ozon-assembly-done") / path.name
    if done.exists():
        return [], ["Сборка этого отправления ранее подтверждена. Обнови список."]
    if path.exists():
        previous = json.loads(path.read_text())
        if previous["stage"] != "rejected":
            return verify_split(cab, previous), ["Сборка подтверждена повторным чтением Ozon."]
    heads = ozon_headers(cab["client_id_ext"], cab["token"])
    detail = pull_ozon_get(heads, "fbs", posting, strict=True)
    if detail.get("posting_number") != posting or detail.get("status") != "awaiting_packaging":
        raise PackError("Ozon не подтвердил готовность исходного отправления к сборке")
    quantities, marks = _shipment_units(detail)
    products = [{"product_id": sku, "quantity": qty} for sku, qty in quantities.items()]
    body = {"posting_number": posting, "packages": packages(products, split=split), "with": {"additional_data": False}}
    state = {"stage": "requested", "posting": posting, "packages": body["packages"], "marks": marks}
    ledger.write_state(path, state)


    r = req("POST", OZON_SHIP, headers=ozon_headers(cab["client_id_ext"], cab["token"]), json=body, retry_safe=False)
    if r.status_code != 200:
        if 400 <= r.status_code < 500 and r.status_code not in (408, 409, 429):
            state["stage"] = "rejected"
            ledger.write_state(path, state)
        detail = (r.text or "")[:300]
        low = detail.lower()
        if "exemplar" in low or "mark" in low:
            # маркированный товар: сначала нужны коды маркировки на позицию
            notes.append("Ozon %s: площадка требует коды маркировки до сборки. %s" % (posting, detail))
        else:
            notes.append("Ozon %s: не собрал (%s) %s" % (posting, r.status_code, detail))
        return [], notes
    try:
        data = r.json()
    except ValueError:
        return [], ["Ozon %s: нераспознанный ответ на сборку." % posting]
    result = data.get("result")
    if isinstance(result, dict):
        result = result.get("posting_numbers") or result.get("result") or []
    if result and (not isinstance(result, list) or any(not isinstance(x, str) or not x.strip() for x in result)
                   or len(set(result)) != len(result)):
        raise PackError("Ozon вернул некорректные номера после сборки. Обнови заказ перед повтором.")
    state.update(stage="accepted", numbers=result or [])
    ledger.write_state(path, state)
    if len(body["packages"]) > 1 or not result or result != [posting]:
        numbers = verify_split(cab, state)
    else:
        numbers = result


    if len(numbers) > 1:
        notes.append("Ozon %s разделено на %s отправлений: %s" % (posting, len(numbers), ", ".join(numbers)))
    return numbers, notes


def finish_local(cab, posting):
    import wb_kiz_control as ledger
    path = _split_path(cab, posting)
    if path.exists():
        # Перенос после локальной записи. Прерванный процесс остаётся в очереди.
        target = ledger.private_dir("ozon-assembly-done") / path.name
        try:
            path.replace(target)
        except FileNotFoundError:
            return
        ledger.sync_directory(path.parent)
        ledger.sync_directory(target.parent)


def recover_assemblies(client, cab):
    from db import delete_shipments_by_ext, get_shipments_by_ext, run_lock, set_work_state
    import wb_kiz_control as ledger
    issues = []
    paths = sorted(ledger.private_dir("ozon-assembly").glob("%s-*.json" % cab["id"]),
                   key=lambda p: p.name)
    for path in paths:
        state = {}
        try:
            state = json.loads(path.read_text())
            posting = state["posting"]
            owners = get_shipments_by_ext(cab["id"], "fbs", [posting])
            if not owners or state["stage"] == "rejected":
                continue
            with run_lock(name="kiz-%s" % owners[0]["id"], blocking=False):
                if not path.exists():
                    continue
                state = json.loads(path.read_text())
                if state["stage"] == "rejected":
                    continue
                numbers = verify_split(cab, state)
            # Обновление отправления берёт тот же замок при записи маркировки.
            refresh_ozon(client, cab, numbers)
            children = get_shipments_by_ext(cab["id"], "fbs", numbers)
            if {r["ext_id"] for r in children} != set(numbers):
                raise PackError("Состав дочерних отправлений ещё не сохранён")
            set_work_state([r["id"] for r in children if r["status_group"] in ("new","assembling","ready")], "ready")
            if posting not in numbers:
                delete_shipments_by_ext(cab["id"], "fbs", [posting])
            finish_local(cab, posting)
        except (FileNotFoundError, BlockingIOError):
            continue
        except Exception as exc:
            issues.append("%s: %s" % (state.get("posting", "") if isinstance(state, dict) else "", exc))
    if issues:
        raise PackError("; ".join(issues[:4]))


def refresh_ozon(client, cab, postings):
    """Перечитать отправления после сборки, чтобы статус и номера стали свежими."""
    if not postings:
        return 0
    from shipments_pull import handle_ozon

    heads = ozon_headers(cab["client_id_ext"], cab["token"])
    return handle_ozon(client, cab, "fbs", [{"posting_number": p} for p in postings], heads)
