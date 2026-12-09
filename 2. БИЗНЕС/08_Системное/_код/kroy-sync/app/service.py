"""All writers (UI, bot, imports) use these atomic, idempotent commands."""
import copy
import hashlib
import json
from decimal import Decimal, InvalidOperation
from uuid import UUID

from sqlalchemy import select
from .db import Balance, Document, Entity, Item, Movement, Operation, Outbox, transaction

PERMISSIONS = {
    'owner': {'cut_plan', 'catalog', 'adjust', 'cut', 'freeze', 'count', 'orders', 'finance', 'settings', 'export'},
    'warehouse': {'adjust', 'freeze', 'count', 'orders'},
    'cutter': {'cut'}, 'viewer': set(),
}
COMMAND_RIGHT = {
    'catalog.link': 'catalog', 'market.order.apply': 'orders', 'market.order.map': 'catalog',
    'task.reserve_materials': 'cut_plan', 'material.receive': 'adjust', 'task.save': 'cut_plan', 'task.issue': 'cut_plan', 'item.create': 'catalog', 'item.update': 'catalog', 'user.create': 'settings', 'user.update': 'settings', 'norm.set': 'settings', 'telegram.link': 'settings', 'stock.adjust': 'adjust', 'freeze.create': 'freeze',
    'freeze.release': 'freeze', 'freeze.extend': 'freeze', 'freeze.configure': 'settings', 'task.create': 'cut_plan',
    'task.reverse_fact': 'adjust', 'order.reserve': 'orders', 'fbo.reserve': 'orders', 'fbo.resolve': 'adjust', 'task.approve': 'cut_plan', 'task.revise': 'cut_plan', 'task.confirm': 'cut', 'task.cancel': 'cut_plan',
    'count.finish': 'count', 'count.resume': 'count', 'stock.batch': 'adjust', 'cut.report': 'cut_plan', 'count.create': 'count', 'count.scan': 'count', 'count.set': 'count', 'count.resolve': 'count', 'count.post': 'adjust', 'count.save': 'count', 'count.refresh': 'count',
    'order.create': 'orders', 'order.ship': 'orders', 'order.cancel': 'orders',
    'return.receive': 'orders', 'fbo.create': 'orders', 'fbo.dispatch': 'orders',
    'fbo.accept': 'orders', 'finance.record': 'finance', 'workshop.record':'finance', 'workshop.close':'finance',
    'workshop.refresh':'finance',
}
BUCKETS = ('free', 'frozen', 'reserved', 'damaged')


class DomainError(Exception):
    def __init__(self, message, status=409):
        self.message, self.status = message, status


def require(condition, message, status=409):
    if not condition:
        raise DomainError(message, status)


def quantity(raw, item=None, positive=True):
    require(not isinstance(raw, bool), 'Количество не может быть логическим значением', 422)
    try:
        value = Decimal(str(raw))
    except (InvalidOperation, ValueError):
        raise DomainError('Некорректное количество', 422)
    require(value.is_finite(), 'Количество должно быть конечным', 422)
    require(abs(value) < Decimal('1000000000000'), 'Слишком большое количество', 422)
    require(value == value.quantize(Decimal('.001')), 'Не более трёх знаков после запятой', 422)
    if positive:
        require(value > 0, 'Количество должно быть больше нуля', 422)
    if item and item.unit in ('piece', 'roll'):
        require(value == value.to_integral_value(), 'Изделия и целые рулоны учитываются целыми числами', 422)
    return value


def get_item(s, item_id):
    item = s.get(Item, item_id)
    require(item is not None, 'Позиция не найдена', 404)
    return item


def get_balance(s, item_id, location):
    get_item(s, item_id)
    b = s.scalar(select(Balance).where(Balance.item_id == item_id, Balance.location == location))
    if b is None:
        b = Balance(item_id=item_id, location=location, known=False, free=0, frozen=0, reserved=0, damaged=0, version=0)
        s.add(b)
        s.flush()
    return b


def entity(s, entity_id, kind, version=None):
    e = s.get(Entity, entity_id)
    require(e is not None and e.kind == kind, 'Объект не найден', 404)
    if version is not None:
        require(type(version) is int and e.version == version, 'Объект изменился. Обнови экран')
    return e


def save(e, data):
    e.data = data
    e.version += 1


def move(s, doc_id, item_id, location, deltas):
    item = get_item(s, item_id)
    b = get_balance(s, item_id, location)
    require(b.known, 'Остаток неизвестен. Нужен подтверждённый начальный остаток')
    for bucket, raw in deltas.items():
        require(bucket in BUCKETS, 'Неизвестное состояние остатка', 422)
        q = quantity(raw, item, positive=False)
        require(getattr(b, bucket) + q >= 0, 'Недостаточно количества: ' + item.name + ' / ' + bucket)
        setattr(b, bucket, getattr(b, bucket) + q)
        if q:
            s.add(Movement(document_id=doc_id, item_id=item_id, location=location, bucket=bucket, quantity=q))
    b.version += 1
    s.add(Outbox(document_id=doc_id, topic='stock.changed',
                 payload={'item_id': item_id, 'location': location, 'version': b.version}, status='held'))
    return b


def lines(s, raw, kind=None, allow_empty=False):
    require(isinstance(raw, list) and (allow_empty or len(raw) > 0) and len(raw) <= 1000, 'Нужны строки документа', 422)
    seen, out = set(), []
    for line in raw:
        item = get_item(s, line['item_id'])
        require(item.id not in seen, 'Объедини повторные строки одной позиции', 422)
        require(kind is None or item.kind == kind, 'Неверный вид позиции', 422)
        seen.add(item.id)
        out.append({'item_id': item.id, 'quantity': str(quantity(line['quantity'], item))})
    return out


def create_entity(s, entity_id, kind, data):
    require(s.get(Entity, entity_id) is None, 'Такой объект уже существует')
    e = Entity(id=entity_id, kind=kind, data=data, version=1)
    s.add(e)
    return e


def execute(engine, user, op_id, command, payload, reason):
    try:
        UUID(op_id)
    except (ValueError, TypeError):
        raise DomainError('Нужен UUID операции', 422)
    require(command in COMMAND_RIGHT, 'Неизвестная команда', 422)
    require(COMMAND_RIGHT[command] in PERMISSIONS.get(user.role, set()), 'Нет права на эту операцию', 403)
    require(isinstance(reason, str) and reason.strip(), 'Укажи основание операции', 422)
    body = {'command': command, 'payload': payload, 'reason': reason, 'actor': user.id}
    fingerprint = hashlib.sha256(json.dumps(body, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    with transaction(engine) as s:
        # Read active state again inside the write transaction: revocation is immediate.
        from .db import User
        actor = s.get(User, user.id)
        require(actor is not None and actor.active and COMMAND_RIGHT[command] in PERMISSIONS.get(actor.role, set()), 'Доступ отозван', 403)
        if command == 'market.order.apply':
            require(actor.id == 'marketplace-orders-worker', 'Сверка выполняется фоновым процессом', 403)
        if command == 'task.confirm' and actor.role == 'cutter':
            task = entity(s, payload['id'], 'task')
            require(not task.data.get('assignee') or task.data['assignee'] == actor.id, 'Задание назначено другому сотруднику', 403)
        old = s.get(Operation, op_id)
        if old:
            require(old.fingerprint == fingerprint, 'ID операции уже использован с другим содержанием')
            return old.result
        s.add(Document(id=op_id, kind=command, actor=user.id, reason=reason, payload=payload))
        if command in ('task.reverse_fact', 'order.reserve', 'fbo.reserve', 'fbo.resolve'):
            from .corrections import correct
            result = correct(s, op_id, command, copy.deepcopy(payload))
        elif command in ('item.update', 'user.create', 'user.update', 'norm.set', 'telegram.link'):
            from .administration import administer
            result = administer(s, op_id, command, copy.deepcopy(payload), user.id)
        else:
            result = dispatch(s, op_id, command, copy.deepcopy(payload))
        result = {'document_id': op_id, **result}
        s.add(Operation(id=op_id, fingerprint=fingerprint, result=result))
        s.flush()
        return result


def dispatch(s, doc, command, p):
    if command == 'material.receive':
        item = get_item(s, p['item_id'])
        require(item.kind == 'material', 'Выбери материал')
        q = quantity(p['quantity'], item)
        b = get_balance(s, item.id, p['location'])
        require(b.known, 'Сначала подтверди начальный остаток материала')
        move(s, doc, item.id, p['location'], {'free': q})
        return {'item_id': item.id, 'quantity': str(q)}

    if command == 'market.order.map':
        from .product_identity import bind_order_item
        return bind_order_item(s, doc, p)
    if command == 'market.order.apply':
        from .order_accounting import apply
        return apply(s, doc, p)
    if command == 'catalog.link':
        from .catalog_cards import link_card
        item = get_item(s, p['item_id'])
        require(item.kind == 'garment', 'Выбери изделие', 422)
        link_card(s, item, p.get('platform'), p.get('identifier'), doc)
        return {'item_id': item.id}
    if command == 'item.create':
        require(p.get('kind') in ('garment', 'material'), 'Вид: изделие или материал', 422)
        require(p.get('unit') in ('piece', 'roll', 'meter'), 'Неизвестная единица', 422)
        require(p['kind'] != 'garment' or p['unit'] == 'piece', 'Изделие учитывается в штуках', 422)
        require(s.get(Item, p['id']) is None, 'ID позиции уже существует')
        require(p.get('name') and p.get('model'), 'Укажи название и модель', 422)
        codes = p.get('barcodes', [])
        require(isinstance(codes, list) and all(isinstance(c, str) and c.strip() for c in codes), 'Штрихкоды должны быть строками', 422)
        require(len(codes) == len(set(codes)), 'Повтор штрихкода', 422)
        from .product_identity import barcode_matches
        require(all(c == c.strip() and len(c) <= 300 and not barcode_matches(s,c) for c in codes), 'Проверь штрихкод: код уже занят или некорректен', 422)
        if p['kind'] == 'garment' and p.get('color') and p.get('size'):
            dup=s.scalar(select(Item.id).where(Item.kind=='garment',Item.model==p['model'],Item.color==p['color'],Item.size==p['size']))
            require(dup is None, 'Такая модель, цвет и размер уже есть в товарах')
        photo = p.get('photo', '')
        require(not photo or photo.startswith('https://'), 'Фото: HTTPS-ссылка', 422)
        s.add(Item(id=p['id'], name=p['name'], model=p['model'], kind=p['kind'], unit=p['unit'],
                   color=p.get('color', ''), size=p.get('size', ''), category=p.get('category', ''),
                   barcodes=codes, photo=photo, source={'document': doc}))
        if p.get('cards'):
            from .catalog_cards import link_card
            require(isinstance(p['cards'], dict) and p['kind']=='garment','Проверь данные карточек',422)
            s.flush()
            for platform, identifier in p['cards'].items():
                link_card(s, s.get(Item,p['id']), platform, identifier, doc)
        return {'item_id': p['id']}
    if command == 'cut.report':
        from .report_import import store_report
        return store_report(s,doc,p)
    if command == 'stock.batch':
        from .stock_edits import apply_changes
        return apply_changes(s, doc, p)
    if command == 'stock.adjust':
        item = get_item(s, p['item_id'])
        b = get_balance(s, item.id, p['location'])
        require(b.version == p['version'], 'Остаток изменился. Повтори сверку')
        target = quantity(p['physical'], item, positive=False)
        require(target >= 0, 'Физический остаток не может быть отрицательным', 422)
        new_free = target - b.frozen - b.reserved - b.damaged
        require(new_free >= 0, 'Пересчёт ниже заморозки, резерва и брака. Нужна сверка')
        b.known = True
        move(s, doc, item.id, p['location'], {'free': new_free - b.free})
        return {'version': b.version}
    if command == 'freeze.create':
        item = get_item(s, p['item_id'])
        require(item.kind == 'garment', 'Заморозка доступна для изделий')
        q = quantity(p['quantity'], item)
        b = get_balance(s, item.id, p['location'])
        require(b.version == p['version'], 'Остаток изменился')
        until = deadline(p.get('until'))
        move(s, doc, item.id, p['location'], {'free': -q, 'frozen': q})
        e = create_entity(s, doc, 'freeze', {'item_id': item.id, 'location': p['location'], 'remaining': str(q),
                          'until': until, 'mode': 'manual', 'reminded': False})
        return {'id': e.id, 'version': e.version}
    if command.startswith('freeze.'):
        e = entity(s, p['id'], 'freeze', p['version'])
        d = copy.deepcopy(e.data)
        if command == 'freeze.release':
            q = quantity(p['quantity'], get_item(s, d['item_id']))
            require(q <= Decimal(d['remaining']), 'Количество больше остатка заморозки')
            move(s, doc, d['item_id'], d['location'], {'frozen': -q, 'free': q})
            d['remaining'] = str(Decimal(d['remaining']) - q)
        elif command == 'freeze.configure':
            require(p['mode'] in ('manual', 'auto'), 'Режим: manual или auto', 422)
            require(p['mode'] != 'auto' or d.get('until'), 'Для автоматического снятия нужен срок')
            d['mode'] = p['mode']
        else:
            d['until'], d['reminded'] = deadline(p['until']), False
        save(e, d)
        return {'id': e.id, 'version': e.version}
    if command in ('task.save', 'task.issue'):
        from .cutting import metadata, validate_issue
        from .task_numbers import next_task_number
        from .db import now
        meta = metadata(s, p)
        products = lines(s, p['products'], 'garment', allow_empty=command == 'task.save')
        materials = lines(s, p['materials'], 'material', allow_empty=True)
        if p.get('id'):
            e = entity(s, p['id'], 'task', p['version'])
            require(e.data['status'] == 'draft', 'Редактировать здесь можно только черновик')
            d = copy.deepcopy(e.data)
        else:
            UUID(p.get('new_id', doc))
            e = create_entity(s, p.get('new_id', doc), 'task', {})
            d = {'created_at': now().isoformat(), 'number': next_task_number(s), 'facts': []}
        if command == 'task.issue':
            validate_issue(s, p, meta)
            require(materials, 'Укажи расход ткани')
            from .material_supply import reserve
            d.update(location=p['location'], remaining_materials=materials, allocated_materials=[])
            reserve(s, doc, d, meta.get('allow_purchase') is True)
        d.update(title=p.get('title') or 'Задание на крой', location=p['location'], products=products, materials=materials,
                 remaining_products=products, remaining_materials=materials, cutting=meta,
                 assignee=meta.get('assignee', ''), due_on=meta.get('due_on', ''), available_on=meta.get('available_on', ''),
                 status='approved' if command == 'task.issue' else 'draft')
        save(e, d)
        return {'id': e.id, 'version': e.version, 'status': d['status']}
    if command == 'task.create':
        from .task_numbers import next_task_number
        products = lines(s, p['products'], 'garment')
        materials = lines(s, p['materials'], 'material', allow_empty=True)
        e = create_entity(s, doc, 'task', {'title': p['title'], 'location': p['location'], 'number': next_task_number(s),
                'products': products, 'materials': materials, 'status': 'draft',
                'remaining_products': products, 'remaining_materials': materials, 'facts': []})
        return {'id': e.id, 'version': e.version}
    if command.startswith('task.'):
        e = entity(s, p['id'], 'task', p['version'])
        d = copy.deepcopy(e.data)
        if command == 'task.reserve_materials':
            require(d['status'] in ('approved', 'partial'), 'Задание уже закрыто')
            from .material_supply import reserve
            if 'allocated_materials' not in d: d['allocated_materials'] = copy.deepcopy(d['remaining_materials'])
            reserve(s, doc, d, True)
        elif command == 'task.approve':
            require(d['status'] == 'draft', 'Утверждать можно только черновик')
            require(not d.get('cutting'), 'Выдай новое задание через проверку расчёта')
            require(d['materials'], 'До утверждения укажи материал и расход в его единице')
            for line in d['materials']:
                q = Decimal(line['quantity'])
                move(s, doc, line['item_id'], d['location'], {'free': -q, 'reserved': q})
            d['status'] = 'approved'
        elif command == 'task.revise':
            require(d['status'] in ('draft', 'approved', 'partial'), 'Задание уже закрыто')
            from .material_supply import allocations, reserve
            allocated = allocations(d)
            for key, kind in (('products', 'garment'), ('materials', 'material')):
                updated = lines(s, p[key], kind)
                old = {l['item_id']: Decimal(l['quantity']) for l in d[key]}
                rest = {l['item_id']: Decimal(l['quantity']) for l in d['remaining_' + key]}
                proposed = {l['item_id']: Decimal(l['quantity']) for l in updated}
                remaining = {}
                for i in set(old) | set(proposed):
                    completed = old.get(i, Decimal(0)) - rest.get(i, Decimal(0))
                    require(proposed.get(i, 0) >= completed, 'Новый план меньше уже выполненного')
                    left = proposed.get(i, Decimal(0)) - completed
                    if left:
                        remaining[i] = left
                    if key == 'materials' and d['status'] != 'draft':
                        release = max(Decimal(0), allocated.get(i, Decimal(0)) - left)
                        if release:
                            move(s, doc, i, d['location'], {'free': release, 'reserved': -release})
                            allocated[i] -= release
                d[key] = updated
                d['remaining_' + key] = [{'item_id': i, 'quantity': str(q)} for i, q in remaining.items()]
            require(d['remaining_products'], 'Для закрытия используй подтверждение или отмену остатка')
            d['title'] = p.get('title', d['title'])
            if d['status'] != 'draft':
                d['allocated_materials'] = [{'item_id':i,'quantity':str(q)} for i,q in allocated.items() if q]
                reserve(s, doc, d, d.get('cutting', {}).get('allow_purchase') is True)
            if d.get('cutting'): d['cutting']['layout_outdated'] = True
        elif command == 'task.cancel':
            require(d['status'] in ('draft', 'approved', 'partial'), 'Задание уже закрыто')
            if d['status'] != 'draft':
                from .material_supply import release
                release(s, doc, d)
            d['status'] = 'cancelled'
        else:
            require(d['status'] in ('approved', 'partial'), 'Задание не утверждено или уже закрыто')
            # A purchase intention is not available cloth. Revise the remaining
            # plan explicitly if actual consumption is lower than planned.
            products = lines(s, p.get('products', d['remaining_products']), 'garment')
            materials = lines(s, p.get('materials', d['remaining_materials']), 'material', allow_empty=True)
            require(materials or [f for f in d['facts'] if f not in d.get('reversed_facts', [])], 'Для первого факта нужен подтверждённый расход ткани')
            require(p.get('confirm_actual') is True, 'Подтверди, что количества являются фактическими', 422)
            from .material_supply import allocations, update_shortages
            allocated = allocations(d)
            for line in materials:
                require(Decimal(line['quantity']) <= allocated.get(line['item_id'], 0), 'Ткань ещё не поступила или не закреплена за заданием')
                allocated[line['item_id']] -= Decimal(line['quantity'])
            d['allocated_materials'] = [{'item_id':i,'quantity':str(q)} for i,q in allocated.items() if q]
            if p.get('group_id'):
                require(not d.get('cutting', {}).get('layout_outdated'), 'Раскладки изменены, внеси общий факт')
                group = next((g for g in d.get('cutting', {}).get('groups', []) if g.get('id') == p['group_id']), None)
                require(group is not None, 'Раскладка не найдена')
                previous = [v for k,v in d.get('group_facts', {}).items() if k not in d.get('reversed_facts', []) and v['group_id'] == p['group_id']]
                for line in products:
                    done = sum((Decimal(l['quantity']) for f in previous for l in f['products'] if l['item_id'] == line['item_id']), Decimal(0))
                    require(Decimal(line['quantity'])+done <= Decimal(str(group['products'].get(line['item_id'],0))), 'Факт превышает остаток выбранной раскладки')
                spent = sum((Decimal(l['quantity']) for f in previous for l in f['materials']), Decimal(0))
                require(all(l['item_id'] == group['material'] for l in materials), 'Материал не относится к выбранной раскладке')
                require(spent+sum((Decimal(l['quantity']) for l in materials),Decimal(0)) <= Decimal(str(group['quantity'])), 'Расход превышает остаток выбранной раскладки')
                d.setdefault('group_facts', {})[doc] = dict(group_id=p['group_id'],products=products,materials=materials)
            until = deadline(p.get('until'))
            for actual, key, bucket in ((materials, 'remaining_materials', 'reserved'), (products, 'remaining_products', 'frozen')):
                rest = {l['item_id']: Decimal(l['quantity']) for l in d[key]}
                for line in actual:
                    q = Decimal(line['quantity'])
                    require(line['item_id'] in rest and q <= rest[line['item_id']], 'Факт превышает остаток задания. Нужна корректировка задания')
                    move(s, doc, line['item_id'], d['location'], {bucket: -q if bucket == 'reserved' else q})
                    rest[line['item_id']] -= q
                    if bucket == 'frozen':
                        create_entity(s, doc + ':' + line['item_id'], 'freeze', {
                            'item_id': line['item_id'], 'location': d['location'], 'remaining': str(q),
                            'until': until, 'mode': 'manual', 'task_id': e.id, 'reminded': False, 'available_on': d.get('available_on', '')})
                d[key] = [{'item_id': k, 'quantity': str(v)} for k, v in rest.items() if v]
            update_shortages(d)
            require(d['remaining_products'] or not d.get('awaiting_materials'), 'Осталась недостающая ткань. Сначала прими ткань или явно скорректируй план расхода')
            d['facts'].append(doc)
            if not d['remaining_products']:
                # Unused allocated cloth is released, never silently consumed.
                from .material_supply import release
                release(s, doc, d)
                d['remaining_materials'] = []
                update_shortages(d)
                d['status'] = 'complete'
            else:
                d['status'] = 'partial'
        save(e, d)
        return {'id': e.id, 'version': e.version, 'status': d['status']}
    if command.startswith('count.'):
        from .counting import count_command
        return count_command(s, doc, command, p)
    if command in ('order.create', 'fbo.create'):
        kind = 'order' if command == 'order.create' else 'fbo'
        require(p['platform'] in ('wb', 'ozon', 'manual'), 'Неизвестная площадка', 422)
        # Namespaced across platform, account, object kind. No date cutoff drops open orders.
        key = json.dumps([kind, p['platform'], p['account'], p['external_id']], ensure_ascii=False, separators=(',', ':'))
        entity_id = kind + ':' + hashlib.sha256(key.encode()).hexdigest()
        require(s.get(Entity, entity_id) is None, 'Заказ или поставка уже зарегистрированы')
        ll = lines(s, p['lines'], 'garment')
        reserved, shortages = [], []
        for line in ll:
            b = get_balance(s, line['item_id'], p['location'])
            q = Decimal(line['quantity'])
            take = min(b.free, q) if b.known else Decimal(0)
            if take:
                move(s, doc, line['item_id'], p['location'], {'free': -take, 'reserved': take})
            reserved.append({'item_id': line['item_id'], 'quantity': str(take)})
            if take < q:
                shortages.append({'item_id': line['item_id'], 'quantity': str(q - take)})
        e = create_entity(s, entity_id, kind, {**p, 'lines': ll, 'reserved': reserved,
                           'shortages': shortages, 'status': 'shortage' if shortages else 'reserved'})
        return {'id': e.id, 'version': 1, 'shortages': shortages}
    if command in ('order.ship', 'order.cancel', 'fbo.dispatch', 'fbo.accept'):
        kind = 'order' if command.startswith('order.') else 'fbo'
        e = entity(s, p['id'], kind, p['version'])
        d = copy.deepcopy(e.data)
        if command in ('order.ship', 'fbo.dispatch'):
            require(d['status'] == 'reserved' and not d['shortages'], 'Отправка требует полного резерва')
            for line in d['reserved']:
                q = Decimal(line['quantity'])
                move(s, doc, line['item_id'], d['location'], {'reserved': -q})
                if kind == 'fbo':
                    dest = 'transit:' + e.id
                    get_balance(s, line['item_id'], dest).known = True
                    move(s, doc, line['item_id'], dest, {'free': q})
            d['status'] = 'shipped' if kind == 'order' else 'transit'
            if kind == 'fbo':
                d['accepted'] = {l['item_id']: '0' for l in d['lines']}
        elif command == 'order.cancel':
            require(d['status'] in ('reserved', 'shortage', 'shipped'), 'Заказ уже отменён')
            if d['status'] != 'shipped':
                for line in d['reserved']:
                    q = Decimal(line['quantity'])
                    move(s, doc, line['item_id'], d['location'], {'reserved': -q, 'free': q})
                d['status'] = 'cancelled'
            else:
                d['status'] = 'return_pending'  # No fictitious receipt at seller's warehouse.
        else:
            require(d['status'] in ('transit', 'partial'), 'Поставка не в пути')
            actual = lines(s, p['lines'], 'garment')
            expected = {l['item_id']: Decimal(l['quantity']) for l in d['lines']}
            for line in actual:
                i, q = line['item_id'], Decimal(line['quantity'])
                require(i in expected and Decimal(d['accepted'][i]) + Decimal(d.get('resolved', {}).get(i, '0')) + q <= expected[i], 'Пересорт или излишек: требуется отдельная сверка')
                move(s, doc, i, 'transit:' + e.id, {'free': -q})
                destination = 'marketplace:' + d['platform'] + ':' + d['account']
                get_balance(s, i, destination).known = True
                move(s, doc, i, destination, {'free': q})
                d['accepted'][i] = str(Decimal(d['accepted'][i]) + q)
            d['status'] = ('settled' if d.get('resolved') else 'accepted') if all(Decimal(d['accepted'][i]) + Decimal(d.get('resolved', {}).get(i, '0')) == q for i, q in expected.items()) else 'partial'
        save(e, d)
        return {'id': e.id, 'version': e.version, 'status': d['status']}
    if command == 'return.receive':
        e = entity(s, p['id'], 'order', p['version'])
        d = copy.deepcopy(e.data)
        require(d['status'] in ('shipped', 'return_pending', 'returned_partial'), 'Нет отгрузки для возврата')
        returned = d.get('returned', {})
        expected = {l['item_id']: Decimal(l['quantity']) for l in d['lines']}
        require(p['condition'] in ('good', 'damaged'), 'Укажи состояние возврата', 422)
        for line in lines(s, p['lines'], 'garment'):
            i, q = line['item_id'], Decimal(line['quantity'])
            require(i in expected and Decimal(returned.get(i, '0')) + q <= expected[i], 'Возврат превышает отгрузку')
            move(s, doc, i, d['location'], {'free' if p['condition'] == 'good' else 'damaged': q})
            returned[i] = str(Decimal(returned.get(i, '0')) + q)
        d['returned'] = returned
        d['status'] = 'returned' if all(Decimal(returned.get(i, '0')) == q for i, q in expected.items()) else 'returned_partial'
        save(e, d)
        return {'id': e.id, 'version': e.version}
    if command=='workshop.refresh':
        from .workshop_feeds import enqueue
        return enqueue(s,p['month'])
    if command.startswith('workshop.'):
        from . import workshop
        return (workshop.record if command=='workshop.record' else workshop.close)(s,doc,p)
    if command == 'finance.record':
        require(p['kind'] in ('advance', 'payment', 'rate', 'correction'), 'Неизвестная финансовая запись', 422)
        q = quantity(p['amount'], positive=False)
        require(q == q.quantize(Decimal('.01')), 'Деньги: не более двух знаков', 422)
        require(p['kind'] == 'correction' or q > 0, 'Нужна положительная сумма', 422)
        require(p.get('effective_date'), 'Укажи дату действия', 422)
        from datetime import date
        date.fromisoformat(p['effective_date'])
        require(not s.get(Entity,'workshop:'+p['effective_date'][:7]),'Месяц уже закрыт')
        e = create_entity(s, doc, 'finance', {**p, 'amount': str(q), 'calculation_status': 'rules_pending'})
        return {'id': e.id, 'final_payable': None, 'message': 'Правила расчёта цеха не подтверждены'}
    raise DomainError('Команда не реализована', 422)


def deadline(value):
    if not value:
        return None
    from datetime import datetime
    d = datetime.fromisoformat(value.replace('Z', '+00:00'))
    require(d.tzinfo is not None, 'Укажи часовой пояс срока', 422)
    return d.isoformat()
