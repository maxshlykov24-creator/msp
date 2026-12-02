from datetime import datetime, timedelta, timezone

from app import friday_analytics as friday
from app import mailing_analytics as mailing


def test_form_counts_delivery_duplicates_reopen_and_expiry():
    launched = datetime(2026, 11, 12, 17, 32, tzinfo=friday.camp.MSK)
    expiry = datetime(2026, 12, 16, 0, 0, tzinfo=friday.camp.MSK)
    def card(i, created, stage=142):
        return dict(id=i, contact=10, created=int(created.timestamp()), pipeline=1, stage=stage, test=False)
    cards = [card(1, launched-timedelta(seconds=1)), card(2, launched, 100), card(3, launched),
             card(4,expiry-timedelta(seconds=1)),card(5,expiry),card(6,expiry)]
    def job(i):
        return dict(id=i,lead_id=i,state='sent',reason='',reply=None,category=None)
    def proof(i, mid, level):
        return dict(id=i,mid=mid,at=launched,level=level)
    jobs=[job(i) for i in (2,3,8)]
    proofs=[proof(2,'one',1),proof(2,'one',1),proof(3,'two',3),proof(8,'old',1)]
    feed={'promo_documents':[],'promo_issues':[]}
    def build():
        return {r['id']:r for r in friday.assemble(cards,{1:'Продажи'},jobs,proofs,{6},feed,launched,{8})}
    rows=build()
    assert rows[1]['state']=='before_launch' and rows[4]['state']=='missing' and rows[5]['state']=='after_end'
    assert rows[8]['flags']==['history'] and rows[8]['state']=='deleted'
    assert rows[6]['flags']==['tests']
    assert rows[2]['copies']==1 and rows[2]['outcome']=='open' and rows[2]['state']=='sent_only'
    assert 'duplicate' in rows[2]['flags'] and 'duplicate' in rows[3]['flags']
    proofs.append(proof(2,'one',2))
    cards[2]['stage']=100
    updated=build()
    assert updated[2]['state']=='received' and updated[2]['copies']==1
    assert 'won' not in updated[3]['flags']


def test_purchase_link_dates_and_refunds():
    at=datetime(2026,11,25,tzinfo=timezone.utc)
    def document(i,created,refund):
        return dict(amo_lead_id=i,document_id=str(i),posted=True,paid=True,
                    amount_kopecks=1000,refund_kopecks=refund,at=at.isoformat(),order_created_at=created.isoformat())
    docs=[document(2,at,1000),document(3,at-timedelta(days=1),0),document(4,at,400)]
    result=mailing.purchase_documents(docs)
    assert result==[{'lead':3,'after':(at-timedelta(days=1)).isoformat()},{'lead':4,'after':at.isoformat()}]
    rows=friday.assemble([dict(id=i,created=int(at.timestamp()),stage=142,pipeline=1,contact=i,test=False) for i in (2,3,4)],
        {1:'Продажи'},[dict(id=i,lead_id=i,state='sent',reason='',reply=None) for i in (2,3,4)],
        [dict(id=i,mid=str(i),at=at,level=2) for i in (2,3,4)],set(),{'promo_documents':result},at)
    assert not any(r['buyer'] for r in rows)  # Payment alone is not CRM success.


def test_failed_refresh_preserves_snapshot_and_recovers(monkeypatch):
    import os
    from unittest.mock import Mock
    from uuid import uuid4

    import pytest
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker
    from app.reservation_reminders import ReminderEvent

    # The collector commits its own transactions, so give it a private local PG schema.
    schema = 'friday_' + uuid4().hex
    root = create_engine(os.environ['DATABASE_URL'])
    engine = create_engine(os.environ['DATABASE_URL'], connect_args={'options': f'-csearch_path={schema}'})
    factory = sessionmaker(bind=engine)
    with root.begin() as connection:
        connection.execute(text(f'create schema {schema}'))
    try:
        friday.camp.Base.metadata.create_all(engine, tables=[
            friday.camp.Control.__table__, friday.camp.Recipient.__table__, friday.camp.Part.__table__,
            ReminderEvent.__table__, *friday.templates.TABLES])
        at = datetime(2026, 11, 30, 15, tzinfo=timezone.utc)
        crm = [dict(id=44, created=int(at.timestamp()), contact=1, pipeline=8, stage=142, test=False)]
        feed = {'at': at.isoformat(), 'promo_documents': [], 'promo_issues': [], 'report_sales': []}
        monkeypatch.setattr(friday.camp, 'now', lambda: at)
        monkeypatch.setattr(friday.camp, 'get_session_factory', lambda: factory)
        monkeypatch.setattr(friday, 'Clients', Mock())
        monkeypatch.setattr(friday, 'ReminderSettings', Mock())
        monkeypatch.setattr(friday, 'collect_crm', lambda *args: (crm, {8: 'Продажи'}, '2026-11-30'))
        monkeypatch.setattr(mailing, 'test_lead_ids', lambda: set())
        with factory.begin() as db:
            db.add(friday.camp.Control(id='purchase-sync-verified', data=feed))
            db.add(friday.templates.History(doc_id=friday.templates.FRIDAY_ID, version=1, actor='test',
                   action='publish_webhook', payload={}, at=at - timedelta(days=1)))
        friday.collect()
        with factory.begin() as db:
            original = mailing.control(db, friday.STORE)
            assert friday.report(db, {}, 'all', 1, 0, 0)['stats']['won'] == 1
        def unavailable(*args):
            raise RuntimeError('CRM unavailable')
        monkeypatch.setattr(mailing, 'test_lead_ids', unavailable)
        crm[0]['stage'] = 143
        with pytest.raises(RuntimeError, match='CRM unavailable'):
            friday.collect()
        with factory.begin() as db:
            assert mailing.control(db, friday.STORE) == original
            stale = friday.report(db, {}, 'all', 1, 0, 0)
            assert stale['stale'] and stale['stats']['won'] == 1
            db.get(friday.camp.Control, 'purchase-sync-verified').data = feed
        monkeypatch.setattr(mailing, 'test_lead_ids', lambda: set())
        friday.collect()
        with factory() as db:
            recovered = friday.report(db, {}, 'all', 1, 0, 0)
            assert not recovered['stale']
            assert recovered['stats']['won'] == 0 and recovered['stats']['lost'] == 1
    finally:
        engine.dispose()
        with root.begin() as connection:
            connection.execute(text(f'drop schema {schema} cascade'))
        root.dispose()


def test_people_count_only_crm_wins_after_send_and_deduplicate_replies():
    from app.mailing_outcomes import people
    at=datetime(2026,11,15,tzinfo=timezone.utc)
    def stamp(days): return (at+timedelta(days=days)).isoformat()
    def row(i,cid,day=0):
        return dict(id=i,lead_id=i,contact_id=cid,sent_at=stamp(day),flags=['all','sent'],reply=None)
    rows=[row(1,11),row(2,11,2),row(3,12),row(4,13),row(5,14),row(6,15),row(7,16),row(8,17)]
    rows[1]['reply']=stamp(3)
    contacts={cid:(str(cid),{str(cid)}) for cid in range(11,18)}
    contacts[17]=('shared',{'16'})
    deals=[dict(source='crm',lead=l,contact=c,at=stamp(4)) for l,c in [(100,11),(101,12),(102,13),(103,14)]]
    deals.append(dict(source='crm',lead=104,contact=15,at=stamp(-1)))
    people(rows,contacts,deals,{103,107})
    assert [r['id'] for r in rows if r['buyer']]==[1,3,4]
    assert rows[0]['person_reply']==rows[1]['reply'] and rows[1]['person_sales']==rows[0]['sales']
    assert rows[0]['sales'][0]['lead']==100 and [r['id'] for r in rows if 'reply' in r['flags']]==[2]
    assert all(s['source']=='crm' for r in rows for s in r['sales'])


def test_incoming_after_sending_even_if_manager_follows_up_or_transport_is_unknown():
    from app.mailing_outcomes import chat_events
    now=datetime(2026,11,20,tzinfo=timezone.utc)
    start=int(now.timestamp())-600
    anchors=[dict(campaign='friday',id=1,lead=201,at=start,transport='telegram'),
             dict(campaign='collection',id=2,lead=202,at=start,transport='telegram')]
    def event(lead,offset,out,talk):
        return dict(id=f'{lead}/{offset}/{talk}',entity_type='lead',entity_id=lead,created_at=start+offset,
                    type='outgoing_chat_message' if out else 'incoming_chat_message',
                    value_after=[{'message':{'talk_id':talk,'origin':'com.wazzup24-1'}}])
    events=[event(201,0,True,9),event(201,10,False,91),event(201,18,False,9),event(202,0,True,10),
            event(202,7,True,10),event(202,9,False,10)]
    anchors.append(dict(campaign='friday', id=3, lead=202, at=start+12))
    events.extend([event(202,15,False,11), event(202,-8,False,11), event(203,9,False,11)])
    events[-3]['value_after'] = []
    inbound = [e for e in events if e['type']=='incoming_chat_message']
    replies,state=chat_events(None,lambda *args:iter(inbound),anchors,{},now)
    assert replies=={('friday',1):start+10, ('collection',2):start+9, ('friday',3):start+15}
    assert len(state['events'])==5
