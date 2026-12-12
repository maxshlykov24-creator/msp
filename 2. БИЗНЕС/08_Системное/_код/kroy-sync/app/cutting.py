"""Own-ledger coverage and immutable cut calculation snapshots."""
import hashlib
import json
from datetime import datetime, timedelta, date
from decimal import Decimal, ROUND_CEILING
from zoneinfo import ZoneInfo
from types import SimpleNamespace
from sqlalchemy import JSON, func, select, true, type_coerce
from .db import Balance, Entity, Item, User, now
from .service import require
MSK = ZoneInfo('Europe/Moscow')


def parameters(raw):
    today = datetime.now(MSK).date()
    end = date.fromisoformat(raw.get('end') or str(today-timedelta(days=1)))
    start = date.fromisoformat(raw.get('start') or str(end-timedelta(days=29)))
    target = date.fromisoformat(raw.get('target_date') or str(today+timedelta(days=30)))
    horizon = int(raw.get('horizon', 30))
    require(start <= end < today and (end-start).days < 90, 'Период: до 90 полных дней, без сегодняшнего дня', 422)
    require(1 <= horizon <= 365 and target >= today, 'Проверь горизонт и дату покрытия', 422)
    imports=raw.get('report_ids',{})
    require(isinstance(imports,dict) and set(imports)<={'wb','ozon'} and all(isinstance(v,str) for v in imports.values()),'Проверь выбранные отчёты',422)
    return dict(**({'report_ids':imports} if imports else {}),start=str(start), end=str(end), horizon=horizon, target_date=str(target), location=raw['location'], include_uncertain=sorted(set(raw.get('include_uncertain', []))), include_fbo=raw.get('include_fbo') is True)


def sales_windows(s, start, end):
    fields = ('platform','start','end','at','source','covered_items','complete','verified',
              'blocked_items','not_listed_items','catalog_matches')
    query = select(Entity.id, Entity.version, *(Entity.data[k] for k in fields),
                   func.json_array_length(Entity.data['events'])).where(
        Entity.kind=='sales_window', Entity.data['start'].as_string()<=start,
        Entity.data['end'].as_string()>=end)
    windows = []
    for key, version, *values in s.execute(query):
        data={key:value for key,value in zip(fields,values) if value is not None}
        data['has_events']=bool(values[-1])
        windows.append(SimpleNamespace(id=key,version=version,data=data))
    return windows


def window_sales(s, window_id, item_ids, start, end):
    expand = func.json_array_elements if s.get_bind().dialect.name=='postgresql' else func.json_each
    events = expand(Entity.data['events']).table_valued('value').alias('sale_event')
    event = type_coerce(events.c.value, JSON)
    item = event['item_id'].as_string()
    kind = event['kind'].as_string()
    day = event['date'].as_string()
    query = select(item,kind,func.sum(event['quantity'].as_integer())).select_from(Entity).join(events,true()).where(
        Entity.id==window_id,item.in_(item_ids),day>=start,day<=end).group_by(item,kind)
    totals={}
    for iid,event_kind,units in s.execute(query):
        tally=totals.setdefault(iid,[0,0])
        tally[0 if event_kind=='sale' else 1]+=int(units)
    return totals


def calculate(s, raw):
    p = parameters(raw)
    ids = sorted(set(raw['item_ids']))
    require(ids and len(ids) <= 1000, 'Выбери товары', 422)
    today = str(datetime.now(MSK).date())
    coverage = {i: [] for i in ids}
    versions = []
    for e in s.scalars(select(Entity).where(Entity.kind.in_(['task', 'freeze']))):
        d = e.data
        if d.get('location') != p['location'] or e.id == raw.get('exclude_task'): continue
        due = d.get('available_on', '')
        candidates = d.get('remaining_products', []) if e.kind == 'task' and d.get('status') in ('approved', 'partial') else []
        if e.kind == 'freeze' and Decimal(d.get('remaining', '0')) > 0:
            candidates = [{'item_id': d['item_id'], 'quantity': d['remaining']}]
        supplied = None
        if e.kind == 'task' and d.get('awaiting_materials'):
            from .material_supply import allocations
            budget = allocations(d)
            produced = {l['item_id']: Decimal(l['quantity']) for l in d.get('products', [])}
            remaining = {l['item_id']: Decimal(l['quantity']) for l in candidates}
            done = {i:q-remaining.get(i,0) for i,q in produced.items()}
            supplied = {}
            tracked = {k:v for k,v in d.get('group_facts',{}).items() if k not in d.get('reversed_facts',[])}
            untracked = set(d.get('facts',[]))-set(d.get('reversed_facts',[]))-set(tracked)
            for g in ([] if d.get('cutting', {}).get('layout_outdated') else d.get('cutting', {}).get('groups', [])):
                # Legacy facts cannot be assigned to a layout by guesswork.
                if untracked and any(done.get(i,0)>0 for i in g.get('products',{})): continue
                facts = [f for f in tracked.values() if f['group_id']==g.get('id')]
                spent = sum((Decimal(l['quantity']) for f in facts for l in f['materials']),Decimal(0))
                material, need = g['material'], max(Decimal(0),Decimal(str(g['quantity']))-spent)
                left = {i:max(Decimal(0),Decimal(str(q))-sum((Decimal(l['quantity']) for f in facts for l in f['products'] if l['item_id']==i),Decimal(0))) for i,q in g['products'].items()}
                if not any(left.values()):continue
                if budget.get(material,0) >= need:
                    budget[material] = budget.get(material,0)-need
                    for i,q in left.items(): supplied[i] = supplied.get(i,0)+q
        touched = False
        for line in candidates:
            if line['item_id'] not in coverage: continue
            touched = True
            quantity = Decimal(line['quantity'])
            secured = min(quantity, supplied.get(line['item_id'],0)) if supplied is not None else quantity
            eligible = bool(due and today <= due <= p['target_date'])
            uncertain = not due or due < today or secured < quantity
            selected = e.id in p['include_uncertain'] and uncertain and (not due or due <= p['target_date'])
            coverage[line['item_id']].append(dict(id=e.id, kind=e.kind, title=d.get('title', 'Замороженный выпуск'), quantity=line['quantity'], secured=str(secured), included_quantity=str(quantity if selected else secured if eligible else 0), date=due, included=eligible or selected, uncertain=uncertain, manual=selected))
        if touched: versions.append([e.id, e.version])
    windows = sales_windows(s,p['start'],p['end'])
    sales_totals = {}
    mappings = {(e.data.get('platform'), e.data.get('item_id')): e.data for e in s.scalars(select(Entity).where(Entity.kind == 'mapping'))}
    status = s.get(Entity, 'cutting-sales-status')
    source_status = status.data.get('platforms', {}) if status else {}
    reports={}
    for channel,rid in p.get('report_ids',{}).items():
        report=s.get(Entity,rid)
        require(report and report.kind=='cut_report' and report.data['platform']==channel and all(report.data[k]==p[k] for k in ('start','end')),'Период файла отличается. Загрузи отчёт за выбранный период',422)
        reports[channel]=report.data
        versions.append([rid,report.version])
    rows = []
    used_windows = {}
    for iid in ids:
        item = s.get(Item, iid)
        require(item is not None and item.kind == 'garment', 'Неизвестное изделие', 422)
        b = s.scalar(select(Balance).where(Balance.item_id == iid, Balance.location == p['location']))
        platforms = {}
        kept_previous_sales = False
        for platform in ('wb', 'ozon'):
            if platform in reports and iid in reports[platform]['totals']:
                file=reports[platform]
                values=file['totals'][iid]
                platforms[platform]=dict(known=True,**values,at=file['at'],net=values['sales']-values['returns'],reason=None,source='Excel · '+file['file'],listed=True,catalog_matches=[])
                continue
            candidates = [w for w in windows if w.data.get('platform') == platform and w.data['start'] <= p['start'] and w.data['end'] >= p['end'] and w.data.get('complete') and w.data.get('verified') and iid in w.data.get('covered_items', [])]
            w = max(candidates, key=lambda w: w.data['at'], default=None)
            # A newer pull with no events at all must not turn an older verified period into known zeros.
            if w and not w.data['has_events']:
                richer=[c for c in candidates if c.data['has_events']]
                if richer:
                    w=max(richer, key=lambda c: c.data['at']); kept_previous_sales=True
            sales = returns = 0
            if w:
                if w.id not in sales_totals:
                    sales_totals[w.id]=window_sales(s,w.id,ids,p['start'],p['end'])
                    keys=('catalog_proof','unmatched','unmatched_by_day','unmatched_rows')
                    gaps=s.execute(select(*(Entity.data[k] for k in keys)).where(Entity.id==w.id)).one()
                    used_windows[w.id]={'platform':platform,**dict(zip(keys,gaps))}
                sales,returns=sales_totals[w.id].get(iid,(0,0))
                versions.append([w.id, w.version])
            reason = None
            if not w:
                related = [e for e in windows if e.data.get('platform') == platform and e.data['start'] <= p['start'] and e.data['end'] >= p['end']]
                latest = max(related, key=lambda e:e.data['at'], default=None)
                mapping = mappings.get((platform, iid))
                if latest and iid in latest.data.get('blocked_items', {}): reason = latest.data['blocked_items'][iid]
                elif platform == 'wb' and not item.barcodes: reason = 'В карточке товара нет штрихкода для сверки с ВБ'
                elif mapping and mapping.get('state') == 'missing': reason = 'Карточки на площадке нет.'
                elif mapping and mapping.get('state') != 'unique': reason = 'Нужно сопоставить товар с площадкой'
                else: reason = source_status.get(platform, {}).get('reason') or 'Нет полной сверенной выгрузки за выбранный период'
            platforms[platform] = dict(known=bool(w), sales=sales if w else None, returns=returns if w else None, at=w.data['at'] if w else None, net=sales-returns if w else None, reason=reason, source=w.data.get('source') if w else None, listed=iid not in w.data.get('not_listed_items',[]) if w else None, catalog_matches=w.data.get('catalog_matches',{}).get(iid,[]) if w else [])
        # A marketplace without a card is not a failed download: the goods may simply not be sold there.
        if any(v['known'] for v in platforms.values()):
            for platform, v in platforms.items():
                if v['known']: continue
                mapping = mappings.get((platform, iid))
                if not mapping or mapping.get('state') != 'missing' or (platform == 'wb' and not item.barcodes): continue
                readable = [e for e in windows if e.data.get('platform') == platform and e.data.get('start', '') <= p['start'] and e.data.get('end', '') >= p['end'] and e.data.get('complete') and e.data.get('verified')]
                if not readable or any(iid in (e.data.get('blocked_items') or {}) for e in readable): continue
                v['absent'] = True
                v['reason'] = 'Карточки на площадке нет. Продажи этой площадки в расчёт не входят.'
        known_sales=[v for v in platforms.values() if v['known']]
        sales_missing=[name for name,v in platforms.items() if not v['known'] and not v.get('absent')]
        net = sum((v['sales'] or 0)-(v['returns'] or 0) for v in known_sales)
        net_known = net
        future = sum((Decimal(c.get('included_quantity', c['quantity'])) for c in coverage[iid] if c['included']), Decimal(0))
        stock_assumed_zero = not (b and b.known)
        free = Decimal(0) if stock_assumed_zero else b.free
        target = int((Decimal(max(0, net))*p['horizon']/((date.fromisoformat(p['end'])-date.fromisoformat(p['start'])).days+1)).to_integral_value(rounding=ROUND_CEILING))
        from .fbo_stock import read_stock
        fbo_platforms, fbo_total = read_stock(s, iid)
        fresh_fbo={name:v for name,v in fbo_platforms.items() if v['known'] and not v['stale']}
        fbo_missing=[name for name in ('wb','ozon') if name not in fresh_fbo]
        fbo_counted=sum(v['quantity'] for v in fresh_fbo.values())
        base=max(0,int(Decimal(target)-free-future))
        recommendation = base if not p['include_fbo'] else max(0, base-int(fbo_counted))
        recommendation_partial=False
        rows.append(dict(item_id=iid, fbo=fbo_platforms, fbo_total=fbo_total, fbo_counted=fbo_counted, fbo_missing=fbo_missing, fbo_included=p['include_fbo'], stock_assumed_zero=stock_assumed_zero, platforms=platforms, net=net, net_known=net_known, sales_missing=sales_missing, kept_previous_sales=kept_previous_sales, free=str(free) if free is not None else None, future=str(future), coverage=coverage[iid], target=target, recommendation=recommendation, recommendation_partial=recommendation_partial, balance_version=b.version if b else None))
    body = dict(parameters=p, rows=rows, versions=sorted(versions))
    fingerprint_body = {**body, 'rows': [{**r, 'fbo': {k:{x:v for x,v in values.items() if x not in ('at','data_at','source')} for k,values in r['fbo'].items()}, 'platforms': {k:{x:v for x,v in values.items() if x not in ('at','reason','source','catalog_matches')} for k,values in r['platforms'].items()}} for r in rows]}
    names={'wb':'Wildberries','ozon':'Ozon'}
    warnings=[]
    incomplete=sum(1 for row in rows if row['sales_missing'])
    if incomplete: warnings.append(str(incomplete)+' из '+str(len(rows))+' позиций без данных одной из площадок. Пропуск посчитан как 0.')
    if p['include_fbo']:
        for name in ('wb','ozon'):
            missing=sum(1 for row in rows if name in row['fbo_missing'])
            if not missing: continue
            label=names[name]
            if missing==len(rows): warnings.append('Остатки ФБО '+label+' не загружены. В расчёте 0.')
            else: warnings.append(label+': нет остатка ФБО у '+str(missing)+' из '+str(len(rows))+' позиций. В расчёте 0.')
    if any(row['kept_previous_sales'] for row in rows): warnings.append('Свежая пустая выгрузка не заменила предыдущие продажи.')
    from .sales import wb_gap_lines
    for data in used_windows.values():
        if data.get('platform')=='ozon':
            proof=data.get('catalog_proof') or {}
            gap=int(proof.get('catalog_products') or 0)-int(proof.get('matched_products') or 0) if proof.get('all_products_matched') is False else 0
            units=int(data.get('unmatched') or 0)
            if gap and units: warnings.append('Ozon: '+str(gap)+' карточек нет среди наших товаров. '+str(units)+' шт. не вошли в расчёт.')
            elif gap: warnings.append('Ozon: '+str(gap)+' карточек нет среди наших товаров.')
            elif units: warnings.append('Ozon: '+str(units)+' шт. без точного сопоставления не вошли в расчёт.')
        if data.get('platform')=='wb':
            warnings.extend(wb_gap_lines(data,p['start'],p['end']))
    if not p['include_fbo']:
        for row in fingerprint_body['rows']:
            row.pop('fbo', None); row.pop('fbo_total', None); row.pop('fbo_counted', None); row.pop('fbo_missing', None)
    body['warnings']=warnings
    body['fingerprint'] = hashlib.sha256(json.dumps(fingerprint_body, sort_keys=True).encode()).hexdigest()
    body['calculated_at'] = now().isoformat()
    return body


def metadata(s, p):
    meta = dict(p.get('cutting') or {})
    require(isinstance(meta.get('comment', ''), str) and len(meta.get('comment', '')) <= 4000, 'Комментарий: не более 4000 символов', 422)
    require(meta.get('schema') == 1, 'Неверный формат задания', 422)
    for key in ('due_on', 'available_on'):
        if meta.get(key): date.fromisoformat(meta[key])
    if meta.get('due_on') and meta.get('available_on'):
        require(meta['available_on'] >= meta['due_on'], 'Доступность не может быть раньше кроя', 422)
    if meta.get('assignee'):
        u = s.get(User, meta['assignee'])
        require(u is not None and u.active and u.role in ('owner', 'cutter'), 'Исполнитель недоступен', 422)
    require(len(str(meta)) < 500000, 'Слишком большое задание', 422)
    return meta


def validate_issue(s, p, meta):
    require(meta.get('due_on') and meta.get('assignee'), 'Укажи срок кроя и исполнителя')
    require(meta.get('technology_confirmed') is True, 'Подтверди применимость ткани и раскладок')
    snapshot = meta.get('calculation')
    require(snapshot, 'Обнови расчёт перед выдачей')
    actual = calculate(s, {**snapshot['parameters'], 'item_ids': [r['item_id'] for r in snapshot['rows']], 'exclude_task': p.get('id')})
    require(snapshot['fingerprint'] == actual['fingerprint'], 'Остатки или ожидаемый выпуск изменились. Обнови расчёт и проверь разницу')
    included = {l['item_id'] for l in p['products']}
    require(included <= {r['item_id'] for r in actual['rows']}, 'В расчёте отсутствуют выбранные товары')

    # Client-side validation is not a ledger boundary: validate every group server-side.
    from .service import quantity, get_item
    products, materials = {}, {}
    groups = meta.get('groups', [])
    require(groups, 'Нужны раскладки задания')
    for g in groups:
        require(g.get('ratio', '').strip(), 'Укажи соотношение размеров')
        if g.get('norm'):
            from .norms import resolve
            used = resolve(s,g['norm'],list(g['products']),{iid:g['material'] for iid in g['products']})
            require(not g.get('norm_snapshot') or g['norm_snapshot']==used,'Норма изменилась. Повтори подбор раскладок')
            g['norm_snapshot']=used
            g['norm_value']=next(iter(used.values()))['yield']
        material = get_item(s, g['material'])
        require(material.kind == 'material', 'Укажи материал')
        q = quantity(g['quantity'], material)
        materials[material.id] = materials.get(material.id, Decimal(0)) + q
        has_output = False
        for iid, raw in g['products'].items():
            q = quantity(raw, get_item(s, iid), positive=False)
            require(q >= 0 and get_item(s, iid).model == g['model'], 'Неверная модель или выпуск')
            if q:
                has_output = True
                products[iid] = products.get(iid, Decimal(0)) + q
        require(has_output, 'В каждом крое нужен выпуск')
    require(products == {l['item_id']: Decimal(str(l['quantity'])) for l in p['products']}, 'Раскладки не совпадают с выпуском')
    require(materials == {l['item_id']: Decimal(str(l['quantity'])) for l in p['materials']}, 'Раскладки не совпадают с расходом')
    for iid, actual in products.items():
        need = quantity(meta.get('quantities', {}).get(iid), get_item(s, iid))
        require(need * Decimal('.8') <= actual <= need * Decimal('1.2'), 'Выпуск за пределами допуска ±20%')
