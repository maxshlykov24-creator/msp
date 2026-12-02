"""FRIDAY form cohort and immutable report reads. This collector never dispatches jobs."""
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import time

from fastapi import HTTPException
from sqlalchemy import select, text

from app import campaign as camp
from app import message_templates as templates
from app import mailing_analytics as reports
from app import mailing_outcomes
from app.reservation_reminders import Clients, ReminderSettings

KEY = 'promo/' + templates.FRIDAY_ID
STORE = 'mailing-analytics/friday-form-v1'
FAILURE = STORE + '/failure'
LOCK = 674001979
FORM_ID = '200178518'
FIELD = 3133895
START = int(datetime(2026, 11, 12, tzinfo=camp.MSK).timestamp())
STALE = timedelta(minutes=30)
VIEWS = reports.VIEWS | {'won', 'received', 'sent_only', 'failed', 'before_launch',
                         'after_end', 'missing', 'pending', 'duplicate', 'repeat_request',
                         'payment_issue', 'tests', 'history', 'delivery_issue',
                         'open', 'lost', 'uncertain'}


def pages(client, path, params):
    resource = path.split('/')[-1]
    seen = set()
    for page in range(1, 4001):
        time.sleep(.30)
        result = client.get('/api/v4/' + path, page=page, limit=250, **params)
        if not result:  # amo returns 204 for an empty page
            return
        batch = result['_embedded'][resource]
        for row in batch:
            if row['id'] in seen:
                raise RuntimeError('CRM pages overlap')
            seen.add(row['id'])
            yield row
        if len(batch) < 250 and not result.get('_links', {}).get('next'):
            return
    raise RuntimeError('CRM pages incomplete')


def form_row(lead):
    form = any(str(value.get('value', '')).strip() == FORM_ID
               for field in lead.get('custom_fields_values') or [] if field['field_id'] == FIELD
               for value in field.get('values') or [])
    if not form or lead.get('is_deleted') or lead['created_at'] < START:
        return None
    contacts = lead.get('_embedded', {}).get('contacts', [])
    main = next((c['id'] for c in contacts if c.get('is_main')), None)
    if len(contacts) == 1:
        main = contacts[0]['id']
    tags = {t['name'].strip().casefold() for t in lead.get('_embedded', {}).get('tags', [])}
    return dict(id=lead['id'], created=lead['created_at'], stage=lead['status_id'],
                pipeline=lead['pipeline_id'], contact=main,
                test=bool(tags & {'тест не отправлять', 'тест', 'test'}))


def collect_crm(client, prior, now):
    until = int(now.timestamp())
    today = now.astimezone(camp.MSK).date().isoformat()
    full = prior.get('full_date') != today
    params = {'with': 'contacts'}
    if full:
        params.update({'filter[created_at][from]': START, 'filter[created_at][to]': until})
    else:
        params.update({'filter[updated_at][from]': max(START, prior['through'] - 600),
                       'filter[updated_at][to]': until})
    rows = {}
    for lead in pages(client, 'leads', params):
        row = form_row(lead)
        if row:
            rows[row['id']] = row
    if prior.get('crm'):
        # Re-read membership, including reopenings, moves, merges and removals.
        previous_ids = [r['id'] for r in prior['crm'] if r['id'] not in rows]
        for offset in range(0, len(previous_ids), 50):
            group = previous_ids[offset:offset + 50]
            returned = set()
            for lead in pages(client, 'leads', {'filter[id][]': group, 'with': 'contacts'}):
                if lead['id'] not in group:
                    raise RuntimeError('CRM ignored ID filter')
                returned.add(lead['id'])
                row = form_row(lead)
                if row:
                    rows[row['id']] = row
            for missing in set(group) - returned:
                deleted = client.get('/api/v4/leads/' + str(missing), **{'with': 'only_deleted'})
                if deleted.get('id') != missing or not deleted.get('is_deleted'):
                    raise RuntimeError('CRM membership incomplete')
    pipelines = {p['id']: p['name'] for p in pages(client, 'leads/pipelines', {})}
    if not pipelines or any(r['pipeline'] not in pipelines for r in rows.values()):
        raise RuntimeError('Incomplete CRM pipeline catalog')
    return list(rows.values()), pipelines, today


PROOFS = """
with mids as (
 select j.id, a.message_id mid from message_template_job j join message_template_attempt a on j.id=a.job_id
 where j.rule_id=:rule and j.occurrence not like 'test-%' and j.reason<>'explicit_test' and a.message_id<>''
 union select j.id,o.result->>'message_id' from message_template_job j join message_template_operation o
 on o.id='outgoing-proof-'||j.id and o.state='confirmed'
 where j.rule_id=:rule and j.occurrence not like 'test-%' and j.reason<>'explicit_test'
)
select m.id, e.id mid,e.at,e.transport, greatest(case e.status when 'read' then 3 when 'delivered' then 2 when 'sent' then 1 else 0 end,
 coalesce((select max(case v.status when 'read' then 3 when 'delivered' then 2 when 'sent' then 1 else 0 end)
 from reservation_reminder_event v where v.message_id=m.mid),0)) as level
from mids m join message_template_outbound_evidence e on e.id=m.mid and e.status<>'changed'
"""


def assemble(crm, pipelines, jobs, proofs, test_ids, feed, launched, deleted_ids=frozenset()):
    grouped = defaultdict(list)
    for job in jobs:
        grouped[job['lead_id']].append(job)
    by_job = defaultdict(dict)
    for proof in proofs:
        messages = by_job[proof['id']]
        previous = messages.get(proof['mid'])
        if proof['level'] and (not previous or proof['level'] > previous['level']):
            messages[proof['mid']] = proof
    sales = defaultdict(list)
    for doc in feed['promo_documents']:
        sales[doc['lead']].append(datetime.fromisoformat(doc['after']))
    conflicts = defaultdict(list)
    for issue in feed.get('promo_issues', []):
        conflicts[issue['lead']].append(issue)
    contacts = defaultdict(list)
    form_ids = {r['id'] for r in crm}
    output = []
    for card in sorted(crm, key=lambda r: (r['created'], r['id']), reverse=True):
        lead = card['id']
        entries = grouped[lead]
        messages = {mid: p for job in entries for mid,p in by_job[job['id']].items()}
        sent = min((p['at'] for p in messages.values()), default=None)
        level = max((p['level'] for p in messages.values()), default=0)
        created = datetime.fromtimestamp(card['created'], timezone.utc)
        states = {r['state'] for r in entries}
        if level >= 2:
            delivery = 'received'
        elif level:
            delivery = 'sent_only'
        elif 'uncertain' in states:
            delivery = 'uncertain'
        elif states & {'failed','blocked','cancelled','expired'}:
            delivery = 'failed'
        elif entries:
            delivery = 'pending'
        elif created < launched:
            delivery = 'before_launch'
        elif created.astimezone(camp.MSK).date() > templates.FRIDAY_UNTIL:
            delivery = 'after_end'
        else:
            delivery = 'missing'
        flags = {delivery}
        if sent:
            flags.add('sent')
        if delivery in {'missing','failed','uncertain'}:
            flags.update(('attention', 'delivery_issue'))
        if len(messages) > 1:
            flags.update(('attention', 'duplicate'))
        replies = [r for r in entries if sent and r['reply'] and r['reply'] >= sent]
        reply = max(replies, key=lambda r: r['reply'], default={})
        category = reply.get('category')
        if reply:
            flags.add('reply')
        if category in {'review', 'unclassified'}:
            flags.update(('review','attention'))
        if category in {'interest','refusal','unsubscribe'}:
            flags.add(category)
        buyer = bool(sent and any(after >= sent for after in sales[lead]))
        if buyer:
            flags.add('buyer')
        if conflicts[lead]:
            flags.update(('attention','payment_issue'))
        outcome = 'won' if card['stage'] == 142 else 'lost' if card['stage'] == 143 else 'open'
        flags.add(outcome)
        if outcome == 'won':
            flags.add('won_' + str(card['pipeline']))
        test = card['test'] or lead in test_ids
        row = dict(id=lead, lead_id=lead, segment=1, state=delivery, reason=next((r['reason'] for r in entries if r['reason']), ''),
                   created=created.isoformat(), sent_at=sent.isoformat() if sent else None,
                   reply=reply['reply'].isoformat() if reply else None, category=category, buyer=buyer,
                   outcome=outcome, pipeline=pipelines[card['pipeline']], test=test, flags=flags,
                   issues=conflicts[lead], copies=len(messages), related=[])
        output.append(row)
        if card['contact'] and not test:
            contacts[card['contact']].append(row)
    for group in contacts.values():
        if len(group) < 2:
            continue
        multiple_sends = sum(bool(row['sent_at']) for row in group) > 1
        for row in group:
            row['flags'].add('repeat_request')
            row['related'] = [r['id'] for r in group if r['id'] != row['id']]
            if multiple_sends and row['sent_at']:
                row['flags'].update(('attention','duplicate'))
    for row in output:
        row['needs_review'] = 'attention' in row['flags']
        row['flags'] = sorted({'tests'} if row['test'] else row['flags'] | {'all'})
    for lead in sorted(set(grouped) - form_ids):
        if lead in test_ids or not grouped[lead]:
            continue
        dates = [p['at'] for j in grouped[lead] for p in by_job[j['id']].values()]
        if not dates:
            continue
        state = 'deleted' if lead in deleted_ids else 'outside_form'
        output.append(dict(id=lead,lead_id=lead,state=state,segment=1, flags=['history'],
                           sent_at=min(dates).isoformat() if dates else None, related=[], issues=[],
                           buyer=False,reply=None,category=None,needs_review=False,reason=''))
    return output


def collect():
    with camp.get_session_factory()() as db, db.get_bind().connect() as lock:
        if not lock.scalar(text('select pg_try_advisory_lock(:id)'), {'id': LOCK}):
            return
        try:
            prior = reports.control(db, STORE)
            now = camp.now()
            ids = reports.test_lead_ids()
            journal_ids = set(db.scalars(select(templates.Job.lead_id).where(
                templates.Job.rule_id == templates.FRIDAY_ID, ~templates.Job.occurrence.like('test-%'))))
            client = Clients(db, ReminderSettings())
            try:
                crm, pipes, full_date = collect_crm(client, prior, now)
                deleted = set()
                for orphan in sorted(journal_ids - {r['id'] for r in crm} - ids):
                    missing = client.get('/api/v4/leads/' + str(orphan), **{'with': 'only_deleted'})
                    if missing.get('id') == orphan and missing.get('is_deleted'):
                        deleted.add(orphan)
            finally:
                client.close()
            db.rollback()
            db.execute(text('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'))
            feed = reports.control(db, 'purchase-sync-verified')
            if not feed.get('at') or not {'promo_documents','promo_issues','report_sales'}<=feed.keys():
                raise RuntimeError('Purchase or reconciliation feed unavailable')
            age = now - datetime.fromisoformat(feed['at'])
            if not -timedelta(minutes=1) <= age < STALE:
                raise RuntimeError('Purchase feed stale')
            launch = db.scalar(select(templates.History.at).where(templates.History.doc_id==templates.FRIDAY_ID,
                        templates.History.action=='publish_webhook').order_by(templates.History.at).limit(1))
            if launch is None:
                raise RuntimeError('Campaign launch time unavailable')
            jobs = db.execute(text(reports.PROMOS), {'campaign':templates.FRIDAY_ID}).mappings().all()
            proofs = db.execute(text(PROOFS), {'rule':templates.FRIDAY_ID}).mappings().all()
            rows = assemble(crm,pipes,jobs,proofs,ids,feed,launch,deleted)
            client=Clients(db,ReminderSettings())
            try:
                collection,history=mailing_outcomes.enrich(db,client,pages,crm,rows,jobs,proofs,ids,feed,prior.get('chat_history',{}),now)
            finally:
                client.close()
            snapshot = dict(through=int(now.timestamp()), full_date=full_date, crm=crm,
                            at=now.isoformat(), purchase_at=feed['at'], rows=rows, collection=collection, chat_history=history,
                            pipelines={str(k):v for k,v in pipes.items()})
            record = db.get(camp.Control, STORE)
            if record is None:
                record = camp.Control(id=STORE)
                db.add(record)
            record.data = snapshot
            failure = db.get(camp.Control, FAILURE)
            if failure:
                failure.data = {}
            db.commit()
            print('FRIDAY snapshot', snapshot['at'], 'form rows', len(crm), flush=True)
        except Exception as exc:
            db.rollback()
            record = db.get(camp.Control, FAILURE)
            if record is None:
                record = camp.Control(id=FAILURE)
                db.add(record)
            record.data = {'at':camp.now().isoformat(),'error':type(exc).__name__}
            db.commit()
            raise
        finally:
            lock.execute(text('select pg_advisory_unlock(:id)'), {'id': LOCK})


def report(db, item, view, page, segment, lead):
    snap = reports.control(db, STORE)
    if not snap:
        raise HTTPException(503,'Первый проверенный срез FRIDAY ещё не получен')
    rows = snap['rows']
    counts = Counter(flag for row in rows for flag in row['flags'])
    pipelines = [{'view':'won_'+pid,'name':name,'count':counts['won_'+pid]}
                 for pid,name in snap['pipelines'].items() if counts['won_'+pid]]
    allowed = VIEWS | {'won_'+pid for pid in snap['pipelines']}
    if view not in allowed:
        raise HTTPException(400,'Некорректный фильтр FRIDAY')
    visible = [r for r in rows if view in r['flags'] and (not lead or r['lead_id']==lead) and segment in (0,1)]
    stale = bool(reports.control(db, FAILURE)) or camp.now()-datetime.fromisoformat(snap['at']) >= STALE
    result = dict(item=item, at=snap['at'], source_at=snap['at'], stats={k:counts[k] for k in allowed},
                  segments=[], conditions=[], purchase_at=snap['purchase_at'], purchase_known=True, reply_partial=True,
                  purchase_rule=mailing_outcomes.PURCHASE_RULE,
                  paid_buyers=sum(any(s['source']!='crm' for s in r.get('sales',[])) for r in rows),
                  total=len(visible),page=page,size=reports.PAGE,items=visible[(page-1)*reports.PAGE:page*reports.PAGE],
                  stale=stale, pipelines=pipelines)
    if view == 'all' and not lead and not segment and page==1:
        # Browser pins this complete cohort for every drill-down and page.
        result['friday_rows'] = rows
    return result


if __name__ == '__main__':
    collect()
