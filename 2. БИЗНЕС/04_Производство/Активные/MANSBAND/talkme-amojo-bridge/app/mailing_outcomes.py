"""Read-only evidence for people-level reporting, independent of the sending queue."""
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import re

from sqlalchemy import select

from app import campaign as camp, message_templates as templates
from app.reservation_reminders import primary_contact

SALES_PIPELINES = (9601214, 11482373, 11482377, 11482385)
SALE_KINDS = {'Продажа онлайн', 'Продажа офлайн', 'Продажа компании'}
PURCHASE_RULE = ('Успех в продажах — сделка получателя закрыта в «Успех» после отправки. '
                 'Оплата — отдельный показатель по подтверждённым документам кассы и МоегоСклада. '
                 'Полный возврат не считается покупкой.')
CHAT_VERSION = 2


def instant(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def seconds(stamp):
    return datetime.fromisoformat(stamp).timestamp()


def phone_hash(value):
    normalized = camp.phone(value or '')
    return camp.key(normalized) if re.fullmatch(r'\d{10,15}', normalized) else ''


def is_test(lead, excluded):
    tags = {t['name'].strip().casefold() for t in (lead.get('_embedded') or {}).get('tags', [])}
    return (lead['id'] in excluded or bool(tags & {'тест','test','тест не отправлять'}) or
            bool(re.search(r'(?<![а-яa-z0-9])(тест|test)(?![а-яa-z0-9])', (lead.get('name') or ''), re.I)))


def collection_sent(db, excluded, now):
    r, p, e = camp.Recipient, camp.Part, templates.OutboundEvidence
    rows = db.execute(select(r.id, r.lead_id, r.contact_id, r.sent_at, r.person,
                             r.snapshot['name'].as_string(), p.message_id, p.at, e.at, p.position, r.snapshot['routes'])
                      .join(p, (p.recipient_id == r.id) & (p.kind == 'text') & (p.state == 'sent'), isouter=True)
                      .join(e, p.message_id == e.id, isouter=True)
                      .where(r.campaign == camp.CAMPAIGN, r.test.is_(False),
                             r.segment.between(1, 6), r.sent_at.is_not(None), r.sent_at <= now))
    recipients = {}
    for i, lead, cid, sent, person, name, mid, attempted, echo, position, routes in rows:
        if lead in excluded:
            continue
        if not mid or not attempted:
            raise RuntimeError('Confirmed collection text has no provider message')
        # WhatsApp echoes can be rounded down to the minute. The attempt time
        # keeps a message received before that attempt out of the report.
        at = max(echo or attempted, attempted)
        if at > now:
            continue
        row = recipients.setdefault(i, dict(id=i, lead_id=lead, contact_id=cid, person=person,
                                            name=name or '', sends=[]))
        route = routes[position] if routes and position < len(routes) else {}
        row['sends'].append(dict(at=at.isoformat(), mid=mid, talk=route.get('deal_talk_id')))
    for row in recipients.values():
        row['sent_at'] = min(row['sends'], key=lambda a: seconds(a['at']))['at']
    return list(recipients.values())


def capture_friday(rows, jobs, proofs):
    job_index = {j['id']: j for j in jobs}
    send_index = defaultdict(dict)
    for proof in proofs:
        job = job_index.get(proof['id'])
        if not proof['level'] or not job:
            continue
        send_index[job['lead_id']][proof['mid']] = dict(at=proof['at'].isoformat(), mid=proof['mid'])
        for route in job.get('plan') or []:
            target = route.get('recipient') or {}
            addresses = {templates.recipient_hash(k, v) for k, v in target.items() if k in ('phone','chatId','username')}
            if (route.get('transport') != proof['transport'] or route.get('channelId') != proof['channel']
                    or not addresses.intersection(proof['recipients'])):
                continue
            number = target.get('phone') or (target.get('chatId') if proof['transport'] == 'whatsapp' else None)
            h = phone_hash(number)
            if h:
                send_index[job['lead_id']][proof['mid']]['person'] = h
    for row in rows:
        row['sends'] = list(send_index[row['lead_id']].values())
        hashes = {a['person'] for a in row['sends'] if a.get('person')}
        if len(hashes) == 1:
            row['person'] = hashes.pop()
        elif hashes:
            # One application can be re-bound. Never assign its messages to one
            # customer when provider evidence names different phone numbers.
            raise RuntimeError('Conflicting recipients for one Friday application')


def entities(client, pages, path, ids, **params):
    result = {}
    wanted = sorted(set(ids) - {0, None})
    for start in range(0, len(wanted), 80):
        group = set(wanted[start:start+80])
        for entity in pages(client, path, {'filter[id][]': sorted(group), **params}):
            if entity['id'] not in group or entity['id'] in result:
                raise RuntimeError('Unexpected CRM ' + path + ' membership')
            result[entity['id']] = entity
    return result


def get_sales(client, pages, begin, until, excluded):
    filters = {'filter[closed_at][from]': begin, 'filter[closed_at][to]': until, 'with': 'contacts'}
    for i, pipeline in enumerate(SALES_PIPELINES):
        filters[f'filter[statuses][{i}][pipeline_id]'] = pipeline
        filters[f'filter[statuses][{i}][status_id]'] = 142
    sales = []
    for lead in pages(client, 'leads', filters):
        if lead['pipeline_id'] not in SALES_PIPELINES or lead['status_id'] != 142:
            raise RuntimeError('Unexpected CRM sales cohort')
        closed = lead.get('closed_at')
        if not closed or not begin <= closed <= until or lead.get('is_deleted') or is_test(lead, excluded):
            continue
        kinds = {str(v.get('value') or '').strip() for f in lead.get('custom_fields_values') or []
                 if f.get('field_id') == 3831526 for v in f.get('values') or []} - {''}
        if kinds and not kinds <= SALE_KINDS:
            continue
        sales.append(dict(source='crm', lead=lead['id'], contact=primary_contact(lead),
                          at=instant(closed), pipeline=lead['pipeline_id']))
    return sales


def contact_details(rows):
    return {i: (str(row.get('name') or ''), {
        phone_hash(v.get('value')) for f in row.get('custom_fields_values') or []
        if f.get('field_code') == 'PHONE' for v in f.get('values') or []} - {''})
        for i, row in rows.items()}


class People:
    def __init__(self, cohorts, contacts):
        self.contacts = contacts
        self.by_lead, self.by_contact, self.by_phone = (defaultdict(set) for _ in range(3))
        self.anchors = defaultdict(list)
        self.groups = defaultdict(list)
        self.addresses = defaultdict(set)
        contact_by_capture = defaultdict(set)
        captures_by_contact = defaultdict(set)
        for key, cohort in cohorts:
            for r in cohort:
                cid, captured = r.get('contact_id'), r.get('person')
                name, phones = contacts.get(cid, ('', set()))
                if cid and (cid not in contacts or (captured and phones and captured not in phones)):
                    cid, name, phones = None, '', set()
                r['name'], r['contact_id'] = name or r.get('name') or '', cid or 0
                if cid and captured and captured in phones:
                    contact_by_capture[captured].add(cid)
                    captures_by_contact[cid].add(captured)
        for key, cohort in cohorts:
            for r in cohort:
                cid, captured = r.get('contact_id'), r.get('person')
                phones = contacts.get(cid, ('', set()))[1]
                # An exact phone from the actual send identifies the addressee
                # even if the original lead is deleted. Do not join two live
                # contacts merely because a phone happens to be shared.
                if cid and len(captures_by_contact[cid]) > 1:
                    identity = ('phone', captured) if captured else ('row', key, r['id'])
                elif cid:
                    identity = ('contact', cid)
                elif captured and len(contact_by_capture[captured]) == 1:
                    identity = ('contact', next(iter(contact_by_capture[captured])))
                else:
                    identity = ('phone', captured) if captured else ('row', key, r['id'])
                self.by_lead[r['lead_id']].add(identity)
                if cid:
                    self.by_contact[cid].add(identity)
                for phone in {captured} if captured else phones:
                    self.by_phone[phone].add(identity)
                    self.addresses[identity].add(phone)
                self.groups[key, identity].append(r)
                for send in r['sends']:
                    self.anchors[identity].append((key, r, send))
                r.update(reply=None, buyer=False, paid_buyer=False, sales=[], paid_sales=[])
        for group in self.groups.values():
            group.sort(key=lambda r: (seconds(r['sent_at']), r['id']))

    def resolve(self, lead=0, cid=0, phone=''):
        exact = self.by_lead.get(lead, set())
        contact = self.by_contact.get(cid, set())
        addresses = {phone} if phone else self.contacts.get(cid, ('', set()))[1]
        numbers = set().union(*(self.by_phone.get(h, set()) for h in addresses))
        # A current contact (or a document phone) can disprove a stale lead match.
        options = [x for x in (exact, contact, numbers) if x]
        if not options:
            return None, None
        candidates = set.intersection(*options)
        if len(candidates) != 1:
            return None, None
        identity = candidates.pop()
        if (exact and cid and not contact and not numbers) or (
                addresses and self.addresses[identity] and not addresses & self.addresses[identity] and not contact):
            return None, None
        return identity, 'lead' if exact else 'contact' if contact else 'phone'

    def reply(self, identity, match, at, proof):
        when = seconds(at)
        options = [(key, r, send) for key, r, send in self.anchors.get(identity, []) if seconds(send['at']) < when]
        if proof.get('talk'):
            in_talk = [item for item in options if str(item[2].get('talk')) == str(proof['talk'])]
            if in_talk:
                options = in_talk
        if not options:
            return
        last = max(seconds(send['at']) for _, _, send in options)
        latest = [(key, r) for key, r, send in options if seconds(send['at']) == last]
        if len({key for key, _ in latest}) != 1:
            return
        # A provider message can satisfy multiple duplicate jobs. Count the
        # person once, preferring the card owning the actual incoming message.
        _, row = min(latest, key=lambda item: (
            item[1]['lead_id'] != proof.get('lead'),
            'history' in item[1].get('flags', ()), item[1]['id']))
        is_earlier = not row['reply'] or when < seconds(row['reply'])
        cross_card = proof.get('lead') and proof['lead'] != row['lead_id']
        if is_earlier or (at == row['reply'] and cross_card):
            row.update(reply=at, reply_proof={**proof, 'match': match})

    def add_sale(self, sale, destination):
        identity, match = self.resolve(sale.get('lead'), sale.get('contact'), sale.get('person'))
        for key in ('friday', 'collection'):
            rows = self.groups.get((key, identity))
            if not rows or seconds(sale['at']) <= seconds(rows[0]['sent_at']):
                continue
            allowed = ('source','at','lead','pipeline','document','number','net')
            rows[0][destination].append({k: sale[k] for k in allowed if k in sale} | {'match': match})

    def finish(self, issues):
        for group in self.groups.values():
            first = group[0]
            sales, paid = first['sales'], first['paid_sales']
            sales.sort(key=lambda s: seconds(s['at']))
            paid.sort(key=lambda s: seconds(s['at']))
            mapped_reply = min((r for r in group if r['reply']), key=lambda r: seconds(r['reply']), default=None)
            linked_issues = { (issue['lead'], issue['number'], issue['reason']): issue
                              for lead in {r['lead_id'] for r in group} | {s['lead'] for s in sales}
                              for issue in issues.get(lead, []) }
            for r in group:
                r['reply_counted'] = r is mapped_reply
                r['buyer'], r['paid_buyer'] = bool(r['sales']), bool(r['paid_sales'])
                if r is first and linked_issues:
                    r['issues'] = list(linked_issues.values())
                    r['needs_review'] = True
                if 'flags' in r:
                    flags = set(r['flags']) - {'buyer', 'reply', 'paid_buyer'}
                    if r['buyer']: flags.add('buyer')
                    if r['paid_buyer']: flags.add('paid_buyer')
                    if r is mapped_reply: flags.add('reply')
                    if r.get('issues'): flags.update(('attention','payment_issue'))
                    r['flags'] = sorted(flags)
                if (r is first or r is mapped_reply) and mapped_reply:
                    r['person_reply'] = mapped_reply['reply']
                    r['reply_proof'] = mapped_reply['reply_proof']
                if r is mapped_reply:
                    r['person_sales'], r['person_paid_sales'] = sales, paid
                for field in ('person','sends'):
                    r.pop(field, None)


def incoming_events(client, pages, earliest, previous, now):
    day = now.astimezone(camp.MSK).date().isoformat()
    through = int(now.timestamp())
    incremental = (previous.get('version') == CHAT_VERSION and previous.get('day') == day
                   and previous['earliest'] <= earliest <= previous['through'] <= through)
    since = max(earliest, previous['through'] - 600) if incremental else earliest
    events = {k:e for k,e in previous.get('events',{}).items() if incremental and earliest <= e[2] < since}
    for event in pages(client, 'events', {'filter[created_at][from]':since, 'filter[created_at][to]':through,
                                          'filter[type][]':'incoming_chat_message'}):
        if event['type'] != 'incoming_chat_message' or not since <= event['created_at'] <= through:
            raise RuntimeError('CRM ignored the incoming message filter')
        kind = event['entity_type']
        if kind not in ('lead','contact'):
            continue
        msg = (event.get('value_after') or [{}])[0].get('message') or {}
        if not msg.get('id'):
            continue
        events[event['id']] = [kind, event['entity_id'], event['created_at'], msg.get('talk_id'),
                               event.get('linked_talk_contact_id'), msg['id']]
    return dict(version=CHAT_VERSION, day=day, earliest=earliest, through=through, events=events,
                talks=dict(previous.get('talks', {})) if incremental else {})


def sync_talks(client, pages, history):
    talks = history['talks']
    wanted = sorted({str(e[3]) for e in history['events'].values() if e[3] and not e[4]} - talks.keys(),
                    key=int)
    for start in range(0, len(wanted), 60):
        group = set(wanted[start:start+60])
        found = {}
        for talk in pages(client, 'talks', {'filter[talk_id][]': sorted(map(int, group))}):
            tid = str(talk['talk_id'])
            if tid not in group or tid in found:
                raise RuntimeError('Unexpected CRM talk membership')
            found[tid] = talk.get('contact_id') or 0
        talks.update(found)
        # Missing talks stay eligible for lookup at the next refresh.
    return talks


def crm_replies(people, history, leads, excluded):
    talks = history['talks']
    for event_id, (kind, entity, at, talk_id, linked, mid) in history['events'].items():
        lead = leads.get(entity, {'id': entity}) if kind == 'lead' else None
        if lead and is_test(lead, excluded):
            continue
        cid = linked or talks.get(str(talk_id)) or (primary_contact(lead) if lead else entity)
        lead_id = entity if lead else 0
        identity, match = people.resolve(lead_id, cid)
        if identity:
            people.reply(identity, match, instant(at),
                         dict(source='crm', lead=lead_id, talk=talk_id, event=event_id, message=mid))


def payment_evidence(docs, order_proofs, leads, excluded):
    # For shipments a later posting alone does not date the purchase: require
    # the independently matched order as well. A receipt uses its own timestamp.
    orders = defaultdict(list)
    for record in order_proofs:
        orders[record['lead']].append(record['after'])
    seen = set()
    for doc in docs:
        lid, source = doc.get('lead'), doc['source']
        lead = leads.get(lid, {'id': lid})
        identity = (source, doc['document'])
        if doc['net'] <= 0 or identity in seen or source not in ('kassa','demand','retaildemand') or is_test(lead, excluded):
            continue
        if source == 'demand' and not orders[lid]:
            continue
        dates = [doc['at']] + (orders[lid] if source == 'demand' else [])
        at = min(dates, key=seconds)
        seen.add(identity)
        yield dict(doc, at=at, contact=primary_contact(lead))


def enrich(db, client, pages, crm, rows, jobs, proofs, excluded, previous, now, feed):
    collection = collection_sent(db, excluded, now)
    friday = [r for r in rows if 'sent' in r['flags']]
    if not (friday or collection):
        return {}, {}, {}
    capture_friday(friday, jobs, proofs)
    earliest = int(min(seconds(r['sent_at']) for r in friday + collection))
    history = incoming_events(client, pages, earliest, previous, now)
    talks = sync_talks(client, pages, history)
    wins = get_sales(client, pages, earliest, int(now.timestamp()), excluded)
    docs = feed.get('report_sales')
    paid_known = bool(isinstance(docs, list) and feed.get('at')
                      and abs(now - datetime.fromisoformat(feed['at'])) < timedelta(minutes=30))
    docs = docs if paid_known else []
    # Enumerate every lead owning an inbound event, not just original campaign
    # cards. This detects duplicates including a second contact with the same phone.
    event_leads = {e[1] for e in history['events'].values() if e[0] == 'lead'}
    leads = entities(client, pages, 'leads', event_leads | {r['lead_id'] for r in friday + collection}
                     | {d.get('lead') for d in docs}, **{'with':'contacts'})
    by_id = {r['id']: r for r in crm}
    for r in friday:
        r['contact_id'] = primary_contact(leads.get(r['lead_id'], {})) or by_id.get(r['id'], {}).get('contact')
    for cohort in (friday, collection):
        for r in cohort[:]:
            if is_test(leads.get(r['lead_id'], {'id':r['lead_id']}), excluded):
                cohort.remove(r)
                if 'flags' in r:
                    r.update(flags=['tests'], test=True, reply=None, buyer=False)
    contacts = contact_details(entities(client, pages, 'contacts',
        {r['contact_id'] for r in friday + collection} | {s['contact'] for s in wins} |
        {e[1] if e[0] == 'contact' else e[4] for e in history['events'].values()} | set(talks.values()) |
        {c['id'] for lead in leads.values() for c in (lead.get('_embedded') or {}).get('contacts', [])}))
    cohorts = (('friday', friday), ('collection', collection))
    local_replies = [(r, r.get('reply')) for r in friday if r.get('reply')]
    people = People(cohorts, contacts)
    crm_replies(people, history, leads, excluded)
    for r, stamp in local_replies:
        identity, _ = people.resolve(r['lead_id'], r['contact_id'], r.get('person'))
        people.reply(identity, 'lead', stamp, dict(source='wazzup', lead=r['lead_id']))
    if collection:
        by_recipient = {r['id']: r for r in collection}
        for i, mid, at in db.execute(select(camp.ResponseEvent.recipient_id, camp.ResponseEvent.id, camp.ResponseEvent.at)
                                    .where(camp.ResponseEvent.recipient_id.in_([r['id'] for r in collection]),
                                           camp.ResponseEvent.at <= now)):
            row = by_recipient[i]
            identity, _ = people.resolve(row['lead_id'], row['contact_id'], row.get('person'))
            people.reply(identity, 'contact', at.isoformat(), dict(source='wazzup', message=mid))
    for sale in wins:
        people.add_sale(sale, 'sales')
    for doc in payment_evidence(docs, feed.get('promo_documents', []), leads, excluded):
        people.add_sale(doc, 'paid_sales')
    issues = defaultdict(list)
    for issue in feed.get('promo_issues', []):
        issues[issue['lead']].append(issue)
    coverage = dict(payment_at=feed['at'] if paid_known else None,
                    sent_people={key: sum(k == key for k, _ in people.groups) for key, _ in cohorts})
    people.finish(issues)
    return {str(r['id']): r for r in collection}, history, coverage
