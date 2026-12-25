from datetime import date,datetime,timedelta,timezone
from types import SimpleNamespace
import httpx
import pytest
from sqlalchemy import create_engine,select
from sqlalchemy.orm import Session
from app import message_templates as m
from app.reservation_reminders import ReminderEvent, MSK
from app.stage_notifications import order_for

STAMP=datetime(2026,10,30,10,tzinfo=MSK).astimezone(timezone.utc)

@pytest.fixture
def db():
    e=create_engine('sqlite://')
    for table in [*m.TABLES,ReminderEvent.__table__]:table.create(e)
    with Session(e) as d:
        route=m.Routing().model_dump();d.add(m.Document(id='routing',kind='routing',draft=route,active=route));d.commit()
        yield d


def rule(**patch):
    data={'name':'Тест','enabled':True,'pipelines':[9601214],'statuses':[77086494],
          'trigger':{'type':'date','field':3810739,'offset':1,'time':'10:00'},'content':'Здравствуйте {{lead.id}}'}
    data.update(patch);return m.Rule(**data)


def lead():
    return {'id':17,'pipeline_id':9601214,'status_id':77086494,'custom_fields_values':[
        {'field_id':3810737,'values':[{'enum_id':5452539,'value':'Бесплатная'}]},
        {'field_id':3810739,'values':[{'value':int(datetime(2026,10,29,tzinfo=MSK).timestamp())}]}]}


def doc(db,r=None):
    data=(r or rule()).model_dump();d=m.Document(id='test-rule',kind='rule',draft=data,active=data,published_at=STAMP-timedelta(days=3));db.add(d);db.commit();return d


def job(db,d):
    j=m.Job(rule_id=d.id,lead_id=17,occurrence='2026-10-29',due_at=STAMP);db.add(j);db.commit();return j


@pytest.mark.parametrize('op,value,expected',[('eq',5452539,True),('ne',5452541,True),('eq',5452541,False),('empty',None,False),('filled',None,True)])
def test_conditions(op,value,expected):
    assert m.condition(lead(),m.Condition(field=3810737,op=op,value=value))==expected


def test_missing_numeric_never_matches():
    assert not m.condition(lead(),m.Condition(field=1,op='gt',value=3))


def test_date_and_calendar_month():
    assert m.date_due(lead(),rule())==STAMP
    data=lead();data['custom_fields_values'][1]['values'][0]['value']=int(datetime(2028,3,31,tzinfo=MSK).timestamp())
    r=rule(trigger={'type':'date','field':3810739,'offset':-1,'unit':'months','time':'11:00'})
    assert m.date_due(data,r).astimezone(MSK)==datetime(2028,2,29,11,tzinfo=MSK)


def test_render_missing_or_unknown_marker_blocks():
    with pytest.raises(ValueError):m.render(lead(),rule(content='{{lead.field.123}}'))
    with pytest.raises(ValueError):m.render(lead(),rule(content='{{untrusted}}'))
    assert m.render(lead(),rule())=='Здравствуйте 17'


def test_store_variants_never_guess():
    with pytest.raises(ValueError):m.render(lead(),rule(variants={'12':'магазин'}))
    assert m.render(lead(),rule(variants={'default':'общий'}))=='общий'


@pytest.mark.parametrize('source,expected',[(None,['max','telegram','whatsapp']),('whatsapp',['whatsapp','max','telegram']),('instagram',['max','telegram','whatsapp','instagram']),('vk',['max','telegram','whatsapp','vk'])])
def test_configurable_routing(source,expected):
    assert order_for(source,{'order':['max','telegram','whatsapp'],'previous_first':True,'social_fallback':True})==expected


def test_invalid_routing_rejected():
    with pytest.raises(ValueError):m.Routing(order=['telegram','telegram','max'])


class Fake:
    def __init__(self,response=(201,{'messageId':'m1'})):
        self.wz=self;self.document=lead();self.posts=[];self.response=response
    def get(self,path,**kwargs):
        if path.startswith('/api/v4/leads/'):return self.document
        if path=='/channels':return httpx.Response(200,request=httpx.Request("GET","https://test.invalid/channels"),json=[{'channelId':'tg','transport':'tgapi','state':'active'}])
        raise AssertionError(path)
    def post(self,path,json):
        self.posts.append(json)
        if isinstance(self.response,Exception):raise self.response
        return httpx.Response(self.response[0],json=self.response[1])


@pytest.fixture
def transport(monkeypatch):
    monkeypatch.setattr(m,'now',lambda:STAMP)
    monkeypatch.setattr(m,'catalog',lambda c:{})
    monkeypatch.setattr(m,'validate_catalog',lambda r,c:None)
    monkeypatch.setattr(m,'make_plan',lambda *args:([{'transport':'telegram','channelId':'tg','recipient':{'phone':'79990000001'}}],'key'))
    return Fake()


def test_send_pending_and_duplicate_claim(db,transport):
    j=job(db,doc(db));m.send(db,j,transport,STAMP);m.send(db,j,transport,STAMP)
    assert len(transport.posts)==1 and j.state=='pending'
    db.add(ReminderEvent(key='cb',message_id='m1',status='delivered'));db.commit();m.reconcile(db)
    assert j.state=='delivered'


def test_one_meeting_per_recipient_and_day(db, transport, monkeypatch):
    first = meeting(db, transport, monkeypatch)
    m.send(db, first, transport, STAMP)
    second = m.Job(rule_id=first.rule_id, lead_id=18, occurrence=first.occurrence, due_at=STAMP)
    db.add(second)
    db.commit()
    m.send(db, second, transport, STAMP)
    assert len(transport.posts) == 1
    assert (second.state, second.reason) == ("cancelled", "duplicate_meeting")
    assert not db.query(m.Attempt).filter_by(job_id=second.id).count()


def test_meeting_claim_survives_restart_and_distinguishes_dates(db, transport, monkeypatch):
    first = meeting(db, transport, monkeypatch)
    m.send(db, first, transport, STAMP)
    second = m.Job(rule_id=first.rule_id, lead_id=18, occurrence=first.occurrence, due_at=STAMP,
                   rendered=first.rendered, snapshot=first.snapshot)
    db.add(second)
    db.commit()
    assert not m.reserve_meeting_send(db, second, first.plan[0], transport.document)
    second.occurrence = "2026-10-31"
    assert m.reserve_meeting_send(db, second, first.plan[0], transport.document)


def meeting(db, transport, monkeypatch):
    data = rule(statuses=[76654894], trigger={"field":3382311}).model_dump()
    db.add(m.Document(id=m.MEETING, kind="rule", draft=data, active=data, published_at=STAMP-timedelta(days=3)))
    j = m.Job(rule_id=m.MEETING, lead_id=17, occurrence="2026-10-30", due_at=STAMP)
    db.add(j)
    db.commit()
    transport.document.update(status_id=76654894, updated_at=int(STAMP.timestamp())-60,
                              _embedded={"contacts":[{"id":80, "is_main":True}]})
    transport.document["custom_fields_values"].append({"field_id":3382311, "values":[{"value":int(STAMP.timestamp())}]})
    monkeypatch.setattr("app.crm_automation_worker.Client.kassa_state", lambda self, lid: {
        "version":1, "lead_id":lid, "bindings":[]})
    return j


@pytest.mark.parametrize("minute,late,expected", [(21,False,"pending"),(30,False,"pending"),
        (31,False,"expired"),(1,True,"expired"),(21,True,"expired")])
def test_restart_does_not_replay_late_bookings(db, transport, monkeypatch, minute, late, expected):
    j = meeting(db, transport, monkeypatch)
    stamp = STAMP + timedelta(minutes=minute)
    monkeypatch.setattr(m, "now", lambda:stamp)
    if late:
        transport.document.update(updated_at=int(stamp.timestamp()))
        get = transport.get
        transport.get = lambda path, **kw: ({"_embedded":{"events":[{"entity_id":17,"created_at":int(stamp.timestamp())}]}}
                                            if path == "/api/v4/events" else get(path, **kw))
    m.send(db, j, transport, stamp)
    m.send(db, j, transport, stamp)
    assert j.state == expected and len(transport.posts) == int(expected == "pending")


@pytest.mark.parametrize("case,reason", [("valid","awaiting_native_delivery"),("expired","instagram_window_closed"),
    ("unverified","instagram_bot_unverified"),("ambiguous","instagram_chat_ambiguous"),
    ("changed","instagram_source_changed"),("timeout","network_result_unknown"),("manual","instagram_manual_review")])
def test_native_instagram_no_wazzup_no_repeat(db, transport, monkeypatch, case, reason):
    j = meeting(db, transport, monkeypatch)
    transport.document["custom_fields_values"].append({"field_id":300,"values":[{"value":"Здравствуйте 17"}]})
    route = {"transport":"instagram","recipient":None,"native":True,"channelId":"","source_id":10,
             "contact_id":80,"chat_hash":"hash","talk_id":None if case == "ambiguous" else 1,
             "last_incoming":int(STAMP.timestamp())-(86400 if case == "expired" else 86399)}
    monkeypatch.setattr(m, "make_plan", lambda *args:([route],"key"))
    if case != "unverified":
        db.add(m.Operation(id="meeting-instagram-v1", state="active", digest="test",
                           result={"bot":7, "field":300, "source":11 if case == "changed" else 10}))
        db.commit()
    transport.amo = Fake(httpx.ReadTimeout("lost") if case=="timeout" else (202,{}))
    get = transport.get
    events = [{"entity_id":17,"created_at":int(STAMP.timestamp())-1,"value_after":[{"message":{"talk_id":1}}]}]
    transport.get = lambda path, **kw: ({"_embedded":{"events":events if case=="manual" else []}}
                                       if path=="/api/v4/events" else get(path,**kw))
    m.send(db, j, transport, STAMP)
    m.reconcile(db, transport)
    m.send(db, j, transport, STAMP)
    assert not transport.posts and j.reason == reason
    assert len(transport.amo.posts) == int(case in ("valid","timeout"))
    assert j.state == {"valid":"pending","timeout":"uncertain","manual":"blocked"}.get(case,"failed")


def test_meeting_year_difference_is_a_warning_and_never_changes_the_booking(db, transport, monkeypatch):
    j = meeting(db, transport, monkeypatch)
    before = STAMP - timedelta(hours=2)
    monkeypatch.setattr(m, "now", lambda:before)
    fields = transport.document["custom_fields_values"]
    fields.append({"field_id":3185681, "values":[{"value":int(STAMP.replace(year=2025).timestamp())}]})
    m.check_upcoming_contact(db,transport,j,transport.document,before)
    db.commit()
    assert m.contact_warnings(db,[j]) == {j.id:"meeting_year_conflict"}
    assert j.state == "ready" and not transport.posts and m.aware(j.due_at) == STAMP


def test_forecast_expiry_has_no_send_and_no_stale_warning(db, transport, monkeypatch):
    j = meeting(db, transport, monkeypatch)
    before = STAMP-timedelta(hours=2)
    monkeypatch.setattr(m,"now",lambda:before)
    monkeypatch.setattr(m,"make_plan",lambda *args:([{"native":True,"talk_id":1,"source_id":2,
        "contact_id":80,"chat_hash":"x","last_incoming":int(STAMP.timestamp())-86400}],"key"))
    m.check_upcoming_contact(db,transport,j,transport.document,before)
    db.commit()
    assert m.contact_warnings(db,[j]) == {j.id:"instagram_window_closed"}
    monkeypatch.setattr(m,"now",lambda:before+timedelta(minutes=6))
    assert not m.contact_warnings(db,[j]) and j.state=="ready" and not transport.posts


def test_only_same_message_id_repairs_attempt_and_shows_callback_time(db, transport, monkeypatch):
    j = meeting(db, transport, monkeypatch)
    m.send(db, j, transport, STAMP)
    j.state = "delivered"
    a = db.scalar(select(m.Attempt))
    db.add(ReminderEvent(key="foreign", message_id="other", status="delivered"))
    db.commit()
    m.reconcile(db)
    assert a.state == "pending"
    db.add(ReminderEvent(key="cb", message_id="m1", status="delivered", created_at=STAMP+timedelta(minutes=3)))
    db.commit()
    m.reconcile(db)
    import app.certificate_gift
    monkeypatch.setattr(app.certificate_gift,"journal",lambda db:[])
    item = m.journal(db)["items"][0]
    assert a.state == "sent" and item["target_date"] == "2026-10-30"
    assert item["delivery_confirmed_at"] == (STAMP+timedelta(minutes=3)).isoformat()
    assert "sent_at" not in item and len(transport.posts)==1


def test_sla_evidence_keeps_calendar_freshness_and_only_public_reason(db, transport, monkeypatch):
    from app.crm_automation import TABLES
    from app.stage_sla_evidence import evidence
    for table in TABLES:
        table.create(db.get_bind(),checkfirst=True)
    j = meeting(db, transport, monkeypatch)
    j.state,j.reason="failed","instagram_window_closed"
    stamp=STAMP.isoformat()
    stale=(STAMP-timedelta(minutes=7)).isoformat()
    db.add(m.Operation(id="delivery-watchdog-v1", digest="test", state="ok",
                       result={"checked_at":stamp,"calendar_checked_at":stale}))
    db.commit()
    proof=evidence(db,[17])
    assert proof["checked_at"]==stamp and proof["calendar_checked_at"]==stale
    assert proof["enabled"]==[m.MEETING] and len(proof["jobs"])==1
    assert "24 часа" in proof["jobs"][0]["reason"]
    assert "recipient" not in proof["jobs"][0] and "plan" not in proof["jobs"][0]
    assert evidence(db,[18])["jobs"]==[]


def test_native_plan_uses_only_active_deal_chat(db):
    from app.stage_notifications import resolve_plan, StageSettings
    from app.reservation_reminders import ReminderSettings
    chat = {"talk_id":5, "status":"in_work","source_id":10, "contact_id":80, "entity_type":"lead",
            "entity_id":17, "origin":"instagram_business", "chat_id":"native-id"}
    chats = [chat]
    event = {"entity_id":17, "entity_type":"lead", "created_at":int(STAMP.timestamp())-300,
             "value_after":[{"message":{"talk_id":5,"origin":"instagram_business"}}]}
    c = Fake()
    get = c.get
    c.get = lambda path, **kw: get(path, **kw) if path == "/channels" else {
        "_embedded":{"events":[event], "talks":chats}}
    def routes():
        return resolve_plan(db,c,lead(),{"id":80},StageSettings(),ReminderSettings(),calendar=True,
                            meeting=True,routing=m.Routing().model_dump())
    route = routes()[-1]
    assert route["native"] and route["talk_id"]==5 and not route["recipient"] and "native-id" not in str(route)
    chats.append(dict(chat,talk_id=6))
    assert not routes()[-1].get("talk_id")
    chats.pop()
    chat["entity_id"] = 18
    assert not any(r.get("native") for r in routes())


def test_unknown_never_retries(db,transport):
    transport.response=httpx.ReadTimeout('lost');j=job(db,doc(db));m.send(db,j,transport,STAMP)
    assert j.state=='uncertain'
    # Dispatcher only selects ready/blocked; no unknown attempt can be repeated.
    m.send(db,j,transport,STAMP)
    assert len(transport.posts)==1


def test_changed_recipient_no_post(db,transport):
    d=doc(db);j=job(db,d);j.snapshot=m.snapshot(db,d);j.recipient_key='different';db.commit()
    m.send(db,j,transport,STAMP)
    assert not transport.posts and j.state=='blocked'


def test_disabled_no_post(db,transport):
    d=doc(db);j=job(db,d);d.active={**d.active,'enabled':False};db.commit()
    m.send(db,j,transport,STAMP);assert not transport.posts and j.state=='cancelled'


def test_late_no_catchup(db,transport):
    j=job(db,doc(db));m.send(db,j,transport,STAMP+timedelta(minutes=6))
    assert not transport.posts and j.state=='expired'


def test_seed_idempotent(db):
    m.seed(db);m.seed(db)
    docs=list(db.scalars(select(m.Document)))
    assert len(docs)==15 # routing + 14 messenger rules, excluding certificate email
    assert not any('mail' in d.id for d in docs)


def form(stamp,old=76654894):
    return {f'leads[status][0][{k}]':[str(v)] for k,v in {'id':17,'status_id':77086494,'old_status_id':old,'pipeline_id':9601214,'account_id':32417154,'last_modified':int(stamp.timestamp())}.items()}


def test_each_reentry_new_job_but_duplicate_and_late_event_ignored(db,monkeypatch):
    monkeypatch.setenv('TEMPLATES_EXECUTOR','live')
    doc(db,rule(trigger={'type':'stage','delay_minutes':60,'repeat':'each_entry'}))
    assert m.ingest(db,form(STAMP),STAMP)==1
    assert m.ingest(db,form(STAMP),STAMP)==0
    assert m.ingest(db,form(STAMP+timedelta(minutes=2)),STAMP+timedelta(minutes=2))==1
    assert m.ingest(db,form(STAMP-timedelta(seconds=1)),STAMP)==0
    jobs=list(db.scalars(select(m.Job).order_by(m.Job.id)))
    assert len(jobs)==2 and jobs[0].state=='cancelled' and jobs[1].state=='ready'


def test_once_preserves_legacy_repeat(db,monkeypatch):
    monkeypatch.setenv('TEMPLATES_EXECUTOR','live');doc(db,rule(trigger={'type':'stage','repeat':'once'}))
    assert m.ingest(db,form(STAMP),STAMP)==1
    assert m.ingest(db,form(STAMP+timedelta(hours=1)),STAMP+timedelta(hours=1))==0


class CRM:
    def __init__(self):
        self.amo=self;self.posts=[];self.patches=[];self.deletes=[]
        self.remote={'id':5,'name':'Приветствие','content':'Привет {{contact.name}}','type':'amocrm','buttons':[{'type':'url','url':'https://example.test','text':'Сайт'}],'attachment':{'id':'asset'},'updated_at':100}
        self.uncertain=False;self.patch_uncertain=False;self.reject_status=None;self.reject_json={"title":"Validation error","detail":"недопустимый текст"}
        self.fields=[{'id':3810739,'type':'date','name':'Отложка до'},{'id':3810737,'type':'select','name':'Отложка','enums':[{'id':5452539,'value':'Бесплатная'}]}]
    def get(self,path,**params):
        if path=='/api/v4/leads/pipelines':return {'_embedded':{'pipelines':[{'id':9601214,'_embedded':{'statuses':[{'id':77086494}]}}]}}
        if path=='/api/v4/leads/custom_fields':return {'_embedded':{'custom_fields':self.fields}}
        if path=='/api/v4/leads':return {'_embedded':{'leads':[lead()]}}
        if path.startswith('/api/v4/leads/'):return lead()
        if path=='/api/v4/chats/templates':return {'_embedded':{'chat_templates':[self.remote] if self.remote else []}}
        if path.startswith('/api/v4/chats/templates/'):return self.remote
        raise AssertionError(path)
    def post(self,path,json):
        self.posts.append(json)
        self.remote={**json[0],'id':7,'updated_at':101}
        if self.uncertain:raise httpx.ReadTimeout('lost reply')
        return httpx.Response(200,request=httpx.Request('POST','https://example.test'),json={'_embedded':{'chat_templates':[self.remote]}})
    def patch(self,path,json):
        self.patches.append(json)
        if self.reject_status:return httpx.Response(self.reject_status,request=httpx.Request('PATCH','https://example.test'),json=self.reject_json)
        if self.patch_uncertain:raise httpx.ReadTimeout('lost reply')
        self.remote={**self.remote,**json,'updated_at':101}
        return httpx.Response(200,request=httpx.Request('PATCH','https://example.test'),json=self.remote)
    def delete(self,path):
        self.deletes.append(path);self.remote=None
        return httpx.Response(204,request=httpx.Request('DELETE','https://example.test'))


def manual_draft(db,c):
    payload={'remote_id':5,'name':'Новое название','content':'Новый текст','source_hash':m.remote_digest(c.remote)}
    data=m.Change(id='manual-5',kind='manual',version=0,payload=payload,actor='admin')
    m.draft(data,db,c)
    return db.get(m.Document,'manual-5')


def test_manual_patch_preserves_attachments_and_markers(db):
    c=CRM();d=manual_draft(db,c)
    m.check(d.id,{'version':1},db,c)
    out=m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    assert out['remote_id']==5
    assert c.remote['attachment']=={'id':'asset'} and c.remote['buttons'][0]['text']=='Сайт'
    assert set(c.patches[0])=={'name','content','type','buttons','attachment'}
    assert db.get(m.Document,d.id).active['source_hash']==m.remote_digest(c.remote)


def test_manual_external_change_conflict(db):
    from fastapi import HTTPException
    c=CRM();d=manual_draft(db,c);c.remote={**c.remote,'content':'Изменено в CRM'}
    with pytest.raises(HTTPException) as exc:m.check(d.id,{'version':1},db,c)
    assert exc.value.status_code==409 and not c.patches


def test_manual_unknown_create_recovered_without_repost(db):
    from fastapi import HTTPException
    c=CRM();c.uncertain=True
    data={'name':'Новый шаблон','content':'Текст'}
    m.draft(m.Change(id='new-manual',kind='manual',version=0,payload=data,actor='admin'),db,c)
    d=db.get(m.Document,'new-manual');m.check(d.id,{'version':1},db,c)
    with pytest.raises(HTTPException):m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    result=m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    assert result['remote_id']==7 and len(c.posts)==1


def test_manual_delete_requires_confirmation(db):
    from fastapi import HTTPException
    c=CRM();d=manual_draft(db,c);d.draft={**d.draft,'delete':True};db.commit();m.check(d.id,{'version':1},db,c)
    with pytest.raises(HTTPException):m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    assert not c.deletes
    m.publish(d.id,m.Publish(version=1,actor='admin',delete_confirmed=True),db,c)
    assert len(c.deletes)==1 and d.active['original']['attachment']=={'id':'asset'}


def test_rule_publish_requires_check_and_expected_version(db):
    from fastapi import HTTPException
    c=CRM();d=doc(db)
    with pytest.raises(HTTPException):m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    with pytest.raises(HTTPException):m.draft(m.Change(id=d.id,kind='rule',version=0,payload=d.draft,actor='admin'),db,c)
    assert not list(db.scalars(select(m.History)))


def test_schema_deletion_and_enum_mismatch_blocks():
    c=CRM();r=rule(conditions=[{'field':3810737,'op':'eq','value':5452539}]);cat=m.catalog(c)
    m.validate_catalog(r,cat)
    cat['fields'][1]['enums']=[]
    with pytest.raises(ValueError):m.validate_catalog(r,cat)
    with pytest.raises(ValueError):m.validate_catalog(rule(content='{{lead.date.3810737}}'),cat)


def test_preview_never_posts_and_reports_overlap(db,monkeypatch):
    monkeypatch.setattr(m,"make_plan",lambda *args:([{"transport":"telegram","recipient":{"phone":"79990000001"}}],"key"))
    c=CRM();d=doc(db)
    second=rule(name='Другой').model_dump();db.add(m.Document(id='other',kind='rule',draft=second,active=second));db.commit()
    result=m.check(d.id,{'version':1},db,c)
    assert result['total']==1 and result['overlaps'][0]['id']=='other' and not c.posts


def test_routing_publish_preserves_started_snapshot(db):
    c=CRM();d=doc(db);j=job(db,d);j.snapshot=m.snapshot(db,d);j.plan=[{'transport':'telegram'}]
    db.add(m.Attempt(job_id=j.id,position=0,transport='telegram',state='error',crm_id='old'));db.commit()
    route=db.get(m.Document,'routing');route.draft={**route.draft,'order':['max','whatsapp','telegram']};route.checked=m.digest([route.version,route.draft]);db.commit()
    m.publish('routing',m.Publish(version=route.version,actor='admin'),db,c)
    assert j.snapshot['routing']['order']==['telegram','whatsapp','max']
    assert route.active['order']==['max','whatsapp','telegram']


def test_migration_preserves_sent_and_uncertain_ledger(db):
    from app import stage_notifications as st
    from app.reservation_reminders import ReminderJob,ReminderAttempt
    for table in [*st.TABLES,ReminderJob.__table__,ReminderAttempt.__table__]:
        table.create(db.bind,checkfirst=True)
    m.seed(db)
    old=st.CalendarJob(lead_id=99,status_id=76654894,kind='meeting_today',target_date=date(2026,10,30),due_at=STAMP,check_at=STAMP,state='pending')
    db.add(old);db.flush();db.add(st.CalendarAttempt(job_id=old.id,position=0,transport='telegram',state='pending',message_id='accepted',crm_message_id='legacy-original'));db.commit()
    with pytest.raises(RuntimeError):m.migrate_jobs(db)
    assert not list(db.scalars(select(m.Job)))
    old.state='sent';db.commit()
    m.migrate_jobs(db);m.migrate_jobs(db)
    j=db.scalar(select(m.Job));a=db.scalar(select(m.Attempt))
    assert j.state=='sent' and a.message_id=='accepted' and a.crm_id=='legacy-original'
    db.add(ReminderEvent(key='late',message_id='accepted',status='sent'));db.commit();m.reconcile(db)
    assert j.state=='sent' and len(list(db.scalars(select(m.Job))))==1


def test_internal_read_requires_key(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    app=FastAPI();app.include_router(m.router)
    monkeypatch.setenv('REMINDER_ADMIN_KEY','a-secret-key-long-enough')
    with TestClient(app) as client:
        response=client.get('/internal/templates')
        assert response.status_code==403


def test_recipient_phone_routing_order_without_prior_history(db,monkeypatch):
    from app.stage_notifications import certificate_plan,StageSettings,CalendarSettings
    from app.reservation_reminders import ReminderSettings
    class NoHistory:
        def get(self,path,**params):
            assert path=='/api/v4/contacts'
            return {}
    data={'custom_fields_values':[{'field_id':3830052,'values':[{'value':'79990000001'}]}]}
    plan=certificate_plan(db,NoHistory(),data,StageSettings(),ReminderSettings(),CalendarSettings(),routing={'order':['max','whatsapp','telegram'],'previous_first':True,'social_fallback':True})
    assert [p['transport'] for p in plan]==['max','whatsapp','telegram']


def test_newer_event_does_not_resurrect_old_entry(db,monkeypatch):
    monkeypatch.setenv('TEMPLATES_EXECUTOR','live');d=doc(db,rule(trigger={'type':'stage','delay_minutes':60}))
    m.ingest(db,form(STAMP+timedelta(minutes=2)),STAMP+timedelta(minutes=2))
    m.ingest(db,form(STAMP),STAMP+timedelta(minutes=2))
    assert len(list(db.scalars(select(m.Job))))==1


def test_manual_rejection_keeps_amo_text_and_same_content_is_not_resent(db):
    from fastapi import HTTPException
    c=CRM();c.reject_status=400;d=manual_draft(db,c);m.check(d.id,{'version':1},db,c)
    with pytest.raises(HTTPException) as exc:m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    assert exc.value.status_code==422 and 'недопустимый текст' in exc.value.detail and len(c.patches)==1
    m.draft(m.Change(id=d.id,kind='manual',version=1,payload={**d.draft,'content':d.draft['content']},actor='admin'),db,c)
    d=db.get(m.Document,d.id);m.check(d.id,{'version':2},db,c)
    with pytest.raises(HTTPException) as again:m.publish(d.id,m.Publish(version=2,actor='admin'),db,c)
    assert again.value.status_code==422 and len(c.patches)==1
    c.reject_status=None
    changed={**d.draft,'content':'Исправленный текст','source_hash':m.remote_digest(c.remote)}
    m.draft(m.Change(id=d.id,kind='manual',version=2,payload=changed,actor='admin'),db,c)
    d=db.get(m.Document,d.id);m.check(d.id,{'version':3},db,c)
    m.publish(d.id,m.Publish(version=3,actor='admin'),db,c)
    assert len(c.patches)==2 and c.patches[1]['content']=='Исправленный текст' and c.patches[1]['buttons'][0]['text']=='Сайт'


def test_manual_amo_created_template_explains_missing_edit(db):
    from fastapi import HTTPException
    c=CRM();c.reject_status=400
    c.reject_json={"title":"Bad Request","detail":"Invalid request items","errors":[{"code":"EntityNotFound","path":"id","detail":"Template with id 5 not found"}]}
    d=manual_draft(db,c);m.check(d.id,{'version':1},db,c)
    with pytest.raises(HTTPException) as exc:m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    assert exc.value.status_code==422 and "создан в amoCRM" in exc.value.detail and len(c.patches)==1


def test_manual_patch_omits_empty_buttons(db):
    c=CRM();c.remote={**c.remote,'buttons':[],'attachment':None}
    d=manual_draft(db,c);m.check(d.id,{'version':1},db,c)
    m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    assert set(c.patches[0])=={'name','content','type'}


def test_manual_lost_patch_retries_only_when_crm_is_unchanged(db):
    from fastapi import HTTPException
    c=CRM();c.patch_uncertain=True;d=manual_draft(db,c);m.check(d.id,{'version':1},db,c)
    with pytest.raises(HTTPException):m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    c.remote={**c.remote,'content':'Чужой текст'}
    with pytest.raises(HTTPException) as foreign:m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    assert foreign.value.status_code==409 and len(c.patches)==1
    c.remote={**c.remote,'content':'Привет {{contact.name}}'};c.patch_uncertain=False
    m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    assert len(c.patches)==2 and c.remote['content']=='Новый текст'


def test_saved_delete_flag_without_confirmation_does_not_delete(db):
    from fastapi import HTTPException
    c=CRM();d=manual_draft(db,c)
    m.draft(m.Change(id=d.id,kind='manual',version=1,payload={**d.draft,'delete':True},actor='admin'),db,c)
    d=db.get(m.Document,d.id);m.check(d.id,{'version':2},db,c)
    with pytest.raises(HTTPException):m.publish(d.id,m.Publish(version=2,actor='admin'),db,c)
    assert not c.deletes


def test_unknown_create_cannot_be_bypassed_by_new_draft_version(db):
    from fastapi import HTTPException
    c=CRM();c.uncertain=True
    payload={'name':'Новый','content':'Текст'}
    m.draft(m.Change(id='same-doc',kind='manual',version=0,payload=payload,actor='admin'),db,c)
    d=db.get(m.Document,'same-doc');m.check(d.id,{'version':1},db,c)
    with pytest.raises(HTTPException):m.publish(d.id,m.Publish(version=1,actor='admin'),db,c)
    m.draft(m.Change(id=d.id,kind='manual',version=1,payload={**payload,'content':'Изменённый'},actor='admin'),db,c)
    m.check(d.id,{'version':2},db,c)
    with pytest.raises(HTTPException):m.publish(d.id,m.Publish(version=2,actor='admin'),db,c)
    assert len(c.posts)==1


def test_publish_reschedules_unstarted_job_immediately(db):
    c=CRM();d=doc(db);j=job(db,d)
    d.draft={**d.draft,'trigger':{**d.draft['trigger'],'offset':2}}
    d.checked=m.digest([d.version,d.draft]);db.commit()
    m.publish(d.id,m.Publish(version=d.version,actor='admin'),db,c)
    assert m.aware(j.due_at)==STAMP+timedelta(days=1) and j.snapshot is None


def test_once_unattempted_reentry_restarts_delay(db,monkeypatch):
    monkeypatch.setenv('TEMPLATES_EXECUTOR','live');doc(db,rule(trigger={'type':'stage','delay_minutes':60,'repeat':'once'}))
    m.ingest(db,form(STAMP),STAMP)
    later=STAMP+timedelta(minutes=2);m.ingest(db,form(later),later)
    j=db.scalar(select(m.Job));assert m.aware(j.due_at)==later+timedelta(minutes=60)


def test_disable_broken_rule_does_not_require_deleted_fields(db):
    c=CRM();d=doc(db);j=job(db,d);c.fields=[]
    d.draft={**d.draft,'enabled':False};db.commit()
    result=m.check(d.id,{'version':d.version},db,c)
    assert result['disabled'] is True
    m.publish(d.id,m.Publish(version=d.version,actor='admin'),db,c)
    assert j.state=='cancelled' and not d.active['enabled']


def test_late_delivered_callback_updates_sent_journal(db,transport):
    j=job(db,doc(db));m.send(db,j,transport,STAMP)
    db.add(ReminderEvent(key='sent-only',message_id='m1',status='sent'));db.commit();m.reconcile(db)
    assert j.state=='sent'
    db.add(ReminderEvent(key='later-delivered',message_id='m1',status='delivered'));db.commit();m.reconcile(db)
    assert j.state=='delivered'


def test_snapshot_uses_published_not_draft_version(db):
    d=doc(db);d.published_version=1;d.version=2;db.commit()
    assert m.snapshot(db,d)['version']==1


def test_legacy_paid_allows_same_day_late_initial_send(db,transport,monkeypatch):
    later=STAMP+timedelta(hours=2);monkeypatch.setattr(m,'now',lambda:later)
    j=job(db,doc(db,rule(late_policy='same_day')))
    m.send(db,j,transport,later)
    assert j.state=='pending' and len(transport.posts)==1


@pytest.mark.parametrize("case",["cash","crm","same_day","ambiguous_type","wrong_date","cancelled"])
def test_paid_hold_uses_three_calendar_days_even_without_store(db,transport,monkeypatch,case):
    target = datetime(2026,12,12,tzinfo=MSK)
    due = datetime(2026,12,9,10,tzinfo=MSK).astimezone(timezone.utc)
    stamp = due + timedelta(minutes=4)
    monkeypatch.setattr(m,"now",lambda:stamp)
    fields = transport.document["custom_fields_values"]
    fields[0]["values"] = [{"enum_id":5452541,"value":"Платная"}]
    fields[1]["values"] = [{"value":int(target.timestamp())}]
    if case=="ambiguous_type":
        fields.append({"field_id":3810737,"values":[{"enum_id":5452539,"value":"Бесплатная"}]})
    data = rule(conditions=[{"op":"eq","field":3810737,"value":5452541}],late_policy="same_day",
                trigger={"field":3810739,"offset":-3},content="Бронь до {{lead.date.3810739}}").model_dump()
    db.add(m.Document(id=m.PAID_HOLD,kind="rule",active=data,draft=data))
    assert m.date_due(transport.document,m.Rule(**data))==due
    j = m.Job(rule_id=m.PAID_HOLD,lead_id=17,occurrence="2026-12-12",due_at=due)
    db.add(j)
    db.commit()
    binding = {"lead_id":"17","number":42,"stage":"Товар отложен","cancelled":case=="cancelled",
               "reserved_until":"2026-12-13" if case=="wrong_date" else "2026-12-12"}
    monkeypatch.setattr("app.crm_automation_worker.Client.kassa_state", lambda self, lid: {
        "version":1,"lead_id":lid,"bindings":[] if case=="crm" else [binding]})
    if case=="same_day":
        stamp += timedelta(days=3)
    m.send(db,j,transport,stamp)
    m.send(db,j,transport,stamp)
    if case in ("cash","crm"):
        assert len(transport.posts)==1 and j.rendered=="Бронь до 12.12.2026"
    else:
        assert not transport.posts and j.state in ("expired","blocked")


def test_legacy_stage_missing_fields_does_not_expire_after_five_minutes(db,transport,monkeypatch):
    later=STAMP+timedelta(days=1,hours=2);monkeypatch.setattr(m,'now',lambda:later)
    j=job(db,doc(db,rule(late_policy='legacy_stage',trigger={'type':'stage','repeat':'once'})))
    m.send(db,j,transport,later)
    assert j.state=='pending' and len(transport.posts)==1


def test_new_overlap_after_check_requires_new_review(db):
    from fastapi import HTTPException
    c=CRM();d=doc(db);m.check(d.id,{'version':d.version},db,c)
    other=rule(name='Добавленный после проверки').model_dump()
    db.add(m.Document(id='new-overlap',kind='rule',draft=other,active=other));db.commit()
    with pytest.raises(HTTPException) as exc:m.publish(d.id,m.Publish(version=d.version,actor='admin',overlaps_confirmed=True),db,c)
    assert exc.value.status_code==409


def test_expired_unattempted_date_can_be_rescheduled_by_publication(db):
    c=CRM();d=doc(db);j=job(db,d);j.state='expired';db.commit()
    d.draft={**d.draft,'trigger':{**d.draft['trigger'],'offset':2}};d.checked=m.digest([d.version,d.draft]);db.commit()
    m.publish(d.id,m.Publish(version=d.version,actor='admin'),db,c)
    assert j.state=='ready' and m.aware(j.due_at)==STAMP+timedelta(days=1)


def recovery_event(stamp=STAMP, event_id='event-1'):
    return {'id':event_id,'type':'lead_status_changed','entity_type':'lead',
            'entity_id':17,'account_id':32417154,'created_at':int(stamp.timestamp()),
            'value_before':[{'lead_status':{'id':76654894,'pipeline_id':9601214}}],
            'value_after':[{'lead_status':{'id':77086494,'pipeline_id':9601214}}]}


class EventCRM:
    def __init__(self, pages):self.pages=pages;self.calls=[]
    def get(self,path,**params):
        assert path=='/api/v4/events' and params['limit']==100
        self.calls.append(params)
        result=self.pages[params['page']-1]
        if isinstance(result,Exception):raise result
        return result


def recovery_setup(db,monkeypatch):
    monkeypatch.setenv('TEMPLATES_EXECUTOR','live')
    doc(db,rule(trigger={'type':'stage','delay_minutes':60,'repeat':'once'}))
    c=EventCRM([])
    assert m.recover_stage_events(db,c,STAMP-timedelta(minutes=1))==0
    assert not c.calls
    return c


def test_event_recovery_missing_webhook_exact_time_and_overlap_dedup(db,monkeypatch):
    c=recovery_setup(db,monkeypatch)
    c.pages=[{'_embedded':{'events':[recovery_event()]}}]
    assert m.recover_stage_events(db,c,STAMP)==1
    j=db.scalar(select(m.Job))
    assert m.aware(j.source_at)==STAMP and m.aware(j.due_at)==STAMP+timedelta(hours=1)
    assert m.recover_stage_events(db,c,STAMP+timedelta(seconds=30))==0
    assert m.ingest(db,form(STAMP),STAMP)==0
    assert len(list(db.scalars(select(m.Job))))==1


def test_event_recovery_preserves_accepted_attempt(db,monkeypatch):
    c=recovery_setup(db,monkeypatch)
    m.ingest(db,form(STAMP),STAMP);j=db.scalar(select(m.Job));j.state='pending'
    db.add(m.Attempt(job_id=j.id,position=0,transport='telegram',state='pending',message_id='accepted',crm_id='unique'));db.commit()
    c.pages=[{'_embedded':{'events':[recovery_event()]}}]
    assert m.recover_stage_events(db,c,STAMP)==0
    assert j.state=='pending' and len(list(db.scalars(select(m.Attempt))))==1


def test_event_recovery_incomplete_page_never_advances_cursor(db,monkeypatch):
    c=recovery_setup(db,monkeypatch)
    before=dict(db.get(m.Operation,'stage-events-cursor-v1').result)
    c.pages=[{'_embedded':{'events':[recovery_event()]},'_links':{'next':{'href':'next'}}},httpx.ReadTimeout('read')]
    with pytest.raises(httpx.ReadTimeout):m.recover_stage_events(db,c,STAMP)
    db.rollback()
    assert db.get(m.Operation,'stage-events-cursor-v1').result==before
    assert db.scalar(select(m.Job)) is None
    c.pages[1]={}
    assert m.recover_stage_events(db,c,STAMP)==1


def test_event_recovery_orders_events_and_honors_activation(db,monkeypatch):
    c=recovery_setup(db,monkeypatch)
    old=recovery_event(STAMP-timedelta(days=4),'old')
    c.pages=[{'_embedded':{'events':[recovery_event(STAMP+timedelta(seconds=2),'later'),old,recovery_event()]}}]
    assert m.recover_stage_events(db,c,STAMP+timedelta(seconds=3))==1
    assert m.aware(db.scalar(select(m.Job)).source_at)==STAMP+timedelta(seconds=2)


def test_scan_outages_do_not_stop_already_queued_sends(db,transport,monkeypatch):
    from contextlib import nullcontext
    from app import reservation_reminders as rr
    monkeypatch.setenv('TEMPLATES_EXECUTOR','live')
    j=job(db,doc(db))
    conn=SimpleNamespace(execute=lambda *args,**kw:SimpleNamespace(scalar=lambda:True))
    monkeypatch.setattr(m,'get_engine',lambda:SimpleNamespace(connect=lambda:nullcontext(conn)))
    monkeypatch.setattr(m,'get_session_factory',lambda:lambda:nullcontext(db))
    transport.close=lambda:None
    monkeypatch.setattr(rr,'Clients',lambda *args:transport)
    def outage(*args):raise httpx.ReadTimeout('scan unavailable')
    monkeypatch.setattr(m,'synchronize',outage)
    monkeypatch.setattr(m,'recover_stage_events',outage)
    monkeypatch.setattr(m,'last_scan',None);monkeypatch.setattr(m,'last_event_scan',None)
    m.tick()
    assert j.state=='pending' and len(transport.posts)==1


def test_unknown_provider_records_safe_diagnostic_without_retry(db,transport):
    transport.response=(503,{'error':'PROVIDER_UNAVAILABLE'})
    j=job(db,doc(db));m.send(db,j,transport,STAMP);m.send(db,j,transport,STAMP)
    a=db.scalar(select(m.Attempt))
    assert j.state=='uncertain' and a.reason=='http_503:PROVIDER_UNAVAILABLE'
    assert len(transport.posts)==1


def test_render_failure_stays_blocked_across_ticks_and_recovers_after_field_fix(db,transport):
    d=doc(db,rule(variants={'12':'Спасибо за покупку'}));j=job(db,d)
    m.send(db,j,transport,STAMP);m.send(db,j,transport,STAMP)
    assert j.state=='blocked' and j.snapshot is None and not transport.posts
    transport.document['custom_fields_values'].append({'field_id':3158921,'values':[{'enum_id':12}]})
    m.send(db,j,transport,STAMP)
    assert j.state=='pending' and transport.posts[0]['text']=='Спасибо за покупку'


def test_historical_partial_snapshot_never_posts_empty_body(db,transport):
    d=doc(db);j=job(db,d);j.snapshot=m.snapshot(db,d);j.plan=[];j.rendered='';db.commit()
    m.send(db,j,transport,STAMP);m.send(db,j,transport,STAMP)
    assert j.state=='blocked' and not transport.posts


@pytest.mark.parametrize('code',['INVALID_MESSAGE_DATA','WRONG_TRANSPORT'])
def test_explicit_invalid_request_is_failed_without_channel_fanout(db,transport,code):
    transport.response=(400,{'error':code})
    j=job(db,doc(db));m.send(db,j,transport,STAMP);m.send(db,j,transport,STAMP)
    assert j.state=='failed' and j.reason==code and len(transport.posts)==1
    assert db.scalar(select(m.Attempt)).state=='error'


def test_telegram_phone_absent_is_explicit_rejection(db,transport):
    transport.response=(400,{'error':'CHANNEL_TGAPI_PHONE_NOT_OCCUPIED'})
    j=job(db,doc(db));m.send(db,j,transport,STAMP)
    a=db.scalar(select(m.Attempt))
    assert a.state=='error' and a.reason=='CHANNEL_TGAPI_PHONE_NOT_OCCUPIED'
    assert j.state=='failed' and j.reason=='all_channels_exhausted'


def echo(**patch):
    return {'messageId':'echo-1','channelId':'tg','chatType':'telegram','chatId':'tg-user',
            'contact':{'phone':'79990000001'},'text':'Здравствуйте 17','isEcho':True,
            'dateTime':STAMP.isoformat(),'status':'sent',**patch}


def test_manual_echo_before_dispatch_prevents_post(db,transport):
    j=job(db,doc(db));m.record_outbound(db,{'messages':[echo()]})
    m.send(db,j,transport,STAMP)
    assert not transport.posts and j.state=='sent' and j.reason=='confirmed_outgoing_copy'
    assert db.get(m.Operation,f'outgoing-proof-{j.id}').result['message_id']=='echo-1'


def test_lost_response_resolved_by_echo_and_late_callback(db,transport):
    j=job(db,doc(db));transport.response=httpx.ReadTimeout('lost')
    m.send(db,j,transport,STAMP);a=db.scalar(select(m.Attempt))
    assert a.state=='unknown' and not a.message_id
    m.record_outbound(db,{'messages':[echo()]});m.reconcile(db)
    assert j.state=='sent' and a.state=='unknown'  # Do not invent who sent it.
    db.add(ReminderEvent(key='late-echo',message_id='echo-1',status='read'));db.commit()
    m.reconcile(db);m.send(db,j,transport,STAMP)
    assert j.state=='delivered' and len(transport.posts)==1


@pytest.mark.parametrize('patch',[
    {'contact':{'phone':'79990000002'}}, {'channelId':'other'}, {'chatType':'whatsapp'},
    {'text':'Здравствуйте 18'}, {'isEcho':False}, {'isEdited':True}, {'isDeleted':True},
    {'status':'error'}, {'dateTime':(STAMP-timedelta(seconds=1)).isoformat()},
    {'dateTime':'2026-10-30T10:00:00'}, {'dateTime':'bad'}])
def test_unrelated_or_unproven_echo_never_suppresses_send(db,transport,patch):
    j=job(db,doc(db));m.record_outbound(db,{'messages':[echo(**patch)]})
    m.send(db,j,transport,STAMP)
    assert j.state=='pending' and len(transport.posts)==1


def test_callback_replay_does_not_downgrade_or_restore_deleted_message(db,transport):
    m.record_outbound(db,{'messages':[echo(status='read'),echo(status='sent')]})
    assert db.get(m.OutboundEvidence,'echo-1').status=='read'
    m.record_outbound(db,{'messages':[echo(isDeleted=True),echo()]})
    assert db.get(m.OutboundEvidence,'echo-1').status=='changed'


def test_known_both_store_review_suppresses_duplicate(db,transport):
    from app.stage_notifications import REVIEW_PREFIX,REVIEW_PYAT,REVIEW_BAUM
    d=doc(db,rule(content=REVIEW_PYAT));d.id='legacy-review';db.commit();j=job(db,d)
    m.record_outbound(db,{'messages':[echo(text=REVIEW_PYAT+'\n\n'+REVIEW_BAUM.removeprefix(REVIEW_PREFIX))]})
    m.send(db,j,transport,STAMP)
    assert j.state=='sent' and not transport.posts


@pytest.mark.parametrize("evidence", ["provider_attempt", "manual_copy"])
def test_review_for_a_separate_sale_cannot_fulfil_current_sale(db, transport, evidence):
    d = doc(db, rule(content="Просим оставить отзыв"))
    d.id = "legacy-review"
    db.commit()
    current = job(db, d)
    current.source_at = STAMP - timedelta(minutes=10)
    prior = m.Job(rule_id=d.id, lead_id=16, occurrence="once", due_at=STAMP, state="sent")
    db.add(prior)
    db.flush()
    if evidence == "provider_attempt":
        db.add(m.Attempt(job_id=prior.id, position=0, transport="telegram", state="sent",
                         message_id="echo-1", crm_id="sale-16"))
    else:
        db.add(m.Operation(id=f"outgoing-proof-{prior.id}", state="confirmed", digest="test",
                           result={"message_id": "echo-1"}))
    db.commit()
    m.record_outbound(db, {"messages": [echo(text="Просим оставить отзыв")]})
    m.send(db, current, transport, STAMP)
    assert len(transport.posts) == 1
    assert current.state == "pending"


@pytest.mark.parametrize("scenario, suppressed", [
    ("generated", True), ("whatsapp_minute", True), ("incoming", False),
    ("separate_delivery_callback", True), ("unconfirmed", False), ("edited_after_delivery", False),
    ("later_reply", True), ("another_contact", False), ("another_talk_owner", False), ("later_purchase", False),
])
def test_review_of_lead_created_by_previous_outbound(db, transport, monkeypatch, scenario, suppressed):
    d = doc(db, rule(content="Просим оставить отзыв"))
    d.id = "legacy-review"
    db.commit()
    current = job(db, d)
    current.source_at = STAMP - timedelta(hours=1)
    created = current.source_at - timedelta(minutes=4, seconds=34)
    channel = "whatsapp" if scenario == "whatsapp_minute" else "telegram"
    origin = "com.wazzup24.wz" if channel == "whatsapp" else "com.wazzup24-1"
    prior = m.Job(rule_id=d.id, lead_id=16, occurrence="once", due_at=created,
                  rendered="Просим оставить отзыв", state="delivered")
    db.add(prior)
    db.flush()
    db.add(m.Attempt(job_id=prior.id, position=0, transport=channel, state="sent",
                     message_id="echo-1", crm_id="sale-16"))
    db.commit()
    echo_at = created.replace(second=0) if channel == "whatsapp" else created
    status = "pending" if scenario in ("separate_delivery_callback", "unconfirmed", "edited_after_delivery") else "sent"
    m.record_outbound(db, {"messages": [echo(chatType=channel, text=prior.rendered, dateTime=echo_at.isoformat(), status=status)]})
    if scenario in ("separate_delivery_callback", "edited_after_delivery"):
        db.add(ReminderEvent(key="delivery-echo-1", message_id="echo-1", status="delivered"))
        db.commit()
    if scenario == "edited_after_delivery":
        m.record_outbound(db, {"messages": [echo(isEdited=True)]})
    ts = int(created.timestamp())
    contact = {"id": 702, "is_main": True}
    transport.document.update(created_at=ts + (3600 if scenario == "later_purchase" else 0), created_by=0,
        _embedded={"contacts": [contact], "source": {"id": 5}})
    get = transport.get
    def read(path, **params):
        if path == "/api/v4/events":
            events = [{"entity_type": "lead", "entity_id": 17, "created_at": ts, "type": "outgoing_chat_message",
                       "value_after": [{"message": {"talk_id": 801, "origin": origin}}]}]
            if scenario in ("incoming", "later_reply"):
                delay = 1 if scenario == "incoming" else 30
                events.append({**events[0], "created_at": ts + delay, "type": "incoming_chat_message"})
            return {"_embedded": {"events": events}}
        if path == "/api/v4/talks/801":
            return {"entity_type": "lead", "entity_id": 99 if scenario == "another_talk_owner" else 17,
                    "contact_id": 702, "source_id": 5}
        if path == "/api/v4/leads/16":
            return {"_embedded": {"contacts": [{"id": 900} if scenario == "another_contact" else contact]}}
        return get(path, **params)
    monkeypatch.setattr(transport, "get", read)
    m.send(db, current, transport, STAMP)
    m.send(db, current, transport, STAMP)
    if suppressed:
        assert current.reason == "review_created_lead:16" and current.state == "cancelled"
        assert not transport.posts
    else:
        assert len(transport.posts) == 1 and current.state == "pending"


def test_pre_success_manual_message_does_not_suppress_stage_rule(db,transport):
    j=job(db,doc(db));j.source_at=STAMP+timedelta(seconds=1);db.commit()
    m.record_outbound(db,{'messages':[echo()]});m.send(db,j,transport,STAMP)
    assert len(transport.posts)==1


def test_connection_failure_retries_same_claim_after_backoff(db,transport,monkeypatch):
    j=job(db,doc(db));transport.response=httpx.ConnectTimeout('not connected')
    m.send(db,j,transport,STAMP);m.send(db,j,transport,STAMP)
    a=db.scalar(select(m.Attempt));crm_id=a.crm_id
    assert len(transport.posts)==1 and a.state=='retry' and j.state=='ready'
    monkeypatch.setattr(m,'now',lambda:STAMP+timedelta(seconds=31))
    transport.response=(201,{'messageId':'m1'});m.send(db,j,transport,STAMP+timedelta(seconds=31))
    assert len(transport.posts)==2 and j.state=='pending'
    assert len(list(db.scalars(select(m.Attempt))))==1 and a.crm_id==crm_id


@pytest.mark.parametrize('exc',[httpx.ReadTimeout('lost'),httpx.WriteTimeout('partial'),httpx.RemoteProtocolError('lost')])
def test_possible_submitted_request_never_retries(db,transport,exc):
    j=job(db,doc(db));transport.response=exc
    m.send(db,j,transport,STAMP);m.send(db,j,transport,STAMP+timedelta(hours=1))
    assert j.state=='uncertain' and len(transport.posts)==1
    trace=db.get(m.Operation,f'send-trace-{db.scalar(select(m.Attempt)).id}')
    assert trace.result['exception']==type(exc).__name__
    assert m.delivery_attention(db)['attention_count']==1


def test_saved_http_response_recovers_after_crash(db,transport):
    j=job(db,doc(db));m.send(db,j,transport,STAMP);a=db.scalar(select(m.Attempt))
    a.message_id='';a.state='inflight';j.state='inflight';db.commit()
    db.add(ReminderEvent(key='proof',message_id='m1',status='delivered'));db.commit()
    m.reconcile(db)
    assert a.message_id=='m1' and j.state=='delivered' and len(transport.posts)==1


def test_pending_watchdog_waits_then_exposes_request_ids(db,transport,monkeypatch):
    j=job(db,doc(db));m.send(db,j,transport,STAMP)
    assert not m.delivery_attention(db)['items']
    monkeypatch.setattr(m,'now',lambda:STAMP+timedelta(minutes=31))
    item=m.delivery_attention(db)['items'][0]
    assert item['state']=='pending' and item['attempts'][0]['message_id']=='m1'
    assert 'повтор запрещён' in item['next_action']


def test_explicit_recovery_clears_attention_not_original_history(db,transport):
    j=job(db,doc(db));j.state='failed';j.reason='INVALID_MESSAGE_DATA';db.commit()
    db.add(m.Job(rule_id=j.rule_id,lead_id=j.lead_id,occurrence='recovery',due_at=STAMP,state='delivered'))
    db.commit()
    assert not m.delivery_attention(db)['items'] and j.state=='failed'


def test_connection_retries_are_bounded(db,transport,monkeypatch):
    j=job(db,doc(db));transport.response=httpx.ConnectError('offline')
    for seconds in (0,31,92,213,454):
        stamp=STAMP+timedelta(seconds=seconds)
        monkeypatch.setattr(m,'now',lambda:stamp)
        m.send(db,j,transport,stamp)
    m.send(db,j,transport,stamp)
    assert len(transport.posts)==5 and j.state=='failed' and j.reason=='connection_unavailable'


@pytest.mark.parametrize('code,expected',[('INVALID_MESSAGE_DATA','failed'),('CHANNEL_TGAPI_PHONE_NOT_OCCUPIED','ready')])
def test_saved_rejection_recovers_after_crash(db,transport,code,expected):
    j=job(db,doc(db));transport.response=(400,{'error':code,'requestId':'provider-request'})
    m.send(db,j,transport,STAMP);a=db.scalar(select(m.Attempt))
    a.state='inflight';a.reason='';j.state='inflight';db.commit()
    m.reconcile(db)
    assert a.state=='error' and a.reason==code and j.state==expected


def test_vk_dispatch_without_phone_and_callback(db,transport,monkeypatch):
    monkeypatch.setattr(m,'make_plan',lambda *args:([{'transport':'vk','channelId':'vk','recipient':{'chatId':'123'}}],'vk-key'))
    original_get=transport.get
    transport.get=lambda path,**kw: httpx.Response(200,json=[{'channelId':'vk','transport':'vk','state':'active'}]) if path=='/channels' else original_get(path,**kw)
    j=job(db,doc(db));m.send(db,j,transport,STAMP)
    assert j.state=='pending' and len(transport.posts)==1
    assert transport.posts[0]['chatId']=='123' and 'phone' not in transport.posts[0]
    db.add(ReminderEvent(key='vk-cb',message_id='m1',status='delivered'));db.commit();m.reconcile(db)
    m.send(db,j,transport,STAMP)
    assert j.state=='delivered' and len(transport.posts)==1

@pytest.mark.parametrize("scenario,expected", [
    ("old", "closed"), ("fresh", "within_48h"), ("recent_activity", "recent_activity"),
    ("unread", "unread_or_in_progress"), ("closed", "closed"),
    ("other_active", "other_active"), ("wrong_owner", "other_sale"), ("ambiguous", "no_unique_conversation"),
    ("moved", "conversation_binding_changed"), ("open_sale", "sale_not_closed_or_contact_changed"),
])
def test_review_talk_closes_only_after_verified_quiet_period(db, transport, monkeypatch, scenario, expected):
    from app import review_conversations as reviews
    d = doc(db, rule(content="Просим оставить отзыв"))
    d.id = "legacy-review"
    db.commit()
    j = job(db, d)
    j.rendered, j.state = "Просим оставить отзыв", "delivered"
    age = timedelta(hours=47 if scenario == "fresh" else 49)
    sent = STAMP - age
    j.due_at = sent
    db.add(m.Attempt(job_id=j.id, position=0, transport="telegram", state="sent",
                     message_id="echo-1", crm_id="close-test"))
    db.commit()
    m.record_outbound(db, {"messages":[echo(text=j.rendered, dateTime=sent.isoformat())]})
    ts = int(sent.timestamp())
    talk = {"talk_id":801, "entity_type":"lead", "entity_id":17, "contact_id":702,
            "status":"in_work", "is_read":True, "updated_at":ts}
    talk["_embedded"] = {"contacts":[{"id":702}], "leads":[{"id":17}], "customers":[]}
    if scenario == "unread": talk["is_read"] = False
    if scenario == "closed": talk["status"] = "closed"
    if scenario == "moved": talk["entity_id"] = 19
    if scenario == "recent_activity": talk["updated_at"] = int(STAMP.timestamp()) - 3600
    event = {"type":"outgoing_chat_message", "entity_type":"lead", "entity_id":17,
             "value_after":[{"message":{"talk_id":801,"origin":"com.wazzup24-1"}}]}
    if scenario == "wrong_owner": event["entity_id"] = 18
    def get(path, **params):
        if path.endswith("/events"):
            events=[event]
            if scenario == "ambiguous":
                events.append({**event, "value_after":[{"message":{"talk_id":802,"origin":"com.wazzup24-1"}}]})
            return {"_embedded":{"events":events}}
        if path.endswith("/talks/801"): return talk.copy()
        if path == "/api/v4/contacts":
            linked = [{"id":17}] + ([{"id":24}] if scenario == "other_active" else [])
            return {"_embedded":{"contacts":[{"id":702,"_embedded":{"leads":linked}}]}}
        if path == "/api/v4/leads":
            deals = [{"id":17,"status_id":142,"closed_at":ts}]
            if scenario == "other_active":
                deals.append({"id":24,"status_id":10})
            return {"_embedded":{"leads":deals}}
        assert path in ("/api/v4/leads/17", "/api/v4/leads/18")
        return {"id":int(path.rsplit("/",1)[1]), "status_id":10 if scenario=="open_sale" else 142,
                "_embedded":{"contacts":[{"id":702,"is_main":True}]}}
    calls = []
    def post(path, *, json):
        assert path == "/api/v4/talks/801/close" and json == {"force_close": True}
        calls.append(path)
        talk["status"]="closed"
        return SimpleNamespace(status_code=202)
    monkeypatch.setattr(transport, "get", get)
    monkeypatch.setattr(transport, "amo", SimpleNamespace(post=post), raising=False)
    reason, next_check, _ = reviews.close_candidate(db, transport, j, STAMP, apply=True)
    assert reason == expected
    assert len(calls) == int(scenario == "old")
    if scenario == "old":
        reviews.sweep(db, transport, STAMP)
        reviews.sweep(db, transport, STAMP + timedelta(minutes=3))
        assert len(calls) == 1 and db.get(m.Operation, reviews.PREFIX+str(j.id)).state == "done"


# FRIDAY native amoCRM webhook: retries, expiry and one confirmed channel.
def friday_doc(db):
    data=rule(name='FRIDAY',statuses=[],trigger={'type':'webhook','repeat':'once'},
        content=m.FRIDAY_TEXT,window_start=0,window_end=24,late_policy='same_day').model_dump()
    d=m.Document(id=m.FRIDAY_ID,kind='rule',draft=data,active=data,published_version=1)
    db.add(d);db.commit();return d


@pytest.mark.parametrize('payload',[
    {'leads[status][0][id]':['17']},
    {'leads[add][0][id]':'17'},
    {'leads':{'update':[{'id':17}]}},
    {'leads':{'status':{'0':{'id':'17'}}}},
])
def test_friday_native_payload(payload):
    assert m.friday_lead_ids(payload)==[17]


@pytest.mark.parametrize('payload',[{}, {'contacts[add][0][id]':'17'},
    {'leads[add][0][id]':'-1'}, {'leads':{'status':[{'id':True}]}}])
def test_friday_rejects_invalid_payload(payload):
    from fastapi import HTTPException
    with pytest.raises(HTTPException):m.friday_lead_ids(payload)


def test_friday_enqueue_deduplicates_and_expires(db,monkeypatch):
    from fastapi import HTTPException
    monkeypatch.setenv('TEMPLATES_EXECUTOR','live');friday_doc(db)
    a=m.enqueue_friday(db,[17],STAMP);b=m.enqueue_friday(db,[17],STAMP+timedelta(minutes=3))
    assert a['jobs'][0]['job_id']==b['jobs'][0]['job_id']
    assert b['jobs'][0]['duplicate'] and not a['jobs'][0]['duplicate']
    assert len(list(db.scalars(select(m.Job))))==1
    with pytest.raises(HTTPException) as exc:
        m.enqueue_friday(db,[18],datetime(2027,1,1,tzinfo=MSK))
    assert exc.value.status_code==410
    monkeypatch.setenv('TEMPLATES_EXECUTOR','preview')
    with pytest.raises(HTTPException):m.enqueue_friday(db,[18],STAMP)


def test_new27_last_second_moscow(db, transport, monkeypatch):
    monkeypatch.setenv('TEMPLATES_EXECUTOR', 'live')
    friday_doc(db)
    stamp = datetime(2026, 12, 31, 20, 59, 59, tzinfo=timezone.utc)
    monkeypatch.setattr(m, 'now', lambda: stamp)
    result = m.enqueue_friday(db, [17], stamp)
    j = db.get(m.Job, result['jobs'][0]['job_id'])
    m.send(db, j, transport, stamp)
    assert [post['text'] for post in transport.posts] == [
        "Здравствуйте! Магазин мужских костюмов Mansband❄️\nПоздравляем, вы получили скидку 30% на коллекцию костюмов и верхней одежды по промокоду “NEW27”🎁\n\nПромокод действителен до 31.12.2026. Подскажите, когда планируете визит к нам?😉"
    ]


def test_friday_fixed_order_ignores_previous_channel(db):
    d=friday_doc(db)
    routing=m.snapshot(db,d)['routing']
    for source in ['whatsapp','max','instagram',None]:
        assert order_for(source,routing)==['telegram','max','whatsapp']
    assert m.snapshot(db,d)['rule']['content']==m.FRIDAY_TEXT


def test_friday_send_expiry_before_any_network(db,transport):
    d=friday_doc(db);j=job(db,d)
    m.send(db,j,transport,datetime(2027,1,1,tzinfo=MSK))
    assert j.state=='expired' and not transport.posts


@pytest.mark.parametrize('rejections,expected',[(0,['telegram']),(1,['telegram','max']),(2,['telegram','max','whatsapp'])])
def test_friday_fallback_stops_at_first_acceptance(db,transport,monkeypatch,rejections,expected):
    routes=[{'transport':t,'channelId':t,'recipient':{'chatId':'test'}} for t in ['telegram','max','whatsapp']]
    monkeypatch.setattr(m,'make_plan',lambda *args:(routes,'key'))
    original_get=transport.get
    transport.get=lambda path,**kw: httpx.Response(200,json=[{'channelId':r['channelId'],'state':'active','transport':'tgapi' if r['transport']=='telegram' else r['transport']} for r in routes]) if path=='/channels' else original_get(path,**kw)
    def post(path,json):
        transport.posts.append(json)
        if len(transport.posts)<=rejections:
            code='CHANNEL_TGAPI_PHONE_NOT_OCCUPIED' if json['chatType']=='telegram' else 'CHANNEL_MAX_PHONE_NOT_OCCUPIED'
            return httpx.Response(400,json={'error':code})
        return httpx.Response(201,json={'messageId':'friday-test'})
    transport.post=post
    j=job(db,friday_doc(db));m.send(db,j,transport,STAMP);m.send(db,j,transport,STAMP)
    assert [x['chatType'] for x in transport.posts]==expected
    assert all(x['text']==m.FRIDAY_TEXT for x in transport.posts)
    assert j.state=='pending'


def test_friday_unknown_does_not_try_max(db,transport):
    transport.response=httpx.ReadTimeout('unknown');j=job(db,friday_doc(db))
    m.send(db,j,transport,STAMP);m.send(db,j,transport,STAMP)
    assert len(transport.posts)==1 and j.state=='uncertain'


def test_friday_webhook_requires_own_secret(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    monkeypatch.setenv('TEMPLATES_FRIDAY_WEBHOOK_SECRET','only-friday')
    app=FastAPI();app.include_router(m.webhook_router)
    c=TestClient(app)
    assert c.post('/amo/templates/friday/wrong',data={'leads[status][0][id]':'17'}).status_code==403
    assert c.post('/amo/templates/friday/only-friday',json={}).status_code==422
    assert c.post('/amo/templates/friday/only-friday',content='x',headers={'content-type':'text/plain'}).status_code==415


@pytest.mark.parametrize("offset", [0, 2])
def test_migration_pauses_due_and_late_message_without_cancelling(db,transport,offset):
    from app.pipeline_guard import MIGRATION_TAG
    d=doc(db);j=job(db,d)
    transport.document["_embedded"]={"tags":[{"name":MIGRATION_TAG}]}
    m.send(db,j,transport,STAMP+timedelta(days=offset))
    assert j.state=="ready"
    assert not transport.posts


def test_moved_migration_preserves_date_job_outside_scan(db,monkeypatch):
    from app.pipeline_guard import MIGRATION_TAG
    d=doc(db);j=job(db,d)
    c=Fake();c.document["_embedded"]={"tags":[{"name":MIGRATION_TAG}]}
    monkeypatch.setattr(m,"scan_leads",lambda c,r:[])
    m.synchronize(db,c,STAMP)
    assert j.state=="ready"

def test_adding_date_rule_to_new_funnel_preserves_terminal_jobs(db):
    c=CRM();d=doc(db);j=job(db,d)
    cat=m.catalog(c)
    cat["pipelines"].append({"id":11482377,"_embedded":{"statuses":[{"id":89902109}]}})
    j.state,j.reason="expired","scheduled_window_passed"
    d.draft={**d.active,"pipelines":[9601214,11482377],"statuses":[77086494,89902109]}
    d.checked=m.digest([d.version,d.draft]);db.commit()
    m.publish(d.id,m.Publish(version=d.version,actor="admin"),db,c)
    assert d.active["statuses"]==[77086494,89902109]
    assert (j.state,j.reason)==("expired","scheduled_window_passed")

def test_widened_stage_rule_uses_crm_origin_and_per_pipeline_activation(db,monkeypatch):
    monkeypatch.setenv("TEMPLATES_EXECUTOR","live")
    c=CRM();d=doc(db,rule(trigger={"type":"stage","delay_minutes":60,"repeat":"once"}))
    m.catalog(c)["pipelines"].append({"id":11482377,"_embedded":{"statuses":[{"id":89902109}]}})
    d.version+=1;d.draft={**d.active,"pipelines":[9601214,11482377],"statuses":[77086494,89902109]}
    d.checked=m.digest([d.version,d.draft]);db.commit()
    monkeypatch.setattr(m,"now",lambda:STAMP)
    m.publish(d.id,m.Publish(version=d.version,actor="admin"),db,c)
    assert m.ingest(db,form(STAMP-timedelta(minutes=1)),STAMP)==1
    wrapper=form(STAMP)
    wrapper["leads[status][0][id]"]=["18"];wrapper["leads[status][0][status_id]"]=["89902109"]
    wrapper["leads[status][0][pipeline_id]"]=["11482377"]
    assert m.ingest(db,wrapper,STAMP)==0
    assert m.ingest(db,wrapper,STAMP,observed_pipelines=(9601214,11482377))==0
    wrapper["leads[status][0][last_modified]"]=[str(int(STAMP.timestamp())-1)]
    assert m.ingest(db,wrapper,STAMP,observed_pipelines=(11482377,11482377))==0
    wrapper["leads[status][0][last_modified]"]=[str(int(STAMP.timestamp()))]
    assert m.ingest(db,wrapper,STAMP,observed_pipelines=(11482377,11482377))==1

def test_shipping_template_requires_single_manually_recorded_track():
    r=rule(content="Номер трека: {{lead.field.3133923}}")
    for values in ([], [{"value":"  "}], [{"value":"1"},{"value":"2"}]):
        with pytest.raises(ValueError,match="трек-номер СДЭК"):
            m.render({"custom_fields_values":[{"field_id":3133923,"values":values}]},r)
    assert m.render({"custom_fields_values":[{"field_id":3133923,"values":[{"value":" 00123 "}]}]},r)=="Номер трека: 00123"


@pytest.mark.parametrize("fresh_value", ["UPDATED", "", None])
def test_refreshes_tracking_on_final_read_before_first_post(db, transport, fresh_value):
    j = job(db, doc(db, rule(content="Трек {{lead.field.3133923}}")))
    track = {"field_id": 3133923, "values": [{"value": "ORIGINAL"}]}
    transport.document["custom_fields_values"].append(track)
    original = transport.get
    reads = []
    def get(path, **kwargs):
        if path == "/api/v4/leads/17":
            reads.append(path)
            if len(reads) == 3:
                track["values"] = [{"value": fresh_value}]
        return original(path, **kwargs)
    transport.get = get
    m.send(db, j, transport, STAMP)
    if fresh_value:
        assert [p["text"] for p in transport.posts] == ["Трек UPDATED"]
        assert j.rendered == "Трек UPDATED"
    else:
        assert not transport.posts and j.state == "blocked"
        assert db.scalar(select(m.Attempt)) is None


def test_changed_body_after_attempt_cannot_fall_through_to_next_channel(db, transport):
    d = doc(db, rule(content="{{lead.field.3133923}}"))
    j = job(db, d)
    j.snapshot, j.plan, j.recipient_key, j.rendered = m.snapshot(db, d), [], "key", "OLD"
    db.add(m.Attempt(job_id=j.id, position=0, transport="telegram", state="error", crm_id="original"))
    db.commit()
    transport.document["custom_fields_values"].append({"field_id": 3133923, "values": [{"value": "NEW"}]})
    m.send(db, j, transport, STAMP)
    assert j.state == "blocked" and not transport.posts and j.rendered == "OLD"


@pytest.mark.parametrize("case", ["first", "closed", "multiple_phones", "multiple_chats", "other_sale",
                                 "lost", "foreign_echo", "provider_error", "bad_bot"])
def test_review_runs_once_in_sale_and_requires_bound_provider_proof(db, transport, monkeypatch, case):
    from app.review_conversations import ROUTING
    d = doc(db)
    d.id = "legacy-review"
    db.commit()
    j = job(db, d)
    routing = {"field": 900, "channels": {"telegram": {"source": 11, "channel": "tg", "bot": 29}}}
    db.add(m.Operation(id=ROUTING, digest="example", state="active", result=routing))
    db.commit()
    transport.document["_embedded"] = {"contacts": [{"id": 80, "is_main": True}]}
    get_original = transport.get
    talk = {"contact_id": 80, "entity_id": 17, "entity_type": "lead", "source_id": 11,
            "status": "closed", "chat_id": "a"}
    def get(path, **kwargs):
        if path.endswith("/contacts/80"):
            phones = [{"value": "79990000001"}]
            if case == "multiple_phones":
                phones.append({"value": "79990000002"})
            return {"id": 80, "custom_fields_values": [{"field_code": "PHONE", "values": phones}]}
        if path.endswith("/talks"):
            talks = {"multiple_chats": [talk, {**talk, "chat_id": "b"}], "closed": [talk],
                     "other_sale": [{**talk, "status": "in_work", "entity_id": 18}]}.get(case, [])
            return {"_embedded": {"talks": talks}}
        if path.endswith("/events"):
            owner = 18 if case == "foreign_echo" else 17
            return {"_embedded": {"events": [{"type": "outgoing_chat_message", "entity_type": "lead",
                "entity_id": owner, "value_after": [{"message": {"origin": "com.wazzup24-1", "talk_id": 22}}]}]}}
        return get_original(path, **kwargs)
    def patch(path, *, json):
        assert path == "/api/v4/leads/17"
        field, = json["custom_fields_values"]
        assert field == {"field_id": 900, "values": [{"value": "Здравствуйте 17"}]}
        transport.document["custom_fields_values"].append(field)
        return httpx.Response(200, request=httpx.Request("PATCH", "https://example.test"))
    launches = []
    def post(path, *, json):
        assert (path, json) == ("/api/v4/bots/29/run", {"entity_type": "leads", "entity_id": 17})
        launches.append(path)
        if case == "lost":
            raise httpx.ReadTimeout("lost reply")
        return httpx.Response(404 if case == "bad_bot" else 202)
    monkeypatch.setattr(transport, "get", get)
    monkeypatch.setattr(transport, "amo", SimpleNamespace(post=post, patch=patch), raising=False)
    m.send(db, j, transport, STAMP)
    m.send(db, j, transport, STAMP)
    assert not transport.posts
    if case in {"multiple_chats", "multiple_phones", "other_sale"}:
        assert not launches and j.state == "failed"
        return
    assert len(launches) == 1
    if case == "bad_bot":
        assert j.state == "failed"
        return
    assert j.state == ("uncertain" if case == "lost" else "pending")
    m.record_outbound(db, {"messages": [echo(status="error" if case == "provider_error" else "delivered")]})
    m.reconcile(db, transport)
    assert j.state == {"provider_error": "ready", "foreign_echo": "pending"}.get(case, "delivered")
    m.send(db, j, transport, STAMP)
    assert len(launches) == 1


def test_cdek_verified_shipment_uses_one_occurrence_and_current_track(db, monkeypatch):
    from uuid import uuid4
    monkeypatch.setenv("TEMPLATES_EXECUTOR", "live")
    db.connection().connection.driver_connection.create_function("pg_advisory_xact_lock", 1, lambda key: 1)
    r = rule(statuses=[76655110], trigger={"type":"stage"}, content="{{lead.field.3133923}}")
    data = r.model_dump()
    db.add(m.Document(id="legacy-shipped", kind="rule", draft=data, active=data))
    old = m.Job(rule_id="legacy-shipped",lead_id=17,occurrence="once",due_at=STAMP,state="blocked")
    db.add(old)
    db.commit()
    lead_data = {**lead(), "status_id":76655110, "custom_fields_values":[{"field_id":3134117,"values":[{"value":123456789}]}]}
    c = SimpleNamespace(get=lambda *_:lead_data)
    body = m.ShipmentNotice(lead_id=17,uuid=uuid4(),number="123456789",source_at=int(STAMP.timestamp()))
    assert not m.register_cdek_shipment(body,db,c)["reused"]
    assert m.register_cdek_shipment(body,db,c)["reused"]
    assert old.state == "cancelled"
    notice = db.scalar(select(m.Job).where(m.Job.occurrence=="cdek:"+str(body.uuid)))
    monkeypatch.setattr(m.httpx,"get",lambda *a,**kw:httpx.Response(200,json={"number":body.number},request=httpx.Request("GET","https://local.invalid")))
    assert m.render(m.cdek_shipping_lead(notice,lead_data),r)==body.number
    assert len(lead_data["custom_fields_values"])==1
    lead_data["custom_fields_values"].append({"field_id":3133923,"values":[{"value":"987654321"}]})
    with pytest.raises(ValueError,match="не совпадают"):
        m.cdek_shipping_lead(notice,lead_data)
    lead_data["custom_fields_values"].pop()
    monkeypatch.setattr(m.httpx,"get",lambda *a,**kw:httpx.Response(200,json={"number":None},request=httpx.Request("GET","https://local.invalid")))
    with pytest.raises(ValueError,match="не подтверждена"):
        m.cdek_shipping_lead(notice,lead_data)


def hold_doc(db, activated):
    data = m.kassa_free_hold_rule().model_dump()
    document = m.Document(id=m.KASSA_FREE_HOLD, kind="rule", active=data, draft=data, published_at=activated)
    db.add(document)
    db.commit()
    return document


def test_kassa_hold_evening_event_and_publication_boundary(db, monkeypatch):
    monkeypatch.setenv("TEMPLATES_EXECUTOR", "live")
    evening = datetime(2026, 12, 10, 21, 3, 4, tzinfo=MSK).astimezone(timezone.utc)
    hold_doc(db, evening - timedelta(seconds=2))
    pair = (m.SALES_PIPELINE, m.SALES_PIPELINE)
    for before, observed, when in [
        (m.STORE_STAGE, None, evening),
        (m.STORE_STAGE, (11482377, m.SALES_PIPELINE), evening),
        (123, pair, evening),
        (m.STORE_STAGE, pair, evening - timedelta(minutes=1)),
    ]:
        assert m.ingest(db, form(when, before), evening, observed_pipelines=observed) == 0
    event = form(evening, m.STORE_STAGE)
    assert m.ingest(db, event, evening, observed_pipelines=pair) == 1
    assert m.ingest(db, event, evening, observed_pipelines=pair) == 0
    assert m.aware(db.scalar(select(m.Job)).due_at) == datetime(2026, 12, 11, 10, tzinfo=MSK)


def current_free_hold():
    data = lead()
    data["custom_fields_values"][1]["values"] = [{"value": int(STAMP.timestamp())}]
    data["custom_fields_values"].extend([
        {"field_id": m.KASSA_LINK_FIELD, "values": [{"value": "https://mansband-kassa.ru/#board/all/all/42"}]},
        {"field_id": 3158921, "values": [{"enum_id": 4765787, "value": "На Пятницкой"}]},
    ])
    return data


@pytest.mark.parametrize("case", ["valid", "paid", "deadline_passed", "invalid_link", "unknown_store", "prior_confirmation", "paid_before_post",
                                  "missing", "mirror", "conflict", "stale", "duplicate", "wrong_stage", "pending", "wrong_link", "other_lead"])
def test_kassa_hold_send_checks_current_data(db, transport, case, monkeypatch):
    binding = {"number":43 if case == "wrong_link" else 42, "lead_id":"18" if case=="other_lead" else "17",
               "store":"На Бауманской" if case == "conflict" else "На Пятницкой",
               "stage":"Ждет товар" if case == "wrong_stage" else "Товар отложен",
               "reserved_until":"2026-10-31" if case == "stale" else "2026-10-30",
               "mirror":case == "mirror", "edit_pending":case == "pending"}
    monkeypatch.setattr("app.crm_automation_worker.Client.kassa_state", lambda self, lid: {
        "version":1, "lead_id":lid, "bindings":[binding] * (0 if case == "missing" else 2 if case == "duplicate" else 1)})
    data = current_free_hold()
    transport.document = data
    j = job(db, hold_doc(db, STAMP - timedelta(hours=1)))
    fields = data["custom_fields_values"]
    if case == "paid":
        fields[0]["values"][0]["enum_id"] = 5452541
    elif case == "deadline_passed":
        fields[1]["values"] = lead()["custom_fields_values"][1]["values"]
    elif case == "invalid_link":
        fields[2]["values"][0]["value"] = "https://example.org/42"
    elif case == "unknown_store":
        fields[3]["values"] = []
    elif case == "prior_confirmation":
        db.add(m.Job(rule_id=m.STORE_ARRIVAL, lead_id=j.lead_id, due_at=STAMP, occurrence="once", state="uncertain"))
        db.commit()
    elif case == "paid_before_post":
        original = transport.get
        reads = []
        def get(path, **kwargs):
            if path.startswith("/api/v4/leads/"):
                reads.append(path)
                if len(reads) == 3:
                    fields[0]["values"][0]["enum_id"] = 5452541
            return original(path, **kwargs)
        transport.get = get
    m.send(db, j, transport, STAMP)
    if case == "valid":
        assert len(transport.posts) == 1 and "30.10.2026" in j.rendered and "Пятницкая" in j.rendered
    else:
        assert not transport.posts and j.state in ("cancelled", "blocked")

@pytest.mark.parametrize("recipient,status,expected", [
    ({"phone":"70000000000"}, 142, "max"),
    ({"chatId":"verified"}, 142, "telegram"),
    ({"username":"verified"}, 142, "telegram"),
    ({"phone":"70000000000"}, 89984117, "telegram"),
])
def test_review_skips_phone_only_before_salesbot(db, transport, monkeypatch, recipient, status, expected):
    from app.review_conversations import ROUTING, native_route
    routes = [{"transport":"telegram","channelId":"tg","recipient":recipient},
              {"transport":"max","channelId":"mx","recipient":{"phone":"70000000000"}}]
    cfg = {"field":900, "channels":{"telegram":{"channel":"tg","source":11,"bot":29},
                                    "max":{"channel":"mx","source":12,"bot":30}}}
    transport.document.update(status_id=status, _embedded={"contacts":[{"id":80,"is_main":True}]})
    original = transport.get
    def get(path, **params):
        if path == "/channels":
            return httpx.Response(200, json=[{"channelId":"tg","state":"active","transport":"tgapi"},
                                            {"channelId":"mx","state":"active","transport":"max"}])
        if path.endswith("/contacts/80"):
            return {"id":80}
        if path.endswith("/talks"):
            return {"_embedded":{"talks":[]}}
        return original(path, **params)
    monkeypatch.setattr(transport,"get",get)
    if status != 142:
        assert native_route(transport, transport.document, routes[0], cfg) == (29, "")
        return
    document = doc(db, rule(statuses=[142],trigger={"type":"stage"}))
    document.id = "legacy-review"
    db.add(m.Operation(id=ROUTING, digest="test", state="active", result=cfg))
    db.commit()
    j = job(db, document)
    launches = []
    def patch(path, *, json):
        transport.document["custom_fields_values"].extend(json["custom_fields_values"])
        return httpx.Response(200,request=httpx.Request("PATCH","https://example.test"))
    def post(path, *, json):
        launches.append(path)
        return httpx.Response(202)
    monkeypatch.setattr(m,"make_plan",lambda *args:(routes,"key"))
    monkeypatch.setattr(transport,"amo",SimpleNamespace(patch=patch,post=post),raising=False)
    for _ in range(2):
        m.send(db,j,transport,STAMP)
        m.reconcile(db,transport)
    assert j.state == "pending" and not transport.posts
    assert launches == ["/api/v4/bots/30/run" if expected == "max" else "/api/v4/bots/29/run"]
    attempts = list(db.scalars(select(m.Attempt).where(m.Attempt.job_id==j.id).order_by(m.Attempt.position)))
    assert attempts[-1].transport == expected
    if expected == "max":
        assert (attempts[0].state,attempts[0].reason) == ("skipped","review_telegram_phone_only")


@pytest.mark.parametrize("lag,owners,status,confirmed", [
    (5,[17],"delivered",True), (7,[17],"read",True), (10,[17],"sent",True),
    (11,[17],"delivered",False), (7,[18],"delivered",False),
    (7,[17,18],"delivered",False), (7,[17],"error",False),
])
def test_review_whatsapp_callback_lag(db, transport, monkeypatch, lag, owners, status, confirmed):
    document = doc(db)
    document.id = "legacy-review"
    db.commit()
    j = job(db, document)
    j.state, j.rendered = "pending", "Запрос отзыва"
    j.plan = [{"channelId":"wa","transport":"whatsapp","recipient":{"chatId":"chat"}}]
    a = m.Attempt(job_id=j.id,position=0,transport="whatsapp",state="pending",crm_id="review-wa")
    db.add(a)
    db.commit()
    m.attempt_trace(db,a,started_at=STAMP.isoformat(),bot_id=29,lead_id=17,contact_id=80,http_status=202)
    monkeypatch.setattr(m,"now",lambda:STAMP+timedelta(minutes=2))
    m.record_outbound(db,{"messages":[echo(channelId="wa",chatType="whatsapp",chatId="chat",
         dateTime=(STAMP+timedelta(seconds=lag)).isoformat(),status=status,text=j.rendered)]})
    def get(path, **params):
        assert path == "/api/v4/events" and params["filter[entity_id]"] == 80
        rows = [{"type":"outgoing_chat_message","entity_type":"lead","entity_id":lid,
                 "value_after":[{"message":{"origin":"com.wazzup24.wz"}}]} for lid in owners
                if params["filter[created_at][from]"] <= STAMP.timestamp() <= params["filter[created_at][to]"]]
        return {"_embedded":{"events":rows}}
    monkeypatch.setattr(transport,"get",get)
    m.reconcile(db,transport)
    assert j.state == (("sent" if status == "sent" else "delivered") if confirmed else "pending")
    assert bool(a.message_id) == confirmed and not transport.posts


def test_calendar_transient_get_retries_same_page_only(monkeypatch):
    waits, pages = [], []
    monkeypatch.setattr(m, "_scan_delay", waits.append)
    def get(path, **params):
        pages.append(params["page"])
        if pages == [1, 2]:
            raise httpx.RemoteProtocolError("interrupted")
        data = {"_embedded": {"leads": [{"id": params["page"]}]}}
        if params["page"] == 1:
            data["_links"] = {"next": True}
        return data
    assert m.all_pages(SimpleNamespace(get=get), "/api/v4/leads", "leads") == [{"id": 1}, {"id": 2}]
    assert pages == [1, 2, 2] and waits == [0.5]


@pytest.mark.parametrize("status,after,attempts", [
    (429, "2", 2), (429, "35", 1), (503, None, 2), (401, None, 1), (403, None, 1), (404, None, 1)
])
def test_calendar_get_retry_limits(monkeypatch, status, after, attempts):
    calls, waits = [], []
    monkeypatch.setattr(m, "_scan_delay", waits.append)
    def get(path, **params):
        calls.append(path)
        httpx.Response(status, request=httpx.Request("GET", "https://test.invalid"),
                       headers={"Retry-After": after} if after else {}).raise_for_status()
    with pytest.raises(httpx.HTTPStatusError) as error:
        m.all_pages(SimpleNamespace(get=get), "/api/v4/leads", "leads")
    assert len(calls) == attempts and len(waits) == attempts-1
    assert m._scan_error(error.value) == f"HTTP {status}"
    if after == "2":
        assert waits == [2.0]


def test_calendar_retry_budget_and_unrelated_reads(monkeypatch):
    waits, calls = [], []
    monkeypatch.setattr(m, "_scan_delay", waits.append)
    def get(path, **params):
        calls.append(path)
        raise httpx.ConnectError("unavailable")
    c = SimpleNamespace(get=get)
    for path in ("/api/v4/chats/templates", "/api/v4/events", "/api/v4/leads", "/api/v4/leads"):
        with pytest.raises(httpx.ConnectError):
            m._scan_page(c, path)
    assert len(waits) == 2 and len(calls) == 6 and calls.count("/api/v4/chats/templates") == 1
