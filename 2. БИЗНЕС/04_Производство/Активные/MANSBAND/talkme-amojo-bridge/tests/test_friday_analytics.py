from datetime import datetime, timedelta, timezone

from app import friday_analytics as friday
from app import mailing_analytics as mailing


def test_form_counts_delivery_duplicates_reopen_and_expiry():
    launched = datetime(2026, 11, 12, 17, 32, tzinfo=friday.camp.MSK)
    expiry = datetime(2027, 1, 1, 0, 0, tzinfo=friday.camp.MSK)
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
    assert rows[8]['flags']==['history','sent'] and rows[8]['state']=='deleted'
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
            friday.camp.ResponseEvent.__table__,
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


def test_replies_and_sales_follow_the_recipient_to_other_deals():
    from app.mailing_outcomes import People, crm_replies
    at = datetime(2026, 11, 20, tzinfo=timezone.utc)
    def stamp(minutes): return (at + timedelta(minutes=minutes)).isoformat()
    def row(i, cid, minute, phone=None):
        return dict(id=i, lead_id=i, contact_id=cid, person=phone, sent_at=stamp(minute),
                    sends=[{"at": stamp(minute)}], flags=["all", "sent"])
    rows = [row(1, 21, 0), row(2, 21, 5), row(3, 0, 0, "deleted"), row(4, 25, 0, "shared"),
            row(5, 26, 0, "shared"), row(6, 27, 0, "sale")]
    collection = [row(11, 21, 30)]
    contacts = {21: ("", {"same"}), 22: ("", {"same"}), 23: ("", {"deleted"}),
                25: ("", {"shared"}), 26: ("", {"shared"}), 27: ("", {"sale"}), 28: ("", {"contradiction"})}
    people = People((("friday", rows), ("collection", collection)), contacts)
    leads = {i: {"id": i, "_embedded": {"contacts": [{"id": c, "is_main": True}]}}
             for i, c in [(10, 21), (12, 22), (13, 23), (15, 25), (16, 28)]}
    def event(lead, minute, talk=None):
        return ["lead", lead, int((at + timedelta(minutes=minute)).timestamp()), talk, None, "msg"]
    history = {"talks": {"100": 26}, "events": {
        "pre": event(10, -1), "first": event(10, 8), "more": event(12, 10), "later": event(12, 31),
        "deleted-source": event(13, 6), "real-talk-owner": event(15, 10, 100),
        "wrong-contact": event(6, 11, None)}}
    leads[6] = leads[16] | {"id": 6}
    crm_replies(people, history, leads, set())
    people.add_sale(dict(source="crm", lead=14, contact=22, at=stamp(15)), "sales")
    people.add_sale(dict(source="crm", lead=17, contact=28, at=stamp(18)), "sales")
    people.add_sale(dict(source="crm", lead=18, contact=21, at=stamp(-1)), "sales")
    people.add_sale(dict(source="demand", lead=0, person="deleted", at=stamp(20), net=500), "paid_sales")
    people.finish({14: [dict(lead=14, number=10, reason="order_payment")]})
    assert [r["id"] for r in rows if r["buyer"]] == [1]
    assert [r["id"] for r in rows if r["paid_buyer"]] == [3]
    assert [r["id"] for r in rows if r["reply_counted"]] == [2,3,5]
    assert rows[0]["person_reply"] == stamp(8) and rows[1]["person_sales"][0]["lead"] == 14
    assert rows[0]["sales"][0]["match"] == "phone" and "payment_issue" in rows[0]["flags"]
    assert rows[2]["reply_proof"]["event"] == "deleted-source"
    assert collection[0]["reply_proof"]["event"] == "later" and collection[0]["reply_counted"]
    assert not collection[0]["buyer"]  # its confirmed send was after the sale


def test_incoming_cache_rebuilds_old_schema_and_rewinds_for_older_sends():
    from app.mailing_outcomes import incoming_events
    at = datetime(2026, 11, 20, tzinfo=timezone.utc)
    end = int(at.timestamp())
    sync = []
    def fetch(client, path, params):
        since = params["filter[created_at][from]"]
        sync.append(since)
        return [dict(id="in", entity_type="lead", entity_id=10, created_at=end-300,
                     type="incoming_chat_message", value_after=[{"message": {"id": "m", "talk_id": 8}}])]
    previous = {"events": {"old": [10, end-300]}}
    history = incoming_events(None, fetch, end-900, previous, at)
    assert history["events"] == {"in": ["lead", 10, end-300, 8, None, "m"]}
    incoming_events(None, fetch, end-910, history, at+timedelta(seconds=30))
    assert sync == [end-900, end-910]


def test_friday_phone_only_uses_route_confirmed_by_provider():
    from app.mailing_outcomes import capture_friday, phone_hash
    from app.message_templates import recipient_hash
    at = datetime(2026, 11, 20, tzinfo=timezone.utc)
    routes = [{"transport": "telegram", "channelId": "A", "recipient": {"phone": "79991111111"}},
              {"transport": "max", "channelId": "B", "recipient": {"phone": "79992222222"}}]
    rows = [{"lead_id": 5}]
    capture_friday(rows, [{"id": 1, "lead_id": 5, "plan": routes}],
                   [{"id": 1, "mid": "m", "level": 1, "at": at, "transport": "max", "channel": "B",
                     "recipients": [recipient_hash("phone", "79992222222")]}])
    assert rows[0]["person"] == phone_hash("79992222222")


def test_same_message_for_two_form_jobs_keeps_one_answer():
    from app.mailing_outcomes import People
    at, later = "2026-11-20T12:00:00+00:00", "2026-11-20T12:01:00+00:00"
    rows = [dict(id=i, lead_id=i, contact_id=21, sent_at=at, sends=[{"at":at,"mid":"m"}])
            for i in (1, 2)]
    people = People((("friday", rows), ("collection", [])), {21: ("", set())})
    owner, match = people.resolve(2, 21)
    people.reply(owner, match, later, {"source": "crm", "lead": 2})
    people.finish({})
    assert [r["id"] for r in rows if r["reply_counted"]] == [2]


def test_verified_payments_require_after_send_order_and_exclude_full_refunds():
    from app.mailing_outcomes import payment_evidence
    at, earlier = "2026-11-25T10:00:00+00:00", "2026-11-15T10:00:00+00:00"
    def doc(number, source="demand", net=500):
        return dict(lead=number, document=str(number), source=source, net=net, at=at)
    data = [doc(1), doc(1), doc(2), doc(3, "retaildemand", 0), doc(4, "kassa"), doc(5, "retaildemand")]
    result = list(payment_evidence(data, [{"lead":1,"after":earlier}], {}, {4}))
    assert [(r["lead"],r["at"]) for r in result] == [(1,earlier), (5,at)]


def test_purchases_include_successes_in_every_crm_pipeline():
    from app.mailing_outcomes import get_successful_deals

    pipelines = {9601214: 'Продажи', 10730010: 'Рассылки', 9999: 'Новая воронка'}

    def fetch(client, path, filters):
        assert path == 'leads'
        assert [filters[f'filter[statuses][{i}][pipeline_id]'] for i in range(3)] == list(pipelines)
        assert [filters[f'filter[statuses][{i}][status_id]'] for i in range(3)] == [142] * 3

        def lead(i, pipeline):
            return dict(id=i, pipeline_id=pipeline, status_id=142, closed_at=120, price=0,
                        custom_fields_values=[{'field_id': 3831526, 'values': [{'value': 'Рассылка'}]}])

        return [lead(1, 9601214), lead(2, 10730010), lead(3, 9999), lead(4, 10730010)]

    deals = get_successful_deals(None, fetch, 100, 200, {4}, pipelines)
    assert [(d['lead'], d['pipeline_name']) for d in deals] == [
        (1, 'Продажи'), (2, 'Рассылки'), (3, 'Новая воронка')]


def test_mailing_cash_report_uses_completed_register_sales_without_external_documents():
    import json
    import subprocess
    from scripts.campaign_monitor import PURCHASE_CALC, PURCHASE_SQL, PURCHASE_EXPORT

    assert 'MOYSKLAD' not in PURCHASE_EXPORT
    assert 'ms_' not in PURCHASE_SQL and 'ledger' not in PURCHASE_SQL
    def sale(n, **updates):
        return dict(dict(number=n, amo_lead_id=n+100, kind='sale', status='Оплачено', paid=105,
                         total=100, tips=5, completed='2026-12-05T10:00:00+03:00',
                         payments=[dict(methodId='cash', amount=55, id='a'),
                                   dict(methodId='card', amount=50, id='b')]), **updates)
    rows = [sale(1),sale(2),sale(3),sale(4, cancelled=True),sale(5, test=True),sale(6, paid=90),
            sale(7, payments=[]),sale(8, completed=None),sale(9),sale(10),
            sale(11, status='Частично'),sale(12, completed='2026-12-20T10:00:00Z'),
            sale(13, payments=[dict(id='a', amount=105, methodId='cash', paidAt='2026-12-18')]),
            sale(14, payments=[dict(id='a', amount=100, methodId='cash')]),
            dict(kind='refund', linked=102, total=-60),dict(kind='exchange',linked=2,total=-10),
            dict(kind='refund',linked=3,total=100),dict(kind='refund',linked=1,total=-10,test=True)]
    js = PURCHASE_CALC + """const input=JSON.parse(require('fs').readFileSync(0,'utf8'));
    console.log(JSON.stringify(cashReport(input,{kassaNumbers:[9],amoLeadIds:[110]},Date.parse('2026-12-16T10:00:00Z'))))"""
    result = json.loads(subprocess.check_output(['node','-e',js],input=json.dumps(rows).encode()))
    assert [(s['number'],s['net']) for s in result['reportSales']] == [(1,10000),(2,3000)]
    assert [s['refund_kopecks'] for s in result['records']] == [0,7000,10000]
    assert all(s['source']=='kassa' for s in result['reportSales'])
    assert [i['number'] for i in result['promoIssues']] == [6,7,13,14]
