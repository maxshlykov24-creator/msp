"""2MY sales pipeline: synchronize a manually entered shipment with the tenant's CDEK account."""
import argparse
import collections
import contextlib
import datetime as dt
import fcntl
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from cdek_sync import SyncError, carrier_result

ACCOUNT, SALES, WON, LOST = 32717618, 11318374, 142, 143
TRACK, INVOICE, BARCODE, STATUS, POINT, DATE = 928963, 929211, 929213, 929215, 929217, 929219
OUTPUT = (INVOICE, BARCODE, STATUS, POINT, DATE)
FIELD_TYPES = {TRACK: ('Трек-номер', 'text'),
               INVOICE: ('Ссылка на накладную СДЭК', 'url'), BARCODE: ('Ссылка на штрихкод СДЭК', 'url'),
               STATUS: ('Статус накладной СДЭК', 'text'), POINT: ('Выбранный ПВЗ СДЭК', 'streetaddress'),
               DATE: ('Дата доставки', 'date')}
BASE = 'https://d-2my.ru'
PREFIX = '/integrations/cdek/amo'
DOCUMENT_HOST = '201.51.29.229.sslip.io'
DOCUMENT_BASE = f'https://{DOCUMENT_HOST}/cdek'
DOCUMENT_FIELDS = {'invoice': INVOICE, 'barcode': BARCODE}
DOCUMENT_TOKEN = r'[A-Za-z0-9_-]{32}'
HANDOVER_NAME = 'СДЭК. После вручения 2MY'
HANDOVER_TEMPLATE = 15534
# Source IDs from conversations in this tenant, including native Instagram Direct.
HANDOVER_CHANNELS = {23495411: 'com.wazzup24.wz', 23495409: 'com.wazzup24-1',
                     23496967: 'instagram_business'}
MSK = dt.timezone(dt.timedelta(hours=3))
ROOT = Path(os.environ.get('CDEK_AMO_STATE', '/var/lib/2my-cdek/amo'))
UID = r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
POLL_SECONDS = 15 * 60
SHIPPED = 88727602
SHIPPING_METHOD = 928941
CRM_GATE = threading.Lock()
next_crm_request = 0.0


@contextlib.contextmanager
def database():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with contextlib.closing(sqlite3.connect(ROOT / 'state.sqlite3', timeout=15)) as db:
        with db:
            db.execute('create table if not exists kv (k text primary key, v text not null)')
            db.execute('create table if not exists events (lead integer primary key, revision integer not null)')
            yield db


def get(key, default=None):
    with database() as db:
        row = db.execute('select v from kv where k=?', (str(key),)).fetchone()
    return json.loads(row[0]) if row else default


def put(key, value):
    with database() as db:
        db.execute('insert or replace into kv values (?,?)', (str(key), json.dumps(value, ensure_ascii=False)))


def tracked():
    with database() as db:
        return {int(k): json.loads(v) for k, v in db.execute("select k,v from kv where k glob '[0-9]*'")}


def amo_client():
    # Dashboard and CRM have separate deployment directories. Use the existing CRM client.
    import importlib.util
    path = Path(__file__).with_name('lib.py')
    if not path.is_file():
        path = Path('/opt/2my/_код/lib.py')
    spec = importlib.util.spec_from_file_location('two_my_cdek_crm_client', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return PacedCRM(module.Amo())


class PacedCRM:
    def __init__(self, client):
        self.client = client

    def req(self, method, path, body=None):
        global next_crm_request
        with CRM_GATE:
            time.sleep(max(0, next_crm_request - time.monotonic()))
            next_crm_request = time.monotonic() + 0.55
        try:
            code, data = self.client.req(method, path, body)
        except (OSError, ValueError):
            raise SyncError('amo_unavailable') from None
        if code == 429:
            with CRM_GATE:
                next_crm_request = max(next_crm_request, time.monotonic() + 30)
            raise SyncError('amo_http_429')
        return code, data


def crm(api, method, path, body=None):
    code, data = api.req(method, '/api/v4/' + path, body)
    if code not in (200, 201, 202, 204):
        raise SyncError('amo_http_' + str(code))
    return data


def catalog(api):
    if crm(api, 'GET', 'account').get('id') != ACCOUNT:
        raise SyncError('unexpected_account')
    fields = crm(api, 'GET', 'leads/custom_fields?limit=250')['_embedded']['custom_fields']
    live = {f['id']: (f['name'], f['type']) for f in fields}
    if any(live.get(i) != expect for i, expect in FIELD_TYPES.items()):
        raise SyncError('fields_changed')
    pipeline = crm(api, 'GET', 'leads/pipelines/' + str(SALES))
    stages = [row['id'] for row in pipeline['_embedded']['statuses']]
    if pipeline.get('id') != SALES or WON not in stages:
        raise SyncError('unexpected_pipeline')
    return [s for s in stages if s not in (WON, LOST)]


def fields(lead):
    out = {}
    for row in lead.get('custom_fields_values') or []:
        fid = row['field_id']
        if fid not in (TRACK, *OUTPUT):
            continue
        vals = [str(x['value']).strip() for x in row.get('values') or [] if x.get('value') is not None]
        if len(vals) > 1:
            raise SyncError('ambiguous_crm_field')
        out[fid] = vals[0] if vals else ''
    return out


def active(lead):
    return (lead.get('pipeline_id') == SALES and lead.get('status_id') not in (WON, LOST)
            and not lead.get('is_deleted') and not any('тест' in t.get('name', '').lower()
            for t in (lead.get('_embedded') or {}).get('tags') or []))


def source(lead):
    row = next((f for f in lead.get('custom_fields_values') or [] if f['field_id'] == TRACK), {})
    vals = row.get('values') or []
    return str(vals[0].get('value') or '').strip() if len(vals) == 1 else ('#ambiguous' if vals else '')


def missing_shipment_track(lead):
    if lead.get('status_id') != SHIPPED or source(lead):
        return False
    methods = [str(v.get('value') or '').strip().casefold()
               for f in lead.get('custom_fields_values') or [] if f.get('field_id') == SHIPPING_METHOD
               for v in f.get('values') or []]
    return any('сдэк' in val or 'cdek' in val for val in methods)


def open_shipments(api, stages, missing=None):
    query = [(f'filter[statuses][{i}][{k}]', v) for i, s in enumerate(stages)
             for k, v in [('pipeline_id', SALES), ('status_id', s)]]
    q = urllib.parse.urlencode(query)
    rows = {}
    for page in range(1, 1001):
        data = crm(api, 'GET', f'leads?{q}&limit=250&page={page}')
        group = data.get('_embedded', {}).get('leads', [])
        for lead in group:
            if lead.get('pipeline_id') != SALES or lead.get('status_id') not in stages:
                raise SyncError('crm_filter_mismatch')
            number = source(lead)
            if active(lead):
                if number:
                    rows[lead['id']] = number
                elif missing is not None and missing_shipment_track(lead):
                    missing.append(lead['id'])
        if not (data.get('_links') or {}).get('next') and len(group) < 250:
            return rows
    raise SyncError('incomplete_sales_scan')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Carrier:
    def __init__(self):
        self.http = urllib.request.build_opener(NoRedirect())
        self.token, self.expires = '', 0
        self.points = {}

    def fetch(self, path, body=None, pdf=False, oauth=False):
        if not oauth and self.expires <= time.time():
            result = self.fetch('/oauth/token', {'grant_type': 'client_credentials',
                                'client_id': os.environ['CDEK_CLIENT_ID'],
                                'client_secret': os.environ['CDEK_CLIENT_SECRET']}, oauth=True)
            self.token = result['access_token']
            self.expires = time.time() + max(1, int(result['expires_in']) - 60)
        headers = {'Accept-Language': 'rus'}
        data = None
        if oauth:
            data = urllib.parse.urlencode(body).encode()
        else:
            headers['Authorization'] = 'Bearer ' + self.token
            if body is not None:
                data = json.dumps(body).encode()
                headers['Content-Type'] = 'application/json'
        req = urllib.request.Request('https://api.cdek.ru/v2' + path, data=data, headers=headers)
        try:
            with self.http.open(req, timeout=16) as res:
                raw = res.read(16 * 1024 * 1024 + 1)
            if len(raw) > 16 * 1024 * 1024:
                raise SyncError('carrier_response_too_large')
            return raw if pdf else json.loads(raw)
        except urllib.error.HTTPError as error:
            if error.code == 401:
                self.expires = 0
            raise SyncError('cdek_http_' + str(error.code)) from None
        except (OSError, ValueError):
            raise SyncError('cdek_unavailable') from None

    def order(self, number):
        data = self.fetch('/orders?' + urllib.parse.urlencode({'cdek_number': number}))
        entity = data.get('entity') or {}
        if str(entity.get('cdek_number')) != number or not re.fullmatch(UID, str(entity.get('uuid', ''))):
            raise SyncError('shipment_not_matched')
        if any(entity.get(k) for k in ('is_return', 'is_reverse', 'is_client_return')):
            raise SyncError('reverse_shipment')
        return entity

    def pickup(self, code):
        if not code:
            return ''
        if code not in self.points or self.points[code][0] < time.time():
            offices = self.fetch('/deliverypoints?' + urllib.parse.urlencode({'code': code}))
            location = next((o.get('location') or {} for o in offices if o.get('code') == code), {})
            address = location.get('address_full') or ', '.join(filter(None, (location.get('city'), location.get('address'))))
            self.points[code] = (time.time() + 3600, f'{code}, {address}' if address else code)
        return self.points[code][1]


def delivery(entity, report=None):
    if report is None:
        report = carrier_result({'entity': entity})
    if report['status_error']:
        raise SyncError(report['status_error'])
    event = report['status']
    code = event['code']
    items = [i for box in entity.get('packages') or [] for i in box.get('items') or []]
    counts = [i.get('delivery_amount') for i in items]
    valid = all(v is None or (type(v) is int and v >= 0 and
                (i.get('amount') is None or v <= i['amount'])) for i, v in zip(items, counts))
    # A final handover is evidence itself when the carrier omits item counts.
    handed = (code in ('DELIVERED', 'POSTOMAT_RECEIVED') and valid and
              (any(type(v) is int and v > 0 for v in counts) or
               (all(v is None for v in counts) and str(event.get('reason_code') or '') in ('', '20'))))
    raw = ((entity.get('delivery_detail') or {}).get('date') or entity.get('delivery_date')
           or event.get('date_time')) if handed else entity.get('planned_delivery_date')
    if not handed and code in ('NOT_DELIVERED', 'POSTOMAT_SEIZED', 'CANCELED', 'REMOVED', 'INVALID'):
        raw = None
    day = ''
    if raw:
        try:
            day = dt.date.fromisoformat(raw[:10]).isoformat()
        except (TypeError, ValueError):
            raise SyncError('invalid_delivery_date') from None
    return event['name'], day, handed


def normalized(key, val):
    if key == DATE and val:
        try:
            return dt.datetime.fromtimestamp(int(val), MSK).date().isoformat()
        except (ValueError, OverflowError, OSError):
            return str(val)
    return str(val or '')


def document_links(lid, owned):
    links = {}
    for kind, fid in DOCUMENT_FIELDS.items():
        prefix = f'{DOCUMENT_BASE}/{lid}/'
        suffix = f'/{kind}.pdf'
        current = owned.get(fid, '')
        if re.fullmatch(re.escape(prefix) + DOCUMENT_TOKEN + re.escape(suffix), current):
            links[fid] = current
        else:
            links[fid] = prefix + secrets.token_urlsafe(24) + suffix
    return links


def desired(carrier, lid, number, owned):
    entity = carrier.order(number)
    report = carrier_result({'entity': entity})
    status, day, handed = delivery(entity, report)
    handed_at = (dt.datetime.fromisoformat(report['status']['date_time'].replace('Z', '+00:00')).timestamp()
                 if handed else None)
    point = carrier.pickup(entity.get('delivery_point'))
    return entity['uuid'], handed_at, {**document_links(lid, owned), STATUS: status, POINT: point, DATE: day}


def fresh(api, lid):
    return crm(api, 'GET', 'leads/' + str(lid))


def fingerprint(lead):
    return lead.get('pipeline_id'), lead.get('status_id'), active(lead), fields(lead)


def write_changes(api, lead, changes, won, notice=None):
    if not changes and not won:
        return
    lid = lead['id']
    if fingerprint(fresh(api, lid)) != fingerprint(lead):
        raise SyncError('lead_changed_before_write')
    body = {}
    if changes:
        def entry(fid, val):
            if fid == DATE and val:
                val = int(dt.datetime.fromisoformat(val + 'T12:00:00+03:00').timestamp())
            return {'field_id': fid, 'values': [{'value': val}] if val != '' else None}
        body['custom_fields_values'] = [entry(fid, val) for fid, val in changes.items()]
    if won:
        body['status_id'] = WON
    if notice:
        # Reserve the shipment before the external write. A concurrent close or a lost
        # PATCH response must never be interpreted as a confirmed automatic handover.
        key, payload = notice
        with database() as db:
            db.execute('insert or ignore into kv values (?,?)', (key, json.dumps(payload)))
    # Reconcile a lost HTTP response before attempting another write.
    code, _ = api.req('PATCH', '/api/v4/leads/' + str(lid), body)
    after = fresh(api, lid)
    af = fields(after)
    if (after.get('pipeline_id') != SALES or af.get(TRACK, '') != fields(lead).get(TRACK, '')
            or (won and after['status_id'] != WON)
            or any(normalized(k, af.get(k)) != v for k, v in changes.items())):
        raise SyncError('amo_write_unconfirmed_' + str(code))
    if notice and code in (200, 204):
        move_notice(key, payload['lead'], 'stage_pending', 'ready')


def move_notice(key, lid, old, new, **details):
    """Compare and set the shipment state before issuing a non-idempotent bot run."""
    with database() as db:
        db.execute('begin immediate')
        row = db.execute('select v from kv where k=?', (key,)).fetchone()
        current = json.loads(row[0]) if row else {}
        if current.get('lead') != lid or current.get('state') != old:
            return False
        current.update(details, state=new, updated_at=int(time.time()))
        db.execute('update kv set v=? where k=?', (json.dumps(current), key))
        return True


def handover_contact(api, job):
    lead = crm(api, 'GET', f"leads/{job['lead']}?with=contacts")
    contacts = lead.get('_embedded', {}).get('contacts', [])
    main = [c['id'] for c in contacts if c.get('is_main') or len(contacts) == 1]
    if (lead.get('id') != job['lead'] or lead.get('pipeline_id') != SALES or lead.get('status_id') != WON
            or lead.get('is_deleted') or source(lead) != job['number']):
        return None, 'sale_changed'
    if len(main) != 1:
        return None, 'no_unique_contact'
    # Without a previous conversation some connectors initiate a new one by phone.
    for page in range(1, 1001):
        q = urllib.parse.urlencode({'filter[contact_id]': main[0], 'limit': 100, 'page': page})
        data = crm(api, 'GET', 'talks?' + q)
        talks = data.get('_embedded', {}).get('talks', [])
        if any(t.get('contact_id') != main[0] for t in talks):
            raise SyncError('talk_filter_mismatch')
        if any(t.get('chat_id') and t.get('source_id') in HANDOVER_CHANNELS
               and HANDOVER_CHANNELS[t['source_id']] == t.get('origin') for t in talks):
            return main[0], None
        if not data.get('_links', {}).get('next') and len(talks) < 100:
            return None, 'no_previous_chat'
    raise SyncError('incomplete_talk_scan')


def dispatch_handovers(api):
    with database() as db:
        rows = db.execute("select k,v from kv where k like 'handover:%' and json_extract(v,'$.state')='ready' "
                          "and coalesce(json_extract(v,'$.retry_at'),0)<=? order by rowid limit 25",
                          (time.time(),)).fetchall()
    for key, value in rows:
        job = json.loads(value)
        lid = job['lead']
        try:
            contact, reason = handover_contact(api, job)
        except (SyncError, OSError, ValueError) as exc:
            reason = exc.code if isinstance(exc, SyncError) else 'contact_read_failed'
            move_notice(key, lid, 'ready', 'ready', reason=reason, retry_at=time.time()+300)
            continue
        if not contact:
            move_notice(key, lid, 'ready', 'skipped', reason=reason)
            continue
        if not move_notice(key, lid, 'ready', 'requesting', contact=contact):
            continue
        try:
            # Pin the recipient to the verified contact; the bot selects its last active
            # conversation among the three configured sources.
            code, _ = api.req('POST', f"/api/v4/bots/{job['bot']}/run",
                              {'entity_id': contact, 'entity_type': 'contacts'})
        except (SyncError, OSError, ValueError) as exc:
            if isinstance(exc, SyncError) and exc.code == 'amo_http_429':
                move_notice(key, lid, 'requesting', 'ready', reason=exc.code, retry_at=time.time()+60)
            else:
                move_notice(key, lid, 'requesting', 'needs_review', reason='bot_response_unknown')
            continue
        if code == 429:
            move_notice(key, lid, 'requesting', 'ready', reason='amo_http_429', retry_at=time.time()+60)
        else:
            move_notice(key, lid, 'requesting', 'accepted' if code == 202 else 'needs_review', http=code)


def handover_script(api):
    template = crm(api, 'GET', f'chats/templates/{HANDOVER_TEMPLATE}')
    greeting = 'Здравствуйте, {{contact.first_name}}!'
    body = template.get('content', '')
    if (template.get('account_id') != ACCOUNT or template.get('name') != HANDOVER_NAME
            or not body.startswith(greeting + '\n\n')):
        raise SyncError('unexpected_handover_template')

    def send(text):
        return {'handler': 'send_external_message', 'params': {
            'message': {'type': 'external', 'text': text},
            'recipient': {'type': 'main_contact', 'way_of_communication': 'last_active'},
            'channels': [{'id': source_id} for source_id in HANDOVER_CHANNELS]}}

    # Each branch runs exactly one send. A contact without a first name gets a plain greeting.
    marker = '{{contact.first_name}}'
    return [{'question': [
        {'handler': 'condition', 'params': {'term1': marker, 'term2': '', 'operation': op,
                                            'result': [send(text)]}}
        for op, text in [('!=', body), ('=', 'Здравствуйте!' + body[len(greeting):])]]}]


def bind_handover(api, bot_id):
    bot = crm(api, 'GET', f'bots/{bot_id}')
    if (not bot_id or bot.get('id') != bot_id or bot.get('name') != HANDOVER_NAME
            or bot.get('settings', {}).get('active') is not True):
        raise SyncError('unexpected_handover_bot')
    config = get('handover_bot')
    if config and config['id'] != bot_id:
        raise SyncError('different_handover_bot_already_bound')
    if not config:
        put('handover_bot', {'id': bot_id, 'since': time.time()})


def managed_values(saved):
    return {int(k): v for k, v in saved.items() if int(k) in OUTPUT}


def sync_one(api, carrier, lead, duplicates, apply):
    lid = lead['id']
    state = get(lid, {})
    if not active(lead):
        if apply and state.get('watch'):
            put(lid, dict(state, watch=False))
        return 'skipped'
    vals = fields(lead)
    number = vals.get(TRACK, '')
    owned = managed_values(state.get('owned', {}))
    # A PATCH might have committed just before process termination.
    for k, v in managed_values(state.get('pending', {})).items():
        if normalized(k, vals.get(k)) == v:
            owned[k] = v
    if state.get('number', number) != number:
        clear = {k: '' for k, v in owned.items() if v and normalized(k, vals.get(k)) == v}
        if apply:
            write_changes(api, lead, clear, False)
            put(lid, {'number': number, 'owned': {}, 'watch': bool(number)})
            lead = fresh(api, lid)
            if fields(lead).get(TRACK, '') != number or not active(lead):
                raise SyncError('source_changed')
            vals = fields(lead)
        state, owned = {}, {}
    if not number:
        if apply and state.get('watch'):
            put(lid, {'number': '', 'watch': False})
        return 'empty'
    if not re.fullmatch(r'[0-9]{5,20}', number) or number in duplicates:
        raise SyncError('duplicate_or_invalid_track')
    uid, handed_at, target = desired(carrier, lid, number, owned)
    handed = handed_at is not None
    if state.get('uuid') and state['uuid'] != uid:
        raise SyncError('shipment_identity_changed')
    changes = {}
    for fid, val in target.items():
        current = normalized(fid, vals.get(fid))
        if current == val or (not val and fid not in owned):
            continue
        if fid in owned and current != owned[fid]:
            raise SyncError('external_field_conflict')
        if fid not in owned and current and fid in (INVOICE, BARCODE):
            raise SyncError('existing_waybill_conflict')
        changes[fid] = val
    # Allow a historical shipment to be held without suppressing a later replacement.
    day = target[DATE]
    before_sale = handed and day and lead.get('created_at') and day < dt.datetime.fromtimestamp(lead['created_at'], MSK).date().isoformat()
    won = handed and not before_sale and get('hold:' + str(lid)) != number
    if apply:
        state.update(number=number, uuid=uid, owned=owned, pending=changes, watch=True)
        put(lid, state)
        notice = None
        config = get('handover_bot') if won else None
        if config and handed_at >= config['since']:
            notice = ('handover:' + uid, {'state': 'stage_pending', 'lead': lid, 'number': number,
                      'bot': config['id'], 'handed_at': handed_at, 'created_at': int(time.time())})
        write_changes(api, lead, changes, won, notice)
        owned.update(changes)
        put(lid, dict(state, owned=owned, pending={}, watch=not won, stage=WON if won else lead['status_id'],
                      error='delivery_predates_lead' if before_sale else None))
    return ('won' if won else 'fields') if changes or won else 'unchanged'


def enqueue(ids):
    with database() as db:
        db.executemany('insert into events values (?,1) on conflict(lead) do update set revision=revision+1',
                       [(i,) for i in set(ids) if type(i) is int and i > 0])


def batch(api, carrier, stages, hourly, apply):
    with database() as db:
        events = dict(db.execute('select lead,revision from events order by rowid limit 250'))
    if not hourly and not events:
        return {}
    watched = tracked()
    if not hourly:
        events = {lid: rev for lid, rev in events.items() if watched.get(lid, {}).get('retry_at', 0) <= time.time()}
        if not events:
            return {}
    candidates = {}
    for lid in events:
        code, lead = api.req('GET', '/api/v4/leads/' + str(lid))
        if code not in (200, 204, 404):
            raise SyncError('amo_http_' + str(code))
        if lead.get('id') == lid:
            candidates[lid] = lead
    # Enumerate both sides of any new binding. A failed or partial scan authorizes no writes.
    settled = set()
    if not hourly:
        for lid, lead in candidates.items():
            saved = watched.get(lid, {})
            if (saved.get('uuid') and not managed_values(saved.get('pending', {})) and not saved.get('error')
                    and source(lead) == saved.get('number') and lead.get('status_id') == saved.get('stage')):
                try:
                    vals = fields(lead)
                except SyncError:
                    continue
                if (all(vals.get(fid, '').startswith(DOCUMENT_BASE + '/') for fid in DOCUMENT_FIELDS.values())
                        and all(normalized(k, vals.get(k)) == v for k, v in managed_values(saved.get('owned', {})).items())):
                    settled.add(lid)
    needs_index = hourly or any(lid not in settled and active(l) and source(l) for lid, l in candidates.items())
    missing = []
    indexed = open_shipments(api, stages, missing) if needs_index else {}
    dup = {n for n, count in collections.Counter(indexed.values()).items() if count > 1}
    for lid, number in indexed.items():
        if any(other != lid and s.get('number') == number and s.get('stage') == WON for other, s in watched.items()):
            dup.add(number)
    ids = set(events)
    if hourly:
        ids.update(indexed)
        ids.update(k for k, s in watched.items() if s.get('watch'))
    counts = collections.Counter()
    issues = {}
    for lid in sorted(ids):
        try:
            if lid in settled:
                result = 'unchanged'
            elif lid in events and lid not in candidates:
                result = 'removed'
                if apply and lid in watched:
                    put(lid, dict(watched[lid], watch=False))
            else:
                lead = candidates.get(lid) or fresh(api, lid)
                if active(lead) and source(lead) and indexed.get(lid) != source(lead):
                    raise SyncError('source_changed_during_scan')
                result = sync_one(api, carrier, lead, dup, apply)
            counts[result] += 1
        except (SyncError, ValueError, OSError) as exc:
            reason = exc.code if isinstance(exc, SyncError) else 'data_or_network_error'
            issues[lid] = reason
            if apply:
                transient = (reason in ('amo_unavailable', 'cdek_unavailable', 'source_changed_during_scan',
                             'lead_changed_before_write', 'source_changed') or 'http_429' in reason
                             or 'http_5' in reason or reason.startswith('amo_write_unconfirmed'))
                saved = get(lid, {})
                put(lid, dict(saved, watch=True, error=reason, retry_at=time.time()+60 if transient else 0))
                if transient:
                    if lid not in events:
                        enqueue([lid])
                    continue
        if apply and lid in events:
            with database() as db:
                db.execute('delete from events where lead=? and revision=?', (lid, events[lid]))
    result = {'at': int(time.time()), 'checked': len(ids), 'actions': dict(counts), 'issues': issues}
    if apply:
        put('last_hour' if hourly else 'last_event', result)
        if hourly:
            put('missing_tracks', sorted(missing))
    return result

def record_poll(slot, result):
    # The worker owns an exclusive lock. Commit the checkpoint and its evidence together.
    with database() as db:
        row = db.execute("select v from kv where k='poll_history'").fetchone()
        history = json.loads(row[0]) if row else []
        history = [item for item in history if item['slot'] != slot]
        history.append({'slot': slot, 'at': result['at'], 'checked': result['checked'],
                        'issues': len(result['issues'])})
        db.executemany('insert or replace into kv values (?,?)',
                       [('poll_history', json.dumps(history[-96:])), ('completed_poll', json.dumps(slot))])


def poll_status():
    history = get('poll_history', [])
    return {'interval_seconds': POLL_SECONDS, 'history': history[-8:],
            'overdue': not history or time.time() - history[-1]['at'] >= 2 * POLL_SECONDS,
            'missing_tracks': get('missing_tracks', [])}


def printed(carrier, uid, kind):
    """Keep only the carrier job reference. Serve PDF bytes from CDEK on demand."""
    key = 'print:' + uid + ':' + kind
    with (ROOT / (uid + '-' + kind + '.lock')).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        endpoint = '/print/' + ('orders' if kind == 'invoice' else 'barcodes')
        job = get(key, {})
        if not job or time.time() - job['at'] > (3600 if job.get('ready') else 900):
            body = {'orders': [{'order_uuid': uid}], 'copy_count': 1}
            if kind == 'barcode':
                body['format'] = 'A4'
            reply = carrier.fetch(endpoint, body)
            jid = (reply.get('entity') or {}).get('uuid', '')
            if not re.fullmatch(UID, jid) or any(r.get('errors') for r in reply.get('requests') or []):
                raise SyncError('print_rejected')
            job = {'id': jid, 'at': time.time()}
            put(key, job)
        try:
            if not job.get('ready'):
                status = carrier.fetch(endpoint + '/' + job['id'])
                stages = {s['code'] for s in (status.get('entity') or {}).get('statuses') or []}
                if 'INVALID' in stages or any(r.get('errors') for r in status.get('requests') or []):
                    put(key, {})
                    raise SyncError('print_rejected')
                if not stages.intersection({'READY', 'FORMED'}):
                    return None
            data = carrier.fetch(endpoint + '/' + job['id'] + '.pdf', pdf=True)
        except SyncError as e:
            if e.code in ('cdek_http_404', 'cdek_http_410'):
                put(key, {})
                return None
            raise
        if not data.startswith(b'%PDF-'):
            raise SyncError('invalid_pdf')
        if not job.get('ready'):
            put(key, dict(job, ready=True))
        return data


def event_ids(raw):
    form = urllib.parse.parse_qs(raw.decode(), keep_blank_values=True, max_num_fields=20000)
    if 'account[id]' in form and form['account[id]'] != [str(ACCOUNT)]:
        raise ValueError('account')
    found = set()
    for key, vals in form.items():
        m = re.fullmatch(r'leads\[(add|update|status)\]\[(\d+)\]\[id\]', key)
        if not m or len(vals) != 1 or not re.fullmatch(r'[1-9][0-9]{0,15}', vals[0]):
            continue
        row = f'leads[{m[1]}][{m[2]}]'
        if row + '[pipeline_id]' in form and str(SALES) not in form[row + '[pipeline_id]']:
            continue
        # Some deliveries contain only the lead ID. The worker always reads the source.
        lid = int(vals[0])
        present = [v for k, v in form.items() if k.startswith(row + '[custom_fields]') and k.endswith('[id]')]
        if m[1] == 'update' and present and [str(TRACK)] not in present and not get(lid):
            continue
        found.add(lid)
    return found


def hook_secret():
    return (ROOT / 'hook.key').read_text().strip()


def send_print(handler, uid, kind):
    data = printed(Carrier(), uid, kind)
    headers = [('Referrer-Policy', 'no-referrer'), ('X-Robots-Tag', 'noindex, nofollow, noarchive')]
    if data is None:
        page = '<meta charset=utf-8><meta http-equiv=refresh content=3><title>Документ СДЭК</title>СДЭК готовит PDF…'
        handler._send(202, page.encode(), 'text/html; charset=utf-8', headers + [('Retry-After', '3')])
    else:
        handler._send(200, data, 'application/pdf', headers + [('Content-Disposition', f'inline; filename="cdek-{kind}.pdf"')])


def shared_document(handler, method, path):
    # Caddy forwards only /cdek/* on the existing HTTPS host to this route.
    match = re.fullmatch(re.escape(PREFIX) + r'/cdek/([1-9][0-9]{0,14})/(' + DOCUMENT_TOKEN + r')/(invoice|barcode)\.pdf', path)
    if method != 'GET' or not match or handler.headers.get('Host', '').lower() != DOCUMENT_HOST:
        handler._json(404, {})
        return
    lid, token, kind = match.groups()
    link = f'{DOCUMENT_BASE}/{lid}/{token}/{kind}.pdf'
    fid = DOCUMENT_FIELDS[kind]
    try:
        state = get(lid, {})
        issued = [state.get(k, {}).get(str(fid), '') for k in ('owned', 'pending')]
        if (not any(hmac.compare_digest(link.encode(), v.encode()) for v in issued)
                or not state.get('uuid') or not state.get('number')
                or state.get('error') in ('duplicate_or_invalid_track', 'existing_waybill_conflict', 'shipment_identity_changed')):
            handler._json(404, {})
            return
        # A forwarded URL stops here as soon as the CRM number or document field changes,
        # including before the worker consumes the webhook. A closed sale can still print.
        lead = fresh(amo_client(), int(lid))
        vals = fields(lead)
        if (lead.get('pipeline_id') != SALES or lead.get('is_deleted') or vals.get(TRACK) != state['number']
                or vals.get(fid) != link):
            handler._json(404, {})
            return
        send_print(handler, state['uuid'], kind)
    except (SyncError, OSError, ValueError, sqlite3.Error):
        handler._json(503, {'error': 'document_temporarily_unavailable'})


def route(handler, method):
    path = urllib.parse.urlsplit(handler.path).path
    if not path.startswith(PREFIX + '/'):
        return False
    if path.startswith(PREFIX + '/cdek/'):
        shared_document(handler, method, path)
        return True
    if path.startswith(PREFIX + '/hook/'):
        supplied = path.removeprefix(PREFIX + '/hook/')
        if method != 'POST' or not hmac.compare_digest(supplied.encode(), hook_secret().encode()):
            handler._json(403, {'error': 'forbidden'})
            return True
        try:
            size = int(handler.headers.get('Content-Length', 0))
            if not 0 <= size <= 1024 * 1024:
                raise ValueError('size')
            enqueue(event_ids(handler.rfile.read(size)))
        except (ValueError, UnicodeError):
            handler._json(400, {'error': 'invalid_event'})
            return True
        except sqlite3.Error:
            handler._json(503, {'error': 'queue_unavailable'})
            return True
        handler._json(200, {'ok': True})
        return True
    if method != 'GET':
        handler._json(405, {})
        return True
    if not handler._authed():
        page = ('<!doctype html><meta charset="utf-8"><title>Документ СДЭК</title>'
                '<p>Для просмотра войди в дашборд 2MY. Затем вернись сюда и обнови страницу.</p>'
                '<a href="/login" target="_blank" rel="noopener">Войти в дашборд 2MY</a>')
        handler._send(401, page.encode(), 'text/html; charset=utf-8')
        return True
    if path == PREFIX + '/status':
        with database() as db:
            queued = db.execute('select count(*) from events').fetchone()[0]
        handler._json(200, {'last_hour': get('last_hour'), 'last_event': get('last_event'), 'queued': queued, 'poll': poll_status(),
                            'worker': get('worker'), 'issues': {lid: s['error'] for lid, s in tracked().items() if s.get('error')}})
        return True
    m = re.fullmatch(re.escape(PREFIX) + r'/doc/([1-9][0-9]{0,14})/(' + UID + ')/(invoice|barcode)', path)
    if not m:
        handler._json(404, {})
        return True
    lid, uid, kind = int(m[1]), m[2], m[3]
    state = get(lid, {})
    if state.get('uuid') != uid or state.get('error') in ('duplicate_or_invalid_track', 'existing_waybill_conflict', 'shipment_identity_changed'):
        handler._json(404, {})
        return True
    try:
        lead = fresh(amo_client(), lid)
        if lead.get('pipeline_id') != SALES or lead.get('is_deleted') or fields(lead).get(TRACK) != state.get('number'):
            handler._json(404, {})
            return True
        send_print(handler, uid, kind)
    except (SyncError, OSError, ValueError, sqlite3.Error):
        handler._json(503, {'error': 'document_temporarily_unavailable'})
    return True


def subscribe(api):
    dest = f'{BASE}{PREFIX}/hook/{hook_secret()}'
    required = {'add_lead', 'update_lead', 'status_lead'}
    def read():
        data = crm(api, 'GET', 'webhooks?' + urllib.parse.urlencode({'filter[destination]': dest}))
        return next((w for w in data.get('_embedded', {}).get('webhooks', []) if w['destination'] == dest), {})
    def enabled(w):
        return w and not w.get('disabled') and required.issubset(w.get('settings', []))
    row = read()
    if not enabled(row):
        crm(api, 'POST', 'webhooks', {'destination': dest, 'settings': sorted(required.union(row.get('settings', [])))})
    if not enabled(read()):
        raise SyncError('webhook_unconfirmed')
    print('Подписка amoCRM включена')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['preview', 'baseline', 'worker', 'subscribe', 'init', 'hold', 'release',
                                            'handover-script', 'bind-handover', 'handover-status', 'poll-status'])
    parser.add_argument('--lead', type=int)
    parser.add_argument('--bot-id', type=int)
    args = parser.parse_args()
    os.umask(0o077)
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    if args.command == 'init':
        with database():
            pass
        key = ROOT / 'hook.key'
        if not key.exists():
            with key.open('x') as f:
                f.write(secrets.token_urlsafe(32))
        return
    if args.command == 'poll-status':
        print(json.dumps(poll_status()))
        return
    if args.command == 'handover-status':
        with database() as db:
            counts = dict(db.execute("select json_extract(v,'$.state'),count(*) from kv "
                                     "where k like 'handover:%' group by 1"))
            issues = [dict(lead=j['lead'], state=j['state'], reason=j.get('reason'), http=j.get('http'))
                      for (raw,) in db.execute("select v from kv where k like 'handover:%' "
                                               "and json_extract(v,'$.state')!='accepted' order by rowid desc limit 100")
                      for j in [json.loads(raw)]]
        print(json.dumps({'bot': get('handover_bot'), 'counts': counts, 'issues': issues}))
        return
    api, carrier = amo_client(), Carrier()
    if args.command in ('handover-script', 'bind-handover'):
        if crm(api, 'GET', 'account').get('id') != ACCOUNT:
            raise SyncError('unexpected_account')
        if args.command == 'handover-script':
            print(json.dumps(handover_script(api), ensure_ascii=False))
        else:
            if not args.bot_id:
                parser.error('--bot-id required')
            bind_handover(api, args.bot_id)
        return
    stages = catalog(api)
    if args.command == 'subscribe':
        return subscribe(api)
    if args.command == 'baseline':
        initial = get('initial_handover')
        if initial is None:
            initial = []
            for lid, number in open_shipments(api, stages).items():
                if not re.fullmatch(r'[0-9]{5,20}', number):
                    continue
                entity = carrier.order(number)
                _, day, handed = delivery(entity)
                if handed:
                    put('hold:' + str(lid), number)
                    initial.append({'id': lid, 'date': day})
            put('initial_handover', initial)
        print(json.dumps(initial))
        return
    if args.command in ('hold', 'release'):
        if not args.lead:
            parser.error('--lead required')
        number = fields(fresh(api, args.lead)).get(TRACK)
        if not number:
            raise SyncError('missing_source')
        put('hold:' + str(args.lead), number if args.command == 'hold' else '')
        saved = get(args.lead)
        if saved:
            put(args.lead, dict(saved, stage=None))
        enqueue([args.lead])
        return
    if args.command == 'preview':
        print(json.dumps(batch(api, carrier, stages, True, False), ensure_ascii=False))
        return
    if get('initial_handover') is None:
        raise SyncError('initial_handover_not_checked')
    with (ROOT / 'worker.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while True:
            slot = int(time.time() // POLL_SECONDS)
            full = get('completed_poll') != slot
            try:
                if full:
                    stages = catalog(api)
                result = batch(api, carrier, stages, full, True)
                if full:
                    record_poll(slot, result)
                dispatch_handovers(api)
                if result:
                    put('worker', {'at': int(time.time()), 'ok': True})
                    print(json.dumps(result, ensure_ascii=False), flush=True)
                time.sleep(5)
            except Exception as exc:
                reason = exc.code if isinstance(exc, SyncError) else type(exc).__name__
                put('worker', {'at': int(time.time()), 'ok': False, 'error': reason})
                print('CDEK retry:', reason, flush=True)
                time.sleep(45)


if __name__ == '__main__':
    main()
