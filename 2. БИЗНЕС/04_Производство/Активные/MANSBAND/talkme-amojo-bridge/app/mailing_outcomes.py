"""Person-level results of the two November mailings. All external calls are reads."""
from collections import defaultdict
from datetime import datetime, timezone
import re

from sqlalchemy import select, text

from app import campaign as camp
from app.reservation_reminders import primary_contact
from app.stage_notifications import ORIGINS

SALES_PIPELINES = (9601214, 11482373, 11482377, 11482385)
PURCHASE_RULE = ('Получатель учитывается один раз. Ищем продажу после фактической отправки в том числе в другой сделке '
                 'того же покупателя. В списке указано основание: оплата в кассе, документ МоегоСклада или успешная '
                 'сделка в воронке продаж amoCRM. Полный возврат по известным документам исключается.')


def phone_hash(value):
    normalized = camp.phone(value or '')
    return camp.key(normalized) if re.fullmatch(r'\d{10,15}', normalized) else ''


def is_test(lead, excluded):
    tags = {t['name'].strip().casefold() for t in lead.get('_embedded', {}).get('tags', [])}
    return (lead['id'] in excluded or bool(tags & {'тест','test','тест не отправлять'}) or
            bool(re.search(r'(?<![а-яa-z0-9])(тест|test)(?![а-яa-z0-9])', lead.get('name',''), re.I)))


def collection_sent(db, excluded):
    items = db.execute(select(camp.Recipient.id, camp.Recipient.lead_id, camp.Recipient.contact_id,
                              camp.Recipient.sent_at, camp.Recipient.person, camp.Recipient.snapshot['name'].as_string(),
                              camp.Recipient.replied_at, camp.Recipient.classification)
                       .where(camp.Recipient.campaign == camp.CAMPAIGN, camp.Recipient.test.is_(False),
                              camp.Recipient.segment.between(1,6), camp.Recipient.sent_at.is_not(None)))
    return [dict(id=i, lead_id=lead, contact_id=contact, sent_at=stamp.isoformat(), person=person,
                 name=name or '',reply=reply.isoformat() if reply and reply>=stamp else None,
                 category=category if reply and reply>=stamp else None)
            for i,lead,contact,stamp,person,name,reply,category in items if lead not in excluded]


def get_sales_and_contacts(client, pages, cohorts, excluded, until):
    recipients = [r for group in cohorts for r in group]
    if not recipients:
        return [], {}
    begin = int(min(datetime.fromisoformat(r['sent_at']).timestamp() for r in recipients))
    filters = {'filter[closed_at][from]':begin, 'filter[closed_at][to]':until, 'with':'contacts'}
    for i, pipeline in enumerate(SALES_PIPELINES):
        filters[f'filter[statuses][{i}][pipeline_id]'] = pipeline
        filters[f'filter[statuses][{i}][status_id]'] = 142
    sales = []
    for lead in pages(client, 'leads', filters):
        if lead['pipeline_id'] not in SALES_PIPELINES or lead['status_id'] != 142:
            raise RuntimeError('Unexpected CRM sales cohort')
        closed = lead.get('closed_at')
        if not closed or not begin <= closed <= until or lead.get('is_deleted') or is_test(lead,excluded):
            continue
        kinds={str(v.get('value') or '').strip() for f in lead.get('custom_fields_values') or []
               if f.get('field_id')==3831526 for v in f.get('values') or []} - {''}
        if kinds and not kinds <= {'Продажа онлайн','Продажа офлайн','Продажа компании'}:
            continue
        sales.append(dict(source='crm', lead=lead['id'], contact=primary_contact(lead),
                          at=datetime.fromtimestamp(closed,timezone.utc).isoformat(), pipeline=lead['pipeline_id']))
    ids = sorted(({r['contact_id'] for r in recipients} | {s['contact'] for s in sales}) - {None,0})
    contacts = {}
    for start in range(0,len(ids),80):
        group = ids[start:start+80]
        for contact in pages(client, 'contacts', {'filter[id][]':group}):
            if contact['id'] not in group:
                raise RuntimeError('Unexpected CRM contact')
            phones = {phone_hash(v.get('value')) for f in contact.get('custom_fields_values') or []
                      if f.get('field_code')=='PHONE' for v in f.get('values') or []} - {''}
            contacts[contact['id']] = (str(contact.get('name') or ''), phones)
    return sales, contacts


def people(cohort, contacts, crm_sales, documents, excluded):
    # Keep one representative per recipient for people counters. Applications and
    # delivery remain individually visible in the original Friday cohort.
    by_id, by_contact, by_phone = {}, defaultdict(set), defaultdict(set)
    expected_phones=defaultdict(set)
    groups = defaultdict(list)
    for r in cohort:
        cid = r['contact_id']
        name, phones = contacts.get(cid, ('',set()))
        captured = r.get('person') or ''
        if captured and phones and captured not in phones:
            cid, name, phones = 0, '', set()
        identity = ('c',cid) if cid else ('p',captured) if captured else ('r',r['id'])
        by_id[r['lead_id']] = identity
        if cid:
            by_contact[cid].add(identity)
        for h in ({captured} if captured else phones):
            by_phone[h].add(identity)
            expected_phones[identity].add(h)
        r.update(name=name or r.get('name') or '', contact_id=cid or 0, sales=[])
        groups[identity].append(r)
    for group in groups.values():
        group.sort(key=lambda r:(datetime.fromisoformat(r['sent_at']),r['id']))
    sale_contacts=defaultdict(set)
    for sale in crm_sales:
        for h in contacts.get(sale.get('contact'),('',set()))[1]:
            sale_contacts[h].add(sale['contact'])

    def owner(s):
        exact = by_id.get(s.get('lead')) if s.get('lead') else None
        contact = by_contact.get(s.get('contact'),set())
        phones = {s['person']} if s.get('person') else contacts.get(s.get('contact'),('',set()))[1]
        matches = set().union(*(by_phone.get(h,set()) for h in phones))
        if exact:
            if phones and expected_phones[exact] and not phones & expected_phones[exact]:
                return None
            return exact if (not contact or exact in contact) and (not matches or exact in matches) else None
        if contact:
            return next(iter(contact)) if len(contact)==1 and (not matches or contact<=matches) else None
        if len(matches)==1 and not any(len(sale_contacts[h])>1 for h in phones):
            return next(iter(matches))
        return None

    # Prefer receipt dates over a later CRM close. A fully returned sale cannot
    # come back through the successful CRM stage, or a duplicate source.
    by_sale = defaultdict(list)
    for s in documents:
        if s.get('lead') in excluded:
            continue
        k = ('lead',s['lead']) if s.get('lead') else ('number',s['number']) if s.get('number') else (s['source'],s['document'])
        by_sale[k].append(s)
    for sale in crm_sales:
        if sale['lead'] not in excluded:
            by_sale[('lead',sale['lead'])].append(sale)
    for records in by_sale.values():
        financial = [s for s in records if s['source']!='crm']
        # A kassa row records the entire check. Each MS document records its
        # own shipment, so one fully returned shipment does not void the others.
        cash = [s for s in financial if s['source']=='kassa']
        stock = [s for s in financial if s['source']!='kassa']
        if any(group and not any(s['net']>0 for s in group) for group in (cash,stock)):
            continue
        sources = [s for s in financial if s['net']>0] if financial else records
        links = {k for s in records if (k:=owner(s)) is not None}
        if len(links)!=1:
            continue
        group = groups[next(iter(links))]
        for s in sources:
            moment = datetime.fromisoformat(s['at'])
            if moment.tzinfo is None:
                raise ValueError('Sale timestamp without time zone')
            if moment <= datetime.fromisoformat(group[0]['sent_at']):
                continue
            identity=next(iter(links))
            linked=[v for v in records if owner(v)==identity]
            match=('lead' if any(by_id.get(v.get('lead'))==identity for v in linked) else
                   'contact' if any(identity in by_contact.get(v.get('contact'),set()) for v in linked) else 'phone')
            visible = {k:v for k,v in s.items() if k in ('source','at','lead','number','net','document','pipeline')}
            visible['match']=match
            group[0]['sales'].append(visible)
    for group in groups.values():
        first = group[0]
        first['sales'].sort(key=lambda s:s['at'])
        # Group replies on a sent application which actually received a reply.
        replies = [r for r in group if r.get('reply')]
        for r in group:
            r['buyer'] = bool(r['sales'])
            if 'flags' in r:
                flags = set(r['flags']) - {'buyer','reply'}
                if r['buyer']: flags.add('buyer')
                if replies and r is replies[0]: flags.add('reply')
                r['flags'] = sorted(flags)
        if replies and first['sales']:
            first['person_reply'] = min(r['reply'] for r in replies)
            for r in replies:
                r['person_sales'] = first['sales']


def chat_events(client, pages, anchors, previous, now):
    if not anchors:
        return {}, {}
    scope = {a['lead'] for a in anchors}
    earliest = int(min(a['at'] for a in anchors))-70
    day = now.astimezone(camp.MSK).date().isoformat()
    full = previous.get('day')!=day
    since = earliest if full else max(earliest, previous['through']-600)
    if not full:
        new = [a['at'] for a in anchors if a['lead'] not in previous['leads']]
        if new: since=min(since,int(min(new))-70)
    through=int(now.timestamp())
    events = {k:e for k,e in previous.get('events',{}).items() if not full and e[0] in scope and e[1]<since}
    for e in pages(client,'events',{'filter[created_at][from]':since,'filter[created_at][to]':through,
                    'filter[type][]':['incoming_chat_message','outgoing_chat_message']}):
        m = (e.get('value_after') or [{}])[0].get('message') or {}
        transport = ORIGINS.get(m.get('origin'))
        if e['entity_type']=='lead' and e['entity_id'] in scope and m.get('talk_id') and transport:
            events[e['id']]=[e['entity_id'],e['created_at'],e['type']=='outgoing_chat_message',m['talk_id'],transport]
    by_lead = defaultdict(list)
    for key,(lead,at,out,talk,tr) in events.items():
        by_lead[lead,tr].append((at,out,talk,key))
    owners=defaultdict(set)
    for a in anchors:
        window=62 if a['transport']=='whatsapp' else 5
        matched=[key for at,out,talk,key in by_lead[a['lead'],a['transport']] if out and abs(at-a['at'])<=window]
        if len(matched)==1:owners[matched[0]].add((a['campaign'],a['id']))
    replies={}
    talks=defaultdict(list)
    for group in by_lead.values():
        for event in group:talks[event[2]].append(event)
    for group in talks.values():
        preceding=None
        by_time=defaultdict(list)
        for at,out,talk,key in group:by_time[at].append((out,key))
        for at,batch in sorted(by_time.items()):
            outgoing=[key for out,key in batch if out]
            if outgoing:
                preceding=owners.get(outgoing[0],set()) if len(outgoing)==1 else set()
            elif preceding and len(preceding)==1:
                k=next(iter(preceding))
                replies[k]=min(at,replies.get(k,at))
    return replies, dict(day=day,through=through,leads=sorted(scope),events=events)


def anchors_and_phones(db, friday, proofs, jobs, collection):
    job_by_id={j['id']:j['lead_id'] for j in jobs}
    wanted={r['id'] for r in friday}
    anchors=[dict(campaign='friday', id=job_by_id[p['id']], lead=job_by_id[p['id']], at=p['at'].timestamp(),transport=p['transport'])
             for p in proofs if p['level'] and job_by_id.get(p['id']) in wanted]
    captured=defaultdict(set)
    for j in jobs:
        if j['lead_id'] not in wanted or not j['sent_at']:
            continue
        for route in j.get('plan') or []:
            target=route.get('recipient') or {}
            number=target.get('phone') or (target.get('chatId') if route.get('transport')=='whatsapp' else None)
            h=phone_hash(number)
            if h: captured[j['lead_id']].add(h)
    for row in friday:
        hashes=captured[row['id']]
        if len(hashes)==1: row['person']=next(iter(hashes))
    by_id={r['id']:r for r in collection}
    for rid,at,transport in db.execute(text("""
        select p.recipient_id,coalesce(e.at,p.at),r.snapshot->'routes'->p.position->>'transport'
        from campaign_part p join campaign_recipient r on r.id=p.recipient_id
        left join message_template_outbound_evidence e on e.id=p.message_id
        where p.state='sent' and p.kind in ('text','photo') and not r.test and r.campaign=:campaign and r.sent_at is not null
    """),{'campaign':camp.CAMPAIGN}):
        if rid in by_id:
            anchors.append(dict(campaign='collection',id=rid,lead=by_id[rid]['lead_id'],at=at.timestamp(),transport=transport))
    return anchors


def enrich(db,client,pages,crm,rows,jobs,proofs,excluded,feed,previous,now):
    collection=collection_sent(db,excluded)
    friday=[r for r in rows if 'sent' in r['flags']]
    by_id={r['id']:r for r in crm}
    for r in friday:
        r['contact_id']=by_id[r['id']]['contact']
    anchors=anchors_and_phones(db,friday,proofs,jobs,collection)
    replies, history=chat_events(client,pages,anchors,previous,now)
    crm_sales,contacts=get_sales_and_contacts(client,pages,[friday,collection],excluded,int(now.timestamp()))
    for key,cohort in (('friday',friday),('collection',collection)):
        for r in cohort:
            seconds=replies.get((key,r['id']))
            if not seconds: continue
            at=datetime.fromtimestamp(seconds,timezone.utc)
            if at <= datetime.fromisoformat(r['sent_at']): continue
            if not r.get('reply') or at<datetime.fromisoformat(r['reply']):
                r['reply']=at.isoformat()
            if not r.get('category'):
                r['category']='unclassified'
                if key=='friday':
                    r['flags']=sorted(set(r['flags'])|{'attention','review'})
                    r['needs_review']=True
        people(cohort,contacts,crm_sales,feed['report_sales'],excluded)
        for r in cohort: r.pop('person',None)
    return {str(r['id']):r for r in collection},history
