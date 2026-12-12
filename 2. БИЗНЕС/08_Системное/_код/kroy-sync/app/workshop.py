"""Monthly garment workshop worksheet backed by documented receipts and rates."""
import calendar
import hashlib
import json
from datetime import date, datetime, timedelta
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

def reference_key(value):
    return ' '.join(str(value or '').split()).casefold()


def previous_close(s, month):
    first = date.fromisoformat(month + '-01')
    previous = str(first - timedelta(days=1))[:7]
    return s.get(Entity, 'workshop:' + previous)


def act_signature(snapshot,act):
    return hashlib.sha256(json.dumps([snapshot.get('account'),act],sort_keys=True).encode()).hexdigest()


def record(s,doc,p):
    kind=p['kind']
    require(kind in ('receipt','rate','advance','payment','correction','opening','source_check','act_review'),'Неизвестный вид записи',422)
    try:
        effective = date.fromisoformat(p.get('effective_date', ''))
    except (TypeError, ValueError):
        require(False, 'Укажи дату документа', 422)
    month=p.get('month',str(effective)[:7])
    month_bounds(month)
    require(month == effective.isoformat()[:7], 'Дата должна входить в месяц записи', 422)
    later = s.scalar(select(Entity.id).where(Entity.kind=='workshop_close', Entity.id>'workshop:'+month).limit(1))
    require(not later, 'Более поздний месяц закрыт. Внеси корректировку в открытом периоде')
    require(not s.get(Entity,'workshop:'+month),'Месяц уже закрыт. Внеси корректировку в открытый период')
    ref=str(p.get('reference') or '').strip()
    require(ref and len(ref)<=200,'Укажи документ или основание',422)
    data=dict(kind=kind,effective_date=str(effective),month=month,reference=ref)
    rows=[e.data for e in s.scalars(select(Entity).where(Entity.kind=='finance'))]
    if kind=='act_review':
        source=s.get(Entity,'workshop-feed:'+month+':ozon-fbo')
        from .workshop_feeds import stored_snapshot
        snap=stored_snapshot(s,source.data) if source else {}
        act=next((a for a in snap.get('disputes',[]) if a['id']==p.get('act_id')),None)
        require(act and act.get('complete') and act.get('state')=='ACCEPTED', 'Нужен полный состав согласованного акта')
        stamp=act_signature(snap,act)
        require(p.get('revision')==stamp,'Состав акта изменился. Проверь его заново')
        treatment=p.get('treatment')
        require(treatment in ('excluded','in_primary','manual_receipt'),'Укажи решение по акту',422)
        require(treatment!='manual_receipt' or act.get('quantity',0)>0,'Безличка не начисляется',422)
        data.update(act_id=act['id'],revision=stamp,treatment=treatment,account=snap.get('account'),recorded_at=datetime.now(ZoneInfo('UTC')).isoformat())
        create_entity(s,doc,'finance',data)
        return {'id':doc}
    if kind in ('rate','receipt'):
        item=get_item(s,p.get('item_id'))
        require(item.kind=='garment','Выбери изделие',422)
        require(str(effective)[:7]==month,'Дата должна входить в месяц записи',422)
        data['item_id']=item.id
    if kind in ('source_check','receipt'):
        channel = p.get('channel') if kind=='source_check' else str(p.get('platform'))+'-'+str(p.get('scheme'))
        source = s.get(Entity,'workshop-feed:'+month+':'+str(channel))
        account = ((source.data.get('snapshot') or source.data.get('progress') or {}).get('account') if source else None)
        if account:
            data['account'] = account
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
        require(not any(r.get('kind')==kind and all(r.get(k)==data[k] for k in ('platform','item_id')) and reference_key(r.get('reference'))==reference_key(ref) and (not data.get('account') or not r.get('account') or data['account']==r['account'])
                        and (not scheme or not r.get('scheme') or r['scheme']==scheme) for r in rows),'Такая строка акта уже внесена')
    else:
        amount=quantity(p.get('amount'),positive=False)
        require(amount==amount.quantize(Decimal('.01')) and (kind in ('opening','correction') or amount>0),'Проверь сумму в рублях и копейках',422)
        data['amount']=str(amount)
        if kind=='correction' and p.get('opening_ack'):
            prior=previous_close(s,month)
            require(prior and p['opening_ack']==prior.data['document_id'], 'Проверь предыдущий закрытый месяц')
            data['opening_ack']=p['opening_ack']
        if kind=='rate':
            require(not any(r.get('kind')=='rate' and r.get('item_id')==data['item_id'] and r.get('effective_date')==data['effective_date'] for r in rows),'Ставка на эту дату уже есть')
        elif kind=='opening':
            require(not previous_close(s,month), 'Сальдо перенесено из закрытого месяца. Используй корректировку')
            require(not any(r.get('kind')=='opening' and r.get('month')==month for r in rows),'Начальное сальдо уже внесено')
        else:
            require(not any(reference_key(r.get('reference'))==reference_key(ref) and r.get('kind') in ('advance','payment','correction') for r in rows),'Документ уже учтён')
    create_entity(s,doc,'finance',data)
    return {'id':doc}

def worksheet(s,month):
    from .workshop_feeds import SOURCES,stored_snapshot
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
        snapshot=(feed['progress'] if in_progress else stored_snapshot(s,feed))
        lines=snapshot.get('rows',[])
        check=checks.get(channel,{})
        manual=check.get('basis')=='manual'
        account = snapshot.get('account')
        entries = [r for r in current if r['kind']=='receipt' and r.get('platform')+'-'+str(r.get('scheme'))==channel]
        if account and any(r.get('account') and r['account']!=account for r in [*entries,check]):
            problems.append(title+' — кабинет в документах отличается от выгрузки')
        reviewed=[]
        for act in snapshot.get('disputes',[]):
            revision=act_signature(snapshot,act)
            choices=[r for r in current if r['kind']=='act_review' and r.get('revision')==revision]
            decision=max(choices,key=lambda r:r['recorded_at'],default={})
            valid=bool(decision)
            if decision.get('treatment')=='manual_receipt':
                from collections import Counter
                needed=Counter()
                for line in act['items']:
                    needed[line['item_id']]+=line['quantity']
                provided=Counter()
                for entry in entries:
                    if reference_key(entry['reference'])==reference_key(act['reference']) and entry['effective_date']==act['date']:
                        provided[entry['item_id']]+=Decimal(entry['quantity'])
                valid=manual and bool(needed) and provided==needed and None not in needed
            reviewed.append({**act,'revision':revision,'decision':decision.get('reference'),'resolved':valid})
        unresolved=any(not a['resolved'] for a in reviewed)
        issue_key='Дополнительных или несогласованных актов Ozon для сверки'
        issues=dict(snapshot.get('issues',{}))
        if reviewed and len(reviewed)==issues.get(issue_key) and not unresolved:
            issues.pop(issue_key)
        if unresolved:
            problems.append(title+' — есть акты без подтверждённого решения')
        if manual:
            units = sum(int(Decimal(r['quantity'])) for r in entries)
            detail = {(reference_key(r['reference']),r['item_id'],r['effective_date']): Decimal(r['quantity']) for r in entries}
            matched = units==check['units'] and all(
                detail.get((reference_key(r['reference']),r['item_id'],r['effective_date']))==Decimal(str(r['quantity']))
                for r in lines)
            waiting = feed.get('state') in ('queued','running') or in_progress
            disputed = unresolved or bool(issues.get(issue_key))
            if not matched:
                problems.append(title+' — ручные строки и полный комплект актов расходятся')
            sources.append(dict(source=channel,title=title,state='ready' if matched and not waiting and not disputed else 'partial',
                at=check['recorded_at'],basis='manual',reference=check['reference'],units=units,
                unidentified=sum(int(Decimal(r.get('unidentified_quantity',0))) for r in entries),
                disputes=reviewed,issues=issues if disputed else {}))
        else:
            sources.append(dict(source=channel,title=title,state=('ready' if reviewed and not issues and not unresolved and feed.get('state')=='partial' else feed.get('state','empty')),at=feed.get('progress_at') if in_progress else feed.get('verified_at'),
                                incomplete=in_progress, disputes=reviewed,
                                error=feed.get('error'),issues=issues,unidentified=snapshot.get('unidentified'),
                                units=sum(r['quantity'] for r in lines) if lines or (snapshot and feed.get('state')=='ready') else None))
        sources[-1]['last_complete_at']=feed.get('last_complete_at') or (feed.get('verified_at') if 'snapshot' in feed and not snapshot.get('issues') else None)
        platform,scheme=channel.split('-')
        for line in lines:
            key=hashlib.sha256(json.dumps([account,channel,line.get('document_id') or line['reference'],line['item_id'],line['effective_date']]).encode()).hexdigest()
            auto.append({**line,'id':'accepted:'+key,'platform':platform,'scheme':scheme,'kind':'receipt','automatic':True})
    moscow=ZoneInfo('Europe/Moscow')
    for src in sources:
        if src['state']!='ready':problems.append(src['title']+' — '+(src.get('error') or 'не все приёмки подтверждены'))
        elif not src.get('at'):
            problems.append(src['title']+' — нет времени подтверждения источника')
        elif datetime.fromisoformat(src['at']).astimezone(moscow).date().isoformat()<=end<str(datetime.now(moscow).date()):
            problems.append('Обнови отгрузки после завершения месяца')
    docs={}
    for r in auto:
        key=(r['platform'],r['scheme'],reference_key(r['reference']),r['item_id'])
        docs.setdefault(key,[]).append(r)
    extra=[]
    seen_manual=set()
    for r in current:
        if r.get('month',month)!=str(r.get('effective_date',''))[:7]:
            problems.append('Сверь дату и месяц документа: '+str(r.get('reference','')))
        if r['kind']=='receipt':
            row_key=(r.get('account'),r['platform'],r.get('scheme'),reference_key(r['reference']),r['item_id'])
            if row_key in seen_manual:
                problems.append('Повтор ручной строки: '+r['reference'])
                continue
            seen_manual.add(row_key)
            schemes=[r['scheme']] if r.get('scheme') else ['fbs','fbo']
            matches=[line for scheme in schemes for line in docs.get((r['platform'],scheme,reference_key(r['reference']),r['item_id']),())]
            if len(matches)>1:
                problems.append('Номер относится к нескольким актам. Сверь первичный документ: '+r['reference'])
                continue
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
    prior = previous_close(s, month)
    opening = next((r for r in current if r['kind']=='opening'),None)
    if not prior:
        earlier = s.scalar(select(Entity.id).where(Entity.kind=='workshop_close',Entity.id<'workshop:'+month).limit(1))
        if earlier:
            problems.append('Сначала закрой предыдущий месяц для переноса сальдо')
        elif any(r.get('month',str(r.get('effective_date',''))[:7])<month and r['kind'] in ('opening','advance','payment','receipt','correction') for r in records):
            problems.append('Сначала закрой предыдущий период учёта цеха')
        elif not opening:
            problems.append('Укажи начальное сальдо, включая нулевое')
    elif opening and Decimal(opening['amount'])!=Decimal(prior.data['balance']) and not any(
            r['kind']=='correction' and r.get('opening_ack')==prior.data['document_id'] for r in current):
        problems.append('Внесённое сальдо расходится с закрытым месяцем. Нужна сверка')
    sums={k:sum((Decimal(r['amount']) for r in current if r['kind']==k),Decimal(0)) for k in ('advance','payment','correction','opening')}
    if prior:
        sums['opening']=Decimal(prior.data['balance'])
    accrued=sum((Decimal(r['accrual']) for r in receipts if r['accrual'] is not None),Decimal(0))
    total=sums['opening']+accrued+sums['correction']-sums['advance']-sums['payment']
    report=dict(month=month,closed=False,opening_from=prior.data['month'] if prior else None,opening_document=prior.data['document_id'] if prior else None,receipts=receipts,entries=current,accrued=str(accrued),problems=list(dict.fromkeys(problems)),
                sources=sources,monthly_due=None if monthly_problems else str(total-sums['opening']),
                totals={k:str(v) for k,v in sums.items()},balance=None if problems else str(total))
    report['fingerprint']=hashlib.sha256(json.dumps(report,sort_keys=True).encode()).hexdigest()
    return report

def close(s,doc,p):
    later=s.scalar(select(Entity.id).where(Entity.kind=='workshop_close',Entity.id>'workshop:'+p['month']).limit(1))
    require(not later,'Более поздний месяц уже закрыт')
    report=worksheet(s,p['month'])
    require(not report['closed'] and not report['problems'] and p.get('confirmed') is True,'Сначала проверь полноту месяца и правила расчёта')
    require(month_bounds(p['month'])[1]<str(datetime.now(ZoneInfo('Europe/Moscow')).date()),'Месяц ещё не закончился')
    require(p.get('fingerprint')==report['fingerprint'],'Расчёт изменился. Проверь его ещё раз')
    create_entity(s,'workshop:'+p['month'],'workshop_close',{**report,'document_id':doc})
    return {'id':doc,'balance':report['balance']}
