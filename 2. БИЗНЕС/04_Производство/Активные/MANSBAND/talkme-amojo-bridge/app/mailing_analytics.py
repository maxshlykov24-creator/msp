"""Read models for marketing campaigns. Operational and test messages are excluded."""
import json
import logging
from collections import Counter
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path

from fastapi import BackgroundTasks, Depends, HTTPException, Query
from sqlalchemy import func, select, text

from app import campaign as camp
from app import message_templates as templates
from app import vk_mailing_analytics as vk

PAGE = 50
SEGMENTS = {1: 'VIP', 2: 'Лояльные активные', 3: 'Свежие одноразовые', 4: 'Лояльные уснувшие',
            5: 'Одноразовые тёплые', 6: 'Одноразовые холодные'}
VIEWS = {'all', 'attention', 'sent', 'reply', 'interest', 'buyer', 'paid_buyer', 'review', 'refusal', 'unsubscribe'}
TEST_EXCLUSIONS = Path(__file__).with_name('analytics-test-exclusions.json')


def control(db, key):
    entry = db.get(camp.Control, key)
    return entry.data if entry else {}


def test_lead_ids():
    try:
        with TEST_EXCLUSIONS.open(encoding='utf-8') as handle:
            ids = json.load(handle)['amoLeadIds']
            if not isinstance(ids, list) or not all(type(i) is int and i > 0 for i in ids):
                raise ValueError('Invalid exclusion registry')
            return set(ids)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(503, 'Реестр тестовых сделок недоступен') from exc


def refresh_vk():
    from app.reservation_reminders import Clients, ReminderSettings
    with camp.get_session_factory()() as db:
        # Session lock survives an OAuth refresh commit.
        with db.get_bind().connect() as lock:
            if not lock.scalar(text('SELECT pg_try_advisory_lock(:id)'), {'id': vk.LOCK}):
                return
            try:
                record = db.get(camp.Control, vk.STORE)
                prev = record.data if record else {}
                until = int(camp.now().timestamp())
                if until - prev.get('through', 0) < 3600:
                    return
                client = Clients(db, ReminderSettings())
                try:
                    snap = vk.build_snapshot(client, prev, until)
                finally:
                    client.close()
                if not record:
                    record = camp.Control(id=vk.STORE, data={})
                    db.add(record)
                record.data = snap
                db.commit()
            except Exception as exc:
                logging.getLogger(__name__).warning('VK analytics refresh failed (%s)', type(exc).__name__)
            finally:
                lock.execute(text('SELECT pg_advisory_unlock(:id)'), {'id': vk.LOCK})


def report_templates(db):
    # Webhook promotions plus explicitly registered rules survive disable/archival.
    rows = db.scalars(select(templates.Document).where(templates.Document.kind == 'rule'))
    return [d for d in rows if d.id == templates.FRIDAY_ID or
            (d.active or {}).get('purpose') == 'marketing' or
            control(db, 'mailing-meta/' + d.id).get('marketing')]


def update_audience_lifecycle(db, observed):
    """Close an audience when a scheduled observation first finds its queue exhausted."""
    r = camp.Recipient
    groups = db.execute(select(r.campaign, func.count().filter(~r.state.in_(camp.TERMINAL))).where(
        r.test.is_(False), r.segment > 0, (r.campaign != camp.CAMPAIGN) | (r.segment <= 6)
    ).group_by(r.campaign))
    for campaign, pending in groups:
        key = 'mailing-audience/' + campaign
        entry = db.get(camp.Control, key)
        before = entry.data if entry else {}
        created = before.get('created_at')
        if not created and campaign == camp.CAMPAIGN:
            created = control(db, 'audience-import').get('at')
        finished = None if pending else before.get('completed_at') or observed.isoformat()
        data = {**before, 'created_at': created, 'completed_at': finished}
        if data != before:
            if entry is None:
                db.add(camp.Control(id=key, data=data))
            else:
                entry.data = data


def catalog(db):
    result = []
    ids = db.scalars(select(camp.Recipient.campaign).where(camp.Recipient.test.is_(False)).distinct())
    for key in sorted(ids):
        meta = {**control(db, 'mailing-meta/' + key), **control(db, 'mailing-audience/' + key)}
        current = key == camp.CAMPAIGN
        imported = control(db, 'audience-import').get('at') if current else None
        result.append(dict(key='audience/' + key, name=meta.get('name') or ('Новая коллекция · 11 ноября' if current else key),
                           created=meta.get('created_at') or imported, finished=meta.get('completed_at'),
                           status='Завершена' if meta.get('completed_at') else
                           (camp.queue_condition(db)[2]
                            if current else 'Статус не указан')))
    for doc in report_templates(db):
        rule = doc.active or doc.draft or {}
        meta = control(db, 'mailing-meta/' + doc.id)
        first = db.scalar(select(templates.History.at).where(templates.History.doc_id == doc.id)
                          .order_by(templates.History.at).limit(1))
        until = templates.FRIDAY_UNTIL if doc.id == templates.FRIDAY_ID else None
        expired = until and camp.now().astimezone(camp.MSK).date() > until
        end = meta.get('completed_at')
        if expired and not end:
            # Fixed inclusive offer validity, as enforced by the executor.
            end = datetime.combine(until, datetime.max.time(), camp.MSK).isoformat()
        result.append(dict(key='promo/' + doc.id, name=meta.get('name') or rule.get('name') or doc.id,
                           created=meta.get('created_at') or (camp.aware(first).isoformat() if first else None),
                           finished=end, status='Завершена' if end else 'Идёт' if (doc.active or {}).get('enabled') else 'На паузе'))
    result.append(vk.item(control(db, vk.STORE)))
    return result


AUDIENCE = """
select r.id, r.lead_id, r.segment, r.state, r.reason, r.sent_at, r.snapshot->>'name' as name, r.contact_id,
       case when r.replied_at >= r.sent_at then r.replied_at end as reply,
       case when r.replied_at >= r.sent_at then r.classification end as category,
       exists (select 1 from campaign_purchase p where p.recipient_id=r.id
         and coalesce((p.evidence->>'active')::boolean,true) and p.at>=r.sent_at
         and p.amount_kopecks>p.refund_kopecks) as buyer
from campaign_recipient r where not r.test and r.campaign=:campaign and r.segment>0 and (r.campaign<>:collection or r.segment<=6)
order by r.segment,r.id
"""

# Confirmation is tied to a provider message, including independently confirmed
# copies. Joins are collapsed per job before counting people or inferring replies.
PROMOS = """
with jobs as (
 select id,lead_id,rule_id,state,reason,source_at,due_at,plan from message_template_job
 where rule_id=:campaign and occurrence not like 'test-%' and reason<>'explicit_test'
), mids as (
 select j.id,a.message_id from jobs j join message_template_attempt a on a.job_id=j.id
 where a.state='sent' and a.message_id<>''
 union select j.id,o.result->>'message_id' from jobs j join message_template_operation o
 on o.id='outgoing-proof-'||j.id and o.state='confirmed'
), proofs as (
 select m.id,e.id as mid,e.at,e.transport from mids m join message_template_outbound_evidence e on e.id=m.message_id
 join jobs j on j.id=m.id
 where e.status<>'changed' and (e.status in ('sent','delivered','read') or exists
 (select 1 from reservation_reminder_event v where v.message_id=e.id and v.status in ('sent','delivered','read')))
), anchors as (
 select j.id,min(p.at) as sent_at, count(distinct p.mid) as confirmations
 from jobs j left join proofs p on p.id=j.id group by j.id
), tracked as (
 select (data->>'job')::bigint as job, min((data->>'at')::timestamptz) as reply,
 (array_agg(data->>'category' order by (data->>'at')::timestamptz desc,id desc))[1] as category
 from campaign_control where (id like 'mailing-reply/%' or id like 'mailing-history/%') and coalesce(data->>'active','true')='true' group by 1
)
select j.id,j.lead_id,1 as segment,j.state,j.reason,j.plan,a.sent_at,a.confirmations,
 t.reply,t.category,false as buyer
from jobs j join anchors a on a.id=j.id left join tracked t on t.job=j.id and t.reply>=a.sent_at
order by j.id
"""


def record_promo_replies(db, body):
    """Attribute an incoming message only to the preceding confirmed promo in that conversation."""
    for msg in body.get('messages') or []:
        if msg.get('isEcho') is not False or not msg.get('chatId'):
            continue
        mid, channel, transport = (str(msg.get(k) or '') for k in ('messageId','channelId','chatType'))
        if not mid or not channel or not transport or msg.get('type') in {'system','missing_call'}:
            continue
        try:
            at = datetime.fromisoformat(str(msg['dateTime']).replace('Z','+00:00'))
            if at.tzinfo is None or at > camp.now() + timedelta(minutes=5):
                continue
        except (KeyError, ValueError):
            continue
        identity = 'mailing-reply/' + sha256(mid.encode()).hexdigest()
        if msg.get('isDeleted') or msg.get('isEdited'):
            existing = db.get(camp.Control, identity)
            if existing:
                existing.data = {**existing.data, 'active': existing.data.get('active', True) and not msg.get('isDeleted'),
                                 'category': camp.classify(msg.get('text'))}
            continue
        chat = templates.recipient_hash('chatId', msg['chatId'])
        if not chat:
            continue
        # If another outbound message intervened, a reply to it is not a promo reply.
        events = db.execute(text("""
          select id, at from message_template_outbound_evidence where channel=:ch and transport=:tr and
          recipients::jsonb @> jsonb_build_array(cast(:chat as text)) and at<:at order by at desc limit 2
        """), dict(ch=channel,tr=transport,chat=chat,at=at)).all()
        if not events or (len(events)>1 and events[0].at == events[1].at):
            continue
        jobs = db.scalars(text("""
          select j.id from message_template_job j join message_template_document d on d.id=j.rule_id
          where (d.active->>'purpose'='marketing' or j.rule_id=:friday or exists
            (select 1 from campaign_control c where c.id='mailing-meta/'||j.rule_id and c.data->>'marketing'='true'))
          and j.occurrence not like 'test-%' and (exists (select 1 from message_template_attempt a
            where a.job_id=j.id and a.message_id=:mid) or exists (select 1 from message_template_operation o
            where o.id='outgoing-proof-'||j.id and o.state='confirmed' and o.result->>'message_id'=:mid))
        """), dict(mid=events[0].id,friday=templates.FRIDAY_ID)).all()
        if len(jobs)==1:
            from sqlalchemy.dialects.postgresql import insert
            stmt=insert(camp.Control).values(id=identity,data={'job':jobs[0],'at':at.isoformat(),
                                                  'category':camp.classify(msg.get('text')), 'message_id':mid, 'outbound_id':events[0].id})
            db.execute(stmt.on_conflict_do_nothing(index_elements=['id']))
    db.commit()


def purchase_documents(records):
    """Minimal evidence for other campaigns, keyed by the linked amo sale."""
    result = []
    for r in records:
        if not r.get('paid') or not r.get('posted') or r.get('test') or r.get('cancelled') or not r.get('document_id'):
            continue
        try:
            lead=int(r['amo_lead_id'])
            at=datetime.fromisoformat(r['at'])
            created=datetime.fromisoformat(r['order_created_at'])
            amount, refund=int(r['amount_kopecks']),int(r.get('refund_kopecks',0))
        except (TypeError, KeyError, ValueError):
            continue
        if lead>0 and at.tzinfo and created.tzinfo and amount>refund>=0:
            result.append({'lead':lead,'after':min(at,created).isoformat()})
    return result


def details(db, key, view='all', page=1, segment=0, lead=0):
    friday = key == 'promo/' + templates.FRIDAY_ID
    if (not friday and view not in VIEWS and not (key == vk.KEY and view == 'moved')) or page<1 or segment<0 or lead<0:
        raise HTTPException(400,'Некорректный фильтр')
    item=next((x for x in catalog(db) if x['key']==key),None)
    if not item:
        raise HTTPException(404,'Рассылка не найдена')
    if friday:
        from app.friday_analytics import report
        return report(db,item,view,page,segment,lead)
    stamp=camp.now()
    kind,code=key.split('/',1)
    audience=kind=='audience'
    is_vk=key==vk.KEY
    vk_snapshot=control(db, vk.STORE) if is_vk else {}
    if is_vk:
        if not vk_snapshot.get('through'):
            raise HTTPException(503,'Обновляем данные ВКонтакте')
        rows=list(vk.report_rows(vk_snapshot))
    else:
        rows=[dict(r) for r in db.execute(text(AUDIENCE if audience else PROMOS),{'campaign':code,'collection':camp.CAMPAIGN}).mappings()]
    for row in rows:
        row.pop('plan',None)
    test_ids = test_lead_ids()
    rows = [row for row in rows if row['lead_id'] not in test_ids]
    feed=control(db,'purchase-sync-verified')
    last=feed.get('at')
    fresh=bool(last and timedelta(0)<=stamp-datetime.fromisoformat(last)<timedelta(minutes=30))
    purchase_known=fresh and (audience or 'promo_documents' in feed)
    collection=key=='audience/'+camp.CAMPAIGN
    snapshot={}
    people_index={}
    payment_at=None
    stale=False
    if collection:
        from app import friday_analytics as friday, mailing_outcomes
        snapshot=control(db,friday.STORE)
        people_index=snapshot.get('collection',{})
        purchase_known='collection' in snapshot
        if purchase_known:
            last=snapshot['purchase_at']
            payment_at=snapshot.get('coverage', {}).get('payment_at')
        stale=not purchase_known or bool(control(db,friday.FAILURE)) or stamp-datetime.fromisoformat(snapshot['at'])>=friday.STALE
    after={}
    for doc in feed.get('promo_documents',[]):
        at=datetime.fromisoformat(doc['after'])
        after[doc['lead']]=max(after.get(doc['lead'],at),at)
    if kind == "promo":
        # Several legitimate triggers on one sale still represent one recipient.
        grouped = {}
        for row in rows:
            prev = grouped.get(row['lead_id'])
            if prev is None:
                grouped[row['lead_id']] = row
                continue
            if row['sent_at'] and (not prev['sent_at'] or row['sent_at'] < prev['sent_at']):
                prev['sent_at'] = row['sent_at']
            if row['reply'] and (not prev['reply'] or row['reply'] > prev['reply']):
                prev['reply'],prev['category'] = row['reply'],row['category']
            if row['state'] in {'blocked','failed','uncertain'}:
                prev['state'],prev['reason'] = row['state'],row['reason']
            prev['confirmations'] = max(prev['confirmations'],row['confirmations'])
        rows = list(grouped.values())
    counts=Counter()
    segments={}
    filtered=[]
    outcomes=[]
    for row in rows:
        if collection and purchase_known:
            found=people_index.get(str(row['id']))
            if found:
                fields = ('name','contact_id','sent_at','sales','paid_sales','buyer','paid_buyer','reply','reply_counted',
                          'reply_proof','person_reply','person_sales','person_paid_sales','issues')
                row.update({k:v for k,v in found.items() if k in fields})
            else:
                row.update(sent_at=None,buyer=False,reply=None,category=None)
        sent=row['sent_at']
        reply=bool(sent and row['reply'])
        category=row['category'] if reply and not collection else None
        if collection:
            row['category'] = None
        buyer=bool(sent and (row['buyer'] if audience else row['lead_id'] in after and after[row['lead_id']]>=sent))
        problem=bool(row.get('issues')) or row['state'] in {'attention','blocked','failed','uncertain'} or row.get('confirmations',0)>1 or (
            not audience and row['state'] in {'delivered','sent'} and not sent)
        flags={'all':True,'sent':bool(sent),'reply':reply and row.get('reply_counted', True),'interest':category=='interest',
               'buyer':buyer and purchase_known,'paid_buyer':bool(payment_at and row.get('paid_buyer')),'review':category in ('review','unclassified'),'attention':problem or category in ('review','unclassified'),
               'refusal':category=='refusal','unsubscribe':category=='unsubscribe'}
        if is_vk:
            flags['moved']=row['moved']
        counts.update(k for k,v in flags.items() if v)
        seg=segments.setdefault(row['segment'],{'name':SEGMENTS.get(row['segment'],str(row['segment'])) if audience else 'ВКонтакте' if is_vk else 'По вебхуку amoCRM',
                                                'id':row['segment'],'total':0,'sent':0})
        seg['total']+=1
        seg['sent']+=int(bool(sent))
        visible={**row,'buyer':buyer if purchase_known else None,'needs_review':flags['attention']}
        if flags[view] and (not segment or row['segment']==segment) and (not lead or row['lead_id']==lead):
            filtered.append(visible)
        if collection and view=='all' and page==1 and not segment and not lead and (flags['reply'] or flags['buyer'] or flags['paid_buyer']):
            outcomes.append(visible)
    stats={k:counts[k] for k in VIEWS}
    if collection:
        for unused in ('interest','refusal','unsubscribe','review'):
            stats.pop(unused)
        if not purchase_known:
            stats['reply'] = None
    if is_vk:
        stats.update(moved=counts['moved'], interest=None, refusal=None, unsubscribe=None)
    if not purchase_known:
        stats['buyer']=None
    if not payment_at:
        stats['paid_buyer']=None
    conditions=[]
    today=stamp.astimezone(camp.MSK).date()
    if key=='audience/'+camp.CAMPAIGN:
        current=camp.active_segment(db)
        cap=camp.day_budget(db,current,stamp) if current else 0
        if current:
            conditions.append('Текущий сегмент: '+SEGMENTS.get(current,str(current)))
            conditions.append('План на сегодня: '+str(cap)+' получателей')
        conditions.append('Окна по Москве: '+', '.join(f'{a:02}:00–{b:02}:00' for a,b in camp.campaign_windows(today,cap)))
    elif kind == 'promo':
        doc=db.get(templates.Document,code)
        rule=doc.active or doc.draft or {}
        conditions.append('Включение получателя: '+('вебхук amoCRM' if (rule.get('trigger') or {}).get('type')=='webhook' else 'по правилу шаблона'))
        if code==templates.FRIDAY_ID:
            conditions.append('Один раз на сделку. Промокод до '+templates.FRIDAY_UNTIL.strftime('%d.%m.%Y'))
    return dict(item=item,at=stamp,stats=stats,segments=list(segments.values()),conditions=conditions,
                purchase_at=last,purchase_known=purchase_known,reply_partial=kind=="promo",
                **({'stale':stale,'people_rows':outcomes,'payment_at':payment_at,
                    'sent_people':snapshot.get('coverage', {}).get('sent_people', {}).get('collection')} if collection else {}),
                source_at=vk.instant(vk_snapshot.get("through")) if is_vk else snapshot.get('at') or stamp,
                purchase_rule=mailing_outcomes.PURCHASE_RULE if collection else ('Заказ создан и оплачен по данным кассы и МойСклад, отгрузка проведена. Заказ и отгрузка после сообщения. '
                               + ('Связь по сделке или однозначному покупателю.' if audience else 'Связь по той же сделке amoCRM.')
                               +' Полный возврат исключён.'),
                total=len(filtered),page=page,size=PAGE,items=filtered[(page-1)*PAGE:page*PAGE])


@camp.router.get('/internal/templates/mailing-analytics',dependencies=[Depends(camp.admin)])
def analytics(background_tasks: BackgroundTasks, key: str='', view: str='all', page: int=Query(1,ge=1), segment: int=0, lead: int=0):
    with camp.get_session_factory()() as db:
        db.execute(text('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'))
        if key in ('', vk.KEY) and camp.now().timestamp() - control(db, vk.STORE).get('through', 0) >= 3600:
            background_tasks.add_task(refresh_vk)
        return details(db,key,view,page,segment,lead) if key else {'campaigns':catalog(db)}
