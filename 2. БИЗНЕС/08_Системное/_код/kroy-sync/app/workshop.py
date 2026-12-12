"""Monthly garment workshop worksheet backed by documented receipts and rates."""
import calendar
import hashlib
import json
from datetime import date, datetime
from decimal import Decimal
from zoneinfo import ZoneInfo
from sqlalchemy import select
from .db import Entity
from .service import require, get_item, create_entity, quantity

def month_bounds(month):
    require(isinstance(month,str) and len(month)==7,'Укажи месяц',422)
    try: start=date.fromisoformat(month+'-01')
    except ValueError:
        require(False,'Укажи месяц в формате ГГГГ-ММ',422)
    return str(start),str(start.replace(day=calendar.monthrange(start.year,start.month)[1]))

def record(s,doc,p):
    kind=p['kind']
    require(kind in ('receipt','rate','advance','payment','correction','opening','source_check'),'Неизвестный вид записи',422)
    effective=date.fromisoformat(p['effective_date'])
    month=p.get('month',str(effective)[:7])
    month_bounds(month)
    require(not s.get(Entity,'workshop:'+month),'Месяц уже закрыт. Внеси корректировку в открытый период')
    ref=str(p.get('reference','')).strip()
    require(ref and len(ref)<=200,'Укажи документ или основание',422)
    data=dict(kind=kind,effective_date=str(effective),month=month,reference=ref)
    rows=[e.data for e in s.scalars(select(Entity).where(Entity.kind=='finance'))]
    if kind in ('rate','receipt'):
        item=get_item(s,p.get('item_id'))
        require(item.kind=='garment','Выбери изделие',422)
        require(str(effective)[:7]==month,'Дата должна входить в месяц записи',422)
        data['item_id']=item.id
    if kind=='source_check':
        from .workshop_feeds import SOURCES
        channel=p.get('channel')
        require(channel in SOURCES and p.get('basis') in ('manual','automatic'),'Укажи источник приёмок',422)
        data.update(channel=channel,basis=p['basis'],recorded_at=datetime.now(ZoneInfo('UTC')).isoformat())
        if p['basis']=='manual':
            units=quantity(p.get('units'),positive=False)
            require(units>=0 and units==units.to_integral_value(),'Укажи принятое количество по полному комплекту актов',422)
            data['units']=int(units)
    elif kind=='receipt':
        require(p.get('platform') in ('wb','ozon'),'Выбери площадку',422)
        gross=quantity(p['quantity'],item)
        unidentified=quantity(p.get('unidentified_quantity',0),item,positive=False)
        require(0<=unidentified<=gross,'Безличка не может быть больше количества в акте',422)
        scheme=p.get('scheme')
        require(scheme in (None,'fbo','fbs'),'Проверь схему отгрузки',422)
        data.update(platform=p['platform'],scheme=scheme,quantity=str(gross-unidentified),
                    gross_quantity=str(gross),unidentified_quantity=str(unidentified))
        require(not any(r.get('kind')==kind and all(r.get(k)==data[k] for k in ('platform','reference','item_id'))
                        and (not scheme or not r.get('scheme') or r['scheme']==scheme) for r in rows),'Такая строка акта уже внесена')
    else:
        amount=quantity(p.get('amount'),positive=False)
        require(amount==amount.quantize(Decimal('.01')) and (kind in ('opening','correction') or amount>0),'Проверь сумму в рублях и копейках',422)
        data['amount']=str(amount)
        if kind=='rate':
            require(not any(r.get('kind')=='rate' and r.get('item_id')==data['item_id'] and r.get('effective_date')==data['effective_date'] for r in rows),'Ставка на эту дату уже есть')
        elif kind=='opening':
            require(not any(r.get('kind')=='opening' and r.get('month')==month for r in rows),'Начальное сальдо уже внесено')
        else:
            require(not any(r.get('reference')==ref and r.get('kind') in ('advance','payment','correction') for r in rows),'Документ уже учтён')
    create_entity(s,doc,'finance',data)
    return {'id':doc}

def worksheet(s,month):
    from .workshop_feeds import SOURCES
    start,end=month_bounds(month)
    closed=s.get(Entity,'workshop:'+month)
    if closed:return {**closed.data,'closed':True}
    records=[{**e.data,'id':e.id} for e in s.scalars(select(Entity).where(Entity.kind=='finance').order_by(Entity.id))]
    rates=[r for r in records if r['kind']=='rate' and r.get('item_id')]
    current=[r for r in records if r.get('month',r['effective_date'][:7])==month]
    receipts=[]
    problems=[]
    checks={r['channel']:r for r in sorted((r for r in current if r['kind']=='source_check'),key=lambda r:r['recorded_at'])}
    sources=[]
    auto=[]
    for channel,title in SOURCES.items():
        entry=s.get(Entity,'workshop-feed:'+month+':'+channel)
        feed=entry.data if entry else {}
        in_progress='snapshot' not in feed and bool(feed.get('progress'))
        snapshot=(feed['progress'] if in_progress else feed.get('snapshot',{}))
        lines=snapshot.get('rows',[])
        check=checks.get(channel,{})
        manual=check.get('basis')=='manual'
        if manual:
            entries=[r for r in current if r['kind']=='receipt' and r.get('platform')+'-'+str(r.get('scheme'))==channel]
            units=sum(int(Decimal(r['quantity'])) for r in entries)
            matched=units==check['units']
            sources.append(dict(source=channel,title=title,state='ready' if matched else 'partial',at=check['recorded_at'],
                       basis='manual',reference=check['reference'],units=units,unidentified=sum(int(Decimal(r.get('unidentified_quantity',0))) for r in entries),
                       issues={} if matched else {'К внесению по актам, шт. (итог)':check['units']}))
            continue
        sources.append(dict(source=channel,title=title,state=feed.get('state','empty'),at=feed.get('progress_at') if in_progress else feed.get('verified_at'),
                            incomplete=in_progress,
                            error=feed.get('error'),issues=snapshot.get('issues',{}),unidentified=snapshot.get('unidentified'),
                            units=sum(r['quantity'] for r in lines) if snapshot else None))
        platform,scheme=channel.split('-')
        for line in lines:
            key=hashlib.sha256(json.dumps([channel,line['reference'],line['item_id'],line['effective_date']]).encode()).hexdigest()
            auto.append({**line,'id':'accepted:'+key,'platform':platform,'scheme':scheme,'kind':'receipt','automatic':True})
    moscow=ZoneInfo('Europe/Moscow')
    for src in sources:
        if src['state']!='ready':problems.append(src['title']+' — '+(src.get('error') or 'не все приёмки подтверждены'))
        elif src['at'] and datetime.fromisoformat(src['at']).astimezone(moscow).date().isoformat()<=end<str(datetime.now(moscow).date()):
            problems.append('Обнови отгрузки после завершения месяца')
    docs={(r['platform'],r['scheme'],str(r['reference']).strip().casefold(),r['item_id']):r for r in auto}
    extra=[]
    for r in current:
        if r['kind']=='receipt':
            schemes=[r['scheme']] if r.get('scheme') else ['fbs','fbo']
            matches=[docs[k] for scheme in schemes if (k:=(r['platform'],scheme,r['reference'].strip().casefold(),r['item_id'])) in docs]
            same=matches[0] if len(matches)==1 else None
            if same:
                if Decimal(str(same['quantity']))!=Decimal(r['quantity']) or same['effective_date']!=r['effective_date']:
                    problems.append('Ручная строка расходится с актом площадки: '+r['reference'])
                continue
            if not r.get('scheme'):
                problems.append('Сверь схему прежней ручной приёмки: '+r['reference'])
            if any(src.get('basis')!='manual' and src['units'] is not None and src['source'].startswith(r['platform']+'-') and
                   (not r.get('scheme') or src['source'].endswith('-'+r['scheme'])) for src in sources):
                problems.append('Сверь ручную приёмку с выгрузкой площадки: '+r['reference'])
                continue
            extra.append(r)
    for r in [*auto,*extra]:
        rate=max((v for v in rates if v['item_id']==r['item_id'] and v['effective_date']<=r['effective_date']),key=lambda v:v['effective_date'],default=None)
        amount=Decimal(str(r['quantity']))*Decimal(rate['amount']) if rate else None
        receipts.append({**r,'rate':rate['amount'] if rate else None,'rate_id':rate['id'] if rate else None,'accrual':str(amount) if rate else None})
    if any(r['rate'] is None and Decimal(str(r['quantity']))>0 for r in receipts):problems.append('Есть приёмки без ставки пошива на дату приёмки')
    if not receipts and not all(src['state']=='ready' for src in sources):problems.append('Нет подтверждённых приёмок за месяц')
    if any(not r.get('reference') for r in current if r['kind']!='rate'):problems.append('Проверь основания прежних записей')
    monthly_problems=list(problems)
    if not any(r['kind']=='opening' for r in current):problems.append('Укажи начальное сальдо, включая нулевое')
    sums={k:sum((Decimal(r['amount']) for r in current if r['kind']==k),Decimal(0)) for k in ('advance','payment','correction','opening')}
    accrued=sum((Decimal(r['accrual']) for r in receipts if r['accrual'] is not None),Decimal(0))
    total=sums['opening']+accrued+sums['correction']-sums['advance']-sums['payment']
    report=dict(month=month,closed=False,receipts=receipts,entries=current,accrued=str(accrued),problems=list(dict.fromkeys(problems)),
                sources=sources,monthly_due=None if monthly_problems else str(total-sums['opening']),
                totals={k:str(v) for k,v in sums.items()},balance=None if problems else str(total))
    report['fingerprint']=hashlib.sha256(json.dumps(report,sort_keys=True).encode()).hexdigest()
    return report

def close(s,doc,p):
    report=worksheet(s,p['month'])
    require(not report['closed'] and not report['problems'] and p.get('confirmed') is True,'Сначала проверь полноту месяца и правила расчёта')
    require(month_bounds(p['month'])[1]<str(datetime.now(ZoneInfo('Europe/Moscow')).date()),'Месяц ещё не закончился')
    require(p.get('fingerprint')==report['fingerprint'],'Расчёт изменился. Проверь его ещё раз')
    create_entity(s,'workshop:'+p['month'],'workshop_close',{**report,'document_id':doc})
    return {'id':doc,'balance':report['balance']}
