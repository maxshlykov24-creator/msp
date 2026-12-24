"""2MY sales pipeline: synchronize a manually entered shipment with the tenant's CDEK account."""
import argparse
import collections
import contextlib
import datetime as dt
import fcntl
import hashlib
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


def sales_lead(lead):
    return (lead.get('pipeline_id') == SALES and not lead.get('is_deleted')
            and not any('тест' in t.get('name', '').lower()
                        for t in (lead.get('_embedded') or {}).get('tags') or []))


def active(lead):
    return sales_lead(lead) and lead.get('status_id') not in (WON, LOST)


def closed_shipment(lead):
    return sales_lead(lead) and lead.get('status_id') == WON and shipment_candidate(lead)


def source(lead):
    row = next((f for f in lead.get('custom_fields_values') or [] if f['field_id'] == TRACK), {})
    vals = row.get('values') or []
    return str(vals[0].get('value') or '').strip() if len(vals) == 1 else ('#ambiguous' if vals else '')


def shipping_via_cdek(lead):
    methods = [str(v.get('value') or '').strip().casefold()
               for f in lead.get('custom_fields_values') or [] if f.get('field_id') == SHIPPING_METHOD
               for v in f.get('values') or []]
    return len(methods) == 1 and ('сдэк' in methods[0] or 'cdek' in methods[0])


def shipment_candidate(lead):
    # Missing method is admissible only with a track. The worker must still
    # resolve that exact parcel through the merchant's CDEK account.
    has_method = any(str(v.get('value') or '').strip()
                     for f in lead.get('custom_fields_values') or [] if f.get('field_id') == SHIPPING_METHOD
                     for v in f.get('values') or [])
    return bool(source(lead)) and (not has_method or shipping_via_cdek(lead))


def missing_shipment_track(lead):
    return lead.get('status_id') == SHIPPED and not source(lead) and shipping_via_cdek(lead)


def linked_order(lead):
    ids = {
        match.lower()
        for f in lead.get('custom_fields_values') or []
        if f.get('field_id') in (929049, 929081)
        for v in f.get('values') or []
        for match in re.findall(UID, str(v.get('value', '')), re.I)
    }
    if len(ids) > 1:
        return 'ambiguous'
    return next(iter(ids), '')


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


def closed_shipments(api, now):
    # Bootstrap recent closures, then scan overlapping updates. Once found, an
    # unfinished shipment stays in the durable watch list regardless of its age.
    last = get('closed_scan')
    field = 'updated_at' if last else 'closed_at'
    since = int(last - 1800 if last else now - 45 * 86400)
    result = {}
    for page in range(1, 1001):
        data = crm(api, 'GET', f'leads?filter[statuses][0][pipeline_id]={SALES}'
                   f'&filter[statuses][0][status_id]={WON}&filter[{field}][from]={since}'
                   f'&filter[{field}][to]={now}&limit=250&page={page}')
        group = data.get('_embedded', {}).get('leads', [])
        for lead in group:
            if (lead.get('pipeline_id') != SALES or lead.get('status_id') != WON
                    or not since <= lead.get(field, 0) <= now):
                raise SyncError('closed_filter_mismatch')
            if closed_shipment(lead):
                result[lead['id']] = lead
        if not data.get('_links', {}).get('next') and len(group) < 250:
            return result
    raise SyncError('incomplete_closed_scan')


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
    return (lead.get('pipeline_id'), lead.get('status_id'), active(lead), closed_shipment(lead),
            shipping_via_cdek(lead), linked_order(lead), fields(lead))


def write_changes(api, lead, changes, won, notice=None):
    if not changes and not won and not notice:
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
        key, payload = notice
        # The primary key covers CDEK UUID. Serialize the second identity
        # (track number) in the same transaction, even across different orders.
        with database() as db:
            db.execute('begin immediate')
            existing = db.execute(
                "select 1 from kv where k like 'handover:%' and "
                "(k=? or (json_extract(v,'$.number')=? and coalesce(json_extract(v,'$.pilot'),0)=0)) limit 1",
                (key, payload['number']),
            ).fetchone()
            if existing:
                notice = None
            else:
                db.execute('insert into kv values (?,?)', (key, json.dumps(payload)))
    if not body:
        if notice:
            move_notice(key, lid, 'stage_pending', 'ready')
        return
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
        now = int(time.time())
        attempts = current.setdefault('attempts', {})
        previous = current.get('channel')
        # Preserve provider IDs across fallback, including jobs from older workers.
        if previous and current.get('started_at'):
            attempts.setdefault(str(previous), {}).update({
                name: current[name] for name in ('started_at', 'message_id', 'amo_message_id', 'http',
                                                 'reason', 'refusal_note') if current.get(name) is not None
            })
        if new == 'requesting' and 'channel' in details:
            target = str(details['channel'])
            if target in attempts:
                return False
            if details['channel'] == IG and db.execute(
                "select 1 from kv where k like 'handover:%' and k!=? and json_extract(v,'$.lead')=? "
                "and json_extract(v,'$.channel')=? and json_extract(v,'$.state') in "
                "('requesting','waiting','needs_review') limit 1", (key, lid, IG)
            ).fetchone():
                current.update(state='needs_review', reason='other_unresolved_instagram_attempt', updated_at=now)
                db.execute('update kv set v=? where k=?', (json.dumps(current), key))
                return False
            # A late result for the preceding channel must never be attributed to this one.
            for name in ('message_id', 'amo_message_id', 'http', 'refusal_note'):
                current.pop(name, None)
            if previous == TG and target == str(WA):
                mid = attempts[str(previous)].get('message_id')
                receipt = db.execute('select v from kv where k=?', ('receipt:' + mid,)).fetchone() if mid else None
                facts = json.loads(receipt[0]) if receipt else {}
                if any(facts.get(k) for k in ('sent', 'delivered', 'read')):
                    current.update(state='needs_review', reason='conflicting_telegram_receipts', updated_at=now)
                    current.update(channel=previous, message_id=mid)
                    db.execute('update kv set v=? where k=?', (json.dumps(current), key))
                    return False
            attempts[target] = {'started_at': details['started_at']}
        current.update(details, state=new, updated_at=now)
        if current.get('channel') and current.get('started_at'):
            attempts[str(current['channel'])].update(state=new, updated_at=now)
            attempts[str(current['channel'])].update({
                name: current[name] for name in ('message_id', 'amo_message_id', 'http', 'reason',
                                                 'refusal_note') if current.get(name) is not None
            })
        db.execute('update kv set v=? where k=?', (json.dumps(current), key))
        return True


IG, TG, WA = 23496967, 23495409, 23495411
WZ_CHANNELS = {TG: 'f28e090c-eb8e-4c09-886c-a87e4a44dce9', WA: '22e0ad38-ae93-4c8f-b852-d35422976e05'}
IG_REFUSAL = 'СДЭК 2MY · Instagram · отказ при отправке шаблона 15534'
RECIPIENT_ERRORS = {'CONTACT_CAN_NOT_CREATE', 'PHONE_NOT_OCCUPIED', 'PHONE_NUMBER_UNOCCUPIED',
                    'USER_PRIVACY_RESTRICTED'}
NOTICE_AGE = 86400


def message_text(api, name=''):
    template = crm(api, 'GET', f'chats/templates/{HANDOVER_TEMPLATE}')
    greeting = 'Здравствуйте, {{contact.first_name}}!'
    body = template.get('content', '')
    if (template.get('account_id') != ACCOUNT or template.get('name') != HANDOVER_NAME
            or not body.startswith(greeting + '\n\n')):
        raise SyncError('unexpected_handover_template')
    name = ' '.join(str(name or '').split())
    return (f'Здравствуйте, {name}!' if name else 'Здравствуйте!') + body[len(greeting):]


def workspace_env():
    import importlib.util

    path = Path(__file__).with_name('lib.py')
    if not path.is_file():
        path = Path('/opt/2my/_код/lib.py')
    spec = importlib.util.spec_from_file_location('two_my_messaging_config', path)
    lib = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(lib)
    return lib.load_env()


def wz_request(method, path, body=None):
    key = workspace_env().get('WAZZUP_API_KEY')
    if not key:
        raise SyncError('wazzup_key_missing')
    req = urllib.request.Request(
        'https://api.wazzup24.com/v3/' + path,
        data=json.dumps(body, ensure_ascii=False).encode() if body is not None else None,
        method=method,
        headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'},
    )
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=15) as res:
            return res.status, json.load(res)
    except urllib.error.HTTPError as exc:
        try:
            return exc.code, json.loads(exc.read(65536))
        except (ValueError, OSError):
            return exc.code, {}


def report_missing_tracks(api):
    now = time.time()
    for lid in get('missing_tracks', []):
        key = 'missing-track-note:' + str(lid)
        prev = get(key, {})
        if prev.get('recorded') or prev.get('retry_at', 0) > now:
            continue
        # Recheck the live record immediately before a manager-facing write.
        if not missing_shipment_track(fresh(api, lid)):
            continue
        text = (
            'СДЭК · Для проверки вручения нужен трек-номер. '
            'Внесите номер накладной этого заказа в поле «Трек-номер».'
        )
        notes = notes_for(api, lid)
        if any(n.get('params', {}).get('text') == text for n in notes):
            put(key, {'recorded': True})
            continue
        put(key, {'attempted': True, 'retry_at': now + 600})
        if not prev.get('attempted'):
            crm(api, 'POST', f'leads/{lid}/notes', [{'note_type': 'common', 'params': {'text': text}}])
            if any(n.get('params', {}).get('text') == text for n in notes_for(api, lid)):
                put(key, {'recorded': True})


def whatsapp_consent(api, job, phone):
    if get('wa-consent:' + str(job['contact'])) == phone:
        return True
    # A manager can record an actual opt-in in the specific deal. The number is
    # included so changing the contact's phone cannot transfer a previous opt-in.
    marker = 'Клиент разрешил написать в WhatsApp по заказу на номер +' + phone
    return any(
        n.get('entity_id') == job['lead']
        and n.get('created_by', 0) > 0
        and (n.get('params') or {}).get('text', '').strip() == marker
        for n in notes_for(api, job['lead'])
    )


def has_handover_text(text):
    return (
        isinstance(text, str)
        and text.startswith('Здравствуйте')
        and 'Надеемся, ваше новое изделие 2MY' in text
        and 'ценн' in text
        and text.rstrip().endswith('команда 2MY')
    )


def echo_key(kind, identity):
    return 'template-echo:' + hashlib.sha256((kind + ':' + str(identity)).encode()).hexdigest()


def capture_template_echo(kind, ids, text):
    if not has_handover_text(text):
        return False
    for identity in set(str(i) for i in ids if i):
        put(echo_key(kind, identity), int(time.time()))
    return True


def capture_amo_outgoing(row):
    text = row.get('text') or ''
    if not has_handover_text(text):
        return
    if not str(row.get('contact_id', '')).isdigit():
        return
    cid = int(row['contact_id'])
    lid = (
        int(row['element_id'])
        if str(row.get('element_id', '')).isdigit() and str(row.get('element_type')) in ('2', 'lead', 'leads')
        else None
    )
    # Keep only verified bot echoes for reconciliation. A user's own outgoing
    # template with the same text blocks automation for this order.
    author = row.get('author') or {}
    if (
        lid
        and isinstance(author, dict)
        and author.get('type') in ('bot', 'robot')
        and str(author.get('user_id') or '0') == '0'
    ):
        with database() as db:
            db.execute('begin immediate')
            matches = db.execute(
                "select k,v from kv where k like 'handover:%' and json_extract(v,'$.lead')=? "
                "and json_extract(v,'$.contact')=? and json_extract(v,'$.channel')=? "
                "and json_extract(v,'$.state') in ('requesting','waiting')",
                (lid, cid, IG),
            ).fetchall()
            if len(matches) == 1:
                key, raw = matches[0]
                job = json.loads(raw)
                if (
                    str(row.get('talk_id')) == str(job['history']['talk'])
                    and row.get('origin') == HANDOVER_CHANNELS[IG]
                    and str(row.get('created_at', '')).isdigit()
                    and int(row['created_at']) >= job['started_at'] - 2
                    and row.get('id')
                ):
                    job['amo_message_id'] = str(row['id'])
                    db.execute('update kv set v=? where k=?', (json.dumps(job), key))
                    return
    capture_template_echo('amo', [lid], text)
    capture_template_echo('amo-contact', [cid], text)


def handover_echo(msg):
    if has_handover_text(msg.get('text')):
        return True
    mid = msg.get('messageId') or msg.get('id')
    if not mid or not re.fullmatch(UID, str(mid)):
        return False
    with database() as db:
        return bool(
            db.execute(
                "select 1 from kv where k like 'handover:%' and json_extract(v,'$.message_id')=? limit 1",
                (mid,),
            ).fetchone()
        )


def record_receipts(body):
    # Called synchronously before HTTP acknowledgement, including when the send
    # response has not arrived yet. Store only transport IDs, not chat content.
    for msg in body.get('messages') or []:
        if (
            isinstance(msg, dict)
            and msg.get('channelId') in WZ_CHANNELS.values()
            and msg.get('status') != 'error'
            and (msg.get('isEcho') is True or msg.get('status') in ('sent', 'delivered', 'read', 'outbound'))
        ):
            capture_template_echo(
                'wz', [msg.get('chatId'), (msg.get('contact') or {}).get('phone')], msg.get('text')
            )
    statuses = list(body.get('statuses') or [])
    statuses.extend(
        m
        for m in body.get('messages') or []
        if isinstance(m, dict) and m.get('status') in ('sent', 'delivered', 'read', 'error')
    )
    if not statuses:
        return
    with database() as db:
        db.execute('begin immediate')
        if not db.execute(
            "select 1 from kv where k like 'handover:%' and "
            "json_extract(v,'$.state') in ('requesting','waiting','sent','needs_review','reserve_tg','reserve_wa') limit 1"
        ).fetchone():
            return
        now = time.time()
        db.execute("delete from kv where k like 'receipt:%' and json_extract(v,'$.at')<?", (now - 7 * 86400,))
        for s in statuses:
            if not isinstance(s, dict):
                continue
            mid, status = s.get('messageId'), s.get('status')
            if not re.fullmatch(UID, str(mid or '')) or status not in ('sent', 'delivered', 'read', 'error'):
                continue
            key = 'receipt:' + mid
            old = db.execute('select v from kv where k=?', (key,)).fetchone()
            facts = json.loads(old[0]) if old else {}
            facts.update(at=now)
            facts[status] = True
            if status == 'error':
                err = s.get('error') or {}
                facts['code'] = str(err.get('error', '') if isinstance(err, dict) else '')[:100].upper()
            db.execute('insert or replace into kv values (?,?)', (key, json.dumps(facts)))


def one_phone(contact):
    numbers = set()
    for field in contact.get('custom_fields_values') or []:
        if field.get('field_code') != 'PHONE' and field.get('field_id') != 928609:
            continue
        for row in field.get('values') or []:
            val = str(row.get('value') or '').strip()
            if not re.fullmatch(r'[+()\d\s.-]+', val):
                return None
            digits = re.sub(r'\D', '', val)
            if len(digits) == 11 and digits.startswith('8'):
                digits = '7' + digits[1:]
            if not re.fullmatch(r'[1-9]\d{7,14}', digits):
                return None
            numbers.add(digits)
    return next(iter(numbers)) if len(numbers) == 1 else None


def recipient_matches(key, job, phone):
    if not phone or not job.get('number'):
        return False
    entity = Carrier().order(job['number'])
    if key != 'handover:' + entity['uuid'] or not delivery(entity)[2]:
        return False
    phones = (entity.get('recipient') or {}).get('phones') or []
    return len(phones) == 1 and one_phone({'custom_fields_values': [
        {'field_code': 'PHONE', 'values': [{'value': phones[0].get('number')}]}]}) == phone


def deal_contact(api, job):
    lead = crm(api, 'GET', f'leads/{job["lead"]}?with=contacts')
    if (
        lead.get('id') != job['lead']
        or lead.get('pipeline_id') != SALES
        or lead.get('is_deleted')
        or (not job.get('pilot') and (lead.get('status_id') != WON or source(lead) != job['number']))
    ):
        raise SyncError('sale_changed')
    cid = main_contact(lead)
    person = crm(api, 'GET', f'contacts/{cid}?with=leads')
    if person.get('id') != cid or (job.get('contact') and person['id'] != job['contact']):
        raise SyncError('contact_changed')
    return lead, person


def main_contact(lead):
    contacts = lead.get('_embedded', {}).get('contacts', [])
    main = [c['id'] for c in contacts if c.get('is_main') or len(contacts) == 1]
    if len(main) != 1:
        raise SyncError('no_unique_contact')
    return main[0]


def verify_group(api, members, number, cid=None):
    # Only a shared shipment AND the same primary CRM contact allow reuse of a chat.
    confirmed = {}
    for lid in sorted(members):
        lead = crm(api, 'GET', f'leads/{lid}?with=contacts')
        if not lead or source(lead) != number:
            continue  # a stale local binding after track replacement
        if (lead.get('id') != lid or not (active(lead) or closed_shipment(lead))
                or not shipment_candidate(lead) or linked_order(lead) == 'ambiguous'
                or get('hold:' + str(lid)) == number):
            raise SyncError('shared_track_conflict')
        owner = main_contact(lead)
        if cid is not None and owner != cid:
            raise SyncError('shared_track_conflict')
        cid = owner
        confirmed[lid] = lead
    return confirmed


def shipment_group(api, lead, cid, number):
    # A closed sibling can be outside the polling window. Search again before
    # every send, and require an exact match in the dedicated field.
    members = {lead['id']}
    members.update(lid for lid, state in tracked().items() if state.get('number') == number)
    for page in range(1, 101):
        data = crm(api, 'GET', f'leads?query={urllib.parse.quote(number)}&limit=250&page={page}')
        group = data.get('_embedded', {}).get('leads', [])
        members.update(q['id'] for q in group if q.get('pipeline_id') == SALES and source(q) == number)
        if not data.get('_links', {}).get('next') and len(group) < 250:
            break
    else:
        raise SyncError('incomplete_track_search')
    if len(members) == 1:
        return {lead['id']: lead}
    verified = verify_group(api, members, number, cid)
    if lead['id'] not in verified or fingerprint(verified[lead['id']]) != fingerprint(lead):
        raise SyncError('sale_changed')
    return verified


def talk_history(api, lid, cid, ignore=(), related=()):
    allowed = {lid, *related}
    talks = {}
    recipient_chats = collections.defaultdict(set)
    for page in range(1, 101):
        data = crm(api, 'GET', f'talks?filter[contact_id]={cid}&limit=100&page={page}')
        rows = data.get('_embedded', {}).get('talks', [])
        for t in rows:
            if t.get('contact_id') != cid:
                raise SyncError('talk_filter_mismatch')
            if t.get('source_id') in HANDOVER_CHANNELS and t.get('chat_id'):
                recipient_chats[t['source_id']].add(t['chat_id'])
            if (
                t.get('entity_id') in allowed
                and t.get('entity_type') in ('lead', 'leads')
                and t.get('chat_id')
                and t.get('source_id') in HANDOVER_CHANNELS
                and t.get('origin') == HANDOVER_CHANNELS[t['source_id']]
            ):
                talks[t['talk_id']] = t
        if not data.get('_links', {}).get('next') and len(rows) < 100:
            break
    else:
        raise SyncError('incomplete_talk_scan')
    if not talks:
        raise SyncError('no_previous_chat')
    # amo indexes chat events under the contact, then returns the linked lead.
    # Verify the actual lead and talk again for contacts with multiple orders.
    # amo may register the message a few seconds before the talk itself.
    # Matching still requires the exact talk, contact, lead and source.
    lower = max(0, min(int(t['created_at']) for t in talks.values()) - 60)
    upper = int(time.time())
    latest = {}
    inbound_ig = {}
    for typ in ('incoming_chat_message', 'outgoing_chat_message'):
        last_stamp = None
        for page in range(1, 101):
            data = crm(
                api,
                'GET',
                f'events?filter[entity][]=contact&filter[entity_id][]={cid}&filter[type]={typ}'
                f'&filter[created_at][from]={lower}&filter[created_at][to]={upper}&limit=100&page={page}',
            )
            rows = data.get('_embedded', {}).get('events', [])
            for e in rows:
                stamp = e['created_at']
                if e.get('type') != typ or (last_stamp is not None and stamp > last_stamp):
                    raise SyncError('message_history_order_unknown')
                last_stamp = stamp
                if e.get('linked_talk_contact_id') not in (None, cid):
                    raise SyncError('message_contact_mismatch')
                if e.get('entity_type') != 'lead' or e.get('entity_id') not in allowed:
                    continue
                for val in e.get('value_after') or []:
                    msg = val.get('message', {})
                    t = talks.get(msg.get('talk_id'))
                    if (
                        not t
                        or msg.get('origin') != t['origin']
                        or t.get('entity_id') != e.get('entity_id')
                        or (typ == 'outgoing_chat_message' and msg.get('id') in ignore)
                    ):
                        continue
                    marker = (stamp, t['talk_id'], str(msg.get('id') or ''))
                    if not marker[2]:
                        raise SyncError('message_identity_unknown')
                    old = latest.get(t['talk_id'])
                    if old is None or stamp > old[0]:
                        latest[t['talk_id']] = marker
                    if typ == 'incoming_chat_message' and t['source_id'] == IG:
                        inbound_ig[t['talk_id']] = max(stamp, inbound_ig.get(t['talk_id'], 0))
            if not data.get('_links', {}).get('next') and len(rows) < 100:
                break
            # Once the newest matching event and its timestamp ties are behind
            # us, older rows of this stream cannot change the chosen channel.
            if (
                latest
                and last_stamp < max(v[0] for v in latest.values())
                and (
                    typ == 'outgoing_chat_message'
                    or not any(t['source_id'] == IG for t in talks.values())
                    or all(tid in inbound_ig for tid, t in talks.items() if t['source_id'] == IG)
                )
            ):
                break
        else:
            raise SyncError('incomplete_message_history')
    if not latest:
        raise SyncError('no_verified_messages')
    newest = max(v[0] for v in latest.values())
    last = [v for v in latest.values() if v[0] == newest]
    if len(last) != 1:
        raise SyncError('ambiguous_last_chat')
    stamp, tid, mid = last[0]
    selected = talks[tid]['source_id']
    if len(recipient_chats[selected]) != 1:
        raise SyncError('multiple_recipient_chats')
    return {
        'lead': talks[tid]['entity_id'],
        'source': talks[tid]['source_id'],
        'talk': tid,
        'message': mid,
        'at': stamp,
        'ig_in': inbound_ig.get(tid, 0),
    }


def notes_for(api, lid):
    rows = []
    for page in range(1, 101):
        data = crm(api, 'GET', f'leads/{lid}/notes?filter[note_type]=common&limit=250&page={page}')
        part = data.get('_embedded', {}).get('notes', [])
        rows.extend(part)
        if not data.get('_links', {}).get('next') and len(part) < 250:
            return rows
    raise SyncError('incomplete_notes')


def handover_script(api):
    body = message_text(api, '{{contact.first_name}}')

    def send(text):
        return {
            'handler': 'send_external_message',
            'params': {
                'message': {'type': 'external', 'text': text},
                'recipient': {'type': 'main_contact', 'way_of_communication': 'last_active'},
                'channels': [{'id': IG}],
                'on_error': {'handler': 'goto', 'params': {'step': 1, 'type': 'question'}},
            },
        }

    finish = {'handler': 'goto', 'params': {'step': 0, 'type': 'finish'}}
    note = {
        'handler': 'action',
        'params': {'name': 'add_note', 'params': {'element_type': 2, 'note_type': 4, 'text': IG_REFUSAL}},
    }
    branches = [
        {
            'handler': 'condition',
            'params': {
                'term1': '{{contact.first_name}}',
                'term2': '',
                'operation': op,
                'result': [send(text)],
            },
        }
        for op, text in [('!=', body), ('=', message_text(api))]
    ]
    return {'0': {'question': branches + [finish]}, '1': {'question': [note, finish]}, 'conversation': False}


def handover_pilot(api, lid, cid, channel, pilot_id):
    # Only an explicitly requested CLI action may create a pilot; it never changes the deal stage.
    if channel not in HANDOVER_CHANNELS or not re.fullmatch(r'[A-Za-z0-9_-]{1,40}', pilot_id or ''):
        raise SyncError('invalid_pilot')
    key = 'handover:pilot-' + pilot_id
    existing = get(key)
    if existing:
        if (existing['lead'], existing['contact'], existing['history']['source']) != (lid, cid, channel):
            raise SyncError('pilot_identity_changed')
        return key
    stamp = int(time.time())
    job = {
        'state': 'ready',
        'lead': lid,
        'contact': cid,
        'pilot': True,
        'number': '',
        'created_at': stamp,
        'handed_at': stamp,
        'bot': (get('handover_bot') or {}).get('id'),
        'history': {'source': channel, 'ig_in': 0, 'message': 'pilot', 'at': stamp, 'talk': 0},
    }
    _, contact = deal_contact(api, job)
    if channel == IG:
        hist = talk_history(api, lid, cid)
        if hist['source'] != IG:
            raise SyncError('no_exact_instagram_conversation')
        job['history'] = hist
    with database() as db:
        db.execute('insert or ignore into kv values (?,?)', (key, json.dumps(job)))
    return key


def crm_ticket(api, key, job):
    state = job['state']
    labels = {
        'delivered': 'доставлено',
        'needs_review': 'нужна проверка',
        'skipped': 'пропуск',
        'sent': 'отправлено',
        'waiting': 'принято сервисом',
    }
    if state not in labels or job.get('noted_state') == state:
        return
    channel = {IG: 'Instagram', TG: 'Telegram', WA: 'WhatsApp'}.get(job.get('channel'), 'канал не выбран')
    text = f'СДЭК 2MY · {channel} · {labels[state]}.'
    reasons = {
        'instagram_receipt_unconfirmed': 'Проверь переписку в Instagram. Квитанции о результате пока нет.',
        'instagram_bot_accepted': 'amoCRM приняла запрос на запуск сценария.',
        'delivery_unconfirmed': 'Квитанция о доставке пока не получена.',
        'provider_sent': 'Мессенджер подтвердил отправку.',
        'provider_receipt': 'Получена квитанция мессенджера.',
        'late_provider_receipt': 'Получена запоздалая квитанция мессенджера.',
        'no_verified_phone': 'У основного контакта нет однозначного номера телефона.',
        'dialog_or_phone_changed': 'После первой попытки изменились переписка или номер.',
        'conflicting_telegram_receipts': 'Пришли противоречивые квитанции Telegram. Проверь диалог.',
        'whatsapp_first_contact_consent_unconfirmed': 'Проверь согласие на первое сообщение в WhatsApp.',
        'other_fresh_deal_may_be_promoted': 'У контакта есть другая новая сделка. Проверь её этап и переписку.',
        'late_handover': 'После вручения прошло больше суток.',
        'shared_track_conflict': 'У сделок с одним треком различаются получатели или условия доставки.',
        'no_verified_telegram_chat': 'Нет однозначного Telegram ID или подтверждённого номера получателя СДЭК.',
        'no_verified_messages': 'Переписка есть, но сообщения по этой накладной не подтверждены.',
        'no_previous_chat': 'У основного контакта нет подтверждённой переписки по заказу.',
        'multiple_recipient_chats': 'У контакта несколько диалогов в этом канале. Уточни получателя.',
        'other_unresolved_instagram_attempt': 'В этой сделке есть незавершённая отправка в Instagram.',
        'handover_text_already_seen': 'В переписке уже найден этот шаблон.',
        'provider_result_unknown': 'Сервис не подтвердил результат. Проверь переписку перед повтором.',
    }
    if job.get('reason'):
        text += ' ' + reasons.get(job['reason'], str(job['reason']))
    channels = {IG: 'Instagram', TG: 'Telegram', WA: 'WhatsApp'}
    for source, attempt in (job.get('attempts') or {}).items():
        prior = int(source)
        if prior == job.get('channel') or not (attempt.get('refusal_note') or attempt.get('reason') in RECIPIENT_ERRORS):
            continue
        stamp = dt.datetime.fromtimestamp(attempt['started_at'], MSK).strftime('%d.%m %H:%M')
        text += f' {channels[prior]}, {stamp} МСК: отказ по предыдущей попытке.'
    text += ' [' + key + ':' + state + ']'
    notes = notes_for(api, job['lead'])
    if not any(n.get('params', {}).get('text') == text for n in notes):
        # A lost response can be reconciled by the exact marker on a later read.
        if job.get('note_attempt_state') == state:
            return
        if not move_notice(key, job['lead'], state, state, note_attempt_state=state):
            return
        crm(api, 'POST', f'leads/{job["lead"]}/notes', [{'note_type': 'common', 'params': {'text': text}}])
    move_notice(key, job['lead'], state, state, noted_state=state)


def publish_handover_states(api):
    with database() as db:
        rows = db.execute(
            "select k,v from kv where k like 'handover:%' and "
            "json_extract(v,'$.state') in ('delivered','needs_review','skipped','sent','waiting') "
            "and coalesce(json_extract(v,'$.noted_state'),'')!=json_extract(v,'$.state') "
            "and coalesce(json_extract(v,'$.note_retry_at'),0)<=? limit 10",
            (time.time(),),
        ).fetchall()
    for key, val in rows:
        job = json.loads(val)
        try:
            crm_ticket(api, key, job)
        except (OSError, ValueError, SyncError):
            pass
        move_notice(key, job['lead'], job['state'], job['state'], note_retry_at=time.time() + 300)


def bind_handover(api, bot_id):
    bot = crm(api, 'GET', f'bots/{bot_id}')
    if (
        not bot_id
        or bot.get('id') != bot_id
        or bot.get('name') != HANDOVER_NAME
        or bot.get('settings', {}).get('active') is not True
    ):
        raise SyncError('unexpected_handover_bot')
    old = get('handover_bot', {})
    if old.get('id') not in (None, bot_id):
        raise SyncError('different_handover_bot_already_bound')
    if not old:
        put('handover_bot', {'id': bot_id, 'since': time.time(), 'mode': 'pilot'})


def next_attempt(api, key, job):
    lid, state = job['lead'], job['state']

    def move(new, **kw):
        return move_notice(key, lid, state, new, **kw)

    if state in ('requesting', 'stage_pending'):
        if time.time() - job.get('started_at', job['created_at']) >= 180:
            move('needs_review', reason='unknown_after_interruption')
        return
    channel = job.get('channel')
    late_ig = (state == 'needs_review' and channel == IG
               and job.get('reason') == 'instagram_receipt_unconfirmed'
               and time.time() - job['handed_at'] <= NOTICE_AGE)
    if state == 'needs_review' and not late_ig:
        receipt = get('receipt:' + job['message_id'], {}) if job.get('message_id') else {}
        if receipt.get('delivered') or receipt.get('read'):
            move('delivered', reason='late_provider_receipt')
        return
    if state in ('waiting', 'sent') or late_ig:
        if channel == IG:
            notes = notes_for(api, lid)
            matches = [
                n
                for n in notes
                if n.get('entity_id') == lid
                and n.get('id', 0) > job['note_floor']
                and n.get('created_at', 0) >= job['started_at'] - 2
                and n.get('params', {}).get('text') == IG_REFUSAL
                and n.get('created_by') == 0
            ]
            if (
                len(matches) == 1
                and job['history'].get('ig_in')
                and job['started_at'] - job['history']['ig_in'] > 86400
            ):
                move('reserve_tg', reason='instagram_send_refused', refusal_note=matches[0]['id'])
            elif matches:
                move('needs_review', reason='instagram_failure_outside_reserve_rule')
            elif state == 'waiting' and time.time() - job['started_at'] > 1800:
                move('needs_review', reason='instagram_receipt_unconfirmed')
            return
        receipt = get('receipt:' + job['message_id'], {})
        if receipt.get('delivered') or receipt.get('read'):
            move('delivered', reason='provider_receipt')
        elif receipt.get('error'):
            next_state = (
                'reserve_wa'
                if channel == TG
                and job.get('reserve')
                and not receipt.get('sent')
                and receipt.get('code') in RECIPIENT_ERRORS
                else 'needs_review'
            )
            move(next_state, reason=receipt.get('code') or 'provider_error')
        elif receipt.get('sent') and state == 'waiting':
            move('sent', reason='provider_sent')
        elif time.time() - job['started_at'] > NOTICE_AGE:
            move('needs_review', reason='delivery_unconfirmed')
        return
    if time.time() - job['handed_at'] > NOTICE_AGE:
        move('needs_review', reason='late_handover')
        return
    if job.get('order') == 'ambiguous':
        move('needs_review', reason='ambiguous_sales_order')
        return
    lead, person = deal_contact(api, job)
    if not job.get('pilot') and (not closed_shipment(lead) or linked_order(lead) != job.get('order', '')):
        move('needs_review', reason='shipping_method_or_order_changed')
        return
    if job.get('pilot'):
        # A specifically authorized internal recipient and route; never chosen by live customers.
        hist = job['history']
    else:
        known_attempts = [job, *(job.get('attempts') or {}).values()]
        own_messages = {
            attempt[field] for attempt in known_attempts for field in ('message_id', 'amo_message_id')
            if attempt.get(field)
        }
        group = shipment_group(api, lead, person['id'], job['number'])
        hist = talk_history(api, lid, person['id'], own_messages, group)
        if hist['lead'] != lid:
            if state != 'ready' or job.get('attempts'):
                move('needs_review', reason='dialog_or_phone_changed')
                return
            selected = group[hist['lead']]
            if selected['status_id'] != WON:
                move('ready', retry_at=time.time() + 60, reason='waiting_for_linked_sale')
                return
            # Rebind this same reservation before any POST. Bot echoes and
            # fallback decisions must refer to the deal owning the conversation.
            if not move('ready', lead=selected['id'], order=linked_order(selected),
                        contact=person['id'], original_lead=lid):
                return
            lid = selected['id']
            job = get(key)
    reserve = state in ('reserve_tg', 'reserve_wa')
    phone = one_phone(person)
    if reserve and (hist != job['history'] or phone != job.get('phone')):
        move('needs_review', reason='dialog_or_phone_changed')
        return
    if reserve and not phone:
        move('skipped', reason='no_verified_phone')
        return
    channel = {'reserve_tg': TG, 'reserve_wa': WA}.get(state, hist['source'])
    if not job.get('pilot'):
        if any(
            get(echo_key(kind, ident), 0) >= job['handed_at']
            for kind, ident in [('wz', phone), ('amo', lid), ('amo-contact', person['id'])]
            if ident
        ):
            move('needs_review', reason='handover_text_already_seen')
            return
        for link in person.get('_embedded', {}).get('leads', []):
            if link['id'] == lid:
                continue
            other = fresh(api, link['id'])
            if other.get('status_id') in (88727570, 80719358):
                move('needs_review', reason='other_fresh_deal_may_be_promoted')
                return
    text = message_text(api, person.get('first_name'))
    args = {
        'channel': channel,
        'contact': person['id'],
        'history': hist,
        'phone': phone,
        'reserve': reserve,
        'started_at': int(time.time()),
        'reason': None,
    }
    if channel == IG:
        args['note_floor'] = max((n['id'] for n in notes_for(api, lid)), default=0)
        if not job.get('bot'):
            move('needs_review', reason='instagram_bot_missing')
            return
    else:
        data = {
            'channelId': WZ_CHANNELS[channel],
            'chatType': 'telegram' if channel == TG else 'whatsapp',
            'text': text,
            'clearUnanswered': False,
            'crmMessageId': '2my:' + key + ':' + str(channel),
        }
        if channel == TG and not reserve:
            ids = {
                str(v['value'])
                for f in person.get('custom_fields_values') or []
                if f.get('field_id') == 936125
                for v in f.get('values') or []
            }
            if len(ids) == 1 and re.fullmatch(r'[1-9]\d{3,19}', next(iter(ids))):
                data['chatId'] = ids.pop()
            elif not ids and not job.get('pilot') and recipient_matches(key, job, phone):
                data['phone'] = phone
            else:
                move('needs_review', reason='no_verified_telegram_chat')
                return
        elif phone:
            if channel == WA and reserve and not (job.get('pilot') or whatsapp_consent(api, job, phone)):
                move('needs_review', reason='whatsapp_first_contact_consent_unconfirmed')
                return
            data['phone' if channel == TG else 'chatId'] = phone
        else:
            move('skipped', reason='no_verified_phone')
            return
    if not move('requesting', **args):
        return
    try:
        if channel == IG:
            code, response = api.req(
                'POST', f'/api/v4/bots/{job["bot"]}/run', {'entity_id': lid, 'entity_type': 'leads'}
            )
            if code == 202:
                move_notice(key, lid, 'requesting', 'waiting', reason='instagram_bot_accepted')
                return
        else:
            code, response = wz_request('POST', 'message', data)
            if code in (200, 201) and re.fullmatch(UID, str(response.get('messageId') or '')):
                move_notice(key, lid, 'requesting', 'waiting', message_id=response['messageId'])
                return
        err = str(response.get('error') or '') if isinstance(response, dict) else ''
        new = (
            'reserve_wa'
            if reserve and channel == TG and code in (400, 404, 422) and err.upper() in RECIPIENT_ERRORS
            else 'needs_review'
        )
        move_notice(key, lid, 'requesting', new, http=code, reason=err[:100] or 'provider_refused_or_unknown')
    except (OSError, ValueError, SyncError):
        move_notice(key, lid, 'requesting', 'needs_review', reason='provider_result_unknown')


def dispatch_handovers(api):
    config = get('handover_bot') or {}
    with database() as db:
        rows = db.execute(
            "select k,v from kv where k like 'handover:%' and (json_extract(v,'$.state') in "
            "('stage_pending','ready','requesting','waiting','sent','reserve_tg','reserve_wa') or "
            "(json_extract(v,'$.state')='needs_review' and ((json_extract(v,'$.message_id') is not null "
            "and json_extract(v,'$.started_at')>strftime('%s','now')-604800) or "
            "(json_extract(v,'$.reason')='instagram_receipt_unconfirmed' and "
            "json_extract(v,'$.handed_at')>=strftime('%s','now')-86400)))) "
            "and coalesce(json_extract(v,'$.retry_at'),0)<=? order by coalesce(json_extract(v,'$.retry_at'),0),rowid limit 25",
            (time.time(),),
        ).fetchall()
    for key, value in rows:
        job = json.loads(value)
        state = job['state']
        if (
            state in ('ready', 'reserve_tg', 'reserve_wa')
            and not job.get('pilot')
            and config.get('mode') != 'live'
        ):
            continue
        if state not in ('ready', 'reserve_tg', 'reserve_wa'):
            move_notice(key, job['lead'], state, state, retry_at=time.time() + 60)
        try:
            next_attempt(api, key, job)
        except (SyncError, OSError, ValueError, KeyError) as exc:
            reason = exc.code if isinstance(exc, SyncError) else 'source_read_failed'
            transient = reason in (
                'amo_unavailable',
                'cdek_unavailable',
                'cdek_http_429',
                'amo_http_0',
                'source_read_failed',
                'amo_http_429',
            ) or reason.startswith(('amo_http_5', 'cdek_http_5'))
            move_notice(
                key,
                job['lead'],
                state,
                state if transient else 'needs_review',
                reason=reason,
                retry_at=time.time() + 120,
            )


def managed_values(saved):
    return {int(k): v for k, v in saved.items() if int(k) in OUTPUT}


def sync_one(api, carrier, lead, duplicates, apply):
    lid = lead['id']
    state = get(lid, {})
    closed = closed_shipment(lead)
    if not active(lead) and not closed:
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
            if fields(lead).get(TRACK, '') != number or not (active(lead) or closed_shipment(lead)):
                raise SyncError('source_changed')
            closed = closed_shipment(lead)
            vals = fields(lead)
        state, owned = {}, {}
    if not number:
        if apply and state.get('watch'):
            put(lid, {'number': '', 'watch': False})
        return 'empty'
    if closed and state.get('finished') == number and not state.get('watch'):
        return 'unchanged'
    if not re.fullmatch(r'[0-9]{5,20}', number) or number in duplicates:
        raise SyncError('duplicate_or_invalid_track')
    uid, handed_at, target = desired(carrier, lid, number, owned)
    handed = handed_at is not None
    if state.get('uuid') and state['uuid'] != uid:
        raise SyncError('shipment_identity_changed')
    config = get('handover_bot') or {}
    if closed and handed and (config.get('mode') != 'live' or handed_at < config['since']):
        # Historical delivery. No CRM edits and no catch-up message.
        if apply:
            put(lid, dict(state, number=number, uuid=uid, stage=WON, watch=False, finished=number,
                          error=None, pending={}))
        return 'historical'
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
    eligible = handed and not before_sale and get('hold:' + str(lid)) != number
    won = eligible and not closed
    if apply:
        state.update(number=number, uuid=uid, owned=owned, pending=changes, watch=True)
        put(lid, state)
        notice = None
        if (eligible and config.get('mode') == 'live' and handed_at >= config['since']
                and shipment_candidate(lead)):
            notice = ('handover:' + uid, {'state': 'stage_pending', 'lead': lid, 'number': number,
                      'bot': config['id'], 'order': linked_order(lead), 'handed_at': handed_at, 'created_at': int(time.time())})
        write_changes(api, lead, changes, won, notice)
        owned.update(changes)
        done = won or (closed and handed)
        put(lid, dict(state, owned=owned, pending={}, watch=not done, finished=number if done else None,
                      stage=WON if won else lead['status_id'],
                      error='delivery_predates_lead' if before_sale else None))
    return ('won' if won else 'fields') if changes or won else 'unchanged'


EVENT_WRITE = threading.Lock()


def enqueue(ids):
    if not ids:
        return
    # Serialize short writes within this process instead of competing for
    # SQLite's writer lock during bursts. Acknowledge only after commit.
    with EVENT_WRITE, database() as db:
        db.executemany('insert into events values (?,1) on conflict(lead) do update set revision=revision+1',
                       [(i,) for i in set(ids) if type(i) is int and i > 0])


def batch(api, carrier, stages, hourly, apply):
    with database() as db:
        events = dict(db.execute('select lead,revision from events order by rowid limit 250'))
    if not hourly and not events:
        return {}
    watched = tracked()
    scan_at = int(time.time())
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
    closed = closed_shipments(api, scan_at) if hourly else {}
    groups = collections.defaultdict(set)
    for lid, number in indexed.items():
        groups[number].add(lid)
    for lid, lead in {**closed, **candidates}.items():
        if closed_shipment(lead):
            groups[source(lead)].add(lid)
    for lid, saved in watched.items():
        if saved.get('number') and (saved.get('stage') == WON or saved.get('watch')):
            groups[saved['number']].add(lid)
    dup = set()
    ids = set(events)
    if hourly:
        ids.update(indexed)
        ids.update(lid for lid, lead in closed.items() if watched.get(lid, {}).get('finished') != source(lead))
        ids.update(k for k, s in watched.items() if s.get('watch'))
    for number, members in groups.items():
        if len(members) > 1 and ids.intersection(members):
            try:
                verify_group(api, members, number)
            except SyncError as exc:
                if exc.code not in ('shared_track_conflict', 'no_unique_contact'):
                    raise
                dup.add(number)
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
                lead = candidates.get(lid) or closed.get(lid) or fresh(api, lid)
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
            put('closed_scan', scan_at)
    return result

def record_poll(slot, result):
    # The worker owns an exclusive lock. Commit the checkpoint and its evidence together.
    with database() as db:
        row = db.execute("select v from kv where k='poll_history'").fetchone()
        history = json.loads(row[0]) if row else []
        history = [item for item in history if item['slot'] != slot]
        failures=sum(reason in ('cdek_unavailable','amo_unavailable') or 'http_5' in reason or 'http_429' in reason
                     for reason in result['issues'].values())
        history.append({'reachable': not failures or failures < result['checked'], 'slot': slot, 'at': result['at'], 'checked': result['checked'],
                        'issues': len(result['issues'])})
        db.executemany('insert or replace into kv values (?,?)',
                       [('poll_history', json.dumps(history[-96:])), ('completed_poll', json.dumps(slot))])


def poll_status():
    history = get('poll_history', [])
    successful = [row['at'] for row in history if row.get('reachable',True)]
    return {'interval_seconds': POLL_SECONDS, 'history': history[-8:],
            'overdue': not successful or time.time()-successful[-1]>=2*POLL_SECONDS,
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
        try:
            handler._json(200, {'ok': True})
        except (BrokenPipeError, ConnectionResetError):
            print('CDEK hook: disconnected after commit', flush=True)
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
                                            'handover-script', 'bind-handover', 'handover-status', 'poll-status','handover-pilot','pause-handover','enable-handover','handover-preview'])
    parser.add_argument('--lead', type=int)
    parser.add_argument('--bot-id', type=int)
    parser.add_argument('--contact', type=int)
    parser.add_argument('--channel', choices=['instagram','telegram','whatsapp'])
    parser.add_argument('--pilot-id')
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
                                               "and json_extract(v,'$.state') in ('needs_review','skipped','stage_pending','requesting') order by rowid desc limit 100")
                      for j in [json.loads(raw)]]
        print(json.dumps({'bot': get('handover_bot'), 'counts': counts, 'issues': issues}))
        return
    if args.command == 'pause-handover':
        config=get('handover_bot') or {}
        if config:
            put('handover_bot',dict(config,mode='paused'))
        return
    api, carrier = amo_client(), Carrier()
    if args.command in ('enable-handover','handover-pilot','handover-preview'):
        if crm(api,'GET','account').get('id')!=ACCOUNT:
            raise SyncError('unexpected_account')
        if args.command=='enable-handover':
            cfg=get('handover_bot') or {}
            if not cfg.get('id'):
                raise SyncError('bot_missing')
            if cfg.get('mode')!='live':
                put('handover_bot',dict(cfg,mode='live',since=time.time()))
        elif args.command=='handover-preview':
            lead,contact=deal_contact(api,{'lead':args.lead,'pilot':True})
            print(json.dumps(talk_history(api,lead['id'],contact['id'])))
        else:
            key=handover_pilot(api,args.lead,args.contact,{'instagram':IG,'telegram':TG,'whatsapp':WA}.get(args.channel),args.pilot_id)
            print(key)
        return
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
        def messaging_worker():
            client=amo_client()
            while True:
                try:
                    dispatch_handovers(client)
                    publish_handover_states(client)
                    report_missing_tracks(client)
                except Exception as exc:
                    print('Messaging retry:',type(exc).__name__,flush=True)
                time.sleep(5)
        threading.Thread(target=messaging_worker,daemon=True).start()
        while True:
            slot = int(time.time() // POLL_SECONDS)
            full = get('completed_poll') != slot or not get('closed_scan')
            try:
                if full:
                    stages = catalog(api)
                result = batch(api, carrier, stages, full, True)
                if full:
                    record_poll(slot, result)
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
