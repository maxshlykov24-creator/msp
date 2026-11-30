"""VK campaign membership and response history from amoCRM, with a durable read checkpoint."""
from collections import defaultdict
from datetime import datetime, timezone
import re
import time

from zoneinfo import ZoneInfo

KEY = 'external/vk-2026-11-09'
STORE = 'mailing-analytics/vk-2026-11-09-v1'
PIPELINE, SENT_STAGE, SALES = 10730010, 84523538, 9601214
START = int(datetime(2026, 11, 9, tzinfo=ZoneInfo("Europe/Moscow")).timestamp())
END = int(datetime(2026, 11, 11, tzinfo=ZoneInfo("Europe/Moscow")).timestamp())
ORIGIN = 'com.wazzup24'
LOCK = 674001977


def instant(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc) if seconds else None


def pages(client, path, **filters):
    resource = path.split('/')[-1]
    for page in range(1, 4001):
        time.sleep(.25)
        response = client.get('/api/v4/' + path, limit=250, page=page, **filters)
        yield from response.get('_embedded', {}).get(resource, [])
        if not response.get('_links', {}).get('next'):
            return
    raise RuntimeError('amoCRM pagination incomplete')


def transition(e):
    def stage(values):
        return (values or [{}])[0].get('lead_status', {})
    return (e['created_at'], stage(e.get('value_before')), stage(e.get('value_after')))


def at_sent_stage(lead, history, at):
    status = (lead['pipeline_id'], lead['status_id'])
    for ts, before, _ in history:
        if ts <= at:
            break
        status = (before.get('pipeline_id'), before.get('id'))
    return status == (PIPELINE, SENT_STAGE)


def vk_lead(lead):
    if re.search(r'(?:^|[\s·_—-])(?:тест|test)(?:$|[\s·_—-])', lead.get('name', ''), re.I):
        return False
    if any(t['name'].lower() in ('тест', 'test') for t in lead.get('_embedded', {}).get('tags', [])):
        return False
    return any(str(v.get('value', '')).strip().lower() in ('вк', 'vk', 'вконтакте')
               for f in lead.get('custom_fields_values') or [] if f['field_id'] in (3134043, 3781223)
               for v in f.get('values') or [])


def build_snapshot(client, previous, until):
    # Initial membership includes departures from the stage, even if the deal has since closed.
    since = max(START, previous.get('through', START) - 3600)
    period = {'filter[created_at][from]': since, 'filter[created_at][to]': until}
    rows = {v['id']: dict(v) for v in previous.get('rows', [])}
    transitions = defaultdict(list)
    for e in pages(client, 'events', **period, **{'filter[type][]': 'lead_status_changed'}):
        if e.get('entity_type') == 'lead':
            transitions[e['entity_id']].append(transition(e))
    chats = defaultdict(list)
    for e in pages(client, 'events', **period, **{'filter[type][]': ['incoming_chat_message', 'outgoing_chat_message']}):
        msg = (e.get('value_after') or [{}])[0].get('message', {})
        if e.get('entity_type') == 'lead' and msg.get('origin') == ORIGIN:
            chats[e['entity_id']].append((e['created_at'], e['type'], msg.get('talk_id'), msg.get('id')))
    if not previous or since < END:
        filters = {'filter[statuses][0][pipeline_id]': PIPELINE, 'filter[statuses][0][status_id]': SENT_STAGE}
        leads = {l['id']: l for l in pages(client, 'leads', **filters)}
        departed = [i for i, events in transitions.items() if i not in leads and
                    any(s.get('id') == SENT_STAGE and s.get('pipeline_id') == PIPELINE for _, s, _ in events)]
        for i in range(0, len(departed), 50):
            leads.update((l['id'], l) for l in pages(client, 'leads', **{'filter[id][]': departed[i:i+50]}))
        for i, lead in leads.items():
            if not vk_lead(lead) or lead.get('created_at', END) >= END:
                continue
            history = sorted(transitions[i], key=lambda t: t[0], reverse=True)
            launch = sorted((m for m in chats[i] if START <= m[0] < END), key=lambda m: (m[0], m[1]))
            when = launch[0][0] if launch else max(START, lead['created_at'])
            if not at_sent_stage(lead, history, when):
                continue
            if launch and launch[0][1] != 'outgoing_chat_message':
                continue
            if launch or START <= lead['created_at'] < END:
                sent = launch[0] if launch else (None, None, None, None)
                rows[i] = {'id': i, 'sent': sent[0], 'talk': sent[2], 'out_id': sent[3]}
    for i, row in rows.items():
        sent = row['sent']
        if not sent:
            continue
        for ts, before, after in transitions[i]:
            if ts >= sent and before.get('pipeline_id') != SALES and after.get('pipeline_id') == SALES:
                row['moved'] = min(row.get('moved') or ts, ts)
        for ts, kind, talk, mid in chats[i]:
            if not talk or talk != row.get('talk') or mid == row.get('out_id') or ts <= sent:
                continue
            key = 'next_out' if kind == 'outgoing_chat_message' else 'first_in'
            row[key] = min(row.get(key) or ts, ts)
    return {'through': until, 'rows': sorted(rows.values(), key=lambda v: v['id'])}


def item(snapshot):
    times = [r['sent'] for r in snapshot.get('rows', []) if r.get('sent')]
    return dict(key=KEY, name='ВКонтакте · 9 ноября', created=instant(min(times)) if times else None,
                finished=instant(max(times)) if times else None, status='Завершена')


def report_rows(snapshot):
    for r in snapshot['rows']:
        reply = r.get('first_in')
        if r.get('next_out') and reply and reply >= r['next_out']:
            reply = None
        yield dict(id=r['id'], lead_id=r['id'], segment=1, state='sales' if r.get('moved') else 'sent' if r['sent'] else 'attention',
                   reason='', sent_at=instant(r['sent']), reply=instant(reply), category='unclassified' if reply else None,
                   moved=bool(r.get('moved')), confirmations=int(bool(r['sent'])), buyer=False)
