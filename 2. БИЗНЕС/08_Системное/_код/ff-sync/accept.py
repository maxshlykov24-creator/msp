"""Полная сверка учёта по проведённым Приёмкам и Отгрузкам МойСклад.

run() — актуальный полный источник. legacy_run() сохраняет старую проверку
для совместимости архивных тестов; в рабочем расписании она не вызывается.

Заведение карточки и заказ поставщика — ещё не приёмка. Товар считается
принятым, когда кладовщик провёл в МойСклад «Приёмку» по этому заказу и
остаток сел на склад. До этого партия ничего не должна: в lots.accepted_at
пусто, хранение и сборка по ней равны нулю.
"""

from datetime import datetime, timedelta, timezone

from db import init_db, lots_awaiting_accept, mark_lot_accepted, run_lock
from net import MS_BASE, ms_headers, req

MSK = timezone(timedelta(hours=3))
POS_LIMIT = 1000


def product_id_of(position):
    href = (((position.get("assortment") or {}).get("meta") or {}).get("href") or "")
    return href.rstrip("/").rsplit("/", 1)[-1].split("?")[0] if href else ""


def supply_positions(supply_id):
    """Позиции приёмки постранично: у большой поставки их больше сотни."""
    out = []
    offset = 0
    while True:
        r = req(
            "GET",
            MS_BASE + "/entity/supply/%s/positions" % supply_id,
            headers=ms_headers(),
            params={"limit": POS_LIMIT, "offset": offset},
        )
        if r.status_code != 200:
            return out, "позиции приёмки %s: %s" % (supply_id, r.status_code)
        data = r.json() or {}
        rows = data.get("rows") or []
        out.extend(rows)
        offset += len(rows)
        if len(rows) < POS_LIMIT or offset >= int((data.get("meta") or {}).get("size") or 0):
            return out, ""


def supplies_of_order(order_id):
    """Приёмки, привязанные к заказу поставщика."""
    r = req("GET", MS_BASE + "/entity/purchaseorder/%s" % order_id, headers=ms_headers())
    if r.status_code != 200:
        return [], "заказ поставщика %s: %s" % (order_id, r.status_code)
    ids = []
    for item in (r.json() or {}).get("supplies") or []:
        href = ((item or {}).get("meta") or {}).get("href") or ""
        sid = href.rstrip("/").rsplit("/", 1)[-1].split("?")[0]
        if sid:
            ids.append(sid)
    return ids, ""


def accepted_map(order_id):
    """{ms_product_id: дата приёмки} по одному заказу поставщика.

    Берём самую раннюю проведённую приёмку: клиент платит с первых суток,
    когда товар физически лёг на склад, а не с последней долитой партии.
    """
    ids, err = supplies_of_order(order_id)
    if err:
        return {}, err
    found = {}
    for sid in ids:
        r = req("GET", MS_BASE + "/entity/supply/%s" % sid, headers=ms_headers())
        if r.status_code != 200:
            continue
        doc = r.json() or {}
        if not doc.get("applicable"):
            # черновик приёмки склад не двигает
            continue
        if doc.get("deleted"):
            # приёмка лежит в корзине: остаток она уже не держит
            continue
        when = str(doc.get("moment") or "").replace(" ", "T")
        if not when:
            continue
        rows, perr = supply_positions(sid)
        if perr:
            return found, perr
        for pos in rows:
            pid = product_id_of(pos)
            if not pid:
                continue
            if pid not in found or when < found[pid]:
                found[pid] = when
    return found, ""


def legacy_run(blocking=True):
    init_db()
    with run_lock("accept", blocking=blocking):
        return _run()


def _run():
    lots = lots_awaiting_accept()
    if not lots:
        return {"checked": 0, "accepted": [], "errors": []}
    cache = {}
    accepted = []
    errors = []
    for lot in lots:
        order_id = lot["ms_supply_id"]
        if order_id not in cache:
            cache[order_id], err = accepted_map(order_id)
            if err:
                errors.append(err)
        when = cache[order_id].get(lot["ms_product_id"])
        if not when:
            continue
        mark_lot_accepted(lot["id"], when)
        accepted.append({"id": lot["id"], "article": lot["article"] or "", "at": when[:16]})
        print("приёмка партии %s: %s" % (lot["id"], when[:16]))
    return {"checked": len(lots), "accepted": accepted, "errors": errors}


def stamp():
    return datetime.now(MSK).isoformat(timespec="seconds")



# Авторитетный учёт по полным проведённым документам МойСклад.
import hashlib
import json
import math
from collections import defaultdict
from db import connect, get_setting, pending_invoices, set_setting
from ms import attrs_by_name, org_id, store_id


def ref_id(value):
    return product_id_of({'assortment': value})


def ledger_get(path, **kwargs):
    """Bounded retries for read-only ledger requests; never repeat mutations."""
    import time
    for attempt in range(5):
        response = req('GET', MS_BASE + path, headers=ms_headers(), **kwargs)
        if response.status_code != 429 or attempt == 4:
            return response
        try:
            delay = max(float(response.headers.get('Retry-After') or 0), 3 * (attempt + 1))
        except (ValueError, TypeError):
            delay = 3 * (attempt + 1)
        if not math.isfinite(delay) or delay > 30:
            return response
        time.sleep(delay)


def ms_pages(path, params=None):
    rows, seen, expected = [], set(), None
    while True:
        r = ledger_get(path, params=dict(params or {}, limit=1000, offset=len(rows)))
        if r.status_code != 200:
            raise ValueError('МойСклад: %s, HTTP %s. Учёт не изменён.' % (path, r.status_code))
        data = r.json()
        size, page = data.get('meta', {}).get('size'), data.get('rows', [])
        if size is None or (expected is not None and size != expected) or (not page and len(rows) < size):
            raise ValueError('Неполная выборка МойСклад: ' + path)
        expected = size
        for row in page:
            key = row.get('id') or row.get('meta', {}).get('href')
            if not key or key in seen:
                raise ValueError('Повтор страницы МойСклад: ' + path)
            seen.add(key)
        rows.extend(page)
        if len(rows) == size:
            return rows
        if len(rows) > size:
            raise ValueError('Размер выборки МойСклад изменился: ' + path)


def ms_get(path):
    r = ledger_get(path)
    if r.status_code != 200:
        raise ValueError('МойСклад: %s, HTTP %s' % (path, r.status_code))
    return r.json()


def number(raw, field, optional=False):
    if raw is None or raw == '':
        if optional:
            return None
        raise ValueError('Не заполнено поле ' + field)
    try:
        value = float(str(raw).replace(',', '.'))
    except (TypeError, ValueError):
        raise ValueError('Некорректное поле ' + field)
    if not math.isfinite(value) or value < 0:
        raise ValueError('Некорректное поле ' + field)
    return value


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def document_header(doc, kind):
    return {'id': doc['id'], 'kind': kind, 'name': doc.get('name', ''),
            'moment': doc.get('moment', ''), 'updated': doc.get('updated', ''),
            'posted': bool(doc.get('applicable') and not doc.get('deleted')),
            'store': ref_id(doc.get('store')), 'agent': ref_id(doc.get('agent')),
            'agent_type': doc.get('agent', {}).get('meta', {}).get('type', '')}


def fetch_snapshot():
    products, parties, party_cache = {}, {}, {}
    for archived in ('false', 'true'):
        for p in ms_pages('/entity/product', {'filter': 'archived=' + archived}):
            attrs = attrs_by_name(p)
            products[p['id']] = {'id': p['id'], 'name': p.get('name', ''), 'article': p.get('article', ''),
                'barcode': next((str(v) for row in p.get('barcodes', []) for k, v in row.items() if k != 'meta'), ''),
                'gtin': str(attrs.get('GTIN') or ''), 'tracking_type': p.get('trackingType', 'NOT_TRACKED'),
                'liters': number(attrs.get('Литраж, л'), 'Литраж, л', True),
                'pick_rate': number(attrs.get('Стоимость сборки, ₽'), 'Стоимость сборки, ₽', True),
                'archived': bool(p.get('archived')), 'updated': p.get('updated', '')}
    # Не пропускаем другие документы, которые могли изменить остаток.
    for kind in ('purchasereturn', 'enter', 'loss', 'move', 'retaildemand', 'retailsalesreturn'):
        if any(x.get('applicable') and not x.get('deleted') for x in ms_pages('/entity/' + kind)):
            raise ValueError('Обнаружены движения %s. Нужна сверка их влияния на хранение; предыдущий учёт сохранён.' % kind)
    docs, headers = [], []
    known = {x['ms_counterparty_id'] for x in __import__('db').list_clients()}
    for kind in ('supply', 'demand', 'salesreturn'):
        originals = ms_pages('/entity/' + kind)
        for doc in originals:
            header = document_header(doc, kind)
            headers.append(header)
            if not header['posted']:
                continue
            moment = header['moment'].replace(' ', 'T')
            try:
                when = datetime.fromisoformat(moment).replace(tzinfo=MSK)
            except ValueError:
                raise ValueError('Некорректная дата документа %s №%s' % (kind, header['name']))
            if when > datetime.now(MSK):
                raise ValueError('Проведённый документ %s №%s имеет будущую дату. Проверь дату в МойСклад.' % (kind, header['name']))
            if not header['store']:
                raise ValueError('У документа не указан склад: ' + header['name'])
            cache_key = (header['agent_type'], header['agent'])
            if cache_key not in party_cache:
                if header['agent_type'] not in ('counterparty', 'organization') or not header['agent']:
                    raise ValueError('Не определён контрагент документа №' + header['name'])
                a = ms_get('/entity/%s/%s' % cache_key)
                if header['agent_type'] == 'organization':
                    if not a.get('inn'):
                        raise ValueError('У организации документа №%s не заполнен ИНН для привязки клиента' % header['name'])
                    candidates = []
                    for archived in ('false', 'true'):
                        candidates += ms_pages('/entity/counterparty', {'filter': 'inn=%s;archived=%s' % (a['inn'], archived)})
                    candidates = [x for x in candidates if x.get('inn') == a['inn']]
                    if a.get('kpp'):
                        candidates = [x for x in candidates if x.get('kpp') == a['kpp']]
                    selected = [x for x in candidates if x['id'] in known]
                    if len(selected) == 1:
                        a = selected[0]
                    elif len(candidates) == 1:
                        a = candidates[0]
                    else:
                        raise ValueError('Организация документа №%s не сопоставлена с одним контрагентом по реквизитам' % header['name'])
                parties[a['id']] = {'id': a['id'], 'name': a['name']}
                party_cache[cache_key] = a['id']
            positions = []
            for pos in ms_pages('/entity/%s/%s/positions' % (kind, doc['id'])):
                typ = pos.get('assortment', {}).get('meta', {}).get('type')
                if typ == 'service':
                    continue
                pid = product_id_of(pos)
                if typ != 'product' or pid not in products:
                    raise ValueError('Неподдержанная складская позиция в документе №%s: %s' % (header['name'], typ))
                positions.append({'id': pos['id'], 'product': pid, 'qty': number(pos.get('quantity'), 'количество')})
            docs.append(dict(header, moment=moment, party=party_cache[cache_key], positions=positions))
    # Документ мог измениться во время чтения его позиций.
    current = [document_header(d, kind) for kind in ('supply', 'demand', 'salesreturn') for d in ms_pages('/entity/' + kind)]
    if canonical(sorted(headers, key=lambda x: x['id'])) != canonical(sorted(current, key=lambda x: x['id'])):
        raise ValueError('Документы МойСклад изменились во время сверки. Повтори обновление.')
    # Тариф/литраж не должен меняться между первой страницей и расчётом.
    current_products = {p['id']: p.get('updated', '') for archived in ('false', 'true')
                        for p in ms_pages('/entity/product', {'filter': 'archived=' + archived})}
    if current_products != {i: p['updated'] for i, p in products.items()}:
        raise ValueError('Карточки товаров изменились во время сверки. Повтори обновление.')
    stock = {}
    for archived in ('false', 'true'):
        for r in ms_pages('/report/stock/all', {'filter': 'stockMode=all;archived=' + archived}):
            stock[ref_id(r)] = float(r.get('stock') or 0)
    return {'products': products, 'parties': parties, 'documents': docs, 'stock': stock}


def transfer_documents(snapshot):
    """Reconstruct confirmed receipt reallocations without rewriting source documents.

    The original receipt remains historical truth for closed bills. The destination
    document is a transfer of the remaining stock, never a second physical intake.
    An exact source contract makes subsequent edits fail closed for a new review.
    """
    from copy import deepcopy
    from collections import Counter
    docs = deepcopy(snapshot['documents'])
    by_id = {d['id']: d for d in docs}
    used = set()
    def contract(d):
        return {k: d[k] for k in ('id', 'kind', 'moment', 'store', 'party', 'posted')} | {
            'positions': sorted(d['positions'], key=lambda p: p['id'])}
    def quantities(d):
        result = Counter()
        for p in d['positions']:
            result[p['product']] += number(p['qty'], 'transfer quantity')
        return result
    def unchanged_header(a, b):
        return all(a[k] == b[k] for k in ('id', 'kind', 'moment', 'store', 'party', 'posted'))
    def require_current(doc):
        if (doc['id'] in used or doc['id'] not in by_id or doc['kind'] != 'supply'
                or not doc['posted'] or contract(by_id[doc['id']]) != contract(doc)):
            raise ValueError('Изменены документы согласованного переноса остатка: ' + doc['name'])
        used.add(doc['id'])
    for rule in snapshot.get('receipt_transfers', []):
        old, current, target = (rule[k] for k in ('source_before', 'source_after', 'destination'))
        if 'destination_before' in rule:
            before = rule['destination_before']
            require_current(target)
            if not unchanged_header(before, target):
                raise ValueError('Изменены реквизиты приёмки назначения переноса')
            original = {p['id']: p for p in before['positions']}
            actual = {p['id']: p for p in target['positions']}
            if (len(original) != len(before['positions']) or len(actual) != len(target['positions'])
                    or any(actual.get(k) != v for k, v in original.items())):
                raise ValueError('Изменены ранее учтённые строки приёмки назначения')
            added = {k: v for k, v in actual.items() if k not in original}
            links = rule.get('position_sources', {})
            if not added or set(links) != set(added):
                raise ValueError('Не сопоставлены все добавленные строки переноса')
            transfers = {}
            sources = [(old, current)] + [(x['before'], x['after']) for x in rule.get('other_sources', [])]
            for prior, amended in sources:
                require_current(amended)
                if (not unchanged_header(prior, amended) or prior['party'] != old['party']
                        or prior['party'] == target['party'] or prior['store'] != target['store']):
                    raise ValueError('Изменились реквизиты источника переноса')
                parts = {p['id']: p for p in prior['positions']}
                rest = {p['id']: p for p in amended['positions']}
                if (len(parts) != len(prior['positions']) or len(rest) != len(amended['positions'])
                        or not rest.keys() <= parts.keys()):
                    raise ValueError('Неизвестная строка в исходной приёмке')
                reductions = {k: v['qty'] - rest.get(k, {}).get('qty', 0) for k, v in parts.items()}
                if (not any(reductions.values()) or any(x < 0 for x in reductions.values())
                        or any(rest[k]['product'] != parts[k]['product'] for k in rest)):
                    raise ValueError('Изменился товар или выросло количество в источнике переноса')
                for key, pos in added.items():
                    link = links[key]
                    if link['document'] != prior['id']:
                        continue
                    src = parts.get(link['position'])
                    if not src or src['product'] != pos['product'] or pos['qty'] <= 0:
                        raise ValueError('Товары в переносе не совпадают')
                    reductions[src['id']] -= pos['qty']
                    funding = prior
                    if prior['moment'] > target['moment']:
                        # Поздняя запись исправлена складом. Списываем только из указанной
                        # более ранней приёмки, уже имевшей этот товар на момент переноса.
                        funding = by_id.get(link.get('earlier_receipt')) or {}
                    if (funding.get('kind') != 'supply' or not funding.get('posted')
                            or funding['party'] != prior['party'] or funding['store'] != prior['store']
                            or funding['moment'] > target['moment']
                            or not any(x['product'] == pos['product'] for x in funding['positions'])):
                        raise ValueError('Не подтверждён источник остатка на дату переноса')
                    transfers[key] = dict(party=funding['party'], store=funding['store'], receipt_id=funding['id'],
                                          received_at=funding['moment'], name=funding['name'], reviewed_position=True)
                if any(reductions.values()):
                    raise ValueError('Количество в добавленных строках не совпадает с уменьшением источника')
                by_id[amended['id']]['positions'] = deepcopy(prior['positions'])
            if transfers.keys() != added.keys():
                raise ValueError('Не подтверждены документы всех строк переноса')
            by_id[target['id']]['transfer_positions'] = transfers
            continue
        for expected in (current, target):
            if expected['id'] in used or expected['id'] not in by_id or contract(by_id[expected['id']]) != contract(expected):
                raise ValueError('Изменены документы согласованного переноса остатка. Нужна повторная сверка: ' + expected['name'])
            used.add(expected['id'])
        if (any(d['kind'] != 'supply' or not d['posted'] for d in (old, current, target))
                or {k: contract(old)[k] for k in contract(old) if k != 'positions'} !=
                   {k: contract(current)[k] for k in contract(current) if k != 'positions'}
                or old['party'] == target['party'] or old['moment'] >= target['moment']):
            raise ValueError('Некорректное основание переноса остатка')
        removed = quantities(old)
        removed.subtract(quantities(current))
        if any(q < 0 for q in removed.values()) or not +removed or +removed != quantities(target):
            raise ValueError('Количество переноса не совпадает с изменением исходной приёмки')
        by_id[current['id']]['positions'] = deepcopy(old['positions'])
        by_id[target['id']]['transfer_from'] = {'party': old['party'], 'store': old['store'],
                                               'received_at': old['moment'], 'name': old['name']}
        if rule.get('from_original_receipt'):
            by_id[target['id']]['transfer_from']['receipt_id'] = old['id']
    return docs


class ReceiptShortage(ValueError):
    def __init__(self, document, product, quantity):
        self.day = datetime.fromisoformat(document['moment']).date()
        super().__init__('Отгрузка №%s от %s: не хватает приёмки товара %s (%g). Проверь документы и склад.'
                         % (document['name'], self.day.strftime('%d.%m.%Y'), product, quantity))


def matched_late_postings(snapshot, docs):
    """Match an exact verified shortage to a later documented receipt, without dating stock back."""
    indexed = {d['id']: d for d in docs}
    matches = {}
    reserved = defaultdict(float)
    for rule in snapshot.get('matched_late_postings', []):
        if 'scope_parties' in snapshot and rule['party'] not in snapshot['scope_parties']:
            continue
        keys = []
        for field, kind in (('demand', 'demand'), ('receipt', 'supply')):
            expected = rule[field]
            doc = indexed.get(expected['id'])
            if (not doc or doc['kind'] != kind or not doc['posted'] or doc.get('transfer_from')
                    or doc['moment'] != expected['moment'] or doc['party'] != rule['party']
                    or doc['store'] != rule['store']):
                raise ValueError('Изменён документ согласованной поздней записи приёмки.')
            pos = next((p for p in doc['positions'] if p['id'] == expected['position']), None)
            if (not pos or pos['product'] != rule['product'] or pos['qty'] != expected['qty']
                    or pos['id'] in doc.get('transfer_positions', {})):
                raise ValueError('Изменена позиция согласованной поздней записи приёмки.')
            keys.append('ms:%s:%s:%s' % (kind, doc['id'], pos['id']))
        demand, receipt = keys
        qty = rule['receipt']['qty']
        if 'matched_qty' in rule:
            if not rule.get('reason') or len(rule.get('source_sha256', '')) != 64:
                raise ValueError('Не подтверждена часть поздней приёмки.')
            qty = number(rule['matched_qty'], 'количество из поздней приёмки')
        if (demand in matches or reserved[receipt] + qty > rule['receipt']['qty']
                or not 0 < qty <= rule['demand']['qty']
                or rule['receipt']['moment'] <= rule['demand']['moment']):
            raise ValueError('Некорректная сверка отгрузки с поздней записью приёмки.')
        matches[demand] = (receipt, qty)
        reserved[receipt] += qty
    return matches


def build_plan(snapshot, groups):
    products = snapshot['products']
    membership = {}
    for n, group in enumerate(groups):
        for party in group:
            if party in membership:
                raise ValueError('Контрагент указан в нескольких группах')
            membership[party] = 'group:%s' % n
    buckets, lots, moves, balance = defaultdict(list), {}, {}, defaultdict(float)
    closing_transfers = set()
    docs = transfer_documents(snapshot)
    matches = matched_late_postings(snapshot, docs)
    shipped_before_posting = {}
    for doc in sorted(docs, key=lambda d: (d['moment'], d['kind'] not in ('supply', 'salesreturn'), d['id'])):
        for pos in doc['positions']:
            qty, pid = pos['qty'], pos['product']
            if not qty:
                continue
            p = products[pid]
            key = 'ms:%s:%s:%s' % (doc['kind'], doc['id'], pos['id'])
            base = dict(ms_product_id=pid, article=p['article'], barcode=p.get('barcode', ''), gtin=p.get('gtin', ''),
                        name=p['name'], tracking_type=p.get('tracking_type', ''), liters=p.get('liters'),
                        pick_rate=p.get('pick_rate'), dims='', party=doc['party'], ms_store_id=doc['store'],
                        received_at=doc['moment'], accepted_at=doc['moment'], ms_supply_id=doc['id'],
                        source_key=key, source_document=({'supply':'Приёмка', 'salesreturn':'Возврат покупателя', 'demand':'Отгрузка'}[doc['kind']])+' №'+doc['name'])
            base['storage_from'] = None
            bucket = (membership.get(doc['party'], doc['party']), doc['store'], pid)
            transfer = doc.get('transfer_from') or doc.get('transfer_positions', {}).get(pos['id'])
            if transfer:
                source_bucket = (membership.get(transfer['party'], transfer['party']), transfer['store'], pid)
                if source_bucket == bucket:
                    raise ValueError('Для переноса нужны раздельные остатки контрагентов, убери общую группу')
                left = qty
                for receipt_key in buckets[source_bucket]:
                    receipt = lots[receipt_key]
                    if transfer.get('receipt_id') and receipt['ms_supply_id'] != transfer['receipt_id']:
                        continue
                    take = min(left, receipt['qty_left'])
                    if take <= 0:
                        continue
                    receipt['qty_left'] -= take
                    moves[key+':transfer:'+receipt_key] = {'lot_key': receipt_key, 'qty': take,
                        'kind': 'out', 'ref': doc['id'], 'created_at': doc['moment']}
                    left -= take
                    if left < 1e-7:
                        break
                if left > 1e-7:
                    raise ValueError('Для переноса №%s не хватает остатка %s (%g)' % (doc['name'], p['article'], left))
                # Day of transfer is charged once, to the source owner. Destination
                # storage begins next morning; physical intake date is retained.
                base['received_at'] = transfer['received_at']
                base['source_document'] = 'Перенос №%s из Приёмки №%s' % (doc['name'], transfer['name'])
                if transfer.get('receipt_id') and (doc['moment'][11:19] == '23:59:00' or transfer.get('reviewed_position')):
                    closing_transfers.add(key)
                balance[pid] -= qty
            balance[pid] += qty if doc['kind'] in ('supply', 'salesreturn') else -qty
            if doc['kind'] in ('supply', 'salesreturn'):
                lots[key] = dict(base, ledger_kind='receipt', qty_in=qty, qty_left=qty - shipped_before_posting.pop(key, 0))
                buckets[bucket].append(key)
            else:
                # Самостоятельное начисление сборки контрагенту отгрузки.
                lots[key] = dict(base, ledger_kind='assembly', qty_in=0, qty_left=0)
                moves[key+':pick'] = {'lot_key': key, 'qty': qty, 'kind': 'pick', 'ref': doc['id'], 'created_at': doc['moment']}
                left = qty
                for receipt_key in buckets[bucket]:
                    receipt = lots[receipt_key]
                    take = min(left, receipt['qty_left'])
                    if take <= 0:
                        continue
                    receipt['qty_left'] -= take
                    moves[key+':'+receipt_key] = {'lot_key': receipt_key, 'qty': take, 'kind': 'ship', 'ref': doc['id'], 'created_at': doc['moment']}
                    left -= take
                    if left < 1e-7:
                        break
                if key in matches:
                    receipt_key, confirmed = matches.pop(key)
                    if abs(left - confirmed) > 1e-7:
                        raise ValueError('Изменился остаток по согласованной поздней записи приёмки.')
                    shipped_before_posting[receipt_key] = shipped_before_posting.get(receipt_key, 0) + confirmed
                    moves[key+':'+receipt_key] = {'lot_key': receipt_key, 'qty': confirmed,
                        'kind': 'ship', 'ref': doc['id'], 'created_at': doc['moment']}
                    left = 0
                if left > 1e-7:
                    raise ReceiptShortage(doc, p['article'] or pid, left)
    if matches or shipped_before_posting:
        raise ValueError('Не все согласованные поздние записи приёмок подтверждены.')
    mismatches = [p for p in set(balance) | set(snapshot['stock']) if abs(balance[p]-snapshot['stock'].get(p,0)) > 1e-6]
    if mismatches:
        raise ValueError('Документы расходятся с остатками МойСклад по %s товарам. Учёт не изменён.' % len(mismatches))
    approved = {}
    for rule in snapshot.get('late_receipts', []):
        key = rule['source_key']
        lot = lots.get(key)
        fields = ('party', 'ms_store_id', 'accepted_at', 'ms_product_id', 'qty_in')
        if key in approved or not lot or lot['ledger_kind'] != 'receipt' or any(lot[k] != rule[k] for k in fields):
            raise ValueError('Изменена согласованная дополнительная позиция приёмки: ' + key)
        start = datetime.strptime(rule['storage_from'], '%Y-%m-%d').date()
        closed = datetime.strptime(rule['closed_through'], '%Y-%m-%d').date()
        received = datetime.fromisoformat(lot['accepted_at']).date()
        if rule.get('mode') == 'first_open_day':
            if (not rule.get('reason') or len(rule.get('source_sha256', '')) != 64
                    or received > closed or start != closed + timedelta(days=1)
                    or any(m['lot_key'] == key and m['created_at'][:10] <= rule['closed_through']
                           for m in moves.values())):
                raise ValueError('Не подтверждена новая позиция на начало открытого периода.')
        elif not received < start <= closed:
            raise ValueError('Некорректный период согласованного доначисления')
        lot['storage_from'] = start.isoformat()
        approved[key] = rule['closed_through']
    return {'lots': lots, 'moves': moves, 'qty': round(sum(x['qty_left'] for x in lots.values()), 3),
            'late_receipt_keys': approved, 'closing_transfers': closing_transfers}


CORRECTION_FIELDS = ('id', 'client_id', 'source_key', 'ms_product_id', 'qty_in',
                     'accepted_at', 'ledger_kind', 'storage_from', 'billed_until')


def approved_closed_correction(old, before, after, rule, *, retired=False, invoiced=False):
    """Exact, audited historical correction; never rewrites invoice snapshots.

    A movement permission is consumed by applying its exact before/after pair.
    Retired pre-invoice assembly rows remain archived and cannot reappear.
    """
    if not isinstance(rule, dict) or not rule.get('reason') or len(rule.get('source_sha256', '')) != 64:
        return False
    if rule.get('lot') != {k: old.get(k) for k in CORRECTION_FIELDS}:
        return False
    before, after = [list(x) for x in before], [list(x) for x in after]
    if retired:
        return (rule.get('mode') == 'retire_uninvoiced_assembly'
                and old['ledger_kind'] == 'assembly' and old['qty_in'] == 0
                and not invoiced and not after
                and (before == rule.get('before') if old['source_active'] else not before))
    return (rule.get('mode') == 'replace_closed_moves'
            and before == rule.get('before') and after == rule.get('after'))


def approved_receipt_replacement(old, before, rule, plan, clients):
    """Archive an exactly approved replaced receipt, retaining its invoice history."""
    if not isinstance(rule, dict) or rule.get('mode') != 'retire_replaced_receipt':
        return False
    if not rule.get('reason') or len(rule.get('source_sha256', '')) != 64:
        return False
    if rule.get('lot') != {k: old.get(k) for k in CORRECTION_FIELDS}:
        return False
    expected = rule.get('replacement') or {}
    new = plan['lots'].get(expected.get('source_key'))
    fields = ('source_key', 'party', 'ms_store_id', 'ms_product_id',
              'accepted_at', 'qty_in', 'ledger_kind', 'storage_from')
    if not new or expected != {k: new.get(k) for k in fields}:
        return False
    return (old['ledger_kind'] == new['ledger_kind'] == 'receipt'
            and old['source_key'] != new['source_key']
            and old['client_id'] == clients.get(new['party'])
            and old['ms_product_id'] == new['ms_product_id']
            and old['ms_store_id'] == new['ms_store_id']
            and old['accepted_at'][:10] == new['accepted_at'][:10]
            and ([list(x) for x in before] == rule.get('before')
                 if old['source_active'] else not before))


def apply_plan(snapshot, plan, groups, scope_parties=None):
    """Атомарная замена активного представления; старые партии/счета сохраняются."""
    now = stamp()
    source = dict(snapshot, groups=groups)
    source_json = canonical(source)
    digest = hashlib.sha256(source_json.encode()).hexdigest()
    conn = connect()
    try:
        with conn:
            conn.execute('BEGIN IMMEDIATE')
            old_lots = {(x['source_key'] or 'legacy:%s' % x['id']):dict(x) for x in conn.execute('SELECT * FROM lots')}
            old_moves = defaultdict(list)
            for m in conn.execute('SELECT m.*,l.source_key AS lot_key FROM lot_moves m JOIN lots l ON l.id=m.lot_id WHERE m.source_active=1'):
                old_moves[m['lot_key']].append(dict(m))
            cutoffs = {x['client_id']:x['day'] for x in conn.execute('SELECT client_id,max(billed_until) day FROM lots GROUP BY client_id') if x['day']}
            if conn.execute("SELECT ms_counterparty_id FROM clients WHERE coalesce(ms_counterparty_id,'')<>'' GROUP BY ms_counterparty_id HAVING count(*)>1").fetchone():
                raise ValueError('В панели есть дубли привязки к контрагенту МойСклад. Нужна сверка клиентов.')
            clients = {x['ms_counterparty_id']:x['id'] for x in conn.execute('SELECT * FROM clients')}
            for pid, party in snapshot['parties'].items():
                if scope_parties is not None and pid not in scope_parties:
                    continue
                if pid not in clients:
                    clients[pid] = conn.execute('INSERT INTO clients(code,name,ms_counterparty_id,ms_org_id,ms_store_id,active) VALUES (?,?,?,?,?,1)',
                        ('MS-'+pid.replace('-','')[:12], party['name'], pid, org_id(), store_id())).lastrowid
            scope_ids = None
            if scope_parties is not None:
                if not scope_parties or any(p not in clients for p in scope_parties):
                    raise ValueError('Неизвестный контрагент отдельной сверки')
                scope_ids = {clients[p] for p in scope_parties}
                if any(l['party'] not in scope_parties for l in plan['lots'].values()):
                    raise ValueError('План вышел за границы отдельной сверки')
                old_lots = {k:l for k,l in old_lots.items() if l['client_id'] in scope_ids}
            pending = pending_invoices(conn)
            if pending and (scope_ids is None or not scope_ids.isdisjoint(pending)):
                raise ValueError('Есть неподтверждённый счёт. Заверши его, затем обнови учёт.')
            correction_row = conn.execute("SELECT value FROM settings WHERE key='ledger:closed_corrections'").fetchone()
            corrections = json.loads(correction_row[0]) if correction_row else {}
            for key, old in old_lots.items():
                closed = old['billed_until']
                if not closed:
                    continue
                new = plan['lots'].get(key)
                before = sorted((m['created_at'],m['kind'],m['qty']) for m in old_moves[key] if m['created_at'][:10] <= closed)
                if new and (corrections.get(key) or {}).get('mode') == 'retire_replaced_receipt':
                    raise ValueError('Повторно проведена согласованно заменённая приёмка партии %s. Нужна сверка.' % old['id'])
                if not new and approved_receipt_replacement(old, before, corrections.get(key), plan, clients):
                    continue
                if not new and approved_closed_correction(
                        old, before, [], corrections.get(key), retired=True,
                        invoiced=bool(conn.execute('SELECT 1 FROM invoice_lots WHERE lot_id=? LIMIT 1', (old['id'],)).fetchone())):
                    continue
                changed = not new or clients.get(new['party']) != old['client_id'] or any(
                    new.get(k) != old.get(k) for k in ('ms_product_id','qty_in','accepted_at','ledger_kind','storage_from'))
                if changed:
                    rule = corrections.get(key) or {}
                    # Applies only once, to a reviewed receipt and exact before/after values.
                    revision = ('accepted_at', 'qty_in')
                    approved_revision = (new and old['ledger_kind'] == new['ledger_kind'] == 'receipt'
                        and rule.get('mode') == 'revise_closed_receipt' and rule.get('reason')
                        and len(rule.get('source_sha256', '')) == 64
                        and rule.get('lot') == {f: old.get(f) for f in CORRECTION_FIELDS}
                        and rule.get('revision') == {f: new[f] for f in revision}
                        and clients.get(new['party']) == old['client_id']
                        and all(old.get(f) == new.get(f) for f in ('ms_product_id','ms_store_id','storage_from')))
                    if not approved_revision:
                        raise ValueError('%s, %s: изменилась партия %s, уже учтённая по %s. Сверь изменение с выставленным счётом.' % (old['source_document'], old['article'] or old['name'], old['id'], closed))
                after = sorted((m['created_at'],m['kind'],m['qty']) for m in plan['moves'].values() if m['lot_key']==key and m['created_at'][:10] <= closed)
                if before != after and not approved_closed_correction(old, before, after, corrections.get(key)):
                    raise ValueError('Изменены движения закрытого периода партии %s. Нужна корректировка.' % old['id'])
            for key, new in plan['lots'].items():
                if key not in old_lots and new['party'] in clients and new['accepted_at'][:10] <= cutoffs.get(clients[new['party']], ''):
                    cutoff = cutoffs[clients[new['party']]]
                    # A verified transfer at closing has zero storage or assembly for its destination that day.
                    at_close = key in plan.get('closing_transfers', ()) and new['accepted_at'][:10] == cutoff
                    if not at_close and plan.get('late_receipt_keys', {}).get(key) != cutoff:
                        raise ValueError('Новый документ попал в уже выставленный период. Нужна сверка корректировки.')
            clause = '' if scope_ids is None else ' WHERE client_id IN ('+','.join('?' for _ in scope_ids)+')'
            args = [] if scope_ids is None else sorted(scope_ids)
            conn.execute('UPDATE lots SET source_active=0'+clause, args)
            conn.execute('UPDATE lot_moves SET source_active=0 WHERE lot_id IN (SELECT id FROM lots'+clause+')', args)
            lot_ids = {}
            for key, values in plan['lots'].items():
                values = dict(values)
                values['client_id'] = clients[values.pop('party')]
                values['source_active'] = 1
                cols = list(values)
                old = old_lots.get(key)
                if old:
                    conn.execute('UPDATE lots SET '+','.join(k+'=?' for k in cols)+' WHERE id=?', [values[k] for k in cols]+[old['id']])
                    lot_ids[key] = old['id']
                else:
                    lot_ids[key] = conn.execute('INSERT INTO lots('+','.join(cols)+') VALUES ('+','.join('?' for k in cols)+')', [values[k] for k in cols]).lastrowid
            for key, move in plan['moves'].items():
                v = dict(move);v['lot_id'] = lot_ids[v.pop('lot_key')];v['source_key']=key;v['source_active']=1
                cols=list(v)
                conn.execute('INSERT INTO lot_moves('+','.join(cols)+') VALUES ('+','.join('?' for k in cols)+') ON CONFLICT(source_key) DO UPDATE SET '+','.join(k+'=excluded.'+k for k in cols if k!='source_key'),[v[k] for k in cols])
            conn.execute('UPDATE ms_ledger_products SET active=0')
            if scope_ids is None:
                conn.execute('UPDATE ms_ledger_documents SET active=0')
            else:
                for row in conn.execute('SELECT id,data_json FROM ms_ledger_documents').fetchall():
                    if json.loads(row['data_json'])['party'] in scope_parties:
                        conn.execute('UPDATE ms_ledger_documents SET active=0 WHERE id=?', (row['id'],))
            for pid,p in snapshot['products'].items():
                conn.execute('INSERT INTO ms_ledger_products(id,data_json,synced_at,active) VALUES (?,?,?,1) ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json,synced_at=excluded.synced_at,active=1',(pid,canonical(p),now))
            for d in snapshot['documents']:
                conn.execute('INSERT INTO ms_ledger_documents(id,kind,data_json,synced_at,active) VALUES (?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,data_json=excluded.data_json,synced_at=excluded.synced_at,active=1',(d['id'],d['kind'],canonical(d),now))
            conn.execute('INSERT OR IGNORE INTO ms_ledger_history(digest,created_at,snapshot_json) VALUES (?,?,?)',(digest,now,source_json))
            summary = {'products':len(snapshot['products']), 'receipts':sum(d['kind']=='supply' for d in snapshot['documents']),
                       'returns':sum(d['kind']=='salesreturn' for d in snapshot['documents']),
                       'demands':sum(d['kind']=='demand' for d in snapshot['documents']), 'lots':len(plan['lots']), 'qty':plan['qty']}
            settings = {'ledger:enabled':'1','ledger:last_success':now,'ledger:last_error':'','ledger:summary':canonical(summary)}
            if scope_ids is not None:
                proof = canonical({'last_success': now, 'attempt': get_setting('ledger:last_attempt'),
                                   'global_error': get_setting('ledger:last_error')})
                if snapshot.get('verified_through'):
                    if any(cutoffs.get(cid, '') > snapshot['verified_through'] for cid in scope_ids):
                        raise ValueError('Расхождение затрагивает уже выставленный период. Требуется сверка документов.')
                    proof = canonical(dict(json.loads(proof), verified_through=snapshot['verified_through'],
                                           later_error=snapshot['later_error']))
                settings = {'ledger:scope:%s' % cid: proof for cid in scope_ids}
            if scope_ids is None:
                conn.execute("DELETE FROM settings WHERE key GLOB 'ledger:card:*'")
            else:
                conn.executemany("DELETE FROM settings WHERE key GLOB ?",
                                 [('ledger:card:%s:*' % cid,) for cid in scope_ids])
            for k,v in settings.items():
                conn.execute('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)',(k,v))
            return dict(summary, checked=len(snapshot['documents']), accepted=[{'id':i} for i in lot_ids.values()], errors=[], last_sync=now)
    finally:
        conn.close()


def independent_scopes(snapshot):
    scopes = {tuple(sorted({r[k]['party'] for k in ('source_before','destination')}))
              for r in snapshot.get('receipt_transfers', [])}
    scopes.update((r['party'],) for r in snapshot.get('late_receipts', []))
    for scope in snapshot.get('independent_scopes', []):
        if not isinstance(scope, list) or not scope or any(not isinstance(p, str) or p not in snapshot['parties'] for p in scope):
            raise ValueError('Некорректный список контрагентов отдельной сверки')
        scopes.add(tuple(sorted(set(scope))))
    seen = set()
    for scope in scopes:
        if seen.intersection(scope):
            raise ValueError('Пересекаются независимые группы сверки')
        seen.update(scope)
    return scopes


def billing_scopes(snapshot, groups, previous_parties):
    """Shared stock and approved transfers must always reconcile together."""
    members = set(snapshot['parties']) | set(previous_parties)
    configured = independent_scopes(dict(snapshot, parties=members))
    links = list(groups) + list(configured)
    components = [{party} for party in members]
    for link in links:
        if not isinstance(link, (tuple, list)) or not link or not all(isinstance(p, str) and p for p in link):
            raise ValueError('Некорректная группа контрагентов для сверки')
        group = set(link)
        joined = [c for c in components if c & group]
        if joined:
            components = [c for c in components if not c & group]
            components.append(group.union(*joined))
    return sorted(tuple(sorted(c)) for c in components)


def apply_scope(snapshot, groups, parties, docs):
    stock = defaultdict(float)
    for doc in docs:
        for pos in doc['positions']:
            stock[pos['product']] += pos['qty'] * (1 if doc['kind'] in ('supply', 'salesreturn') else -1)
    scoped = dict(snapshot, documents=docs, stock=dict(stock), scope_parties=sorted(parties),
                  receipt_transfers=[r for r in snapshot.get('receipt_transfers', [])
                                     if r['source_before']['party'] in parties],
                  late_receipts=[r for r in snapshot.get('late_receipts', []) if r['party'] in parties])
    plan = build_plan(scoped, groups)
    return apply_plan(scoped, plan, groups, scope_parties=parties)



def sync_transfer_scope(snapshot, groups, parties=None, billing_locked=False):
    """A verified transfer pair can be billed despite unrelated clients' errors.

    Full-document totals must still agree with the live stock report. No debt,
    shortage or closed-period guard is relaxed for either member of this scope.
    """
    if parties is None:
        parties = {r[k]['party'] for r in snapshot.get('receipt_transfers', [])
                   for k in ('source_before', 'destination')}
    if not parties:
        return
    if any(set(g) & parties and not set(g) <= parties for g in groups):
        raise ValueError('Отдельная сверка пересекает общую группу остатков')
    balance = defaultdict(float)
    for d in snapshot['documents']:
        for p in d['positions']:
            balance[p['product']] += p['qty'] * (1 if d['kind'] in ('supply', 'salesreturn') else -1)
    if any(abs(balance[p]-snapshot['stock'].get(p, 0)) > 1e-6 for p in set(balance)|set(snapshot['stock'])):
        raise ValueError('Общая сверка остатков не пройдена')
    docs = [d for d in snapshot['documents'] if d['party'] in parties]
    from contextlib import nullcontext
    with (nullcontext() if billing_locked else run_lock('billing')):
        return apply_scope(snapshot, groups, parties, docs)


def set_ledger_failure(error):
    # Publish a new generation only on a completed check or a known failure.
    # While fetching, the last verified ledger stays subject to its normal expiry.
    conn = connect()
    try:
        with conn:
            conn.executemany('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)', [
                ('ledger:last_error', str(error)[:500]),
                ('ledger:last_attempt', datetime.now(MSK).isoformat(timespec='microseconds')),
            ])
    finally:
        conn.close()


def reconcile_snapshot(snapshot, groups):
    """Caller holds billing lock across validation and publication of all results."""
    try:
        return apply_plan(snapshot, build_plan(snapshot, groups), groups)
    except ValueError as exc:
        global_error = str(exc)
    set_ledger_failure(global_error)
    conn = connect()
    try:
        previous = list(conn.execute(
            'SELECT DISTINCT c.ms_counterparty_id,l.ms_product_id FROM lots l '
            'JOIN clients c ON c.id=l.client_id WHERE l.source_active=1 AND l.source_key IS NOT NULL'))
        clients = {r[0]: r[1] for r in conn.execute('SELECT ms_counterparty_id,id FROM clients')}
    finally:
        conn.close()

    balance = defaultdict(float)
    owners = defaultdict(set)
    for party, product in previous:
        owners[product].add(party)
    for doc in snapshot['documents']:
        for pos in doc['positions']:
            pid = pos['product']
            owners[pid].add(doc['party'])
            balance[pid] += pos['qty'] * (1 if doc['kind'] in ('supply', 'salesreturn') else -1)
    mismatches = {p for p in set(balance) | set(snapshot['stock'])
                  if abs(balance[p] - snapshot['stock'].get(p, 0)) > 1e-6}
    if any(not owners[p] for p in mismatches):
        raise ValueError('Есть расхождение остатков без установленного контрагента. Требуется общая сверка.')
    errors = {}
    completed = []
    for group in billing_scopes(snapshot, groups, {p for p, _ in previous}):
        parties = set(group)
        docs = [d for d in snapshot['documents'] if d['party'] in parties]
        try:
            disputed = sorted(p for p in mismatches if owners[p] & parties)
            if disputed:
                labels = [snapshot['products'].get(p, {}).get('article') or p for p in disputed]
                raise ValueError('Документы расходятся с остатками МойСклад по товарам: ' + ', '.join(labels))
            try:
                apply_scope(snapshot, groups, parties, docs)
            except ReceiptShortage as shortage:
                # Raw stock was checked above. Rebuild and validate the whole history
                # through the previous evening; never extrapolate it past that date.
                through = (shortage.day - timedelta(days=1)).isoformat()
                bounded = dict(snapshot, verified_through=through, later_error=str(shortage))
                apply_scope(bounded, groups, parties, [d for d in docs if d['moment'][:10] <= through])
                for party in group:
                    errors[party] = str(shortage)
            completed.extend(group)
        except ValueError as exc:
            message = str(exc)
            proof = canonical({'attempt': get_setting('ledger:last_attempt'), 'error': message})
            for party in group:
                errors[party] = message
                if party in clients:
                    set_setting('ledger:scope:%s' % clients[party], proof)
    checked_docs = [d for d in snapshot['documents'] if d['party'] in completed]
    print('По отдельным контрагентам сверены: %d. Ошибки: %s' % (len(completed), sorted(set(errors.values()))))
    return {'partial': True, 'ok_parties': completed, 'scope_errors': errors, 'msg': global_error,
            'products': len({pos['product'] for d in checked_docs for pos in d['positions']}),
            'receipts': sum(d['kind'] == 'supply' for d in checked_docs),
            'demands': sum(d['kind'] == 'demand' for d in checked_docs),
            'last_sync': stamp(), 'checked': len(snapshot['documents']), 'accepted': [], 'errors': list(set(errors.values()))}


def configured_snapshot():
    groups = json.loads(get_setting('ledger:groups') or '[]')
    if not groups:
        raise ValueError('Не настроены подтверждённые группы контрагентов для учёта')
    snapshot = fetch_snapshot()
    for key in ('receipt_transfers', 'late_receipts', 'independent_scopes', 'matched_late_postings'):
        snapshot[key] = json.loads(get_setting('ledger:' + key) or '[]')
    return snapshot, groups


def run(blocking=True):
    init_db()
    with run_lock('ledger', blocking=blocking):
        try:
            snapshot, groups = configured_snapshot()
        except Exception as exc:
            with run_lock('billing'):
                set_ledger_failure(exc)
            raise
        with run_lock('billing'):
            try:
                return reconcile_snapshot(snapshot, groups)
            except Exception as exc:
                set_ledger_failure(exc)
                raise


if __name__ == '__main__':
    result = run()
    print({k:v for k,v in result.items() if k!='accepted'})
