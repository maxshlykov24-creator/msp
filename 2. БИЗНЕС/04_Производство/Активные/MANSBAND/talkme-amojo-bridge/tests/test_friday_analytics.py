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
    assert {r['id'] for r in rows if r['buyer']}=={4}
