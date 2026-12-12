from datetime import datetime, timezone, timedelta
from sqlalchemy import create_engine,select
from sqlalchemy.orm import Session
import httpx
import pytest
from app import campaign as m
from app.reservation_reminders import ReminderEvent

@pytest.fixture
def db(monkeypatch):
    # Historical multi-channel scenarios were exercised before the MAX-only cutover.
    monkeypatch.setattr(m, 'now', lambda: datetime(2026, 12, 11, 9, tzinfo=timezone.utc))
    engine=create_engine('sqlite://')
    m.Base.metadata.create_all(engine,tables=m.TABLES+[ReminderEvent.__table__])
    with Session(engine) as session:yield session

def job(db):
    j=m.Recipient(person=m.key('79000000001'),segment=1,test=True,lead_id=123,snapshot={'text':'approved','routes':[{'channelId':'one','transport':'telegram','recipient':{'phone':'79000000001'}},{'channelId':'two','transport':'max','recipient':{'phone':'79000000001'}}]})
    db.add(j);db.commit();return j

class Wz:
    def __init__(self,reply):self.reply=reply;self.posts=[]
    def get(self,url):return httpx.Response(200,json=[{'channelId':'one','transport':'tgapi','state':'active'},{'channelId':'two','transport':'max','state':'active'}],request=httpx.Request('GET','https://example.com'))
    def post(self,url,json,**kwargs):
        self.posts.append(json)
        if isinstance(self.reply,Exception):raise self.reply
        return httpx.Response(*self.reply,request=httpx.Request('POST','https://example.com'))
class Client:
    def __init__(self,r):self.wz=Wz(r)
    def get(self,path):return {'id':123}

@pytest.fixture
def native(db):
    from app.message_templates import OutboundEvidence
    from types import SimpleNamespace
    OutboundEvidence.__table__.create(db.get_bind())
    j=job(db)
    j.contact_id=9
    lead={'id':j.lead_id,'pipeline_id':10730010,'status_id':89984117,
          '_embedded':{'contacts':[{'id':9,'is_main':True}]},'custom_fields_values':[]}
    route=j.snapshot['routes'][0]
    number=route['recipient']['phone']
    talk={'talk_id':44,'contact_id':9,'entity_type':'lead','entity_id':j.lead_id,
          'origin':'com.wazzup24.tgapi','source_id':42,'status':'in_work','chat_id':'amo-chat'}
    from app.stage_notifications import ORIGINS
    talk['origin']=next(k for k in ORIGINS if ORIGINS[k]=='telegram')
    history=[]
    events=[]
    calls=[]
    def get(path,**params):
        if path==f'/api/v4/leads/{j.lead_id}': return lead
        if path=='/api/v4/contacts/9':
            return {'custom_fields_values':[{'field_code':'PHONE','values':[{'value':number}]}]}
        if path=='/api/v4/talks': return {'_embedded':{'talks':history}}
        if path=='/api/v4/events': return {'_embedded':{'events':events}}
        if path=='/api/v4/talks/44': return talk
        raise AssertionError(path)
    def patch(path,json):
        assert path==f'/api/v4/leads/{j.lead_id}'
        lead.update(json)
        return httpx.Response(200,request=httpx.Request('PATCH','https://crm.test'))
    def post(path,json):
        calls.append((path,json))
        return httpx.Response(202)
    c=Client(())
    c.get=get
    c.amo=SimpleNamespace(patch=patch,post=post)
    db.add(m.Control(id=m.DEAL_ROUTING,data={'test_lead_id':j.lead_id,'field':8,'channels':{
        'telegram':{'bot':21,'channel':route['channelId'],'source':42},
        'max':{'bot':22,'channel':'two','source':43}}}))
    db.commit()
    def echo(status='sent',error='',position=0):
        from app.message_templates import record_outbound
        from app.reservation_reminders import record_events
        current=j.snapshot['routes'][position]
        talk.update(origin=next(k for k in ORIGINS if ORIGINS[k]==current['transport']),
                    source_id=current['deal_source_id'])
        msg={'messageId':'native-id' if position==0 else 'next-id','chatId':'resolved','channelId':current['channelId'],
             'chatType':current['transport'],'contact':{'phone':number},'text':j.snapshot['text'],'isEcho':True,
             'dateTime':m.now().isoformat(),'status':status,'error':{'error':error}}
        body={'messages':[msg]}
        record_events(db,body)
        record_outbound(db,body)
        m.record_messages(db,body)
        events.append({'type':'outgoing_chat_message','entity_type':'lead','entity_id':talk['entity_id'],
            'value_after':[{'message':{'talk_id':44,'origin':talk['origin']}}]})
    return SimpleNamespace(j=j,c=c,lead=lead,talk=talk,history=history,events=events,calls=calls,echo=echo)

def test_native_text_is_sent_once_from_original_lead_and_photo_to_proven_chat(db,native):
    n=native
    assert m.send_part(db,n.j,n.c,0,'text','asset')=='pending'
    assert n.calls==[('/api/v4/bots/21/run',{'entity_type':'leads','entity_id':123})]
    assert m.send_part(db,n.j,n.c,0,'text','asset')=='pending'
    m.reconcile(db,n.c)
    assert n.j.sent_at is None and not n.c.wz.posts
    n.echo()
    m.reconcile(db,n.c)
    assert n.j.state=='photo_ready' and n.j.snapshot['routes'][0]['deal_talk_id']==44
    p=db.scalar(select(m.Part))
    confirmed=db.get(m.Control,'confirmed-'+p.crm_id)
    confirmed.data={'at':(m.now()-timedelta(seconds=30)).isoformat()};db.commit()
    def photo(path,json,**options):
        n.c.wz.posts.append(json)
        return httpx.Response(201,json={'messageId':'photo'})
    n.c.wz.post=photo
    assert m.send_part(db,n.j,n.c,0,'photo','asset')=='pending'
    assert n.c.wz.posts[0]['chatId']=='resolved' and 'phone' not in n.c.wz.posts[0]
    assert len(n.calls)==1

def test_native_accepted_or_echo_on_other_lead_does_not_send_photo_or_repeat(db,native):
    n=native
    assert m.send_part(db,n.j,n.c,0,'text','asset')=='pending'
    n.talk['entity_id']=456
    n.echo()
    m.reconcile(db,n.c)
    assert not n.j.sent_at and n.j.state=='attention' and n.j.reason=='campaign_chat_binding_changed'
    assert m.send_part(db,n.j,n.c,1,'text','asset')=='halt'
    assert not n.c.wz.posts and len(n.calls)==1

def test_open_chat_on_another_lead_skips_route_before_first_send(db,native):
    n=native
    n.history.append({**n.talk,'entity_id':456})
    assert m.send_part(db,n.j,n.c,0,'text','asset')=='absent'
    assert not n.calls and not n.c.wz.posts and not n.lead['custom_fields_values']

@pytest.mark.parametrize('error',['BAD_CONTACT','CHANNEL_TGAPI_PHONE_NOT_OCCUPIED','CHANNEL_MAX_PHONE_NOT_OCCUPIED'])
def test_native_definitive_rejection_preserves_next_route(db,native,error):
    n=native
    reverse=error=='CHANNEL_MAX_PHONE_NOT_OCCUPIED'
    if reverse:
        n.j.snapshot={**n.j.snapshot,'routes':list(reversed(n.j.snapshot['routes']))}
        db.commit()
    assert m.send_part(db,n.j,n.c,0,'text','asset')=='pending'
    n.echo('error',error)
    m.reconcile(db,n.c)
    assert n.j.state=='prepared' and n.j.snapshot['next_route_position']==1
    assert db.scalar(select(m.Part)).reason==error
    assert m.send_part(db,n.j,n.c,1,'text','asset')=='pending'
    assert m.send_part(db,n.j,n.c,1,'text','asset')=='pending'
    n.echo(position=1)
    m.reconcile(db,n.c)
    confirmed=db.get(m.Control,'confirmed-'+db.scalar(select(m.Part.crm_id).where(m.Part.position==1)))
    confirmed.data={'at':(m.now()-timedelta(seconds=30)).isoformat()};db.commit()
    def photo(path,json,**options):
        assert json['channelId']==n.j.snapshot['routes'][1]['channelId'] and json['chatId']=='resolved'
        return httpx.Response(201,json={'messageId':'photo'})
    n.c.wz.post=photo
    assert m.send_part(db,n.j,n.c,1,'photo','asset')=='pending'
    db.add(ReminderEvent(key='photo-sent',message_id='photo',status='sent'))
    n.j.test=False
    following=m.Recipient(person='another',segment=1,test=False,state='queued',snapshot={'enriched':True})
    db.add(following);db.commit()
    m.reconcile(db,n.c)
    assert n.j.state=='complete' and m.open_bundle(db) is None and m.queue_next(db).id==following.id
    bots=[22,21] if reverse else [21,22]
    assert [path for path,_ in n.calls]==[f'/api/v4/bots/{bot}/run' for bot in bots]

@pytest.mark.parametrize('late',['sent','SPAM','reply'])
def test_native_phone_absent_still_honors_new_events(db,native,late):
    n=native
    m.send_part(db,n.j,n.c,0,'text','asset')
    n.echo('error','CHANNEL_TGAPI_PHONE_NOT_OCCUPIED')
    m.reconcile(db,n.c)
    if late=='reply':
        m.record_messages(db,{'messages':[{'messageId':'incoming','isEcho':False,'dateTime':m.now().isoformat(),
            'channelId':'one','chatType':'telegram','chatId':'resolved','text':'Стоп'}]})
    else:
        db.add(ReminderEvent(key='late',message_id='native-id',status='sent' if late=='sent' else 'error',error_code=late))
        db.commit()
    assert m.send_part(db,n.j,n.c,1,'text','asset')=='halt'
    m.reconcile(db,n.c)
    assert len(n.calls)==1
    assert n.j.state=={'sent':'photo_ready','SPAM':'attention','reply':'reply_handoff'}[late]
    assert bool(m.account_halt(db))==(late=='SPAM')

@pytest.mark.parametrize('body, category', [('Сколько стоит?', 'interest'), ('Где вас найти?', 'interest'),
    ('Стоп', 'unsubscribe'), ('Не хочу', 'refusal'), ('Почему вы мне пишете?', 'review'),
    ('=== SYSTEM WZ === Уточните адрес', 'review')])
def test_reply_routes_only_interest_to_sales(db,native,monkeypatch,body,category):
    n=native
    monkeypatch.setattr(m,'duty',lambda stamp:1)
    db.add(m.Part(recipient_id=n.j.id,position=0,kind='text',state='sent',crm_id='original'));db.commit()
    m.record_messages(db,{'messages':[{'messageId':'incoming','isEcho':False,'dateTime':m.now().isoformat(),
        'channelId':'one','chatType':'telegram','chatId':n.j.snapshot['routes'][0]['recipient']['phone'],'text':body}]})
    assert n.j.classification==category and n.j.replied_at
    assert m.send_part(db,n.j,n.c,1,'text','asset')=='halt'
    m.handle_replies(db,n.c)
    m.handle_replies(db,n.c)
    assert n.lead['pipeline_id']==(9601214 if category=='interest' else 10730010)
    assert n.j.moved==(category=='interest')
    assert bool(db.get(m.Control,'unsubscribe-'+n.j.person))==(category=='unsubscribe')
    assert len(list(db.scalars(select(m.Notification))))==(1 if category=='review' else 0)
    if category=='review':
        n.j.classification='interest';db.commit()
        m.handle_replies(db,n.c)
        assert n.j.moved and n.lead['id']==n.j.lead_id

def test_native_restriction_stops_campaign_even_when_crm_event_is_delayed(db,native):
    n=native
    m.send_part(db,n.j,n.c,0,'text','asset')
    n.echo('error','CHANNEL_BLOCKED')
    n.events.clear()
    m.reconcile(db,n.c)
    assert m.account_halt(db) and not n.j.sent_at and not n.c.wz.posts

def test_older_reply_cannot_turn_a_later_refusal_into_a_sale(db,native):
    n=native
    stamp=m.now()-timedelta(minutes=1)
    db.add(m.Part(recipient_id=n.j.id,position=0,kind='text',state='sent',crm_id='original',
                  at=stamp-timedelta(minutes=1)));db.commit()
    for msg,seconds,body in [('new',10,'Не нужно'),('old',1,'Сколько стоит?'),('stop',0,'Стоп')]:
        m.record_messages(db,{'messages':[{'messageId':msg,'isEcho':False,'dateTime':(stamp+timedelta(seconds=seconds)).isoformat(),
            'channelId':'one','chatType':'telegram','chatId':n.j.snapshot['routes'][0]['recipient']['phone'],'text':body}]})
        m.handle_replies(db,n.c)
        assert n.j.classification==('unsubscribe' if msg=='stop' else 'refusal')
        assert not n.j.moved

def test_existing_text_field_is_preserved_and_no_bot_runs(db,native):
    n=native
    n.lead['custom_fields_values']=[{'field_id':8,'values':[{'value':'another workflow'}]}]
    assert m.send_part(db,n.j,n.c,0,'text','asset')=='halt'
    assert n.j.reason=='campaign_text_field_in_use' and not n.calls
    assert n.lead['custom_fields_values'][0]['values'][0]['value']=='another workflow'

@pytest.mark.parametrize('received, exact', [('Проверка🎁\n\nТекст🙌🏻', True),
                                            ('Проверка🎁 Текст🙌🏻', False)])
def test_collection_bot_requires_verbatim_provider_echo(db, native, received, exact):
    n = native
    expected = 'Проверка🎁\n\nТекст🙌🏻'
    row = db.get(m.Control, m.DEAL_ROUTING)
    row.data = {**row.data, 'message_layout': {'fields': [31, 32, 33, 34], 'bot': 77,
                'options': [{'source': 42, 'enum': 123, 'message': '{{lead.cf.32}}🎁\n\n{{lead.cf.33}}🙌🏻'}]}}
    n.j.snapshot = {**n.j.snapshot, 'text': expected}
    db.commit()
    assert m.send_part(db, n.j, n.c, 0, 'text', 'asset') == 'pending'
    assert n.calls == [('/api/v4/bots/77/run', {'entity_type':'leads', 'entity_id':123})]
    saved = n.j.snapshot
    n.j.snapshot = {**saved, 'text': received}
    db.commit()
    n.echo()
    n.j.snapshot = {**n.j.snapshot, 'text': expected}
    db.commit()
    m.reconcile(db, n.c)
    assert bool(n.j.sent_at) == exact
    assert not n.c.wz.posts


def test_native_photo_stops_when_chat_moves_after_text_confirmation(db,native):
    n=native
    m.send_part(db,n.j,n.c,0,'text','asset')
    n.echo()
    m.reconcile(db,n.c)
    text=db.scalar(select(m.Part))
    confirmation=db.get(m.Control,'confirmed-'+text.crm_id)
    confirmation.data={'at':(m.now()-timedelta(seconds=30)).isoformat()};db.commit()
    n.talk['entity_id']=456
    assert m.send_part(db,n.j,n.c,0,'photo','asset')=='halt'
    assert n.j.reason=='campaign_chat_binding_changed' and not n.c.wz.posts

def test_migration_pauses_unclaimed_message_and_can_resume(db):
    j=job(db);c=Client((201,))
    c.get=lambda path:{'id':123,'_embedded':{'tags':[{'name':'MB_MIGRATION_IN_PROGRESS'}]}}
    assert m.send_part(db,j,c,0,'text','asset')=='migration_guard'
    assert not c.wz.posts
    assert db.scalar(select(m.Part.id)) is None
    assert j.state=='prepared'
    c.get=lambda path:{'id':123}
    c.wz.post=lambda *a,**kw:httpx.Response(201,json={'messageId':'resumed'})
    assert m.send_part(db,j,c,0,'text','asset')=='pending'

def test_campaign_crm_read_failure_does_not_claim_or_send(db):
    j=job(db);c=Client((201,))
    def unavailable(path):raise httpx.ReadTimeout('crm unavailable')
    c.get=unavailable
    with pytest.raises(httpx.ReadTimeout):m.send_part(db,j,c,0,'text','asset')
    assert not c.wz.posts
    assert db.scalar(select(m.Part.id)) is None

def test_unknown_never_reposts(db):
    j=job(db);c=Client(httpx.ReadTimeout('unknown'))
    assert m.send_part(db,j,c,0,'text','asset')=='halt'
    assert j.state=='attention'
    m.send_part(db,j,c,0,'text','asset')
    assert len(c.wz.posts)==1

def test_accepted_is_not_sent(db):
    j=job(db);c=Client((201,))
    c.wz.post=lambda *a,**kw:httpx.Response(201,json={'messageId':'message'})
    assert m.send_part(db,j,c,0,'text','asset')=='pending'
    assert j.sent_at is None
    db.add(ReminderEvent(key='event',message_id='message',status='sent'));db.commit()
    m.reconcile(db)
    assert j.state=='photo_ready' and j.sent_at

def test_spam_not_fallback(db):
    j=job(db);c=Client((400,))
    c.wz.post=lambda *a,**kw:httpx.Response(400,json={'error':'MESSAGES_IS_SPAM'})
    assert m.send_part(db,j,c,0,'text','asset')=='halt'
    assert j.state=='attention'
    assert m.account_halt(db).data['reason']=='MESSAGES_IS_SPAM'

def test_only_absent_allows_fallback(db):
    j=job(db);c=Client((400,))
    c.wz.post=lambda *a,**kw:httpx.Response(400,json={'error':'CHANNEL_TGAPI_PHONE_NOT_OCCUPIED'})
    assert m.send_part(db,j,c,0,'text','asset')=='absent'
    assert j.state=='prepared'

def test_text_photo_mutually_exclusive(db):
    j=job(db);c=Client((500,))
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='sent',crm_id='prior',at=m.now()-timedelta(seconds=30)));db.commit()
    db.add(m.Control(id='confirmed-prior',data={'at':(m.now()-timedelta(seconds=30)).isoformat()}));db.commit()
    m.send_part(db,j,c,0,'photo','https://asset')
    assert c.wz.posts[0]['contentUri']=='https://asset'
    assert 'text' not in c.wz.posts[0]

def test_dedup_and_classification(db):
    j=job(db);j.sent_at=m.now();db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='sent',crm_id='text'));db.commit()
    msg={'messageId':'reply','isEcho':False,'dateTime':m.now().isoformat(),'channelId':'one','chatType':'telegram','chatId':'79000000001','text':'Не пишите мне'}
    m.record_messages(db,{'messages':[msg]});m.record_messages(db,{'messages':[msg]})
    assert len(list(db.scalars(select(m.ResponseEvent))))==1
    assert j.classification=='unsubscribe'
    assert db.get(m.Control,'unsubscribe-'+j.person)

@pytest.mark.parametrize('body,result',[('Спасибо, не нужно','refusal'),('Нет','review'),('Почему вы мне пишете?','review'),('Какой размер есть?','interest'),('Есть доставка?','interest'),('Не нужно, какой размер?','review'),('СТОП','unsubscribe')])
def test_rules(body,result):assert m.classify(body)==result

def test_greeting_only():
    t='{Имя}, добрый день!\nЦена 22 600. {ссылка}'
    stamp=datetime(2026,11,10,16,tzinfo=timezone.utc)
    assert m.render(t,'Нина',1,stamp).startswith('Нина, добрый вечер!\nЦена 22 600.')
    assert m.render(t,'',1,stamp).startswith('Здравствуйте!\nЦена 22 600.')


def test_photo_requires_confirmed_same_channel(db):
    j=job(db);c=Client((500,))
    assert m.send_part(db,j,c,0,'photo','asset')=='halt'
    assert not c.wz.posts
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='sent',crm_id='prior',at=m.now()-timedelta(seconds=30)));db.commit()
    assert m.send_part(db,j,c,1,'photo','asset')=='halt'
    assert not c.wz.posts

def test_second_channel_forbidden_after_acceptance(db):
    j=job(db);c=Client((500,))
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='pending',crm_id='prior'));db.commit()
    assert m.send_part(db,j,c,1,'text','asset')=='halt'
    assert not c.wz.posts

def test_response_before_photo_stops_bundle(db):
    j=job(db);c=Client((500,));j.replied_at=m.now();db.commit()
    assert m.send_part(db,j,c,0,'photo','asset')=='halt'
    assert j.state=='reply_handoff' and not c.wz.posts

def test_test_people_excluded_from_metrics(db):
    j=job(db);j.sent_at=m.now();j.classification='interest';j.replied_at=m.now();db.commit()
    assert m.detailed_report(db)['recipients']==0
    assert m.detailed_report(db,True)['responses']['interest']==1


def test_blank_line_after_link():
    t='{Имя}, добрый день!\nВыбрать: {ссылка}  \nНапишите нам.'
    rendered=m.render(t,'Нина',1,m.now())
    assert 'auditor_1\n\nНапишите нам.' in rendered
    assert m.render(rendered,'Нина',1,m.now())==rendered


def test_photo_delay_starts_at_confirmation_not_post(db):
    j=job(db);c=Client((500,))
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='sent',crm_id='prior',at=m.now()-timedelta(minutes=5)))
    db.add(m.Control(id='confirmed-prior',data={'at':m.now().isoformat()}));db.commit()
    assert m.send_part(db,j,c,0,'photo','asset')=='halt'
    assert not c.wz.posts

def test_queue_waits_for_segment_and_history(db):
    a=job(db);a.test=False;a.state='queued';a.snapshot={**a.snapshot,'enriched':True,'last_incoming':10};db.commit()
    b=m.Recipient(person=m.key('79000000002'),segment=1,test=False,state='queued',snapshot={'enriched':False})
    c=m.Recipient(person=m.key('79000000003'),segment=2,test=False,state='queued',snapshot={'enriched':True,'last_incoming':100});db.add_all([b,c]);db.commit()
    assert m.queue_next(db) is None
    b.snapshot={'enriched':True,'last_incoming':20};db.commit()
    assert m.queue_next(db).id==b.id

def test_shared_identity_blocks_second_phone(db):
    a=job(db);b=m.Recipient(person=m.key('79000000002'),segment=1,test=False,snapshot={});db.add(b);db.commit()
    contact={'id':88,'custom_fields_values':[]}
    assert m.claim_identities(db,a,contact,a.snapshot['routes'])
    assert not m.claim_identities(db,b,contact,[])
    assert b.state=='duplicate'

def test_budget_reserves_photo_and_counts_manual(db):
    j=job(db);j.test=False;db.commit()
    for n in range(39):db.add(m.ChannelUsage(id='manual'+str(n),channel='one',transport='telegram',at=m.now()))
    db.commit()
    assert not m.channel_room(db,j,0,'text')
    assert m.channel_room(db,j,1,'text')

def test_ramp_is_persisted_and_segment_specific(db):
    stamp=datetime(2026,11,11,7,tzinfo=timezone.utc)
    assert m.day_budget(db,1,stamp)==5
    db.add(m.Control(id='segment-start-1',data={'day':'2026-11-11'}));db.commit()
    assert m.day_budget(db,1,stamp+timedelta(days=1))==10
    assert m.day_budget(db,2,stamp+timedelta(days=1))==15

def test_purchase_attribution_dedup_refund_old_order_and_tests(db):
    j=job(db);j.test=False;j.sent_at=m.now()-timedelta(days=1);db.commit()
    record={'document_id':'document','order_id':'order','person':j.person,'amo_lead_id':j.lead_id,'paid':True,'posted':True,'at':m.now().isoformat(),'order_created_at':m.now().isoformat(),'amount_kopecks':10000,'refund_kopecks':2000}
    assert m.ingest_purchases(db,[record])['linked']==1
    m.ingest_purchases(db,[record]);assert len(list(db.scalars(select(m.Purchase))))==1
    assert m.detailed_report(db)['net_kopecks']==8000
    assert m.ingest_purchases(db,[{**record,'document_id':'old','order_created_at':(m.now()-timedelta(days=3)).isoformat()}])['ignored']==1
    assert m.ingest_purchases(db,[{**record,'document_id':'test','test':True}])['ignored']==1
    assert m.ingest_purchases(db,[{**record,'document_id':'unpaid','paid':False}])['ignored']==1

def test_purchases_phone_match_is_not_causal_attribution(db):
    j=job(db);j.test=False;j.sent_at=m.now()-timedelta(days=1);db.commit()
    r={'document_id':'document','person':j.person,'amo_lead_id':999,'paid':True,'posted':True,'at':m.now().isoformat(),'order_created_at':m.now().isoformat(),'amount_kopecks':10000}
    assert m.ingest_purchases(db,[r])['observed']==1
    assert m.detailed_report(db)['linked_purchases']==0

def test_technical_channel_unavailability_falls_back_before_post(db):
    j=job(db);c=Client((500,))
    c.wz.get=lambda _:httpx.Response(200,json=[{'channelId':'one','transport':'tgapi','state':'phoneUnavailable'}],request=httpx.Request('GET','https://example.com'))
    assert m.send_part(db,j,c,0,'text','asset')=='absent'
    assert not c.wz.posts and not db.get(m.Control,'campaign-halt')

def test_blocked_text_channel_skips_without_stopping_campaign(db):
    j=job(db);c=Client((500,))
    c.wz.get=lambda _:httpx.Response(200,json=[{'channelId':'one','transport':'tgapi','state':'blocked'}],request=httpx.Request('GET','https://example.com'))
    assert m.send_part(db,j,c,0,'text','asset')=='absent'
    assert not c.wz.posts and not m.account_halt(db) and j.state=='prepared'

def test_inactive_photo_channel_stops_only_that_recipient(db):
    j=job(db)
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='sent',crm_id='prior',at=m.now()-timedelta(seconds=30)))
    db.add(m.Control(id='confirmed-prior',data={'at':(m.now()-timedelta(seconds=30)).isoformat()}));db.commit()
    c=Client((500,))
    c.wz.get=lambda _:httpx.Response(200,json=[{'channelId':'one','transport':'tgapi','state':'qr'}],request=httpx.Request('GET','https://example.com'))
    assert m.send_part(db,j,c,0,'photo','asset')=='halt'
    assert j.state=='attention' and j.reason=='channel_not_active'
    assert not c.wz.posts and not m.account_halt(db)

def test_one_deal_attention_does_not_hold_the_queue(db):
    j=job(db);j.test=False;j.state='attention';j.reason='channel_not_active';db.commit()
    assert m.open_bundle(db) is None
    j.reason='provider_confirmation_missing';db.commit()
    assert m.open_bundle(db) is None
    j.reason='channel_transport_mismatch';db.commit()
    assert m.open_bundle(db)==j.id

def test_old_channel_halt_is_not_an_account_stop(db):
    db.add(m.Control(id='campaign-halt',data={'reason':'channel_not_active','at':m.now().isoformat()}));db.commit()
    assert m.account_halt(db) is None and m.mode(db)=='paused'
    m.dismiss_person_halt(db)
    assert db.get(m.Control,'campaign-halt') is None

def test_async_spam_freezes_other_recipients(db):
    j=job(db);db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='pending',crm_id='spam',message_id='spam-msg'))
    db.add(ReminderEvent(key='spam-event',message_id='spam-msg',status='error',error_code='MESSAGES_IS_SPAM'));db.commit()
    m.reconcile(db)
    assert db.get(m.Control,'campaign-halt') and j.state=='attention'

def test_production_reply_uses_identity_index(db):
    j=job(db);j.test=False;j.sent_at=m.now();db.commit()
    m.claim_identities(db,j,{'id':44},j.snapshot['routes'])
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='sent',crm_id='production-text'));db.commit()
    m.record_messages(db,{'messages':[{'messageId':'real-reply','isEcho':False,'dateTime':m.now().isoformat(),'channelId':'one','chatType':'telegram','chatId':'79000000001','text':'Есть размер 54?'}]})
    assert j.classification=='interest' and j.replied_at

def test_inactive_purchase_does_not_inflate_report(db):
    j=job(db);j.test=False;j.sent_at=m.now();db.commit()
    db.add(m.Purchase(id='kassa:voided',recipient_id=j.id,at=m.now(),amount_kopecks=500,refund_kopecks=0,linked=True,evidence={'active':False}));db.commit()
    assert m.detailed_report(db)['observed_purchases']==0

def test_first_pilot_does_not_pick_vk_only_history(db):
    j=job(db);j.test=False;j.state='queued';j.snapshot={**j.snapshot,'enriched':True,'last_incoming':100,'chat_history':'new'};db.commit()
    b=m.Recipient(person=m.key('79000000002'),segment=1,test=False,state='queued',snapshot={'enriched':True,'last_incoming':10,'chat_history':'existing'});db.add(b);db.commit()
    assert m.queue_next(db,existing_only=True).id==b.id

def test_daily_usage_keeps_photo_slot_reserved(db):
    j=job(db);j.test=False;j.state='pending';db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='pending',message_id='one',crm_id='one'));db.commit()
    used,channels=m.daily_usage(db,m.now())
    assert used==1 and channels['telegram']==2
    db.add(m.ChannelUsage(id='one',channel='one',transport='telegram',at=m.now()));db.commit()
    assert m.daily_usage(db,m.now())[1]['telegram']==2

def test_pause_is_default_even_after_import(db):
    j=job(db);j.test=False;j.state='queued';db.commit()
    assert not m.production_enabled(db)
    db.add(m.Control(id='production',data={'enabled':True,'source_sha256':'source'}));db.commit()
    assert not m.production_enabled(db)

def test_unsubscribe_overrides_prior_manual_interest(db):
    j=job(db);j.classification='interest';db.add(m.Control(id='classification-'+str(j.id),data={'category':'interest'}));db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='sent',crm_id='prior-interest'));db.commit()
    m.record_messages(db,{'messages':[{'messageId':'opt-out','isEcho':False,'dateTime':m.now().isoformat(),'channelId':'one','chatType':'telegram','chatId':'79000000001','text':'Не пишите мне'}]})
    assert j.classification=='unsubscribe' and db.get(m.Control,'unsubscribe-'+j.person)


def test_new_contact_uses_configured_channel_with_old_blocked_account(db,monkeypatch):
    from app import reservation_reminders as reminders
    from types import SimpleNamespace
    monkeypatch.setattr(reminders,'ReminderSettings',lambda:SimpleNamespace(telegram_channel='current',max_channel='max',whatsapp_channel='wa'))
    j=job(db);j.test=False;j.contact_id=0;j.state='queued';j.snapshot={**j.snapshot,'phone':'79000000001'};db.commit()
    c=Client((500,))
    c.wz.get=lambda _:httpx.Response(200,json=[{'channelId':'old','transport':'tgapi','state':'blocked'},{'channelId':'current','transport':'tgapi','state':'active'}],request=httpx.Request('GET','https://example.com'))
    m.enrich_one(db,c)
    assert j.snapshot['routes'][0]['channelId']=='current'
    assert j.snapshot['routes'][0]['transport']=='telegram'
    assert not c.wz.posts

def test_queue_overview_filters_search_and_safe_actions(db,monkeypatch):
    j=job(db);j.test=False;j.state='queued';j.contact_id=0
    j.snapshot={**j.snapshot,'name':'Проверка','phone':'79000000001','enriched':True,'chat_history':'existing'}
    db.add(m.Recipient(person=m.key('79000000002'),test=False,segment=2,state='attention',reason='ambiguous_crm_contacts',snapshot={'name':'Другой','matched_contact_ids':[12,34]}))
    db.add(m.Control(id='production',data={'enabled':True,'audit_complete':True,'source_sha256':'source','start_day':'2026-11-11'}));db.commit()
    monkeypatch.setattr(m,'get_session_factory',lambda:lambda:db)
    monkeypatch.setattr(m,'now',lambda:datetime(2026,11,10,18,tzinfo=timezone.utc))
    result=m.queue_status(segment=1,search='Проверка')
    assert result['total']==1 and result['items'][0]['name']=='Проверка'
    assert result['items'][0]['phone_tail']=='0001' and 'phone' not in result['items'][0]
    assert result['items'][0]['can_exclude'] and not result['items'][0]['can_classify']
    assert result['segments'][0]['existing']==1 and result['segments'][1]['attention']==1
    assert result['start_day']=='2026-11-11' and result['next_window']=='2026-11-11T09:00:00+03:00'

def test_queue_sent_includes_replied_and_cannot_exclude_attempted(db,monkeypatch):
    j=job(db);j.test=False;j.state='reply_handoff';j.sent_at=m.now();j.replied_at=m.now()
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='sent',crm_id='queue-attempt'));db.commit()
    monkeypatch.setattr(m,'get_session_factory',lambda:lambda:db)
    result=m.queue_status(state='sent')
    assert result['total']==1 and not result['items'][0]['can_exclude'] and result['items'][0]['can_classify']

def test_queue_buyers_excludes_invalidated_purchases(db,monkeypatch):
    j=job(db);j.test=False
    db.add(m.Purchase(id='kassa:invalid',recipient_id=j.id,at=m.now(),amount_kopecks=500,refund_kopecks=0,linked=True,evidence={'active':False}));db.commit()
    monkeypatch.setattr(m,'get_session_factory',lambda:lambda:db)
    assert m.queue_status(state='buyers')['total']==0


def test_unknown_photo_releases_queue_and_segment_without_resending(db, monkeypatch):
    stamp = datetime(2026, 11, 30, 14, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(m, 'now', lambda: stamp)
    old = job(db)
    old.test, old.state, old.reason = False, 'attention', 'interrupted_or_unknown_send'
    old.sent_at = stamp - timedelta(days=4)
    photo = m.Part(recipient_id=old.id, position=0, kind='photo', state='unknown', crm_id='unknown-photo')
    db.add_all([photo, m.Part(recipient_id=old.id, position=0, kind='text', state='sent',
                              crm_id='known-text', message_id='known'),
                m.Control(id='production', data={'enabled':True,'audit_complete':True,'source_sha256':'test','start_day':'2026-11-11'}),
                m.Control(id='heartbeat', data={'at':stamp.isoformat()})])
    next_job = m.Recipient(person='next', segment=2, test=False, state='queued',
                           snapshot={'enriched':True,'routes':[{'transport':'max'}]})
    db.add(next_job);db.commit()
    m.reconcile(db)
    assert m.active_segment(db) == 2 and m.open_bundle(db) is None
    assert m.mode(db) == 'production'
    prepared = []
    monkeypatch.setattr(m, 'create_campaign_deal', lambda db,j,c: prepared.append(j.id))
    monkeypatch.setattr(m, 'dispatch', lambda db,j,c,asset: None)
    m.production_tick(db, object(), 'asset')
    assert prepared == [next_job.id]
    assert photo.state == 'unknown' and old.state == 'attention' and not photo.message_id
    next_job.state = 'complete';db.commit()
    assert m.queue_condition(db)[1] == 'only_review_remaining'

@pytest.mark.parametrize('kind, final_state', [('text','attention'), ('photo','complete')])
def test_missing_confirmation_releases_only_after_timeout_and_accepts_late_receipt(db, kind, final_state):
    j=job(db);j.test=False;j.state='pending'
    p=m.Part(recipient_id=j.id,position=0,kind=kind,state='pending',crm_id='correlation',message_id='receipt')
    db.add(p);db.commit()
    m.reconcile(db)
    assert m.open_bundle(db)==j.id
    p.at=m.now()-timedelta(minutes=6);db.commit()
    m.reconcile(db)
    assert j.reason=='provider_confirmation_missing' and m.open_bundle(db) is None
    db.add(ReminderEvent(key='late',message_id='receipt',status='sent'));db.commit()
    m.reconcile(db)
    assert p.state=='sent' and j.state==final_state and m.open_bundle(db) is None
    assert j.reason == ('late_text_confirmation' if kind=='text' else '')

def test_worker_and_report_agree_on_stop_and_wait_between_windows(db,monkeypatch):
    stamp = datetime(2026,11,30,13,0,tzinfo=timezone.utc)
    monkeypatch.setattr(m,'now',lambda:stamp)
    j=job(db);j.test=False;j.state='attention';j.reason='channel_transport_mismatch'
    db.add(m.Control(id='production',data={'enabled':True,'audit_complete':True,'source_sha256':'ok'}))
    db.commit()
    assert m.open_bundle(db)==j.id and m.queue_condition(db)[:2]==('attention',j.reason)
    j.state='queued';db.commit()
    assert m.queue_condition(db)[1]=='worker_heartbeat_stale'
    db.add(m.Control(id='heartbeat',data={'at':stamp.isoformat()}));db.commit()
    assert m.queue_condition(db)==('production',None,'Ожидает окна отправки')
    db.add(m.Control(id='campaign-halt',data={'reason':'CHANNEL_BLOCKED'}));db.commit()
    assert m.queue_condition(db)[:2]==('attention','CHANNEL_BLOCKED')

def test_two_recent_unknown_recipients_back_off_and_recover_without_reposts(db):
    stamp=m.now()
    for i in range(2):
        j=m.Recipient(person=str(i),segment=1,test=False,state='attention',reason='network_result_unknown',snapshot={})
        db.add(j);db.flush()
        db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='unknown',crm_id=str(i),at=stamp-timedelta(minutes=5*i)))
    db.commit()
    assert m.provider_retry_at(db,stamp)==stamp+timedelta(minutes=15)
    assert m.provider_retry_at(db,stamp+timedelta(minutes=15)) is None

@pytest.mark.parametrize('status,reason,blocks', [(400,'http_400',True),(503,'provider_result_unknown',False)])
def test_provider_error_keeps_original_scope_across_ticks(db,status,reason,blocks):
    j=job(db);j.test=False;db.commit()
    c=Client((status,))
    assert m.send_part(db,j,c,0,'text','asset')=='halt'
    m.reconcile(db)
    assert j.reason==reason and (m.open_bundle(db)==j.id)==blocks


@pytest.mark.parametrize('day', range(7, 14))
@pytest.mark.parametrize('cap', [70, 100])
def test_full_week_has_spaced_slots_without_catch_up(day, cap, monkeypatch):
    stamp = datetime(2026, 12, day, tzinfo=m.MSK)
    monkeypatch.setattr(m.secrets, 'randbelow', lambda n: n - 1)
    windows = m.campaign_windows(stamp.date(), cap)
    first = windows[0]
    start = stamp + timedelta(hours=first[0])
    times = []
    while start.date() == stamp.date():
        times.append(start)
        upcoming = m.next_campaign_start(start, cap)
        assert upcoming - start >= timedelta(minutes=5)
        start = upcoming
    assert len(times) == cap
    assert all(m.in_campaign_window(t, cap, starting=True) for t in times)
    assert times[-1].hour == windows[-1][1] - 1
    late = stamp + timedelta(hours=first[1]-1, minutes=59)
    upcoming = m.next_campaign_start(late, cap)
    if len(windows) > 1:
        assert upcoming.date() == stamp.date() and upcoming.hour == windows[1][0]
    else:
        assert upcoming.date() == stamp.date() + timedelta(days=1)


def test_volume_recovers_from_real_sends_with_segment_ramp_and_no_rollover(db):
    stamp = datetime(2026, 12, 3, 10, tzinfo=m.MSK)
    db.add(m.Control(id='segment-start-1',data={'day':'2026-11-11'}))
    for n in range(60):
        db.add(m.Recipient(person=str(n),segment=1,test=False,state='complete',snapshot={},sent_at=stamp-timedelta(days=1)))
    db.commit()
    assert m.day_budget(db, 1, stamp) == 70
    assert m.day_budget(db, 1, stamp+timedelta(days=1)) == 10
    assert m.day_budget(db, 2, stamp) == 15


def test_december_fourth_plan_counts_confirmed_people_and_keeps_lower_limits(db):
    midnight = datetime(2026, 12, 3, 21, tzinfo=timezone.utc)  # 4 декабря по Москве
    db.add(m.Control(id='segment-start-1',data={'day':'2026-11-11'}))
    for n in range(110):
        db.add(m.Recipient(person=str(n),segment=1,test=False,state='complete',snapshot={},
                           sent_at=midnight-timedelta(hours=25)))
    for n in range(2):
        db.add(m.Recipient(person=f'today-{n}',segment=1,test=False,state='complete',snapshot={},
                           sent_at=midnight-timedelta(minutes=1)))
    db.commit()
    assert m.day_budget(db,1,midnight-timedelta(seconds=1)) == 70
    assert m.day_budget(db,1,midnight) == 12
    for n in range(100):
        db.add(m.Recipient(person=f'confirmed-{n}',segment=1,test=False,state='complete',snapshot={},sent_at=midnight))
    db.commit()
    tomorrow = midnight+timedelta(days=1)
    assert m.day_budget(db,1,tomorrow) == 100
    assert m.day_budget(db,2,tomorrow) == 15
    db.add(m.Control(id='daily-plan-2026-12-05',data={'recipients':20}))
    db.commit()
    assert m.day_budget(db,1,tomorrow) == 20


def test_working_channel_growth_includes_staff_and_has_a_ceiling(db):
    stamp = datetime(2026,12,2,12,tzinfo=m.MSK)
    for n in range(120):
        db.add(m.ChannelUsage(id=str(n),channel='one',transport='telegram',at=stamp-timedelta(days=1)))
    db.commit()
    assert m.channel_budgets(db,stamp)=={'telegram':50,'max':20,'whatsapp':40}
    assert m.channel_budgets(db,stamp+timedelta(days=1))['telegram']==40


@pytest.mark.parametrize('second_error', ['SPAM','UNKNOWN'])
def test_mixed_bad_contact_does_not_authorize_another_channel(db,second_error):
    j=job(db);j.test=False;j.state='pending'
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='pending',message_id='bad',crm_id='bad'))
    for code in ('BAD_CONTACT',second_error):
        db.add(ReminderEvent(key=code,message_id='bad',status='error',error_code=code))
    db.commit()
    m.reconcile(db)
    assert j.state=='attention' and not j.sent_at
    assert m.open_bundle(db) is not None
    assert bool(m.account_halt(db))==(second_error=='SPAM')


def test_full_preferred_channel_leaves_person_for_later(db):
    j=job(db);j.test=False;j.state='queued';j.snapshot={**j.snapshot,'enriched':True}
    other=m.Recipient(person='other',segment=1,test=False,state='queued',snapshot={'enriched':True,'routes':[{'transport':'max'}]})
    db.add(other);db.commit()
    assert m.queue_next(db,available_channels={'max'}).id==other.id
    assert j.state=='queued'


def test_configured_channel_block_stops_before_post(db,monkeypatch):
    from app import reservation_reminders as reminders
    from types import SimpleNamespace
    monkeypatch.setattr(reminders,'ReminderSettings',lambda:SimpleNamespace(telegram_channel='one'))
    j=job(db);c=Client((201,))
    c.wz.get=lambda _:httpx.Response(200,json=[{'channelId':'one','state':'blocked'}],request=httpx.Request('GET','https://example.test'))
    assert m.send_part(db,j,c,0,'text','asset')=='halt'
    assert m.account_halt(db).data['reason']=='CHANNEL_BLOCKED' and not c.wz.posts


@pytest.mark.parametrize('callback', [False, True])
def test_dispatch_switches_channel_once_then_sends_photo_on_confirmed_route(db,monkeypatch,callback):
    stamp = datetime(2026,12,2,8,tzinfo=timezone.utc)
    monkeypatch.setattr(m,'now',lambda:stamp)
    monkeypatch.setattr(m,'duty',lambda _:1)
    j=job(db)
    j.due_at=stamp
    db.add(m.Control(id='pilot',data={'allowlist':[j.person]}))
    db.commit()
    c=Client(())
    c.get=lambda path:{'pipeline_id':10730010,'status_id':89984117,'responsible_user_id':1}
    def post(path,json,**options):
        c.wz.posts.append((json['channelId'],'text' if 'text' in json else 'photo'))
        if json['channelId']=='one' and not callback:
            return httpx.Response(400,json={'error':'BAD_CONTACT'})
        return httpx.Response(201,json={'messageId':str(len(c.wz.posts))})
    c.wz.post=post
    m.dispatch(db,j,c,'asset')
    if callback:
        db.add(ReminderEvent(key='bad',message_id='1',status='error',error_code='BAD_CONTACT'))
        db.commit()
        m.reconcile(db)
        assert j.state=='prepared' and j.snapshot['next_route_position']==1
        m.dispatch(db,j,c,'asset')
        assert c.wz.posts==[('one','text')]
        stamp+=timedelta(minutes=8)
        m.dispatch(db,j,c,'asset')
    first=db.scalars(select(m.Part).where(m.Part.position==0)).one()
    assert (first.state,first.reason,first.message_id)==('absent','BAD_CONTACT','1' if callback else '')
    assert c.wz.posts==[('one','text'),('two','text')] and j.lead_id==123
    db.scalars(select(m.Part).where(m.Part.position==1)).one().at=stamp
    db.add(ReminderEvent(key='ok',message_id='2',status='sent'))
    db.commit()
    m.reconcile(db)
    stamp+=timedelta(seconds=30)
    m.dispatch(db,j,c,'asset')
    db.add(ReminderEvent(key='photo',message_id='3',status='delivered'))
    db.commit()
    m.reconcile(db)
    m.dispatch(db,j,c,'asset')
    assert c.wz.posts==[('one','text'),('two','text'),('two','photo')] and j.state=='complete'

def test_last_route_legacy_bad_contact_is_closed_without_replay(db):
    j=job(db);j.test=False;j.state='attention';j.reason='provider_bad_contact'
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='absent',crm_id='absent'))
    db.add(m.Part(recipient_id=j.id,position=1,kind='text',state='error',crm_id='last',message_id='last'))
    db.add(ReminderEvent(key='bad',message_id='last',status='error',error_code='BAD_CONTACT'))
    db.commit()
    m.reconcile(db)
    m.reconcile(db)
    assert (j.state,j.reason)==('unreachable','all_recipients_absent') and not j.sent_at
    last=db.scalars(select(m.Part).where(m.Part.position==1)).one()
    assert (last.state,last.reason,last.message_id)==('absent','BAD_CONTACT','last')
    assert m.open_bundle(db) is None and not m.account_halt(db)

@pytest.mark.parametrize('late', ['sent','SPAM','unsubscribe'])
def test_new_evidence_before_fallback_prevents_another_text(db,late):
    j=job(db);j.state='pending'
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='pending',message_id='orig',crm_id='orig'))
    db.add(ReminderEvent(key='bad',message_id='orig',status='error',error_code='BAD_CONTACT'))
    db.commit()
    m.reconcile(db)
    if late=='unsubscribe':
        m.record_messages(db,{'messages':[{'messageId':'reply','isEcho':False,'dateTime':m.now().isoformat(),
            'channelId':'one','chatType':'telegram','chatId':'79000000001','text':'СТОП'}]})
    else:
        db.add(ReminderEvent(key='late',message_id='orig',status='sent' if late=='sent' else 'error',error_code=late))
        db.commit()
    c=Client(())
    assert m.send_part(db,j,c,1,'text','asset')=='halt' and not c.wz.posts
    m.reconcile(db)
    assert j.state=={'sent':'photo_ready','SPAM':'attention','unsubscribe':'reply_handoff'}[late]
    assert bool(m.account_halt(db))==(late=='SPAM')

def test_bad_contact_on_photo_preserves_confirmed_text(db):
    j=job(db);j.state='pending';j.sent_at=m.now()
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',state='sent',crm_id='text'))
    db.add(m.Part(recipient_id=j.id,position=0,kind='photo',state='pending',crm_id='photo',message_id='photo'))
    db.add(ReminderEvent(key='bad',message_id='photo',status='error',error_code='BAD_CONTACT'))
    db.commit()
    m.reconcile(db)
    assert j.state=='attention' and j.reason=='provider_bad_contact' and j.sent_at
    assert m.send_part(db,j,Client(()),1,'text','asset')=='halt'


def test_budget_wait_resumes_existing_deal_and_intended_channel(db,monkeypatch):
    stamp=datetime(2026,12,2,8,0,tzinfo=timezone.utc)
    monkeypatch.setattr(m,'now',lambda:stamp)
    j=job(db);j.test=False;j.state='queued';j.reason='channel_budget_wait'
    j.snapshot={**j.snapshot,'next_route_position':1,'enriched':True}
    db.add(m.Control(id='segment-start-1',data={'day':'2026-11-11'}))
    db.add(m.Control(id='production',data={'enabled':True,'audit_complete':True,'source_sha256':'test','start_day':'2026-11-11'}))
    db.add(m.Part(recipient_id=j.id,kind='text',position=0,state='absent',crm_id='previous-attempt',at=stamp-timedelta(days=1)))
    db.commit()
    assert m.queue_next(db,available_channels={'telegram'}) is None
    assert m.queue_next(db,available_channels={'max'}).id==j.id
    monkeypatch.setattr(m,'create_campaign_deal',lambda *args:pytest.fail('would create a duplicate deal'))
    seen=[]
    monkeypatch.setattr(m,'dispatch',lambda db,recipient,c,asset:seen.append((recipient.lead_id,recipient.state,recipient.snapshot['next_route_position'])))
    m.production_tick(db,object(),'asset')
    assert seen==[(123,'prepared',1)]
    assert db.scalars(select(m.Part)).one().state=='absent'


@pytest.fixture
def max_window(db, native, monkeypatch):
    stamp = [datetime(2026, 12, 12, 9, tzinfo=timezone.utc)]
    monkeypatch.setattr(m, 'now', lambda: stamp[0])
    monkeypatch.setattr(m, 'duty', lambda _: 1)
    native.lead['responsible_user_id'] = 1
    j = native.j
    j.snapshot = {**j.snapshot, 'phone':j.snapshot['routes'][0]['recipient']['phone'], 'enriched':True,
                  'chat_history':'new', 'routes':[*j.snapshot['routes'],
                  {'channelId':'wa', 'transport':'whatsapp', 'recipient':{'chatId':'legacy'}}]}
    db.add(m.Control(id='pilot', data={'allowlist':[j.person]}))
    db.commit()
    return native, stamp


def test_max_first_message_and_photo_keep_original_position(db, max_window):
    n, stamp = max_window
    j = n.j
    assert not n.history
    assert m.send_part(db,j,n.c,0,'text','asset') == 'halt'
    assert m.send_part(db,j,n.c,2,'text','asset') == 'halt'
    m.dispatch(db,j,n.c,'asset')
    m.dispatch(db,j,n.c,'asset')
    assert [path for path, body in n.calls] == ['/api/v4/bots/22/run']
    assert db.scalars(select(m.Part.position)).all() == [1]
    n.echo(position=1)
    n.echo(position=1)
    m.reconcile(db,n.c)
    stamp[0] += timedelta(seconds=30)
    def photo(path,json,**options):
        n.c.wz.posts.append(json)
        return httpx.Response(201,json={'messageId':'photo-id'})
    n.c.wz.post = photo
    m.dispatch(db,j,n.c,'asset')
    m.dispatch(db,j,n.c,'asset')
    assert len(n.c.wz.posts) == 1
    assert (n.c.wz.posts[0]['channelId'], n.c.wz.posts[0]['chatId']) == ('two','resolved')
    assert [(p.position,p.kind) for p in db.scalars(select(m.Part).order_by(m.Part.id))] == [(1,'text'),(1,'photo')]


def test_max_preview_does_not_modify_frozen_routes_or_require_history(db, max_window):
    n, _ = max_window
    j = n.j
    original = [n.j.snapshot['routes'][0], n.j.snapshot['routes'][2]]
    j.snapshot = {**j.snapshot, 'routes':original}
    db.commit()
    assert m.outbound_routes(j, m.outbound_account(db,m.now())) == [
        (2, {'transport':'max','channelId':'two','recipient':{'phone':j.snapshot['phone']}})]
    assert j.snapshot['routes'] == original
    m.dispatch(db,j,n.c,'asset')
    assert j.snapshot['routes'][:2] == original
    assert db.scalars(select(m.Part.position)).all() == [2]
    assert n.calls[0][0] == '/api/v4/bots/22/run'


@pytest.mark.parametrize('event',['SPAM','BAD_CONTACT','timeout'])
def test_max_errors_do_not_repeat_advertisement(db, max_window, event):
    n, stamp = max_window
    m.dispatch(db,n.j,n.c,'asset')
    if event != 'timeout':
        n.echo('error',event,position=1)
    stamp[0] += timedelta(minutes=7)
    m.reconcile(db,n.c)
    m.dispatch(db,n.j,n.c,'asset')
    assert len(n.calls)==1 and not n.c.wz.posts
    assert n.j.state == ('unreachable' if event=='BAD_CONTACT' else 'attention')
    assert bool(m.account_halt(db)) == (event=='SPAM')


def test_wrong_source_and_global_halt_prevent_even_direct_send(db,max_window,monkeypatch):
    from app import reservation_reminders as reminders
    from types import SimpleNamespace
    n, _ = max_window
    monkeypatch.setattr(reminders,'ReminderSettings',lambda:SimpleNamespace(max_channel='another-account'))
    assert not m.outbound_routes(n.j,m.outbound_account(db,m.now()))
    assert m.send_part(db,n.j,n.c,1,'text','asset')=='halt'
    monkeypatch.setattr(reminders,'ReminderSettings',lambda:SimpleNamespace(max_channel='two'))
    db.add(m.Control(id='campaign-halt',data={'reason':'SPAM'}));db.commit()
    m.dispatch(db,n.j,n.c,'asset')
    assert m.send_part(db,n.j,n.c,1,'text','asset')=='halt'
    assert not n.calls and not n.c.wz.posts


@pytest.mark.parametrize('transport,channel',[('max','two'),('telegram','one')])
def test_unsubscribe_before_first_contact_is_durable_and_deduplicated(db, max_window,transport,channel):
    n, _ = max_window
    n.j.test=False
    db.commit()
    msg={'messageId':'opt','channelId':channel,'chatType':transport,'chatId':'remote-id','isEcho':False,
         'dateTime':m.now().isoformat(),'contact':{'phone':n.j.snapshot['phone']},'text':'СТОП'}
    m.record_messages(db,{'messages':[msg,msg]})
    assert db.get(m.Control,'unsubscribe-'+n.j.person)
    assert len(db.scalars(select(m.ResponseEvent)).all())==1
    assert m.send_part(db,n.j,n.c,1,'text','asset')=='halt' and not n.calls


def test_max_wrong_source_echo_cannot_rebind_photo(db,max_window):
    n,_=max_window
    m.dispatch(db,n.j,n.c,'asset')
    n.echo(position=1)
    m.reconcile(db,n.c)
    bad={'messageId':'next-id','channelId':'one','chatType':'telegram','chatId':'other',
         'isEcho':True,'dateTime':m.now().isoformat()}
    m.record_messages(db,{'messages':[bad]})
    assert n.j.snapshot['routes'][1]['resolved_chat_id']=='resolved'


def test_late_restriction_after_completion_and_report_after_final_window(db, max_window):
    n, stamp = max_window
    j=n.j
    j.test=False
    j.state='complete'
    j.sent_at=stamp[0]
    db.add_all([m.Part(recipient_id=j.id,position=1,kind=k,crm_id=k,state='sent',message_id=k)
                for k in ('text','photo')])
    untouched=m.Recipient(campaign=m.CAMPAIGN,person='untouched',segment=4,test=False,state='queued',snapshot={})
    db.add(untouched)
    db.add(ReminderEvent(key='text-read',message_id='text',status='read'))
    db.commit()
    before=m.detailed_report(db)
    assert before['outcomes']=={'bundle_sent_delivery_unconfirmed':1,'untouched':1}
    assert before['text_delivered_or_read']==1
    db.add(ReminderEvent(key='late-error',message_id='photo',status='error',error_code='SPAM'))
    db.commit()
    m.reconcile(db,n.c)
    m.reconcile(db,n.c)
    assert m.account_halt(db)
    stamp[0]=datetime(2026,12,31,17,tzinfo=timezone.utc)
    db.add(ReminderEvent(key='late-photo',message_id='photo',status='delivered'))
    db.commit()
    after=m.detailed_report(db)
    assert after['outcomes']=={'bundle_delivered':1,'offer_ended_untouched':1}
    assert after['offer_closed'] and sum(after['outcomes'].values())==after['recipients']
    assert m.queue_condition(db)[1]=='offer_expired'
    assert m.send_part(db,j,n.c,1,'text','asset')=='halt' and not n.calls


def test_max_budget_uses_eligible_route_and_preserves_attempted_snapshot(db,max_window):
    n,_=max_window
    j=n.j
    j.state='queued'
    j.test=False
    db.commit()
    assert m.queue_next(db,available_channels={'telegram','whatsapp'}) is None
    assert m.queue_next(db,available_channels={'max'})==j
    db.add(m.Part(recipient_id=j.id,position=0,kind='text',crm_id='frozen',state='absent',reason='BAD_CONTACT'))
    db.commit()
    m.refresh_history_day(db)
    assert j.snapshot['enriched'] and j.snapshot['routes'][0]['transport']=='telegram'


def test_delivered_filter_requires_both_receipts_on_one_route(db,max_window,monkeypatch):
    from contextlib import nullcontext
    n,_=max_window
    j=n.j
    j.test=False
    j.state='complete'
    j.sent_at=m.now()
    db.add_all([m.Part(recipient_id=j.id,position=1,kind=k,crm_id=k,state='sent',message_id=k) for k in ('text','photo')])
    db.add(ReminderEvent(key='text-read',message_id='text',status='read'))
    db.commit()
    monkeypatch.setattr(m,'get_session_factory',lambda:lambda:nullcontext(db))
    assert m.queue_status(state='delivered')['total']==0
    db.add(ReminderEvent(key='photo-delivered',message_id='photo',status='delivered'));db.commit()
    result=m.queue_status(state='delivered')
    assert result['total']==1 and result['items'][0]['outcome']=='bundle_delivered'
    photo=db.scalar(select(m.Part).where(m.Part.kind=='photo'))
    photo.position=0
    db.commit()
    assert m.queue_status(state='delivered')['total']==0
    assert m.detailed_report(db)['outcomes']=={'partial_bundle':1}
