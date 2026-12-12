"""MANSBAND campaign ledger. Default disabled, pilot restricted to explicit IDs.

At-most-once provider claims; ambiguous outcomes require operator reconciliation.
Campaign identity survives template changes and CRM pipeline movement.
"""
from __future__ import annotations
from collections import Counter, defaultdict
import csv
import hashlib
import io
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone, date
from pathlib import Path
from zoneinfo import ZoneInfo
import httpx
from sqlalchemy import Integer, String, JSON, DateTime, Boolean, UniqueConstraint, select, text, func, case, or_
from sqlalchemy.orm import Mapped, mapped_column
from app.models import Base
from app.database import get_engine, get_session_factory
from app.pipeline_guard import migration_blocked

MSK = ZoneInfo('Europe/Moscow')
CAMPAIGN = 'collection-2026-11-10'
LOCK = 674001944
SHEET = 'https://docs.google.com/spreadsheets/d/1l9x4zC_AsiKZXcSRyraqfd36HHvepKZwHyyD8doSXLQ/export?format=csv&gid=0'
OWNERS = {'Нина':14292162, 'Ангелина':14077886}
ABSENT = {'CHANNEL_TGAPI_PHONE_NOT_OCCUPIED', 'CHANNEL_MAX_PHONE_NOT_OCCUPIED'}
ADDRESS_ERRORS = ABSENT | {'BAD_CONTACT'}
SUCCESS = {'sent','delivered','read'}
# These records stay visible for review. No new send is authorized for them.
PERSON_ATTENTION = (
    'ambiguous_crm_contacts', 'channel_not_active', 'photo_delay_exceeded', 'photo_next_day_forbidden',
    'interrupted_or_unknown_send', 'network_result_unknown', 'provider_confirmation_missing',
    'provider_bad_contact', 'provider_result_unknown', 'late_text_confirmation', 'contact_phone_changed', 'campaign_stage_changed',
    'collection_route_unavailable', 'offer_expired',
    'no_safe_campaign_chat', 'campaign_chat_binding_changed', 'campaign_text_field_in_use',
    'campaign_text_layout_mismatch', 'campaign_text_readback_mismatch', 'campaign_exact_text_already_claimed',
)
BUNDLE_STATES = ('prepared', 'pending', 'inflight', 'photo_ready', 'crm_inflight')
ACCOUNT_ERRORS = {'SPAM', 'MESSAGES_IS_SPAM', 'CHANNEL_BLOCKED', 'CHANNEL_LIMIT_EXCEEDED'}
PLAN_START = date(2026, 12, 2)
HUNDRED_PLAN_START = date(2026, 12, 4)
PREVIOUS_RECIPIENT_TARGET = 70
DAILY_RECIPIENT_TARGET = 100
MAX_ONLY_START = date(2026, 12, 12)
OFFER_END = date(2026, 12, 31)
PHOTO_TIMEOUT = httpx.Timeout(25, read=90)
DEAL_ROUTING = 'collection-deal-routing'
NATIVE_TEXT = 'campaign_deal_text'

def account_halt(db):
    row=db.get(Control,'campaign-halt',populate_existing=True)
    if row and row.data.get('reason')=='channel_not_active':return None
    return row

def dismiss_person_halt(db):
    row=db.get(Control,'campaign-halt')
    if not row or row.data.get('reason')!='channel_not_active':return
    db.delete(row);db.commit()
    notice(db,'person-halt-channel_not_active','MANSBAND · Рассылка от 11.11\nОбщая остановка снята.\nКанал был недоступен у одной сделки, эта сделка остаётся в проблемах.\nОстальным отправка продолжится в своём окне.\nУже отправленный текст повторно не уходит.')

def now(): return datetime.now(timezone.utc)
def aware(x): return x.replace(tzinfo=timezone.utc) if x.tzinfo is None else x
def campaign_windows(day, cap=0):
    if day >= HUNDRED_PLAN_START and cap > PREVIOUS_RECIPIENT_TARGET:
        # Nine daytime hours fit 100 starts without shortening the five-minute gap.
        return ((9,14),(16,20)) if day.weekday()<4 else ((10,19),)
    if day.weekday()<4:return ((9,14),(17,18),(19,20))
    if day.weekday()==4:return ((10,14),(16,18))
    return ((10,14),(17,19))

def in_campaign_window(stamp, cap=0, *, starting=False):
    local=stamp.astimezone(MSK)
    for start,end in campaign_windows(local.date(), cap):
        if start<=local.hour<end:
            return not (starting and local.hour==end-1 and local.minute>=59)
    return False

def offer_closed(stamp):
    # Both schedules finish at 20:00 Moscow on Thursday 31 December.
    return stamp >= datetime.combine(OFFER_END, datetime.min.time(), MSK) + timedelta(hours=20)


def outbound_account(db, stamp):
    """None denotes the historical routing rules. An empty account fails closed."""
    if stamp.astimezone(MSK).date() < MAX_ONLY_START:
        return None
    from app.reservation_reminders import ReminderSettings
    routing = db.get(Control, DEAL_ROUTING)
    channel = ((routing.data.get('channels') or {}).get('max') or {}) if routing else {}
    account = channel.get('channel')
    configured = ReminderSettings().max_channel
    if (not account or not (routing.data.get('enabled') or routing.data.get('test_lead_id'))
            or not channel.get('source') or not channel.get('bot') or (configured and configured != account)):
        return ''
    return account


def outbound_routes(j, account):
    """Project original indexes. A verified first-contact phone may append one MAX route."""
    routes = j.snapshot.get('routes') or []
    start = j.snapshot.get('next_route_position', 0)
    if account is None:
        return list(enumerate(routes))[start:]
    if not account or not isinstance(start, int) or not 0 <= start <= len(routes):
        return []
    matches = [(i, route) for i, route in enumerate(routes) if route.get('transport') == 'max'
               and route.get('channelId') == account and route.get('recipient')]
    if matches:
        # One account, one destination, one attempt. Never try a second MAX identity.
        if len(matches) != 1 or matches[0][0] < start:
            return []
        address = matches[0][1]['recipient']
        if not (address.get('chatId') or (address.get('phone') and key(address['phone']) == j.person)):
            return []
        return matches
    number = phone(j.snapshot.get('phone', ''))
    if number and 10 <= len(number) <= 15 and key(number) == j.person:
        return [(len(routes), {'transport':'max', 'channelId':account, 'recipient':{'phone':number}})]
    return []


def phone(x):
    x = re.sub(r'\D','',str(x))
    return '7'+x[1:] if len(x)==11 and x.startswith('8') else x

def key(x): return hashlib.sha256(phone(x).encode()).hexdigest()

class Recipient(Base):
    __tablename__ = 'campaign_recipient'
    __table_args__ = (UniqueConstraint('campaign','person'),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    campaign: Mapped[str] = mapped_column(String(80), default=CAMPAIGN)
    person: Mapped[str] = mapped_column(String(64), index=True)
    contact_id: Mapped[int] = mapped_column(Integer, default=0)
    lead_id: Mapped[int] = mapped_column(Integer, default=0)
    segment: Mapped[int] = mapped_column(Integer)
    test: Mapped[bool] = mapped_column(Boolean, default=True)
    state: Mapped[str] = mapped_column(String(32), default='prepared')
    reason: Mapped[str] = mapped_column(String(100), default='')
    snapshot: Mapped[dict] = mapped_column(JSON)
    due_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: now())
    sent_at: Mapped[datetime|None] = mapped_column(DateTime(timezone=True), nullable=True)
    replied_at: Mapped[datetime|None] = mapped_column(DateTime(timezone=True), nullable=True)
    classification: Mapped[str] = mapped_column(String(30), default='')
    moved: Mapped[bool] = mapped_column(Boolean, default=False)

class Part(Base):
    __tablename__ = 'campaign_part'
    __table_args__ = (UniqueConstraint('recipient_id','position','kind'),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    recipient_id: Mapped[int] = mapped_column(Integer, index=True)
    position: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(10))
    state: Mapped[str] = mapped_column(String(24))
    message_id: Mapped[str] = mapped_column(String(100), default='', index=True)
    crm_id: Mapped[str] = mapped_column(String(100), unique=True)
    reason: Mapped[str] = mapped_column(String(100), default='')
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: now())

class ResponseEvent(Base):
    __tablename__ = 'campaign_response'
    id: Mapped[str] = mapped_column(String(100), primary_key=True)
    recipient_id: Mapped[int] = mapped_column(Integer, index=True)
    classification: Mapped[str] = mapped_column(String(30))
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True))

class Control(Base):
    __tablename__ = 'campaign_control'
    id: Mapped[str] = mapped_column(String(100), primary_key=True)
    data: Mapped[dict] = mapped_column(JSON)

class Notification(Base):
    __tablename__ = 'campaign_notification'
    id: Mapped[str] = mapped_column(String(100), primary_key=True)
    body: Mapped[str] = mapped_column(String(4000))
    sent: Mapped[bool] = mapped_column(Boolean, default=False)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: now())

class Purchase(Base):
    __tablename__ = 'campaign_purchase'
    id: Mapped[str] = mapped_column(String(120), primary_key=True)
    recipient_id: Mapped[int] = mapped_column(Integer, index=True)
    evidence: Mapped[dict] = mapped_column(JSON)
    linked: Mapped[bool] = mapped_column(Boolean, default=False)
    amount_kopecks: Mapped[int] = mapped_column(Integer)
    refund_kopecks: Mapped[int] = mapped_column(Integer, default=0)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True))

ASSET_NAME = 'campaign-bc57fcda6de49e50e314.jpg'
ASSET_SHA256 = 'bc57fcda6de49e50e3146c50c6c06c18b9b83e667f78b5afbf34f101f280e692'
from fastapi import APIRouter
from fastapi.responses import FileResponse
router = APIRouter()
@router.get('/certificate-files/'+ASSET_NAME)
def campaign_image():
    return FileResponse(Path(__file__).parent/'assets'/ASSET_NAME, media_type='image/jpeg')

TABLES = [x.__table__ for x in (Recipient,Part,ResponseEvent,Control,Notification,Purchase)]

def init(): Base.metadata.create_all(get_engine(), tables=TABLES)

def classify(value):
    t = re.sub(r'\s+',' ',str(value or '').lower().replace('ё','е')).strip()
    if any(x in t for x in ('не пишите','не присылайте','удалите мой номер','отпишите','отписаться',
                            'перестаньте писать','не хочу получать рассыл','не хочу получать сообщен')) or re.fullmatch(r'стоп[.! ]*',t): return 'unsubscribe'
    if t.startswith('=== system wz ==='): return 'review'
    refusal = any(x in t for x in ('не нужно','не актуально','неактуально','не интересно','неинтересно','не планирую','пока не надо','спасибо не надо','не хочу'))
    interest = bool(re.search(r'\b(размер\w*|цен[ауые]|стоимость|доставк\w*|наличи\w*|примерк\w*|записаться|подберите|адрес|купить|хочу|сколько стоит|где (?:вас найти|вы находитесь)|как (?:оформить заказ|заказать))\b',t.replace('не хочу','')))
    if refusal and interest: return 'review'
    if refusal: return 'refusal'
    if interest: return 'interest'
    return 'review'

def parse_templates(source):
    parts = re.split(r'### \*\*Вариант (\d+)\*\*\s*',source)
    result = {int(parts[i]):re.sub(r'\\([!_&:.])',r'\1',parts[i+1]).strip() for i in range(1,len(parts),2)}
    if set(result)!=set(range(1,16)): raise ValueError('expected_15_source_templates')
    return result

def render(template, name, segment, stamp, neutral=False):
    if not 1 <= segment <= 6: raise ValueError('invalid_segment')
    result=template.replace('{ссылка}',f'https://mansband.ru/?utm_source=sms&utm_medium=phon&utm_campaign=auditor_{segment}')
    if not name.strip():
        result='Здравствуйте!\n'+result.split('\n',1)[1]
    else: result=result.replace('{Имя}',name.strip())
    greeting='Здравствуйте' if neutral else ('Добрый вечер' if stamp.astimezone(MSK).hour>=18 else 'Добрый день')
    result=result.replace('Добрый день',greeting).replace('добрый день',greeting.lower())
    # Owner-approved formatting: blank line after the campaign link.
    result=re.sub(r'(https://mansband\.ru/\?utm_source=sms&utm_medium=phon&utm_campaign=auditor_[1-6])[^\S\n]*\n+',r'\1\n\n',result)
    if '{' in result or '}' in result: raise ValueError('unfilled_placeholder')
    return '\n'.join(line.rstrip() for line in result.splitlines())

def duty(stamp):
    r=httpx.get(SHEET,follow_redirects=True,timeout=20);r.raise_for_status()
    rows=list(csv.reader(io.StringIO(r.text)))
    if len(rows)<3 or rows[1][:4]!=['Дата','День','Нина','Ангелина']: raise ValueError('shift_headers_changed')
    matches=[x for x in rows[2:] if x and x[0]==stamp.astimezone(MSK).strftime('%d.%m.%Y')]
    if len(matches)!=1: raise ValueError('shift_date_missing_or_duplicate')
    chosen=[rows[1][i] for i in (2,3) if len(matches[0])>i and matches[0][i].upper()=='TRUE']
    if len(chosen)!=1: raise ValueError('shift_not_unique')
    return OWNERS[chosen[0]]

def notice(db, identity, body):
    if db.get(Notification,identity) is None: db.add(Notification(id=identity,body=body))
    db.commit()

def stop(db,j,reason):
    if j.state == 'attention' and j.reason == reason[:100]:
        return
    j.state,j.reason='attention',reason[:100];db.commit()
    notice(db,f'contact-{j.id}-{reason}'[:100],f'MANSBAND · Рассылка от 11.11\nТребует проверки: {reason}\nОтправка контакту остановлена.\nДействие: проверить результат, не повторять вслепую.\nhttps://mansband.amocrm.ru/leads/detail/{j.lead_id}\n{now().astimezone(MSK):%d.%m %H:%M} МСК')

def record_messages(db,body):
    for msg in body.get('messages') or []:
        mid=str(msg.get('messageId') or '')
        if msg.get('isEcho') is not True or not mid or len(mid)>100:continue
        try:stamp=datetime.fromisoformat(str(msg['dateTime']).replace('Z','+00:00'))
        except (KeyError,ValueError):continue
        if stamp.tzinfo is None:continue
        from sqlalchemy.dialects.postgresql import insert
        usage = insert(ChannelUsage).values(id=mid,channel=str(msg.get('channelId','')),
                                            transport=str(msg.get('chatType','')),at=stamp)
        db.execute(usage.on_conflict_do_nothing(index_elements=['id']))
        db.commit()
    for m in body.get('messages') or []:
        if m.get('isEcho') is True and m.get('messageId') and m.get('chatId'):
            p=db.scalar(select(Part).where(Part.message_id==str(m['messageId'])))
            if (not p and len(str(m['messageId']))<=100 and not m.get('isEdited') and
                    not m.get('isDeleted') and isinstance(m.get('text'),str)):
                p = match_native_callback(db, m)
                if p:
                    p.message_id = str(m['messageId'])
            if p:
                j=db.get(Recipient,p.recipient_id)
                db.refresh(j, with_for_update=True)
                snapshot=json.loads(json.dumps(j.snapshot))
                route = snapshot['routes'][p.position]
                if (route['channelId'] != m.get('channelId') or route['transport'] != m.get('chatType')
                        or (route.get('resolved_chat_id') and route['resolved_chat_id'] != str(m['chatId']))):
                    db.rollback()
                    continue
                snapshot['routes'][p.position]['resolved_chat_id']=str(m['chatId'])
                j.snapshot=snapshot
                identity=identity_key(str(m.get('chatType'))+':chatId',str(m['chatId']))
                claimed=db.get(Identity,identity)
                if claimed and claimed.recipient_id!=j.id:
                    if not db.get(Control,'campaign-halt'):db.add(Control(id='campaign-halt',data={'reason':'resolved_chat_identity_conflict','at':now().isoformat()}))
                elif not claimed:db.add(Identity(id=identity,recipient_id=j.id))
                db.commit()
    # The raw text is classified but not retained. Source message ID is the audit pointer.
    for m in body.get('messages') or []:
        if m.get('isEcho') is not False or m.get('isDeleted') or m.get('isEdited'): continue
        mid=str(m.get('messageId') or '')
        if not mid or len(mid)>100 or db.get(ResponseEvent,mid): continue
        try: stamp=datetime.fromisoformat(str(m['dateTime']).replace('Z','+00:00'))
        except (KeyError,ValueError): continue
        if stamp.tzinfo is None or stamp>now()+timedelta(minutes=5): continue
        matches=[]
        identity_ids=[identity_key(str(m.get('chatType'))+':'+k,str(m.get('chatId'))) for k in ('chatId','phone','username')]
        incoming_phone=(m.get('contact') or {}).get('phone')
        if incoming_phone:
            identity_ids.append(identity_key(str(m.get('chatType'))+':phone',incoming_phone))
        candidate_ids=set(db.scalars(select(Identity.recipient_id).where(Identity.id.in_(identity_ids))))
        category = classify(m.get('text'))
        verified_optout = False
        if category=='unsubscribe' and incoming_phone and 10 <= len(phone(incoming_phone)) <= 15:
            # Excluding a transport from advertising must not exclude its opt-outs.
            routing = db.get(Control, DEAL_ROUTING)
            source = (routing.data.get('channels') or {}).get(m.get('chatType'), {}) if routing else {}
            verified_optout = bool(source.get('channel') and source['channel']==m.get('channelId'))
        if verified_optout:
            candidate_ids.update(db.scalars(select(Recipient.id).where(Recipient.campaign==CAMPAIGN,
                                 Recipient.person==key(incoming_phone))))
        candidate_ids.update(db.scalars(select(Recipient.id).where(Recipient.test==True)))
        for j in db.scalars(select(Recipient).where(Recipient.id.in_(candidate_ids))):
            started=db.scalar(select(Part).where(Part.recipient_id==j.id,Part.kind=='text',or_(
                Part.state.in_(['pending','sent','unknown']),
                (Part.state=='inflight') & (Part.reason==NATIVE_TEXT),
                (Part.state=='absent') & Part.reason.in_(ADDRESS_ERRORS),
            )).order_by(Part.at))
            if verified_optout and j.person==key(incoming_phone):
                matches.append(j)
                continue
            if (not started or stamp<aware(started.at)) and category!='unsubscribe': continue
            for position,route in enumerate(j.snapshot.get('routes') or []):
                ids={str(v) for v in route['recipient'].values()} | {route.get('resolved_chat_id','')}
                # The first reply can reach us before the outgoing webhook resolves the messenger chat ID.
                same_native_phone=(started and started.reason==NATIVE_TEXT and position==started.position
                                   and bool(incoming_phone) and key(incoming_phone)==j.person)
                if (route['channelId']==m.get('channelId') and route['transport']==m.get('chatType')
                        and (str(m.get('chatId')) in ids or same_native_phone)):
                    matches.append(j);break
        if len(matches)!=1: continue
        j=matches[0]
        db.refresh(j,with_for_update=True)
        if db.get(ResponseEvent,mid):
            db.commit()
            continue
        latest=db.scalar(select(func.max(ResponseEvent.at)).where(ResponseEvent.recipient_id==j.id))
        db.add(ResponseEvent(id=mid,recipient_id=j.id,classification=category,at=stamp))
        if not j.replied_at or stamp<aware(j.replied_at): j.replied_at=stamp
        override=db.get(Control,'classification-'+str(j.id))
        if j.classification!='unsubscribe' and not override and (not latest or stamp>=aware(latest)):
            j.classification=category
        if category=='unsubscribe':
            j.classification='unsubscribe'
            row=db.get(Control,'unsubscribe-'+j.person)
            if row is None: db.add(Control(id='unsubscribe-'+j.person,data={'at':stamp.isoformat()}))
        db.commit()

def finish_routes(db,j):
    restricted=db.scalar(select(Part.id).where(Part.recipient_id==j.id,Part.reason.startswith('preflight_deal_')).limit(1))
    if restricted:
        stop(db,j,'no_safe_campaign_chat')
    else:
        j.state,j.reason='unreachable','all_recipients_absent'
        db.commit()

def bad_contact(db, j, p, code='BAD_CONTACT'):
    p.reason = code
    if p.kind != 'text':
        p.state = 'error'
        stop(db, j, 'provider_bad_contact')
        db.commit()
        return 'halt'

    p.state = 'absent'
    if j.replied_at or j.classification in ('refusal','unsubscribe') or db.get(Control, 'unsubscribe-'+j.person):
        j.state, j.reason = 'reply_handoff', ''
    elif (j.state in ('pending','inflight') or
          (j.state == 'attention' and j.reason in ('provider_bad_contact','provider_confirmation_missing',
                                                   'provider_result_unknown','network_result_unknown'))):
        other = db.scalar(select(Part.id).where(Part.recipient_id==j.id, Part.kind=='text',
                                                 Part.id!=p.id, Part.state!='absent').limit(1))
        if j.sent_at or other:
            stop(db, j, 'conflicting_text_attempts')
        elif any(i > p.position for i, _ in outbound_routes(j, outbound_account(db, now()))):
            j.snapshot = {**j.snapshot, 'next_route_position':p.position+1}
            j.state, j.reason = 'prepared', ''
        else:
            finish_routes(db,j)
    db.commit()
    return 'absent' if j.state == 'prepared' else 'halt'

def exact_text_key(channel, transport, body, address):
    encoded = json.dumps([channel, transport, body, address], ensure_ascii=False).encode()
    return 'collection-exact-' + hashlib.sha256(encoded).hexdigest()


def match_native_callback(db, message):
    from app.message_templates import body_hash, recipient_hash
    try:
        at = datetime.fromisoformat(message['dateTime'].replace('Z','+00:00'))
    except (AttributeError, KeyError, ValueError):
        return None
    if not at.tzinfo or not message.get('chatId'):
        return None
    contact = message.get('contact') or {}
    addresses = {recipient_hash('chatId',message['chatId']), recipient_hash('phone',contact.get('phone')),
                 recipient_hash('username',contact.get('username'))}
    if message.get('chatType')=='whatsapp':
        addresses.add(recipient_hash('phone',message['chatId']))
    keys = [exact_text_key(message.get('channelId'), message.get('chatType'), message['text'], addr)
            for addr in addresses if addr]
    receipts = list(db.scalars(select(Control).where(Control.id.in_(keys)).with_for_update()))
    for row in receipts:
        started = datetime.fromisoformat(row.data['started'])
        if started - timedelta(seconds=60) <= at <= started + timedelta(minutes=5):
            ids = set(row.data.get('messages', []))
            ids.add(str(message['messageId']))
            row.data = {**row.data, 'messages': sorted(ids)}
    if receipts:
        db.commit()
    matches = []
    for p in db.scalars(select(Part).where(Part.reason==NATIVE_TEXT, Part.message_id=='',
            Part.at.between(at-timedelta(minutes=5),at+timedelta(seconds=60)))):
        j = db.get(Recipient,p.recipient_id)
        route = j.snapshot['routes'][p.position]
        if (route['channelId']==message.get('channelId') and route['transport']==message.get('chatType')
            and body_hash(j.snapshot['text'])==body_hash(message['text'])
            and any(recipient_hash(k,v) in addresses for k,v in route['recipient'].items() if v)):
            matches.append(p)
    return matches[0] if len(matches)==1 else None

def bound_native_echo(db, c, j, p):
    from app import message_templates as templates
    from app.stage_notifications import ORIGINS
    route = j.snapshot['routes'][p.position]
    start = aware(p.at)
    addresses = {templates.recipient_hash(k,v) for k,v in route['recipient'].items() if v}
    evidence = templates.OutboundEvidence
    echoes = [e for e in db.scalars(select(evidence).where(
        evidence.channel==route['channelId'], evidence.transport==route['transport'],
        evidence.body_hash==templates.body_hash(j.snapshot['text']), evidence.status!='changed',
        evidence.at.between(start-timedelta(seconds=60),start+timedelta(minutes=5)),
        evidence.received_at>=start)) if addresses.intersection(e.recipients)]
    if len(echoes)!=1 or (p.message_id and p.message_id!=echoes[0].id):
        return None
    echo = echoes[0]
    if route.get('exact_text_key'):
        receipt = db.get(Control, route['exact_text_key'])
        if not receipt or receipt.data.get('messages') != [echo.id]:
            return None
    if db.scalar(select(Part.id).where(Part.message_id==echo.id, Part.id!=p.id).limit(1)):
        return None
    when = int(aware(echo.at).timestamp())
    events = templates.all_pages(c,'/api/v4/events','events',**{
        'filter[entity]':'contact', 'filter[entity_id]':j.contact_id, 'filter[type]':'outgoing_chat_message',
        'filter[created_at][from]':max(int(start.timestamp())-2,when-3),
        'filter[created_at][to]':when+(62 if echo.transport=='whatsapp' else 5)})
    talks = {(ev.get('entity_id'),v['message'].get('talk_id')) for ev in events for v in ev.get('value_after') or []
             if ev.get('type')=='outgoing_chat_message' and ev.get('entity_type')=='lead'
             and ORIGINS.get((v.get('message') or {}).get('origin'))==echo.transport}
    if len(talks)!=1:
        return None
    owner, talk_id = talks.pop()
    if owner!=j.lead_id:
        p.state = 'error'
        stop(db,j,'campaign_chat_binding_changed')
        return None
    if not talk_id:
        return None
    talk = c.get(f'/api/v4/talks/{talk_id}')
    if not campaign_talk_matches(talk, j, route):
        return None
    return echo, talk_id

def campaign_talk_matches(talk, j, route):
    from app.stage_notifications import ORIGINS
    return (talk.get('entity_type')=='lead' and talk.get('entity_id')==j.lead_id
            and talk.get('contact_id')==j.contact_id and ORIGINS.get(talk.get('origin'))==route['transport']
            and talk.get('source_id')==route.get('deal_source_id'))

def pending_account_restrictions(db):
    from app.reservation_reminders import ReminderEvent
    acknowledged = select(Control.id).where(Control.id == 'restriction-seen-' + ReminderEvent.key).exists()
    return select(ReminderEvent.key).join(Part, Part.message_id==ReminderEvent.message_id).join(
        Recipient, Recipient.id==Part.recipient_id).where(Recipient.campaign==CAMPAIGN,
        ReminderEvent.status=='error', ReminderEvent.error_code.in_(ACCOUNT_ERRORS), ~acknowledged).distinct()


def reconcile(db, c=None):
    from app.reservation_reminders import ReminderEvent
    # Capture restrictions even if an earlier confirmation already closed the part.
    restrictions = list(db.scalars(pending_account_restrictions(db)))
    if restrictions:
        if not account_halt(db):
            row = db.get(Control,'campaign-halt') or Control(id='campaign-halt')
            row.data={'reason':'asynchronous_provider_restriction','at':now().isoformat()}
            db.add(row)
        db.add_all(Control(id='restriction-seen-'+k, data={'at':now().isoformat()}) for k in restrictions)
        db.commit()
    for j in db.scalars(select(Recipient).where(Recipient.state=='crm_inflight')):
        stamp=j.snapshot.get('crm_claim_at')
        if stamp and now()-datetime.fromisoformat(stamp)>timedelta(minutes=5):stop(db,j,'crm_creation_requires_reconciliation')
    legacy_bad_contact = ((Part.state=='error') & (Part.kind=='text') &
                          (Recipient.state=='attention') & (Recipient.reason=='provider_bad_contact'))
    for p in db.scalars(select(Part).join(Recipient, Recipient.id==Part.recipient_id).where(
            or_(Part.state.in_(['inflight','pending','unknown']), legacy_bad_contact))):
        j=db.get(Recipient,p.recipient_id)
        if p.reason==NATIVE_TEXT:
            if p.message_id and db.scalar(select(ReminderEvent.key).where(ReminderEvent.message_id==p.message_id,
                    ReminderEvent.status=='error',ReminderEvent.error_code.in_(ACCOUNT_ERRORS)).limit(1)):
                if not db.get(Control,'campaign-halt'):
                    db.add(Control(id='campaign-halt',data={'reason':'asynchronous_provider_restriction','at':now().isoformat()}))
                    db.commit()
            proof = bound_native_echo(db,c,j,p) if c else None
            if not proof:
                if p.state!='error' and now()-aware(p.at)>timedelta(minutes=5):
                    stop(db,j,'provider_confirmation_missing')
                continue
            echo, talk_id = proof
            p.message_id = echo.id
            routes = [dict(r) for r in j.snapshot['routes']]
            routes[p.position]['deal_talk_id'] = talk_id
            j.snapshot = {**j.snapshot,'routes':routes}
            db.commit()
        if not p.message_id:
            if p.state == 'error':
                if p.reason == 'BAD_CONTACT':
                    bad_contact(db, j, p)
                continue
            if p.state == 'unknown' and j.state == 'attention':
                continue
            p.state = 'unknown'
            stop(db, j, p.reason or 'interrupted_or_unknown_send')
            continue
        events=list(db.scalars(select(ReminderEvent).where(ReminderEvent.message_id==p.message_id)))
        errors = {e.error_code for e in events if e.status == 'error'}
        if errors & ACCOUNT_ERRORS and not db.get(Control, 'campaign-halt'):
            db.add(Control(id='campaign-halt', data={'reason':'asynchronous_provider_restriction','at':now().isoformat()}))
        if any(e.status in SUCCESS for e in events) or (p.reason==NATIVE_TEXT and echo.status in SUCCESS):
            p.state='sent'
            if p.kind=='text':
                j.sent_at=j.sent_at or p.at
                if not db.get(Control,'confirmed-'+p.crm_id):
                    db.add(Control(id='confirmed-'+p.crm_id,data={'at':now().isoformat()}))
                if j.replied_at or db.get(Control,'unsubscribe-'+j.person):
                    j.state = 'reply_handoff'
                elif j.state == 'attention' and j.reason == 'provider_confirmation_missing':
                    # The queue has been released. Record the receipt without reopening this bundle.
                    j.reason = 'late_text_confirmation'
                else:
                    j.state = 'photo_ready'
            else:
                j.state, j.reason = 'complete', ''
            db.commit()
        elif errors == {'BAD_CONTACT'} or (p.reason==NATIVE_TEXT and len(errors)==1 and errors<=ABSENT):
            bad_contact(db, j, p, next(iter(errors)))
        elif errors:
            p.state = 'error'
            stop(db, j, 'provider_delivery_error')
        elif p.state != 'error' and now()-aware(p.at)>timedelta(minutes=5): stop(db,j,'provider_confirmation_missing')

def collection_text_fields(body, source, layout):
    """Match the exact message exported from Salesbot, including literal emoji and spacing."""
    selector, *text_fields = layout['fields']
    matches = []
    for option in layout['options']:
        if option['source'] != source:
            continue
        chunks = re.split(r'({{lead\.cf\.\d+}})', option['message'])
        macros = chunks[1::2]
        fields = text_fields[:len(macros)]
        if not fields or macros != ['{{lead.cf.%d}}' % fid for fid in fields]:
            raise ValueError('invalid_collection_bot_template')
        # amoCRM strips supplementary characters in deal fields. Every such character
        # must come from the bot literal, or the preflight must stop before sending.
        pattern = r'([^\U00010000-\U0010ffff]+?)'.join(re.escape(s) for s in chunks[::2])
        result = re.fullmatch(pattern, body)
        if result:
            matches.append({selector: {'enum_id': option['enum']},
                            **{fid: {'value': s} for fid, s in zip(fields, result.groups())}})
    return matches[0] if len(matches) == 1 else None


def collection_field_values(lead, fields, desired):
    from app.message_templates import entries
    result = {}
    for fid in fields:
        values = entries(lead, fid)
        if fid in desired or values:
            attribute = 'enum_id' if fid == fields[0] else 'value'
            result[str(fid)] = [v.get(attribute) for v in values]
    return result


def prepare_campaign_bot(db, j, c, route, position, config):
    from app.message_templates import entries
    from app.reservation_reminders import primary_contact
    from app.review_conversations import native_route
    path = f'/api/v4/leads/{j.lead_id}'
    def valid(lead):
        return (lead.get('id')==j.lead_id and lead.get('pipeline_id')==10730010
                and lead.get('status_id')==89984117 and primary_contact(lead)==j.contact_id
                and not migration_blocked(lead))
    lead = c.get(path, **{'with':'contacts'})
    if not valid(lead):
        stop(db,j,'campaign_chat_binding_changed')
        return None,'halt'
    contact = c.get(f'/api/v4/contacts/{j.contact_id}')
    phones = {key(v['value']) for field in contact.get('custom_fields_values') or []
              if field.get('field_code')=='PHONE' for v in field.get('values') or [] if v.get('value')}
    if phones!={j.person}:
        stop(db,j,'contact_phone_changed')
        return None,'halt'
    bot,reason = native_route(c,lead,route,config)
    if not bot:
        if reason=='native_channel_unmapped':
            stop(db,j,'campaign_source_unconfigured')
            return None,'halt'
        db.add(Part(recipient_id=j.id,position=position,kind='text',state='absent',
                    reason='preflight_deal_'+reason,crm_id=f'{CAMPAIGN}-{j.id}-{position}-text'))
        j.state='prepared'
        db.commit()
        return None,'absent'
    body = j.snapshot['text']
    layout = config.get('message_layout')
    if layout:
        fields = layout['fields']
        source = config['channels'][route['transport']]['source']
        desired = collection_text_fields(body, source, layout)
        if desired is None:
            stop(db,j,'campaign_text_layout_mismatch')
            return None,'halt'
        bot = layout['bot']
        current = collection_field_values(lead, fields, desired)
        expected = {str(fid): list(value.values()) for fid, value in desired.items()}
        previous = j.snapshot.get('prepared_deal_fields') or {}
        if any(values and values not in (expected.get(fid), previous.get(fid)) for fid, values in current.items()):
            stop(db,j,'campaign_text_field_in_use')
            return None,'halt'
        patch = [{'field_id':fid,'values':[value]} for fid,value in desired.items()]
        patch.extend({'field_id':fid,'values':None} for fid in fields if fid not in desired and current.get(str(fid)))
    else:
        field = config['field']
        values = [v.get('value') for v in entries(lead,field) if v.get('value')]
        if values and values not in ([body],[j.snapshot.get('prepared_deal_text')]):
            stop(db,j,'campaign_text_field_in_use')
            return None,'halt'
        current, expected = values, [body]
        patch = [{'field_id':field,'values':[{'value':body}]}]
    if current != expected:
        r=c.amo.patch(path,json={'custom_fields_values':patch})
        r.raise_for_status()
    fresh=c.get(path,**{'with':'contacts'})
    if not valid(fresh):
        stop(db,j,'campaign_chat_binding_changed')
        return None,'halt'
    stored = (collection_field_values(fresh, fields, desired) if layout else
              [v.get('value') for v in entries(fresh, field)])
    if stored != expected:
        stop(db,j,'campaign_text_readback_mismatch')
        return None,'halt'
    db.refresh(j)
    if j.state!='prepared' or j.replied_at or db.get(Control,'unsubscribe-'+j.person) or account_halt(db):
        return None,'halt'
    routes = [dict(r) for r in j.snapshot['routes']]
    routes[position]['deal_source_id'] = config['channels'][route['transport']]['source']
    if layout:
        from app.message_templates import recipient_hash
        kind, value = next((k, v) for k, v in route['recipient'].items() if v)
        key_id = exact_text_key(route['channelId'], route['transport'], body, recipient_hash(kind, value))
        existing = db.get(Control, key_id)
        if existing:
            stop(db,j,'campaign_exact_text_already_claimed')
            return None,'halt'
        db.add(Control(id=key_id, data={'started':now().isoformat(), 'messages':[]}))
        routes[position]['exact_text_key'] = key_id
    j.snapshot = {**j.snapshot,'routes':routes,'prepared_deal_text':body}
    if layout:
        j.snapshot = {**j.snapshot, 'prepared_deal_fields': expected}
    return bot,None

def send_part(db,j,c,position,kind,asset):
    db.refresh(j)
    if j.state not in ('prepared','photo_ready','pending','inflight') or account_halt(db) or offer_closed(now()):
        return 'halt'
    account = outbound_account(db, now()) if j.campaign == CAMPAIGN else None
    if account is not None:
        routes = j.snapshot.get('routes') or []
        if (not 0 <= position < len(routes) or not account or routes[position].get('transport') != 'max'
                or routes[position].get('channelId') != account):
            return 'halt'
        if kind=='text' and not any(i==position for i,_ in outbound_routes(j,account)):
            return 'halt'
    if j.replied_at or j.classification in ('refusal','unsubscribe') or db.get(Control,'unsubscribe-'+j.person):
        j.state='reply_handoff';db.commit();return 'halt'
    other=db.scalar(select(Part).where(Part.recipient_id==j.id,Part.kind=='text',Part.position!=position,Part.state!='absent'))
    if other:return 'halt'
    if kind=='photo':
        sent=db.scalar(select(Part).where(Part.recipient_id==j.id,Part.position==position,Part.kind=='text',Part.state=='sent'))
        confirmation=db.get(Control,'confirmed-'+sent.crm_id) if sent else None
        if not confirmation or now()-datetime.fromisoformat(confirmation.data['at'])<timedelta(seconds=15):return 'halt'
    route=j.snapshot['routes'][position]
    prior=db.scalar(select(Part).where(Part.recipient_id==j.id,Part.position==position,Part.kind==kind))
    if prior: return prior.state
    if kind == 'text' and j.sent_at:
        return 'halt'
    if account is not None and kind == 'photo':
        if (sent.reason != NATIVE_TEXT or not route.get('deal_talk_id') or
                now()-aware(sent.at) > timedelta(minutes=10) or
                aware(sent.at).astimezone(MSK).date() != now().astimezone(MSK).date()):
            stop(db,j,'campaign_chat_binding_changed')
            return 'halt'
    if kind == 'text' and position > 0:
        # A receipt can change while the next route is waiting for its window or budget.
        from app.reservation_reminders import ReminderEvent
        revised = db.scalar(select(Part).join(ReminderEvent, ReminderEvent.message_id==Part.message_id).where(
            Part.recipient_id==j.id, Part.kind=='text', Part.position<position, Part.state=='absent',
            Part.reason.in_(ADDRESS_ERRORS), Part.message_id!='', or_(ReminderEvent.status.in_(SUCCESS),
                (ReminderEvent.status=='error') & (ReminderEvent.error_code!=Part.reason))).limit(1))
        if revised:
            if j.snapshot['routes'][revised.position].get('deal_source_id'):
                revised.reason = NATIVE_TEXT
            revised.state, j.state, j.reason = 'pending', 'pending', ''
            db.commit()
            return 'halt'
    if not channel_room(db,j,position,kind):return 'budget'
    channels=c.wz.get('/channels');channels.raise_for_status()
    channel=next((x for x in channels.json() if x['channelId']==route['channelId']),{})
    if account is not None and channel.get('state') not in ('active','blocked'):
        stop(db,j,'channel_not_active')
        return 'halt'
    if channel.get('state')!='active':
        if channel.get('state') == 'blocked':
            from app.reservation_reminders import ReminderSettings
            configured = getattr(ReminderSettings(), route['transport'] + '_channel', '')
            if configured == route['channelId'] or account == route['channelId']:
                if not account_halt(db):
                    row = db.get(Control, 'campaign-halt') or Control(id='campaign-halt')
                    row.data = {'reason':'CHANNEL_BLOCKED', 'at':now().isoformat()}
                    db.add(row)
                stop(db, j, 'CHANNEL_BLOCKED')
                return 'halt'
        # An unavailable historical route can be skipped before any provider request.
        if kind=='text':
            state=channel.get('state') or 'missing'
            db.add(Part(recipient_id=j.id,position=position,kind=kind,state='absent',crm_id=f'{CAMPAIGN}-{j.id}-{position}-{kind}',reason=('preflight_'+state)[:100]))
            j.state='prepared';db.commit()
            notice(db,'technical-channel-'+route['transport']+'-'+str(now().astimezone(MSK).date()),f'MANSBAND · Канал временно недоступен: {route["transport"]}\nЗапрос на отправку не выполнялся. Используется следующий канал по плану.\nПричина: {state}')
            return 'absent'
        stop(db,j,'channel_not_active');return 'halt'
    if channel.get('transport')!=('tgapi' if route['transport']=='telegram' else route['transport']):
        stop(db,j,'channel_transport_mismatch');return 'halt'
    # Pause without claiming a Part: after migration the same unsent message
    # remains eligible. A failed CRM read also prevents the provider request.
    lead=c.get(f'/api/v4/leads/{j.lead_id}')
    if migration_blocked(lead):return 'migration_guard'
    if account is not None and kind == 'photo':
        from app.reservation_reminders import primary_contact
        fresh = c.get(f'/api/v4/leads/{j.lead_id}', **{'with':'contacts'})
        contact = c.get(f'/api/v4/contacts/{j.contact_id}')
        numbers = {key(v['value']) for f in contact.get('custom_fields_values') or [] if f.get('field_code')=='PHONE'
                   for v in f.get('values') or [] if v.get('value')}
        if (migration_blocked(fresh) or fresh.get('id')!=j.lead_id or primary_contact(fresh)!=j.contact_id or
                fresh.get('pipeline_id')!=10730010 or fresh.get('status_id')!=89984117 or numbers!={j.person}):
            stop(db,j,'campaign_chat_binding_changed')
            return 'halt'
    if kind == 'text' and position > 0:
        db.refresh(j)
        if j.replied_at or j.classification in ('refusal','unsubscribe') or db.get(Control,'unsubscribe-'+j.person):
            j.state, j.reason = 'reply_handoff', ''
            db.commit()
            return 'halt'
        if j.state!='prepared' or account_halt(db):
            return 'halt'
    routing = db.get(Control,DEAL_ROUTING) if kind=='text' else None
    bot = None
    if routing and ((not j.test and j.campaign==CAMPAIGN and routing.data.get('enabled')) or
                    (j.test and routing.data.get('test_lead_id')==j.lead_id)):
        bot,outcome = prepare_campaign_bot(db,j,c,route,position,routing.data)
        if outcome:
            return outcome
    if account is not None and kind == 'text' and not bot:
        stop(db,j,'campaign_source_unconfigured')
        return 'halt'
    recipient = route['recipient']
    if kind=='photo' and sent.reason==NATIVE_TEXT:
        talk_id = route.get('deal_talk_id')
        talk = c.get(f'/api/v4/talks/{talk_id}') if talk_id else {}
        if not campaign_talk_matches(talk,j,route) or talk.get('status')!='in_work':
            stop(db,j,'campaign_chat_binding_changed')
            return 'halt'
        chat_id = route.get('resolved_chat_id') or recipient.get('chatId')
        if not chat_id:return 'halt'
        recipient = {'chatId':chat_id}
    # Serialize the claim with replies. Flush native routing evidence before refreshing.
    db.flush()
    db.refresh(j, with_for_update=True)
    if (j.replied_at or j.classification in ('refusal','unsubscribe') or db.get(Control,'unsubscribe-'+j.person) or account_halt(db) or offer_closed(now())
            or j.state not in ('prepared','photo_ready') or db.scalar(pending_account_restrictions(db).limit(1))):
        db.rollback()
        return 'halt'
    if account is not None:
        cap = 50 if j.test else day_budget(db,j.segment,now())
        if not in_campaign_window(now(),cap,starting=kind=='text'):
            db.rollback()
            return 'halt'
    p=Part(recipient_id=j.id,position=position,kind=kind,state='inflight',reason=NATIVE_TEXT if bot else '',
           crm_id=f'{CAMPAIGN}-{j.id}-{position}-{kind}')
    db.add(p);j.state='inflight';db.commit()
    payload={'channelId':route['channelId'],'chatType':route['transport'],**recipient,'clearUnanswered':False,'crmMessageId':p.crm_id}
    payload.update({'text':j.snapshot['text']} if kind=='text' else {'contentUri':asset})
    try:
        if bot:
            r=c.amo.post(f'/api/v4/bots/{bot}/run',json={'entity_type':'leads','entity_id':j.lead_id})
            if r.status_code==202:
                p.state,j.state='pending','pending'
                db.commit()
                return 'pending'
            p.state='unknown'
            if r.status_code in (401,403,429):
                if not db.get(Control,'campaign-halt'):
                    db.add(Control(id='campaign-halt',data={'reason':f'crm_http_{r.status_code}','at':now().isoformat()}))
            stop(db,j,'provider_result_unknown')
            return 'halt'
        # Allow time for Wazzup to fetch a photo before returning the receipt.
        options = {'timeout': PHOTO_TIMEOUT} if kind == 'photo' else {}
        r=c.wz.post('/message',json=payload,**options)
        try: data=r.json()
        except ValueError: data={}
        if not isinstance(data,dict):data={}
        code=str(data.get('error',''))
        if r.status_code==201 and data.get('messageId'):
            p.state='pending';p.message_id=str(data['messageId']);j.state='pending';db.commit();return 'pending'
        if 400<=r.status_code<500 and code in ABSENT and kind=='text':
            p.state='absent';p.reason=code;j.state='prepared';db.commit();return 'absent'
        if r.status_code == 400 and code == 'BAD_CONTACT':
            return bad_contact(db, j, p)
        if code in ACCOUNT_ERRORS or r.status_code in (401,403,429):
            if not db.get(Control,'campaign-halt'):db.add(Control(id='campaign-halt',data={'reason':code or str(r.status_code),'at':now().isoformat()}))
        p.state='unknown';p.reason=f'http_{r.status_code}'
        if 500 <= r.status_code < 600:
            stop(db, j, 'provider_result_unknown')
        else:
            stop(db,j,code if re.fullmatch('[A-Z_]{1,90}',code) else p.reason)
    except httpx.HTTPError:
        p.state='unknown'
        if not bot:p.reason='network_result_unknown'
        stop(db,j,'network_result_unknown')
    return 'halt'

def dispatch(db,j,c,asset):
    if j.state not in {'prepared','photo_ready'} or aware(j.due_at)>now():return
    # Until production eligibility/automation audit is complete, fail closed.
    if account_halt(db):return
    ctl=db.get(Control,'pilot')
    if j.test:
        if not ctl or j.person not in ctl.data.get('allowlist',[]):return
    elif not production_enabled(db):return
    local=now().astimezone(MSK)
    if offer_closed(local):stop(db,j,'offer_expired');return
    cap = 50 if j.test else day_budget(db, j.segment, local)
    if not in_campaign_window(local, cap, starting=j.state=='prepared'):return
    if not j.test and j.state=='prepared':
        if provider_retry_at(db, local):return
        used,_=daily_usage(db,now())
        if used >= cap:
            midnight = local.replace(hour=0, minute=0, second=0, microsecond=0).astimezone(timezone.utc)
            charged = select(Part.id).where(Part.recipient_id == j.id, Part.kind == 'text',
                                            Part.at >= midnight, ~Part.reason.startswith('preflight_'))
            if not db.scalar(charged.limit(1)):
                return
    if db.get(Control,'unsubscribe-'+j.person) or j.replied_at:
        j.state='reply_handoff';db.commit();return
    if not j.lead_id:stop(db,j,'missing_campaign_deal');return
    pace=db.get(Control,'pace' if j.test else 'production-pace')
    if j.state=='prepared' and pace and now()<datetime.fromisoformat(pace.data['next']):return
    owner=duty(now())
    if not j.test:
        users=c.get('/api/v4/users').get('_embedded',{}).get('users',[])
        if not any(u['id']==owner and u.get('rights',{}).get('is_active') for u in users):stop(db,j,'inactive_shift_owner');return
    lead=c.get(f'/api/v4/leads/{j.lead_id}')
    if migration_blocked(lead):return
    if lead.get('pipeline_id')!=10730010 or lead.get('status_id')!=89984117:
        stop(db,j,'campaign_stage_changed');return
    if lead.get('responsible_user_id')!=owner:
        r=c.amo.patch(f'/api/v4/leads/{j.lead_id}',json={'responsible_user_id':owner});r.raise_for_status()
    sent=db.scalar(select(Part).where(Part.recipient_id==j.id,Part.kind=='text',Part.state=='sent'))
    account = outbound_account(db, local) if j.campaign == CAMPAIGN else None
    if sent:
        route = j.snapshot['routes'][sent.position]
        if account is not None and (not account or route['transport']!='max' or route['channelId']!=account):
            stop(db,j,'collection_route_unavailable');return
        if now()-aware(sent.at)<timedelta(seconds=15):return
        if now()-aware(sent.at)>timedelta(minutes=10):stop(db,j,'photo_delay_exceeded');return
        if aware(sent.at).astimezone(MSK).date()!=local.date():stop(db,j,'photo_next_day_forbidden');return
        send_part(db,j,c,sent.position,'photo',asset);return
    planned = outbound_routes(j, account)
    if account is not None and not planned:
        stop(db,j,'collection_route_unavailable');return
    if planned and planned[0][0] == len(j.snapshot.get('routes') or []):
        j.snapshot = {**j.snapshot, 'routes':[*j.snapshot.get('routes', []), planned[0][1]]}
        db.commit()
    # Persisted variable gap, shared by all pilot recipients, no catch-up burst.
    pace=db.get(Control,'pace' if j.test else 'production-pace')
    if pace and now()<datetime.fromisoformat(pace.data['next']):return
    if not pace:pace=Control(id='pace' if j.test else 'production-pace',data={});db.add(pace)
    override=db.get(Control,'daily-plan-'+now().astimezone(MSK).date().isoformat()) if not j.test else None
    if not j.test and local.date() >= PLAN_START:
        floor = max(300, int(override.data.get('minimum_gap_seconds', 0))) if override else 300
        next_start = next_campaign_start(now(), cap, floor)
    else:
        minimum=int(override.data['minimum_gap_seconds']) if override and override.data.get('minimum_gap_seconds') else max(300,14400//cap)
        next_start = now()+timedelta(seconds=minimum+secrets.randbelow(int(minimum*.4)+1))
    pace.data={'next':next_start.isoformat()};db.commit()
    if not j.test:
        if not db.get(Control,f'segment-start-{j.segment}'):
            db.add(Control(id=f'segment-start-{j.segment}',data={'day':local.date().isoformat()}));db.commit()
        snapshot=dict(j.snapshot)
        snapshot['text']=render(snapshot['template'],snapshot.get('name',''),j.segment,now(),neutral=j.id%3==0)
        j.snapshot=snapshot;db.commit()
    for pos, _ in planned:
        outcome=send_part(db,j,c,pos,'text',asset)
        if outcome == 'budget' and not j.test:
            # Stay with the intended channel. Keep the existing deal and attempted routes.
            j.state, j.reason = 'queued', 'channel_budget_wait'
            j.snapshot = {**j.snapshot, 'next_route_position':pos}
            db.commit()
        if outcome!='absent':return
    finish_routes(db,j)

def handle_replies(db,c):
    candidates = select(Recipient).where(Recipient.campaign==CAMPAIGN, Recipient.replied_at.is_not(None),
        Recipient.moved.is_(False), Recipient.classification.in_(('interest','review')))
    for j in db.scalars(candidates):
        if db.get(Control,'unsubscribe-'+j.person):
            continue
        if j.classification=='review':
            notice_id = f'review-reply-{j.id}'
            if not db.get(Notification,notice_id):
                notice(db,notice_id,'MANSBAND · Ответ на «Новую коллекцию» требует разбора\n'
                       'Прочитай ответ в сделке и уточни результат в очереди рассылки.\n'
                       f'https://mansband.amocrm.ru/leads/detail/{j.lead_id}')
            continue
        lead=c.get(f'/api/v4/leads/{j.lead_id}')
        if lead.get('pipeline_id')==9601214:
            j.moved=True;db.commit();continue
        if lead.get('pipeline_id')!=10730010 or lead.get('status_id')!=89984117:
            notice(db,f'move-{j.id}',f'MANSBAND · Ответ на рассылку\nЭтап уже изменён. Проверь сделку:\nhttps://mansband.amocrm.ru/leads/detail/{j.lead_id}');continue
        owner=duty(now())
        db.refresh(j,with_for_update=True)
        if j.moved or j.classification!='interest' or db.get(Control,'unsubscribe-'+j.person):
            db.commit()
            continue
        r=c.amo.patch(f'/api/v4/leads/{j.lead_id}',json={'pipeline_id':9601214,'status_id':76654882,'responsible_user_id':owner});r.raise_for_status()
        actual=c.get(f'/api/v4/leads/{j.lead_id}')
        j.moved = actual.get('pipeline_id')==9601214
        db.commit()

def delivery_results(db, jobs, parts, stamp):
    from app.reservation_reminders import ReminderEvent
    ids = {p.message_id for p in parts if p.message_id}
    delivered = set(db.scalars(select(ReminderEvent.message_id).where(
        ReminderEvent.message_id.in_(ids), ReminderEvent.status.in_(('delivered','read'))))) if ids else set()
    unsubscribed = set(db.scalars(select(Control.id).where(Control.id.startswith('unsubscribe-'))))
    by_person = defaultdict(list)
    for p in parts:
        by_person[p.recipient_id].append(p)
    outcomes, text_receipts = {}, set()
    for j in jobs:
        attempts = by_person[j.id]
        sent = {p.kind for p in attempts if p.state=='sent'}
        proof = {p.kind for p in attempts if p.message_id in delivered}
        confirmed_positions = {p.position for p in attempts if p.kind=='text' and p.message_id in delivered}
        delivered_bundle = any(p.kind=='photo' and p.message_id in delivered and p.position in confirmed_positions
                               for p in attempts)
        sent_positions = {p.position for p in attempts if p.kind=='text' and (p.state=='sent' or p.message_id in delivered)}
        sent_bundle = any(p.kind=='photo' and (p.state=='sent' or p.message_id in delivered) and p.position in sent_positions
                          for p in attempts)
        if 'text' in proof:
            text_receipts.add(j.id)
        if j.classification=='unsubscribe' or 'unsubscribe-'+j.person in unsubscribed:
            outcome = 'unsubscribe'
        elif j.classification=='refusal':
            outcome = 'refusal'
        elif delivered_bundle:
            outcome = 'bundle_delivered'
        elif sent_bundle:
            outcome = 'bundle_sent_delivery_unconfirmed'
        elif sent or proof or j.sent_at:
            outcome = 'partial_bundle'
        elif j.state in ('excluded','duplicate','unreachable'):
            outcome = j.state
        elif j.state=='attention' or attempts or j.state in BUNDLE_STATES or j.replied_at:
            outcome = 'requires_review'
        else:
            outcome = 'offer_ended_untouched' if offer_closed(stamp) else 'untouched'
        outcomes[j.id] = outcome
    return outcomes, text_receipts


def route_preview(j, account, attempted, global_reason, stamp, unsubscribed):
    plan = outbound_routes(j, account)
    allowed = plan[0][1]['transport'] if plan and account else None
    if j.classification in ('refusal','unsubscribe') or j.replied_at or j.person in unsubscribed:
        reason = 'recipient_declined_or_replied'
    elif j.state not in ('queued','prepared') or j.sent_at:
        reason = j.reason or j.state
    elif attempted:
        reason = 'prior_attempt_check'
    elif offer_closed(stamp):
        reason = 'offer_expired'
    elif not j.snapshot.get('enriched'):
        reason = 'awaiting_identity_check'
    elif not allowed:
        reason = 'collection_route_unavailable'
    else:
        reason = j.reason or 'awaiting_dispatch_checks'
    return {'candidate_channel':allowed,'recipient_reason':reason,'campaign_hold':global_reason}


def detailed_report(db, tests=False, day=None):
    jobs=list(db.scalars(select(Recipient).where(Recipient.campaign==CAMPAIGN,Recipient.test==tests,Recipient.segment.between(1,6))))
    if day:
        jobs=[j for j in jobs if j.sent_at and aware(j.sent_at).astimezone(MSK).date()==day]
    ids={j.id for j in jobs}
    parts=list(db.scalars(select(Part).where(Part.recipient_id.in_(ids)))) if ids else []
    text_sent=[j for j in jobs if j.sent_at]
    jobs_by_id={j.id:j for j in jobs}
    photo_sent_ids={p.recipient_id for p in parts if p.kind=='photo' and p.state=='sent'}
    complete=sum(j.id in photo_sent_ids for j in text_sent)
    by_channel={}
    for p in parts:
        if p.kind=='text' and p.state=='sent':
            j=jobs_by_id[p.recipient_id]
            transport=j.snapshot['routes'][p.position]['transport']
            by_channel[transport]=by_channel.get(transport,0)+1
    purchases=list(db.scalars(select(Purchase).where(Purchase.recipient_id.in_(ids)))) if ids else []
    purchases=[p for p in purchases if p.evidence.get('active',True)]
    outcomes, receipts = delivery_results(db, jobs, parts, now())
    return {'outcomes':dict(Counter(outcomes.values())), 'text_delivered_or_read':len(receipts),
        'offer_closed':offer_closed(now()), 'recipients':len(jobs),'text_sent':len(text_sent),'complete':complete,
        'partial':len(text_sent)-complete,'replied':sum(bool(j.replied_at) for j in jobs),
        'reply_activity_today':len(set(db.scalars(select(ResponseEvent.recipient_id).where(ResponseEvent.recipient_id.in_(ids),ResponseEvent.at>=datetime.combine(now().astimezone(MSK).date(),datetime.min.time(),MSK))))),
        'responses':{v:sum(j.classification==v for j in jobs) for v in ('interest','refusal','unsubscribe','review')},
        'channels':by_channel,'segments':{str(n):sum(j.segment==n and bool(j.sent_at) for j in jobs) for n in range(1,7)},
        'chat_history':{v:sum(j.snapshot.get('chat_history','unverified')==v and bool(j.sent_at) for j in jobs) for v in ('existing','new','unverified')},
        'observed_purchases':len(purchases),'linked_purchases':sum(p.linked for p in purchases),
        'buyers':len({p.recipient_id for p in purchases}),'buyers_after_returns':len({p.recipient_id for p in purchases if p.amount_kopecks>p.refund_kopecks}),
        'purchase_refunds':sum(p.refund_kopecks>0 for p in purchases),
        'gross_kopecks':sum(p.amount_kopecks for p in purchases),'refund_kopecks':sum(p.refund_kopecks for p in purchases),
        'net_kopecks':sum(p.amount_kopecks-p.refund_kopecks for p in purchases),
        'purchase_sync_verified':purchase_sync_fresh(db),
        'purchase_coverage':'observed_kassa_documents',
        'attention':sum(j.state=='attention' for j in jobs),'unreachable':sum(j.state=='unreachable' for j in jobs),'excluded':sum(j.state in ('excluded','duplicate') for j in jobs),
        'reply_rate':round(100*sum(bool(j.replied_at) for j in text_sent)/len(text_sent),1) if text_sent else None}


def sync_reply_notes(db,c):
    for e in db.scalars(select(ResponseEvent)):
        identity='reply-note-'+hashlib.sha256(e.id.encode()).hexdigest()
        if db.get(Control,identity):continue
        j=db.get(Recipient,e.recipient_id)
        if not j or not j.lead_id:continue
        labels={'interest':'Интерес','refusal':'Отказ','unsubscribe':'Отписка','review':'Требует разбора'}
        db.add(Control(id=identity,data={'state':'claimed','at':now().isoformat()}));db.commit()
        try:
            r=c.amo.post(f'/api/v4/leads/{j.lead_id}/notes',json=[{'note_type':'common','params':{'text':f'Рассылка от 11.11 · {labels[e.classification]}\nКампания: {CAMPAIGN}\nПолучатель кампании: {j.id}\nВремя ответа: {aware(e.at).astimezone(MSK):%d.%m.%Y %H:%M} МСК\nID сообщения: {e.id}'+('\nТЕСТ: исключён из статистики клиентов.' if j.test else '')}}]);r.raise_for_status()
            row=db.get(Control,identity);row.data={'state':'sent','at':now().isoformat()};db.commit()
        except httpx.HTTPError:
            notice(db,'note-error-'+str(j.id),f'MANSBAND · Ответ учтён на сервере\nНе подтверждена запись заметки в CRM. Не повторяем автоматически.\nhttps://mansband.amocrm.ru/leads/detail/{j.lead_id}')


def report(db,tests=False):
    jobs=list(db.scalars(select(Recipient).where(Recipient.campaign==CAMPAIGN,Recipient.test==tests,Recipient.segment.between(1,6))))
    counts={s:sum(j.state==s for j in jobs) for s in {'complete','attention','pending','prepared','reply_handoff'}}
    counts.update(recipients=len(jobs),text_sent=sum(bool(j.sent_at) for j in jobs),replied=sum(bool(j.replied_at) for j in jobs))
    counts['responses']={s:sum(j.classification==s for j in jobs) for s in ('interest','refusal','unsubscribe','review')}
    return counts

def tick(asset):
    from app.reservation_reminders import Clients,ReminderSettings
    from app.calltrack.telegram import send as telegram
    with get_engine().connect() as conn:
        if not conn.scalar(text('SELECT pg_try_advisory_lock(:key)'),{'key':LOCK}):return
        try:
            with get_session_factory()() as db:
                c=Clients(db,ReminderSettings())
                try:
                    dismiss_person_halt(db)
                    reconcile(db,c);handle_replies(db,c);sync_reply_notes(db,c)
                    production_tick(db,c,asset)
                    for j in db.scalars(select(Recipient).where(Recipient.state.in_(['prepared','photo_ready'])).order_by(Recipient.due_at)):
                        dispatch(db,j,c,asset)
                    local=now().astimezone(MSK)
                    if (local.hour,local.minute)>=(20,15) and not db.get(Notification,'daily-'+str(local.date())):
                        total=detailed_report(db)
                        today=detailed_report(db,day=local.date())
                        tests=detailed_report(db,tests=True)
                        cat=total['responses']
                        purchase_line=(f"Покупки по документам кассы после рассылки: {total['observed_purchases']}; связанные: {total['linked_purchases']}; чистая сумма {total['net_kopecks']/100:.2f} ₽" if total['purchase_sync_verified'] else 'Покупки: автоматическая сверка не подключена, нулевую конверсию не утверждаем.')
                        notice(db,'daily-'+str(local.date()),f"MANSBAND · Рассылка от 11.11\n{local:%d.%m %H:%M} МСК\n"
                            f"Сегодня: текст {today['text_sent']}, полный комплект {today['complete']}, частично {today['partial']}; ответили сегодня {total['reply_activity_today']}.\n"
                            f"Всего: текст {total['text_sent']}, полный комплект {total['complete']}.\n"
                            f"Ответили {total['replied']}; интерес {cat['interest']}; отказ {cat['refusal']}; отписка {cat['unsubscribe']}; разобрать {cat['review']}.\n"
                            f"Каналы: {total['channels'] or 'нет отправок клиентам'}.\n"
                            f"Сегменты 1–6: {', '.join(str(total['segments'][str(n)]) for n in range(1,7))}.\n"
                            f"Диалоги: новых {total['chat_history']['new']}, существующих {total['chat_history']['existing']}, не проверено {total['chat_history']['unverified']}.\n"
                            f"{purchase_line}\nНет адресата: {total['unreachable']}; исключено: {total['excluded']}; проблемы: {total['attention']}. Тесты: {tests['complete']}/{tests['recipients']} комплектов.\n"
                            f'Режим: {mode(db)}. Следующий сегмент: {active_segment(db)}. Завтра максимум {day_budget(db,active_segment(db),now()+timedelta(days=1)) if active_segment(db) else 0} человек; фактический объём зависит от каналов и проверок.' )
                    if offer_closed(local) and not db.get(Notification,'collection-offer-closed'):
                        final = detailed_report(db)
                        outcomes = final['outcomes']
                        notice(db,'collection-offer-closed',
                            f"Новая коллекция · срок предложения завершён. Всего {final['recipients']}. "
                            f"Доставка текста подтверждена у {final['text_delivered_or_read']}. "
                            f"Обе части доставлены у {outcomes.get('bundle_delivered',0)}. "
                            f"Без попытки до конца срока {outcomes.get('offer_ended_untouched',0)}. "
                            "Поздние квитанции учитываются в текущем отчёте.")
                    heartbeat=db.get(Control,'heartbeat')
                    if not heartbeat:heartbeat=Control(id='heartbeat',data={});db.add(heartbeat)
                    heartbeat.data={'at':now().isoformat()};db.commit()
                    for n in db.scalars(select(Notification).where(Notification.sent==False).order_by(Notification.at).limit(5)):
                        if telegram(n.body):n.sent=True;db.commit()
                finally:c.close()
        finally:conn.execute(text('SELECT pg_advisory_unlock(:key)'),{'key':LOCK})

from fastapi import Header, HTTPException, Depends
from pydantic import BaseModel
from typing import Literal
import hmac

def admin(x_reminder_key: str = Header(default='')):
    from app.reservation_reminders import ReminderSettings
    secret=ReminderSettings().admin_key.get_secret_value()
    if not secret or not hmac.compare_digest(secret,x_reminder_key):raise HTTPException(403)

class ClassificationChange(BaseModel):
    actor: str = 'internal'
    category: Literal['interest','refusal','unsubscribe','review']
    reason: str

@router.get('/certificate-files/campaign-health')
def campaign_health():
    with get_session_factory()() as db:
        heartbeat=db.get(Control,'heartbeat')
        stamp=datetime.fromisoformat(heartbeat.data['at']) if heartbeat else None
        fresh=bool(stamp and now()-stamp<timedelta(minutes=3))
        return {'ok':fresh,'mode':mode(db),'checked_at':stamp.isoformat() if stamp else None}

@router.get('/internal/templates/campaign/stats',dependencies=[Depends(admin)])
def campaign_stats(tests: bool=False):
    with get_session_factory()() as db:
        return {'campaign':CAMPAIGN,'mode':mode(db),'today':detailed_report(db,tests,now().astimezone(MSK).date()),'total':detailed_report(db,tests)}

@router.post('/internal/templates/campaign/recipients/{recipient_id}/classification',dependencies=[Depends(admin)])
def change_classification(recipient_id: int,body: ClassificationChange):
    if not body.reason.strip() or len(body.reason)>500:raise HTTPException(400,'Укажи причину, до 500 символов')
    with get_session_factory()() as db:
        operator_lock(db)
        j=db.get(Recipient,recipient_id)
        if not j:raise HTTPException(404)
        if not j.replied_at and body.category!='unsubscribe':raise HTTPException(409,'В журнале ещё нет ответа. Можно только исключить получателя или отметить отписку.')
        if j.classification=='unsubscribe' and body.category!='unsubscribe':raise HTTPException(409,'Отписка требует отдельной проверки согласия')
        row=db.get(Control,'classification-'+str(j.id))
        if not row:row=Control(id='classification-'+str(j.id),data={});db.add(row)
        row.data={'category':body.category,'reason':body.reason,'at':now().isoformat(),'previous':j.classification,'actor':body.actor}
        j.classification=body.category
        db.add(ResponseEvent(id='manual-'+secrets.token_hex(16),recipient_id=j.id,classification=body.category,at=now()))
        if body.category=='unsubscribe' and not db.get(Control,'unsubscribe-'+j.person):db.add(Control(id='unsubscribe-'+j.person,data={'at':now().isoformat()}))
        db.commit()
        return {'id':j.id,'classification':j.classification,'manual':True}


def run():
    import time
    init()
    if hashlib.sha256((Path(__file__).parent/'assets'/ASSET_NAME).read_bytes()).hexdigest()!=ASSET_SHA256:raise SystemExit('campaign_asset_changed')
    asset=os.environ.get('CAMPAIGN_ASSET_URL','')
    if not asset:raise SystemExit('CAMPAIGN_ASSET_URL required')
    while True:
        try:tick(asset)
        except Exception as exc:
            # Never print provider payloads or credentials.
            with get_session_factory()() as db:
                notice(db,'worker-'+type(exc).__name__,f'MANSBAND · Рассылка остановлена на проверку\nОшибка обработчика: {type(exc).__name__}\nНужна техническая проверка. Клиентские сообщения автоматически не повторяются.')
                from app.calltrack.telegram import send as telegram
                for n in db.scalars(select(Notification).where(Notification.sent==False).limit(3)):
                    if telegram(n.body):n.sent=True;db.commit()
        time.sleep(10)

# Production queue is imported without creating CRM deals or sending messages.
# Every activation is explicit and bound to the audited source snapshot.
CHANNEL_BUDGETS = {'telegram':40,'max':20,'whatsapp':40}
TERMINAL = {'complete','reply_handoff','excluded','duplicate','unreachable'}

class Identity(Base):
    __tablename__='campaign_identity'
    id: Mapped[str] = mapped_column(String(64),primary_key=True)
    recipient_id: Mapped[int] = mapped_column(Integer,index=True)

TABLES.append(Identity.__table__)

def identity_key(kind,value):
    if kind.endswith(':username'):value=str(value).lstrip('@').lower()
    if kind.endswith(':phone'):value=phone(value)
    return hashlib.sha256(f'{CAMPAIGN}:{kind}:{value}'.encode()).hexdigest()

def claim_identities(db,j,contact,routes):
    values={identity_key('phone',j.person),identity_key('contact',contact['id'])}
    values.update(identity_key('contact',cid) for cid in j.snapshot.get('matched_contact_ids',[]))
    for f in contact.get('custom_fields_values') or []:
        if f.get('field_code')=='PHONE':
            values.update(identity_key('phone',key(v['value'])) for v in f.get('values') or [])
    for r in routes:
        for k,v in (r.get('recipient') or {}).items():
            values.add(identity_key(r['transport']+':'+k,str(v)))
    conflicts=[db.get(Identity,v) for v in values]
    if any(x and x.recipient_id!=j.id for x in conflicts):
        j.state,j.reason='duplicate','shared_crm_or_messenger_identity';db.commit();return False
    for v,x in zip(values,conflicts):
        if not x:db.add(Identity(id=v,recipient_id=j.id))
    db.commit();return True

def campaign_queue():
    return select(Recipient).where(Recipient.campaign == CAMPAIGN, Recipient.test.is_(False),
                                   Recipient.segment.between(1, 6))

def active_segment(db):
    # An isolated recipient must not pin the segment after everyone else is processed.
    eligible = (Recipient.state != 'attention') | Recipient.reason.notin_(PERSON_ATTENTION)
    return db.scalar(campaign_queue().with_only_columns(Recipient.segment).where(
        Recipient.state.notin_(TERMINAL), eligible).order_by(Recipient.segment).limit(1))

def day_budget(db,segment,stamp):
    day = stamp.astimezone(MSK).date()
    override = db.get(Control, 'daily-plan-' + day.isoformat())
    if override and day < PLAN_START:
        return int(override.data['recipients'])
    row = db.get(Control, f'segment-start-{segment}')
    elapsed = max(0, (day - date.fromisoformat(row.data['day'])).days) if row else 0
    ramp = [5,10,15,25,25,25] if segment == 1 else [15,15,15,25,25,25]
    if day < PLAN_START:
        return ramp[elapsed] if elapsed < len(ramp) else 50
    midnight = datetime.combine(day, datetime.min.time(), MSK).astimezone(timezone.utc)
    yesterday = db.scalar(campaign_queue().with_only_columns(func.count(Recipient.id)).where(
        Recipient.sent_at >= midnight - timedelta(days=1), Recipient.sent_at < midnight))
    if day >= HUNDRED_PLAN_START:
        cap = min(DAILY_RECIPIENT_TARGET, yesterday + 10)
    else:
        cap = min(PREVIOUS_RECIPIENT_TARGET, max(35, yesterday + 10))
    if elapsed < len(ramp):
        cap = min(cap, ramp[elapsed])
    return min(cap, int(override.data['recipients'])) if override else cap

def next_campaign_start(stamp, cap, minimum_gap=300):
    local = stamp.astimezone(MSK)
    midnight = local.replace(hour=0, minute=0, second=0, microsecond=0)
    windows = campaign_windows(local.date(), cap)
    total_hours = sum(end - start for start, end in windows)
    hours_before = 0
    for start, end in windows:
        # Assign each window its share. Missed slots expire, including after restarts.
        slots = round(cap * (hours_before + end - start) / total_hours) - round(cap * hours_before / total_hours)
        hours_before += end - start
        for index in range(slots):
            spacing = (end - start) * 3600 / slots
            slot = midnight + timedelta(hours=start, seconds=index * spacing)
            if slot <= local:
                continue
            spread = int(min(spacing / 10, max(0, (spacing - minimum_gap) / 2)))
            candidate = max(slot + timedelta(seconds=secrets.randbelow(spread+1)),
                            local + timedelta(seconds=minimum_gap))
            if candidate < midnight + timedelta(hours=end, minutes=-1):
                return candidate
    tomorrow = midnight + timedelta(days=1)
    return max(tomorrow + timedelta(hours=campaign_windows(tomorrow.date())[0][0]),
               local + timedelta(seconds=minimum_gap))

def channel_budgets(db, stamp):
    day = stamp.astimezone(MSK).date()
    if day < PLAN_START:
        return dict(CHANNEL_BUDGETS)
    start = datetime.combine(day, datetime.min.time(), MSK).astimezone(timezone.utc)
    totals = dict(db.execute(select(ChannelUsage.transport, func.count()).where(
        ChannelUsage.at >= start-timedelta(days=1), ChannelUsage.at < start,
        ChannelUsage.transport.in_(CHANNEL_BUDGETS)).group_by(ChannelUsage.transport)).all())
    ceilings = {'telegram':110, 'max':50, 'whatsapp':80}
    increase = 10 * ((day - PLAN_START).days + 1)
    return {name:min(ceilings[name], base + increase, max(base, totals.get(name, 0) + 10))
            for name, base in CHANNEL_BUDGETS.items()}

def production_enabled(db):
    row=db.get(Control,'production')
    return bool(row and row.data.get('enabled') and row.data.get('audit_complete') and row.data.get('source_sha256'))

def bundle_query():
    holds_queue = (Recipient.state == 'attention') & Recipient.reason.notin_(PERSON_ATTENTION)
    return campaign_queue().where(Recipient.state.in_(BUNDLE_STATES) | holds_queue)

def open_bundle(db):
    return db.scalar(bundle_query().with_only_columns(Recipient.id).limit(1))

def provider_retry_at(db, stamp):
    # Two distinct uncertain deliveries in quick succession indicate a possible provider outage.
    # Age out the pause automatically. Neither of the uncertain sends is retried.
    window = timedelta(minutes=15)
    attempts = db.execute(select(Part.recipient_id, Part.at).join(Recipient, Recipient.id == Part.recipient_id)
        .where(Recipient.campaign == CAMPAIGN, Recipient.test.is_(False), Recipient.state == 'attention',
               Recipient.reason.in_(('network_result_unknown', 'interrupted_or_unknown_send', 'provider_result_unknown', 'provider_confirmation_missing')),
               Part.state.in_(('unknown', 'pending')), Part.at > stamp - 2 * window)
        .order_by(Part.at.desc())).all()
    if not attempts:
        return None
    last_id, last_at = attempts[0]
    until = aware(last_at) + window
    if until > stamp and any(rid != last_id and aware(at) >= aware(last_at) - window for rid, at in attempts):
        return until
    return None

def queue_condition(db):
    if offer_closed(now()):
        return 'attention', 'offer_expired', 'Срок предложения завершён'
    halt = account_halt(db)
    if halt:
        return 'attention', halt.data.get('reason'), 'Остановлена · ограничение аккаунта'
    if not production_enabled(db):
        return 'paused', None, 'На паузе'
    current = db.scalar(bundle_query().order_by(case((Recipient.state == 'attention', 0), else_=1), Recipient.id).limit(1))
    if current and current.state == 'attention':
        return 'attention', current.reason, f'Остановлена · проверка записи №{current.id}'
    heartbeat = db.get(Control, 'heartbeat')
    if not heartbeat or now() - datetime.fromisoformat(heartbeat.data['at']) >= timedelta(minutes=3):
        return 'attention', 'worker_heartbeat_stale', 'Нет связи с обработчиком'
    local = now().astimezone(MSK)
    if outbound_account(db, local) == '':
        return 'attention', 'campaign_source_unconfigured', 'Не подтверждён канал MAX для кампании'
    segment = active_segment(db)
    if segment is None:
        review = db.scalar(campaign_queue().with_only_columns(Recipient.id).where(Recipient.state == 'attention').limit(1))
        if review:
            return 'attention', 'only_review_remaining', 'Остались записи на проверке'
        return 'production', None, 'Очередь обработана'
    start_day = db.get(Control, 'production').data.get('start_day')
    cap = day_budget(db, segment, local)
    if (start_day and local.date().isoformat() < start_day) or not in_campaign_window(local, cap):
        return 'production', None, 'Ожидает окна отправки'
    retry_at = provider_retry_at(db, local)
    if retry_at:
        return 'production', None, f'Пауза связи до {retry_at.astimezone(MSK):%H:%M} МСК'
    if current and current.state in ('pending', 'inflight'):
        return 'production', None, 'Ожидает подтверждения отправки'
    if not current:
        used, usage = daily_usage(db, local)
        if used >= cap:
            return 'production', None, 'Достигнут дневной лимит'
        limits = channel_budgets(db, local)
        available = {name for name, limit in limits.items() if usage[name] + 2 <= limit}
        if len(available) < len(limits) and queue_next(db) and not queue_next(db, available_channels=available):
            return 'production', None, 'Ожидает дневного бюджета канала'
    return 'production', None, 'Работает по расписанию'

def mode(db):
    return queue_condition(db)[0]

def daily_usage(db,stamp):
    start=datetime.combine(stamp.astimezone(MSK).date(),datetime.min.time(),MSK).astimezone(timezone.utc)
    parts=list(db.scalars(select(Part).join(Recipient,Recipient.id==Part.recipient_id).where(Part.at>=start,Recipient.test==False)))
    parts=[p for p in parts if not p.reason.startswith('preflight_')]
    jobs={j.id:j for j in db.scalars(select(Recipient).where(Recipient.id.in_({p.recipient_id for p in parts})))} if parts else {}
    channels={k:0 for k in CHANNEL_BUDGETS}
    for p in parts:
        r=jobs[p.recipient_id].snapshot['routes'][p.position]
        channels[r['transport']]+=1
    own_ids={p.message_id for p in parts if p.message_id}
    for e in db.scalars(select(ChannelUsage).where(ChannelUsage.at>=start)):
        if e.id not in own_ids and e.transport in channels:channels[e.transport]+=1
    # Reserve a photo slot for all accepted or uncertain texts, including previous days.
    for j in db.scalars(select(Recipient).where(Recipient.test==False,Recipient.state.in_(['pending','inflight','photo_ready']))):
        ps=list(db.scalars(select(Part).where(Part.recipient_id==j.id)))
        for p in ps:
            if p.kind=='text' and p.state in {'sent','pending','inflight','unknown'} and not any(q.kind=='photo' for q in ps):
                channels[j.snapshot['routes'][p.position]['transport']]+=1
    return len({p.recipient_id for p in parts if p.kind=='text'}),channels

def channel_room(db,j,pos,kind):
    if j.test:return True
    _,usage=daily_usage(db,now())
    channel=j.snapshot['routes'][pos]['transport']
    # The pending photo already owns its slot; text must reserve two slots.
    return usage[channel]+(2 if kind=='text' else 0)<=channel_budgets(db,now())[channel]

def queue_next(db,existing_only=False,available_channels=None):
    segment=active_segment(db)
    if not segment:return None
    jobs=list(db.scalars(campaign_queue().where(Recipient.segment==segment,Recipient.state=='queued')))
    # Do not send until the entire active segment's history/identities are checked.
    if any(not j.snapshot.get('enriched') for j in jobs):return None
    if existing_only:jobs=[j for j in jobs if j.snapshot.get('chat_history')=='existing']
    if available_channels is not None:
        account = outbound_account(db, now())
        def selectable(j):
            routes = outbound_routes(j, account)
            # Return an unroutable person for isolation before creating any CRM deal.
            if account is not None and not routes:
                return True
            return bool(routes and routes[0][1]['transport'] in available_channels)
        jobs = [j for j in jobs if selectable(j)]
    return next(iter(sorted(jobs,key=lambda j:(-int(j.snapshot.get('last_incoming',0)),-int(j.snapshot.get('last_purchase',0)),j.id))),None)

def enrich_one(db,c):
    segment=active_segment(db)
    if not segment:return
    jobs=db.scalars(campaign_queue().where(Recipient.segment==segment,Recipient.state=='queued').order_by(Recipient.id))
    j=next((x for x in jobs if not x.snapshot.get('enriched')),None)
    if not j:return
    if db.scalar(select(Part.id).where(Part.recipient_id==j.id).limit(1)):
        j.snapshot={**j.snapshot, 'enriched':True}
        db.commit()
        return
    if not j.contact_id:
        if j.snapshot.get('matched_contact_ids'):stop(db,j,'ambiguous_crm_contacts');return
        channels=c.wz.get('/channels');channels.raise_for_status()
        from app.reservation_reminders import ReminderSettings
        settings=ReminderSettings()
        routes=[]
        for transport in ('telegram','max','whatsapp'):
            candidates=[x for x in channels.json() if x.get('transport')==('tgapi' if transport=='telegram' else transport)]
            configured=getattr(settings,transport+'_channel')
            channel=configured or (candidates[0]['channelId'] if len(candidates)==1 else None)
            if channel:
                routes.append({'transport':transport,'channelId':channel,'recipient':{'chatId' if transport=='whatsapp' else 'phone':j.snapshot['phone']}})
        if not routes:stop(db,j,'no_configured_channels');return
        # This is a new CRM contact, not evidence of an existing dialogue.
        j.snapshot={**j.snapshot,'routes':routes,'last_incoming':0,'chat_history':'new','enriched':True,'checked_at':now().isoformat()};db.commit();return
    from app.stage_notifications import resolve_plan,StageSettings
    from app.reservation_reminders import ReminderSettings
    contact=c.get(f'/api/v4/contacts/{j.contact_id}')
    phones={phone(v['value']) for f in contact.get('custom_fields_values') or [] if f.get('field_code')=='PHONE' for v in f.get('values') or []}
    if j.person not in {key(p) for p in phones}:stop(db,j,'contact_phone_changed');return
    class Capture:
        def __init__(self):self.wz=c.wz;self.incoming=[];self.talks=[]
        def get(self,path,**kwargs):
            data=c.get(path,**kwargs)
            if path=='/api/v4/events':self.incoming=data.get('_embedded',{}).get('events',[])
            if path=='/api/v4/talks':self.talks=data.get('_embedded',{}).get('talks',[])
            return data
    capture=Capture()
    routes=resolve_plan(db,capture,{},contact,StageSettings(),ReminderSettings(),routing={'order':['telegram','max','whatsapp'],'previous_first':True,'social_fallback':False})
    routes=[r for r in routes if r.get('recipient') and r.get('channelId')]
    if not routes:j.state,j.reason='unreachable','no_verified_destination';db.commit();return
    if not claim_identities(db,j,contact,routes):return
    latest=max((int(e.get('created_at',0)) for e in capture.incoming),default=0)
    from app.stage_notifications import ORIGINS
    direct=any(ORIGINS.get((v.get('message') or {}).get('origin'),(v.get('message') or {}).get('origin')) in ('telegram','max','whatsapp') for e in capture.incoming for v in e.get('value_after') or [])
    j.snapshot={**j.snapshot,'routes':routes,'last_incoming':latest,'chat_history':'existing' if direct else 'new','direct_history_verified':True,'enriched':True,'checked_at':now().isoformat()};db.commit()

def create_campaign_deal(db,j,c):
    owner=duty(now())
    if j.contact_id:
        contact=c.get(f'/api/v4/contacts/{j.contact_id}')
        phones={key(v['value']) for f in contact.get('custom_fields_values') or [] if f.get('field_code')=='PHONE' for v in f.get('values') or []}
        if j.person not in phones:stop(db,j,'contact_phone_changed');return
        if not claim_identities(db,j,contact,j.snapshot['routes']):return
    if not j.contact_id and not create_campaign_contact(db,j,c):return
    users=c.get('/api/v4/users').get('_embedded',{}).get('users',[])
    if not any(u['id']==owner and u.get('rights',{}).get('is_active') for u in users):raise ValueError('inactive_shift_owner')
    # Claim before CRM mutation. Interrupted creation is never blindly retried.
    j.state='crm_inflight';j.snapshot={**j.snapshot,'crm_claim_at':now().isoformat()};db.commit()
    payload=[{'name':f'Рассылка от 11.11 · #{j.id}','pipeline_id':10730010,'status_id':89984117,'responsible_user_id':owner,
        '_embedded':{'contacts':[{'id':j.contact_id,'is_main':True}],'tags':[{'name':CAMPAIGN},{'name':f'Сегмент {j.segment}'}]}}]
    try:
        r=c.amo.post('/api/v4/leads',json=payload);r.raise_for_status()
        j.lead_id=int(r.json()['_embedded']['leads'][0]['id']);db.commit()
        lead=c.get(f'/api/v4/leads/{j.lead_id}',**{'with':'contacts'})
        if lead.get('pipeline_id')!=10730010 or lead.get('status_id')!=89984117 or lead.get('responsible_user_id')!=owner:raise ValueError('crm_readback_mismatch')
        j.state='prepared';db.commit()
    except Exception:
        stop(db,j,'crm_creation_requires_reconciliation');raise

def production_tick(db,c,asset):
    if offer_closed(now()):
        return
    # Enrichment is read-only with respect to CRM; available while paused.
    refresh_history_day(db)
    resolve_ambiguous_one(db,c)
    import time
    started=time.monotonic()
    for _ in range(5):
        enrich_one(db,c)
        if time.monotonic()-started>15:break
    if not production_enabled(db) or account_halt(db):return
    local=now().astimezone(MSK)
    segment = active_segment(db)
    if segment is None:return
    cap = day_budget(db, segment, local)
    if not in_campaign_window(local, cap, starting=True):return
    # No parallel bundle: finish or reconcile the current one first.
    pending=open_bundle(db)
    if pending or provider_retry_at(db, local):return
    first=db.get(Control,'segment-start-1')
    account = outbound_account(db, local)
    if account is not None and (not account or not db.get(Control,DEAL_ROUTING).data.get('enabled')):return
    pilot_day=account is None and segment==1 and (not first or first.data['day']==local.date().isoformat())
    used, channels = daily_usage(db,local)
    limits = channel_budgets(db,local)
    available = {name for name, limit in limits.items() if channels[name] + 2 <= limit}
    j=queue_next(db,existing_only=pilot_day,available_channels=available)
    if not j:return
    ctl=db.get(Control,'production')
    if local.date()<date.fromisoformat(ctl.data['start_day']):return
    if used>=cap:return
    pace=db.get(Control,'production-pace')
    if pace and now()<datetime.fromisoformat(pace.data['next']):return
    # First customer pilot is existing conversations only.
    if pilot_day and j.snapshot['chat_history']!='existing':
        notice(db,'no-warm-pilot','MANSBAND · Клиентский пилот на паузе\nВ первом сегменте не найден подтверждённый входящий диалог. Нужна проверка.');return
    if account is not None and not outbound_routes(j, account):
        j.state, j.reason = 'attention', 'collection_route_unavailable'
        db.commit()
        return
    if j.replied_at or j.classification in ('refusal','unsubscribe') or db.get(Control, 'unsubscribe-'+j.person):
        j.state = 'reply_handoff'
        db.commit()
        return
    if account is not None:
        position, route = outbound_routes(j,account)[0]
        if position == len(j.snapshot.get('routes') or []):
            j.snapshot = {**j.snapshot, 'routes':[*j.snapshot.get('routes', []), route]}
            db.commit()
    if j.reason == 'channel_budget_wait' and j.lead_id:
        j.state,j.reason='prepared',''
        db.commit()
    else:
        create_campaign_deal(db,j,c)
    dispatch(db,j,c,asset)

class PromoPaymentIssue(BaseModel):
    lead: int
    number: int
    reason: Literal['missing_order', 'missing_shipment', 'shipment_unposted', 'order_payment']
    cash_kopecks: int
    ledger_kopecks: int
    ledger_entries: int
    order_paid_kopecks: int | None = None


class MailingSale(BaseModel):
    source: Literal['kassa','demand','retaildemand']
    document: str
    number: int
    lead: int
    person: str
    at: datetime
    net: int


class PurchaseBatch(BaseModel):
    checked_at: datetime
    records: list[dict]
    promo_issues: list[PromoPaymentIssue] | None = None
    report_sales: list[MailingSale] | None = None
    source: Literal['kassa'] = 'kassa'

@router.post('/internal/templates/campaign/purchases',dependencies=[Depends(admin)])
def purchase_feed(body: PurchaseBatch):
    if len(body.records)>10000 or len(body.promo_issues or [])>10000 or body.checked_at.tzinfo is None:raise HTTPException(400)
    if body.report_sales is not None and (len(body.report_sales)>10000 or any(
        s.at.tzinfo is None or s.at>body.checked_at or min(s.number,s.lead,s.net)<0 or not s.document or
        (s.person and not re.fullmatch('[a-f0-9]{64}',s.person)) for s in body.report_sales)):
        raise HTTPException(400,'Некорректный источник продаж')
    with get_session_factory()() as db:
        # A full verified feed replaces the previous observations atomically.
        db.execute(text('SELECT pg_advisory_xact_lock(674001953)'))
        row=db.get(Control,'purchase-sync-verified')
        if row and body.checked_at <= datetime.fromisoformat(row.data['at']):
            return row.data.get('result',{})
        matched=set()
        result=ingest_purchases(db,body.records,matched=matched)
        for purchase in db.scalars(select(Purchase)):
            if purchase.id.startswith('kassa:') and purchase.id not in matched:
                purchase.evidence={**purchase.evidence,'active':False,'invalidated_at':body.checked_at.isoformat()}
        if not row:row=Control(id='purchase-sync-verified',data={});db.add(row)
        from app.mailing_analytics import purchase_documents, update_audience_lifecycle
        update_audience_lifecycle(db, now())
        row.data={'at':body.checked_at.isoformat(),'source':'kassa','coverage':'observed_kassa_documents',
                  'result':result,'promo_documents':purchase_documents(body.records),
                  **({'report_sales':[s.model_dump(mode='json') for s in body.report_sales]} if body.report_sales is not None else {}),
                  **({'promo_issues':[issue.model_dump() for issue in body.promo_issues]} if body.promo_issues is not None else {})};db.commit()
        return result

def ingest_purchases(db,records,*,matched=None):
    jobs=list(db.scalars(select(Recipient).where(Recipient.test==False,Recipient.sent_at.is_not(None))))
    result={'linked':0,'observed':0,'ignored':0,'ambiguous':0}
    for record in records:
        if record.get('test') or not record.get('document_id') or not record.get('paid') or not record.get('posted') or record.get('cancelled'):
            result['ignored']+=1;continue
        try:
            stamp=datetime.fromisoformat(record['at']);created=datetime.fromisoformat(record['order_created_at'])
            amount=int(record['amount_kopecks']);refund=int(record.get('refund_kopecks',0))
            if not stamp.tzinfo or not created.tzinfo or amount<=0 or refund<0 or refund>amount:raise ValueError()
        except (KeyError,ValueError,TypeError):result['ignored']+=1;continue
        person=record.get('person')
        candidates=[j for j in jobs if ((person and j.person==person) or (j.lead_id and j.lead_id==record.get('amo_lead_id'))) and aware(j.sent_at)<=stamp and aware(j.sent_at)<=created]
        if len(candidates)!=1:
            result['ambiguous' if candidates else 'ignored']+=1;continue
        j=candidates[0];identity='kassa:'+str(record['document_id'])
        linked=bool(j.lead_id and j.lead_id==record.get('amo_lead_id'))
        p=db.get(Purchase,identity)
        if p and p.recipient_id!=j.id:result['ambiguous']+=1;continue
        if not p:p=Purchase(id=identity,recipient_id=j.id,at=stamp);db.add(p)
        p.amount_kopecks,p.refund_kopecks,p.linked=amount,refund,linked
        p.evidence={k:record[k] for k in ('document_id','order_id','amo_lead_id','at','order_created_at','payment_ids') if k in record}|{'active':True}
        if matched is not None:matched.add(identity)
        result['linked' if linked else 'observed']+=1
    if matched is None:db.commit()
    return result


def purchase_sync_fresh(db):
    row=db.get(Control,'purchase-sync-verified')
    return bool(row and now()-datetime.fromisoformat(row.data['at'])<timedelta(minutes=30))


class ChannelUsage(Base):
    __tablename__='campaign_channel_usage'
    id: Mapped[str] = mapped_column(String(100),primary_key=True)
    channel: Mapped[str] = mapped_column(String(100))
    transport: Mapped[str] = mapped_column(String(24))
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True),index=True)

TABLES.append(ChannelUsage.__table__)

def create_campaign_contact(db,j,c):
    from app.reservation_reminders import ReminderSettings
    # Fresh exact phone verification immediately before creation, no substring match.
    candidates=c.get('/api/v4/contacts',query=j.snapshot['phone'],limit=250).get('_embedded',{}).get('contacts',[])
    exact=[x for x in candidates if j.person in {key(v['value']) for f in x.get('custom_fields_values') or [] if f.get('field_code')=='PHONE' for v in f.get('values') or []}]
    if len(candidates)>=250 or len(exact)>1:stop(db,j,'ambiguous_crm_contacts');return False
    if exact:
        j.contact_id=exact[0]['id'];j.snapshot={**j.snapshot,'enriched':False};j.state='queued';db.commit();return False
    j.state='crm_inflight';j.snapshot={**j.snapshot,'crm_claim_at':now().isoformat()};db.commit()
    try:
        r=c.amo.post('/api/v4/contacts',json=[{'name':j.snapshot.get('name') or 'Клиент MANSBAND','custom_fields_values':[{'field_code':'PHONE','values':[{'value':'+'+j.snapshot['phone'],'enum_code':'WORK'}]}]}]);r.raise_for_status()
        j.contact_id=int(r.json()['_embedded']['contacts'][0]['id']);db.commit()
        contact=c.get(f'/api/v4/contacts/{j.contact_id}')
        if not claim_identities(db,j,contact,j.snapshot['routes']):return False
        return True
    except Exception:
        stop(db,j,'crm_contact_creation_requires_reconciliation');raise

class QueueCommand(BaseModel):
    actor: str = 'internal'
    action: Literal['pause','resume','exclude']
    reason: str
    recipient_id: int|None = None

@router.get('/internal/templates/campaign/queue',dependencies=[Depends(admin)])
def queue_status(state: str='', page: int=1, segment: int=0, search: str=''):
    if page<1 or page>1000 or segment not in range(7) or len(search)>100:raise HTTPException(400)
    with get_session_factory()() as db:
        base=campaign_queue()
        query=base
        if state=='buyers':
            live_purchases=select(Purchase.recipient_id).where(or_(Purchase.evidence['active'].as_boolean()==True,Purchase.evidence['active'].as_boolean().is_(None)))
            query=query.where(Recipient.id.in_(live_purchases))
        elif state=='replies':query=query.where(Recipient.replied_at.is_not(None))
        elif state=='sent':query=query.where(Recipient.sent_at.is_not(None))
        elif state=='delivered':
            from app.reservation_reminders import ReminderEvent
            proven = select(Part.recipient_id).join(ReminderEvent,ReminderEvent.message_id==Part.message_id).where(
                Part.kind.in_(('text','photo')), ReminderEvent.status.in_(('delivered','read'))).group_by(
                Part.recipient_id,Part.position).having(func.count(Part.kind.distinct())==2)
            query=query.where(Recipient.id.in_(proven))
        elif state=='excluded':query=query.where(Recipient.state.in_(['excluded','duplicate']))
        elif state in ('interest','refusal','unsubscribe','review'):query=query.where(Recipient.classification==state)
        elif state:query=query.where(Recipient.state==state)
        if segment:query=query.where(Recipient.segment==segment)
        if search.strip():
            term=search.strip().replace('\\','\\\\').replace('%','\\%').replace('_','\\_')
            tests=[Recipient.snapshot['name'].as_string().ilike('%'+term+'%',escape='\\'),Recipient.snapshot['phone'].as_string().ilike('%'+term+'%',escape='\\')]
            if search.strip().lstrip('#').isdigit():tests.append(Recipient.id==int(search.strip().lstrip('#')))
            query=query.where(or_(*tests))
        total=db.scalar(select(func.count()).select_from(query.subquery()))
        jobs=list(db.scalars(query.order_by(Recipient.segment,Recipient.id).offset((page-1)*50).limit(50)))
        ids=[j.id for j in jobs]
        parts=list(db.scalars(select(Part).where(Part.recipient_id.in_(ids)))) if ids else []
        attempted={p.recipient_id for p in parts}
        outcomes, receipts=delivery_results(db,jobs,parts,now())
        purchases=list(db.scalars(select(Purchase).where(Purchase.recipient_id.in_(ids)))) if ids else []
        by_recipient={}
        for p in purchases:
            if p.evidence.get('active',True):by_recipient.setdefault(p.recipient_id,[]).append({'id':p.id,'linked':p.linked,'net_kopecks':p.amount_kopecks-p.refund_kopecks,'document_id':p.evidence.get('document_id'),'at':p.at.isoformat()})
        current=active_segment(db)
        used,channels=daily_usage(db,now())
        segments=[]
        grouped=db.execute(select(Recipient.segment,func.count(),
            func.sum(case((Recipient.sent_at.is_not(None),1),else_=0)),
            func.sum(case((Recipient.state.in_(TERMINAL),1),else_=0)),
            func.sum(case((Recipient.state=='attention',1),else_=0)),
            func.sum(case((Recipient.snapshot['chat_history'].as_string()=='existing',1),else_=0)),
            func.sum(case((Recipient.snapshot['enriched'].as_boolean()==True,1),else_=0)))
            .where(Recipient.test==False,Recipient.segment.between(1,6)).group_by(Recipient.segment).order_by(Recipient.segment))
        for n,count,sent,done,attention,existing,checked in grouped:
            segments.append({'segment':n,'total':count,'sent':sent,'processed':done,'attention':attention,'existing':existing,'checked':checked})
        ctl=db.get(Control,'production');queue_mode,halt_reason,status=queue_condition(db)
        account = outbound_account(db, now())
        excluded_keys = set(db.scalars(select(Control.id).where(Control.id.in_(['unsubscribe-'+j.person for j in jobs]))))
        unsubscribed = {j.person for j in jobs if 'unsubscribe-'+j.person in excluded_keys}
        start=(ctl.data.get('start_day') if ctl else None)
        local=now().astimezone(MSK)
        day=max(local.date(),date.fromisoformat(start)) if start else local.date()
        next_window=None
        day_start = datetime.combine(day, datetime.min.time(), MSK)
        cap = day_budget(db,current,day_start) if current else 0
        for offset in range(2):
            window_day = day_start + timedelta(days=offset)
            window_cap = day_budget(db,current,window_day) if current and offset else cap
            for hour,end in campaign_windows(window_day.date(), window_cap):
                candidate=window_day+timedelta(hours=hour)
                if candidate.date()>date(2026,12,31):continue
                if candidate+timedelta(hours=end-hour)>local:
                    next_window=candidate.isoformat();break
            if next_window:break
        return {'mode':queue_mode,'status':status,'segment':current,'day_budget':cap,'today_started':used,
            'server_time':now().isoformat(),'start_day':start,'next_window':next_window,'offer_expired':offer_closed(local),
            'halt_reason':halt_reason,'segments':segments,'total':total,'page_size':50,
            'channel_usage':channels,'channel_budgets':channel_budgets(db,local),'purchase_sync_fresh':purchase_sync_fresh(db),
            'purchase_coverage':'Касса: оплаченные проведённые документы МойСклад. Продажи вне кассы требуют сверки.',
            'items':[{'id':j.id,'outcome':outcomes[j.id],'text_delivered_or_read':j.id in receipts,'route_preview':route_preview(j,account,j.id in attempted,
                          halt_reason or ('paused' if queue_mode=='paused' else None),local,unsubscribed),'name':j.snapshot.get('name') or '',
                'phone_tail':str(j.snapshot.get('phone') or '')[-4:],
                'segment':j.segment,'state':j.state,'reason':j.reason,'lead_id':j.lead_id,'contact_id':j.contact_id,'matched_contact_ids':j.snapshot.get('matched_contact_ids',[]),
                'can_exclude':j.id not in attempted,'can_classify':bool(j.replied_at),
                'classification':j.classification,'chat_history':j.snapshot.get('chat_history','unverified'),'purchases':by_recipient.get(j.id,[]),
                'sent_at':j.sent_at.isoformat() if j.sent_at else None,'replied_at':j.replied_at.isoformat() if j.replied_at else None} for j in jobs]}

@router.post('/internal/templates/campaign/control',dependencies=[Depends(admin)])
def queue_command(body: QueueCommand):
    if not body.reason.strip() or len(body.reason)>500:raise HTTPException(400,'Нужна причина, до 500 символов')
    with get_session_factory()() as db:
        operator_lock(db)
        row=db.get(Control,'production')
        if body.action=='exclude':
            j=db.get(Recipient,body.recipient_id)
            if not j or j.test:raise HTTPException(404)
            if db.scalar(select(Part.id).where(Part.recipient_id==j.id).limit(1)):raise HTTPException(409,'Есть попытка отправки. Сначала нужна сверка результата.')
            j.state='excluded';j.reason='operator_excluded';j.snapshot={**j.snapshot,'exclusion_reason':body.reason,'excluded_at':now().isoformat()}
        elif body.action=='pause':
            if not row:row=Control(id='production',data={});db.add(row)
            row.data={**row.data,'enabled':False,'reason':body.reason,'changed_at':now().isoformat()}
        else:
            if not row or not row.data.get('audit_complete') or not row.data.get('source_sha256'):raise HTTPException(409,'Техническая приёмка ещё не закрыта')
            if account_halt(db):raise HTTPException(409,'Есть ограничение аккаунта. Нужна техническая сверка, кнопка не снимает блокировку.')
            if offer_closed(now()):raise HTTPException(409,'Срок шаблонов закончился')
            row.data={**row.data,'enabled':True,'reason':body.reason,'changed_at':now().isoformat()}
        db.add(Control(id='operator-'+secrets.token_hex(16),data=body.model_dump()|{'at':now().isoformat()}));db.commit()
        return {'mode':mode(db),'action':body.action}

def resolve_ambiguous_one(db,c):
    segment = active_segment(db) or 6
    candidates=db.scalars(campaign_queue().where(Recipient.segment<=segment,Recipient.reason=='ambiguous_crm_contacts',Recipient.state=='attention').order_by(Recipient.segment,Recipient.id))
    j=next((x for x in candidates if not x.snapshot.get('ambiguity_reviewed')),None)
    if not j:return
    history=[]
    for cid in j.snapshot.get('matched_contact_ids',[]):
        contact=c.get(f'/api/v4/contacts/{cid}')
        phones={key(v['value']) for f in contact.get('custom_fields_values') or [] if f.get('field_code')=='PHONE' for v in f.get('values') or []}
        if j.person not in phones:continue
        events=c.get('/api/v4/events',**{'filter[entity]':'contact','filter[entity_id]':cid,'filter[type]':'incoming_chat_message','limit':100}).get('_embedded',{}).get('events',[])
        history.append((max((int(e.get('created_at',0)) for e in events),default=0),cid))
    history.sort(reverse=True)
    j.snapshot={**j.snapshot,'ambiguity_reviewed':True,'contact_history':[{'contact_id':cid,'last_incoming':stamp} for stamp,cid in history]}
    if history and history[0][0]>0 and (len(history)==1 or history[0][0]>history[1][0]):
        j.contact_id=history[0][1];j.state,j.reason='queued',''
        j.snapshot={**j.snapshot,'identity_resolution':'unique_latest_incoming_same_exact_phone'}
    db.commit()


def operator_lock(db):
    if db.get_bind().dialect.name=='postgresql' and not db.scalar(text('SELECT pg_try_advisory_xact_lock(:key)'),{'key':LOCK}):
        raise HTTPException(409,'Обработчик выполняет текущую проверку. Повтори действие через несколько секунд.')


def refresh_history_day(db):
    segment=active_segment(db)
    if not segment:return
    identity=f'history-day-{segment}'
    ctl=db.get(Control,identity);today=now().astimezone(MSK).date().isoformat()
    if ctl and ctl.data.get('day')==today:return
    for j in db.scalars(campaign_queue().where(Recipient.segment==segment,Recipient.state=='queued',Recipient.contact_id>0,
                                              Recipient.reason!='channel_budget_wait',
                                              ~select(Part.id).where(Part.recipient_id==Recipient.id).exists())):
        stamp=j.snapshot.get('checked_at')
        checked=datetime.fromisoformat(stamp).astimezone(MSK).date().isoformat() if stamp else None
        if checked!=today:j.snapshot={**j.snapshot,'enriched':False}
    if not ctl:ctl=Control(id=identity,data={});db.add(ctl)
    ctl.data={'day':today};db.commit()
