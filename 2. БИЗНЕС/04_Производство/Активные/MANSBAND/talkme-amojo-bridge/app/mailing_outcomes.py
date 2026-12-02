"""Person-level results of the two November mailings. All external calls are reads."""
from collections import defaultdict
from datetime import datetime, timezone
import re

from sqlalchemy import select

from app import campaign as camp
from app.reservation_reminders import primary_contact


SALES_PIPELINES = (9601214, 11482373, 11482377, 11482385)
PURCHASE_RULE = ('Получатель учитывается один раз, если после отправки его сделку в воронке продаж '
                 'закрыли в «Успех». Учитываются и другие сделки того же получателя.')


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


def people(cohort, contacts, crm_sales, excluded):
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

    for sale in crm_sales:
        if sale['lead'] in excluded:
            continue
        identity = owner(sale)
        if identity is None:
            continue
        first = groups[identity][0]
        if datetime.fromisoformat(sale['at']) <= datetime.fromisoformat(first['sent_at']):
            continue
        match = ('lead' if by_id.get(sale['lead']) == identity else
                 'contact' if identity in by_contact.get(sale.get('contact'), set()) else 'phone')
        first['sales'].append({k: sale[k] for k in ('source','at','lead','pipeline') if k in sale} | {'match': match})
    for group in groups.values():
        first = group[0]
        first['sales'].sort(key=lambda s:s['at'])
        # Group replies on a sent application which actually received a reply.
        replies = [r for r in group if r.get('reply')]
        for r in group:
            r['reply_counted'] = bool(replies and r is replies[0])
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
    by_lead = defaultdict(list)
    for anchor in anchors:
        by_lead[anchor['lead']].append(anchor)
    earliest = int(min(a['at'] for a in anchors))
    day = now.astimezone(camp.MSK).date().isoformat()
    starts = {str(lead): min(a['at'] for a in group) for lead, group in by_lead.items()}
    full = previous.get('day') != day or 'starts' not in previous
    since = earliest if full else max(earliest, previous['through'] - 600)
    if not full:
        for lead, start in starts.items():
            if lead not in previous['starts'] or start < previous['starts'][lead]:
                since = min(since, int(start))
    through = int(now.timestamp())
    events = {k:e for k,e in previous.get('events',{}).items() if not full and e[0] in by_lead and e[1] < since}
    for event in pages(client, 'events', {'filter[created_at][from]':since, 'filter[created_at][to]':through,
                                          'filter[type][]':'incoming_chat_message'}):
        if event['type'] != 'incoming_chat_message':
            raise ValueError('CRM ignored the incoming message filter')
        lead = event['entity_id']
        if event['entity_type'] == 'lead' and lead in by_lead:
            events[event['id']] = [lead, event['created_at']]
    replies = {}
    for lead, at in events.values():
        eligible = [a for a in by_lead[lead] if a['at'] < at]
        if not eligible:
            continue
        last = max(a['at'] for a in eligible)
        owners = {(a['campaign'], a['id']) for a in eligible if a['at'] == last}
        if len(owners) == 1:
            owner = next(iter(owners))
            replies[owner] = min(at, replies.get(owner, at))
    return replies, dict(day=day, through=through, starts=starts, events=events)


def capture_phones(friday, jobs):
    wanted = {r['id'] for r in friday}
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


def enrich(db,client,pages,crm,rows,jobs,excluded,previous,now):
    collection=collection_sent(db,excluded)
    friday=[r for r in rows if 'sent' in r['flags']]
    by_id={r['id']:r for r in crm}
    for r in friday:
        r['contact_id']=by_id[r['id']]['contact']
    capture_phones(friday, jobs)
    cohorts = (('friday', friday), ('collection', collection))
    anchors = [dict(campaign=key, id=r['id'], lead=r['lead_id'], at=datetime.fromisoformat(r['sent_at']).timestamp())
               for key, cohort in cohorts for r in cohort]
    replies, history=chat_events(client,pages,anchors,previous,now)
    crm_sales,contacts=get_sales_and_contacts(client,pages,[friday,collection],excluded,int(now.timestamp()))
    for key,cohort in cohorts:
        for r in cohort:
            seconds=replies.get((key,r['id']))
            if not seconds: continue
            at=datetime.fromtimestamp(seconds,timezone.utc)
            if at <= datetime.fromisoformat(r['sent_at']): continue
            if not r.get('reply') or at<datetime.fromisoformat(r['reply']):
                r['reply']=at.isoformat()
        people(cohort,contacts,crm_sales,excluded)
        for r in cohort: r.pop('person',None)
    return {str(r['id']):r for r in collection},history
