from datetime import date,timedelta
from decimal import Decimal
from uuid import uuid4
import pytest
from sqlalchemy.orm import Session
from app.cutting import calculate
from app.db import Entity,Document
from app.service import DomainError
from app.workshop import worksheet
from test_app import setup,balance

def test_fbo_act_uses_accepted_quantity_once():
    from app.workshop_feeds import ShipmentRows,ozon_fbo
    class Reader:
        def act(self,path,query,revision):
            if path.endswith('/product/get'):assert query=={'supply_id':4}
            return self.read(path,query)
        def read(self,path,query):
            return {
                '/v3/supply-order/list':{'order_ids':[42]},
                '/v3/supply-order/get':{'orders':[{'order_id':42,'created_date':'2026-10-01','state_updated_date':'2026-11-23'}]},
                '/v1/supply-order/act/summary/get':{'supplies_acts':[{'supply_id':4,'is_agreement_completed':True,'supply_acts':[
                    {'act_id':7,'type':'ACCEPTANCE','act_state':'ACCEPTED','summary':{'fact_quantity':8,'unidentified_quantity':2},'created_date':'2026-10-31T22:00:00Z','act_number':'ACT7'}]}]},
                '/v1/supply-order/act/product/get':{'supply_id':4,'supply_acts':[{'act_id':7,'type':'ACCEPTANCE','unidentified_quantity':2,
                    'items':[{'sku_info':{'sku':123},'fact_quantity':8,'declared_quantity':10}]}]}
            }[path]
    rows=ShipmentRows('2026-11')
    ozon_fbo(rows,Reader(),({}, {'123':{'garment'}}, {}))
    assert rows.result()=={'rows':[{'effective_date':'2026-11-01','reference':'ACT7','item_id':'garment','quantity':8,'document_id':'7'}],
                           'unidentified':2,'issues':{}}

def test_wb_closed_fbs_without_scan_requires_act(setup):
    from app.workshop_feeds import ShipmentRows,wb_fbs
    from app.db import transaction
    engine,_,_=setup
    with transaction(engine) as s:
        s.add(Entity(id='order-test',kind='market_order',version=1,data=dict(
            account='seller',source='wb-fbs',external_id='1',raw_status='sold',
            lines=[{'item_id':'s','quantity':1}])))
    class Reader:
        scan=None
        def read(self,path,**params):
            if path=='/api/v3/supplies/S':return {'id':'S','scanDt':self.scan}
            if path.endswith('/S/order-ids'):return {'orderIds':[1,2]}
            assert path=='/api/v3/supplies'
            return {'supplies':[{'id':'S','closedAt':'2026-11-14T12:00:00Z','scanDt':None}],'next':0}
    rows=ShipmentRows('2026-11')
    reader=Reader()
    wb_fbs(engine,rows,reader,'seller')
    assert rows.result()['rows']==[] and len(rows.problems)==3
    assert rows.problems['Задания без даты приёмки, вне расчёта · выкуплены']==1
    reader.scan='2026-11-30T22:00:00Z'
    nov=ShipmentRows('2026-11')
    wb_fbs(engine,nov,reader,'seller')
    assert not nov.counts and not nov.problems
    dec=ShipmentRows('2026-12')
    wb_fbs(engine,dec,reader,'seller')
    assert dec.result()['rows']==[dict(effective_date='2026-12-01',reference='S',item_id='s',quantity=1)]
    assert sum(dec.problems.values())==1
    reader.read=lambda path,**kw: {'supplies':[{'id':'S','scanDt':reader.scan}],'next':0} if path=='/api/v3/supplies' else {'orderIds':[1,1]}
    from app.workshop_feeds import SourceError
    with pytest.raises(SourceError,match='Повтор'):
        wb_fbs(engine,ShipmentRows('2026-12'),reader,'seller')

def test_fbs_item_uses_only_unique_current_links():
    from app.workshop_feeds import fbs_item
    lookup=({'bar':{'old'}},{'123':{'new'},'9':{'new','old'}},{'123':{'wb'}})
    line={'sku':'123','item_id':None,'mapping':'missing'}
    assert fbs_item(line,lookup,'ozon')=='new'
    assert fbs_item(line,lookup,'wb')=='wb'
    assert fbs_item(dict(line,barcode='bar'),lookup,'wb') is None
    assert fbs_item(dict(line,sku='9'),lookup,'ozon') is None
    assert fbs_item(dict(line,item_id='saved'),lookup,'ozon')=='saved'
    assert fbs_item(dict(line,mapping='ambiguous'),lookup,'ozon') is None
    assert line['item_id'] is None

def test_rate_limited_workshop_source_waits_without_blocking_another(setup,monkeypatch):
    from app import workshop_feeds as feeds
    from app.db import transaction
    engine,_,cmd=setup
    cmd('workshop.refresh',{'month':'2026-09'})
    seen=[]
    def read(engine,month,source,env,request_id):
        seen.append(source)
        raise feeds.RateLimited('/act',180)
    monkeypatch.setattr(feeds,'read_source',read)
    feeds.run_next(engine,{})
    feeds.run_next(engine,{})
    assert len(set(seen))==2
    with transaction(engine) as s:
        row=s.get(Entity,'workshop-feed:2026-09:'+seen[0])
        assert row.data['state']=='queued' and row.data['retry_at'] and row.data['retries']==1

def test_worker_recovers_only_after_lock_is_released(setup,tmp_path,monkeypatch):
    import fcntl
    from app import workshop_feeds as feeds
    from app.db import transaction,now
    engine,_,cmd=setup
    month='2026-09'
    cmd('workshop.refresh',{'month':month})
    with transaction(engine) as s:
        for row in s.query(Entity).filter_by(kind='workshop_feed'):
            state='running' if row.data['source']=='ozon-fbo' else 'ready'
            row.data={**row.data,'state':state,'started_at':now().isoformat()}
    reads=[]
    def read(engine,month,source,env,request_id):
        reads.append(source)
        raise feeds.SourceError('Требуется доступ к актам')
    monkeypatch.setattr(feeds,'read_source',read)
    lock_path=tmp_path/'reader.lock'
    with lock_path.open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        feeds.run_next(engine,{},lock_path)
        assert not reads
    feeds.run_next(engine,{},lock_path)
    assert reads==['ozon-fbo']
    with Session(engine) as s:
        source=next(x for x in worksheet(s,month)['sources'] if x['source']=='ozon-fbo')
        assert source['state']=='error' and source['error']=='Требуется доступ к актам'

def test_workshop_partial_act_checkpoint_cannot_close_month(setup,monkeypatch):
    from app import workshop_feeds as feeds
    from app.db import transaction
    engine,_,cmd=setup
    month='2026-09'
    cmd('workshop.refresh',{'month':month})
    with transaction(engine) as s:
        for row in s.query(Entity).filter_by(kind='workshop_feed'):
            if row.data['source']!='ozon-fbo':
                row.data={**row.data,'state':'ready'}
    def limited(*args):
        err=feeds.RateLimited('/acts',180)
        err.progress=dict(rows=[dict(effective_date='2026-09-01',reference='A',item_id='s',quantity=3)],issues={},unidentified=1)
        raise err
    monkeypatch.setattr(feeds,'read_source',limited)
    feeds.run_next(engine,{})
    with Session(engine) as s:
        report=worksheet(s,month)
        source=next(x for x in report['sources'] if x['source']=='ozon-fbo')
        assert source['state']=='queued' and source['incomplete'] and source['units']==3
        assert len(report['receipts'])==1 and report['monthly_due'] is None

def test_ozon_refresh_resumes_after_last_completed_page(tmp_path,monkeypatch):
    from app.workshop_feeds import Reader
    env={'KROY_SALES_CACHE':str(tmp_path),'OZON_CLIENT_ID':'seller','OZON_API_KEY':'test'}
    calls=[]
    def request(self,path,body):
        calls.append(body)
        return {'order_ids':[17],'last_id':'next'}
    monkeypatch.setattr(Reader,'request',request)
    path='/v3/supply-order/list'
    first=Reader('ozon-fbo',env,('2026-11','first'))
    assert first.read(path,{})['order_ids']==[17]
    resumed=Reader('ozon-fbo',env,('2026-11','first'))
    assert resumed.read(path,{})['last_id']=='next'
    resumed.read(path,{'last_id':'next'})
    Reader('ozon-fbo',env,('2026-11','second')).read(path,{})
    assert calls==[{}, {'last_id':'next'}, {}]

def test_workshop_sources_match_manual_act_and_payments_once(setup):
    from app.workshop_feeds import SOURCES
    from app.db import transaction
    engine,_,cmd=setup
    month='2026-09'
    def add(kind,reference,**values):
        cmd('workshop.record',dict(month=month,effective_date='2026-09-01',kind=kind,reference=reference,**values))
    add('rate','Ставка',item_id='s',amount='100')
    add('receipt','Акт 1',item_id='s',quantity=10,unidentified_quantity=2,scheme='fbo',platform='ozon')
    add('advance','Аванс',amount=100)
    add('payment','Оплата',amount=50)
    cmd('workshop.refresh',{'month':month})
    with transaction(engine) as s:
        for channel in SOURCES:
            e=s.get(Entity,'workshop-feed:'+month+':'+channel)
            rows=[dict(effective_date='2026-09-01',reference='Акт 1',item_id='s',quantity=8)] if channel=='ozon-fbo' else []
            e.data={**e.data,'state':'ready','verified_at':'2026-10-01T09:00:00+00:00','snapshot':{'rows':rows,'unidentified':2 if rows else 0}}
    with Session(engine) as s:
        r=worksheet(s,month)
        assert len(r['receipts'])==1 and Decimal(r['accrued'])==800 and Decimal(r['monthly_due'])==650
        assert r['balance'] is None
    with transaction(engine) as s:
        e=s.get(Entity,'workshop-feed:'+month+':wb-fbo');e.data={**e.data,'state':'error'}
    with Session(engine) as s: assert worksheet(s,month)['monthly_due'] is None
    add('source_check','Полная сверка WB',channel='wb-fbo',basis='manual',units=0)
    with Session(engine) as s: assert Decimal(worksheet(s,month)['monthly_due'])==650
    add('source_check','Уточнение',channel='wb-fbo',basis='manual',units=1)
    with Session(engine) as s: assert worksheet(s,month)['monthly_due'] is None

def test_workshop_invalid_unidentified_quantity_is_atomic(setup):
    engine,_,cmd=setup
    with pytest.raises(DomainError):
        cmd('workshop.record',dict(kind='receipt',effective_date='2026-09-01',reference='акт',
                                   item_id='s',platform='wb',quantity=2,unidentified_quantity=3))
    with Session(engine) as s:assert not worksheet(s,'2026-09')['receipts']

def test_finish_resume_receive_and_retry(setup):
    engine,_,cmd=setup
    count=cmd('count.create',dict(location='own',mode='scanned',barcode='001'))
    def step(action,**p):
        nonlocal count
        count=cmd('count.'+action,dict(id=count['id'],version=count['version'],**p))
    step('finish')
    assert balance(engine)['free']==10
    with pytest.raises(DomainError):step('scan',barcode='002')
    step('resume')
    step('scan',barcode='002')
    step('finish')
    payload=dict(id=count['id'],version=count['version'],action='receive')
    op=str(uuid4())
    cmd('count.post',payload,op)
    cmd('count.post',payload,op)
    assert balance(engine)['free']==11 and balance(engine,'m')['free']==1
    with pytest.raises(DomainError):cmd('count.post',payload)

def test_manual_batch_freeze_audit_rollback(setup):
    engine,_,cmd=setup
    line=dict(item_id='s',version=balance(engine)['version'],total=15,frozen=4)
    with pytest.raises(DomainError):
        cmd('stock.batch',dict(location='own',rows=[line,dict(item_id='m',version=1,total=0,frozen=1)]))
    assert balance(engine)['free']==10
    change=cmd('stock.batch',dict(location='own',rows=[line]))
    with Session(engine) as s:
        assert s.get(Document,change['document_id']).payload['changes'][0]['after_total']=='15'
        lot=s.query(Entity).filter_by(kind='freeze').one().id
    line.update(version=balance(engine)['version'],total=12,frozen=2,releases={lot:'2'})
    cmd('stock.batch',dict(location='own',rows=[line]))
    assert balance(engine)['free']==10 and balance(engine)['frozen']==2
    with pytest.raises(DomainError):cmd('stock.batch',dict(location='own',rows=[line]))

def test_report_scoped_by_platform_date_and_exact_code(setup):
    engine,_,cmd=setup
    d=str(date.today()-timedelta(days=2))
    raw=dict(start=d,end=d,key='barcode',file='report.xlsx',sha256='c'*64,rows=[dict(code='001',sales=4,returns=1)])
    wb=cmd('cut.report',{**raw,'platform':'wb'})['id']
    oz=cmd('cut.report',{**raw,'platform':'ozon'})['id']
    with pytest.raises(DomainError):cmd('cut.report',{**raw,'platform':'wb','rows':[dict(code='missing',sales=1,returns=0)]})
    params=dict(location='own',start=d,end=d,item_ids=['s','m'],horizon=3,report_ids={'wb':wb,'ozon':oz})
    with Session(engine) as s:
        rows={r['item_id']:r for r in calculate(s,params)['rows']}
        assert rows['s']['net']==6 and rows['s']['recommendation']==8
        assert rows['m']['net'] == 0 and rows['m']['recommendation'] == 0
        with pytest.raises(DomainError):calculate(s,{**params,'report_ids':{'ozon':wb}})

def test_workshop_receipt_rate_date_advance_and_closed_snapshot(setup):
    engine,_,cmd=setup
    def add(kind,day,ref,**values):
        return cmd('workshop.record',dict(kind=kind,effective_date='2026-09-'+day,month='2026-09',reference=ref,**values))
    add('receipt','10','Акт 1',item_id='s',quantity=4,platform='wb',scheme='fbs')
    add('advance','04','Платёж 1',amount='70')
    add('opening','01','Сальдо',amount='0')
    with Session(engine) as s:assert worksheet(s,'2026-09')['balance'] is None
    add('rate','02','Ставка 1',item_id='s',amount='100')
    add('rate','15','Ставка 2',item_id='s',amount='120')
    with pytest.raises(DomainError):add('receipt','10','Акт 1',item_id='s',quantity=4,platform='wb')
    with pytest.raises(DomainError):add('payment','04','Платёж 1',amount='70')
    with Session(engine) as s:assert worksheet(s,'2026-09')['monthly_due'] is None
    from app.workshop_feeds import SOURCES
    for channel in SOURCES:
        add('source_check','30','Полный комплект '+channel,channel=channel,basis='manual',units=4 if channel=='wb-fbs' else 0)
    with Session(engine) as s:
        r=worksheet(s,'2026-09')
        assert Decimal(r['balance'])==330
    cmd('workshop.close',dict(month='2026-09',confirmed=True,fingerprint=r['fingerprint']))
    with pytest.raises(DomainError):add('advance','02','Платёж 2',amount='1')
    with Session(engine) as s:assert worksheet(s,'2026-09')['closed']



def test_recount_after_shipment_keeps_other_items(setup):
    engine,_,cmd=setup
    c=cmd('count.create',dict(mode='scanned',location='own',barcode='001'))
    def step(command,**fields):
        nonlocal c
        c=cmd('count.'+command,dict(id=c['id'],version=c['version'],**fields))
    step('set',item_id='s',quantity=10)
    step('scan',barcode='002')
    step('finish')
    order=cmd('order.create',dict(platform='manual',account='test',external_id='during-count',location='own',lines=[dict(item_id='s',quantity=3)]))
    cmd('order.ship',dict(id=order['id'],version=order['version']))
    step('refresh')
    with pytest.raises(DomainError):step('post')
    with pytest.raises(DomainError):step('finish')
    assert balance(engine)['free']==7
    step('set',item_id='s',quantity=7)
    step('finish')
    step('post',action='replace')
    assert balance(engine)['free']==7 and balance(engine,'m')['free']==1


def test_manual_zero_retains_automatic_receipt_and_blocks_close(setup):
    from app.workshop_feeds import SOURCES
    from app.db import transaction
    engine,_,cmd=setup
    month='2026-09'
    day=month+'-01'
    cmd('workshop.refresh',{'month':month})
    with transaction(engine) as s:
        for source in SOURCES:
            e=s.get(Entity,'workshop-feed:'+month+':'+source)
            lines=[dict(item_id='s',reference='Акт 1',quantity=10,effective_date=day)] if source=='ozon-fbo' else []
            e.data={**e.data,'state':'ready','verified_at':'2026-10-02T08:00:00Z','snapshot':{'rows':lines}}
    for kind,fields in [('rate',dict(item_id='s',amount=100)),('opening',dict(amount=0)),
                        ('source_check',dict(channel='ozon-fbo',basis='manual',units=0))]:
        cmd('workshop.record',dict(kind=kind,reference=kind,effective_date=day,**fields))
    with Session(engine) as s:w=worksheet(s,month)
    assert w['monthly_due'] is None and Decimal(w['accrued'])==1000
    with pytest.raises(DomainError):cmd('workshop.close',dict(month=month,confirmed=True,fingerprint=w['fingerprint']))


def test_duplicate_receipt_and_cross_month_payment_on_both_entrypoints(setup):
    engine,_,cmd=setup
    row=dict(kind='receipt',reference='Акт  1',month='2026-09',effective_date='2026-09-01',platform='wb',scheme='fbs',item_id='s',quantity=8)
    cmd('workshop.record',row)
    with pytest.raises(DomainError):cmd('workshop.record',{**row,'reference':'акт 1'})
    for command in ('finance.record','workshop.record'):
        with pytest.raises(DomainError):cmd(command,dict(kind='advance',reference='Аванс',month='2026-09',effective_date='2026-10-01',amount=100))
    with Session(engine) as s:
        w=worksheet(s,'2026-09')
        assert sum(Decimal(r['quantity']) for r in w['receipts'])==8 and Decimal(w['totals']['advance'])==0


def test_monthly_balance_is_carried_once(setup):
    from app.workshop_feeds import SOURCES
    engine,_,cmd=setup
    for month in ('2026-09','2026-10'):
        day=month+'-01'
        if month=='2026-09':
            cmd('workshop.record',dict(kind='opening',effective_date=day,amount=500,reference='Сальдо'))
        else:
            with pytest.raises(DomainError):
                cmd('workshop.record',dict(kind='opening',effective_date=day,amount=0,reference='Другой остаток'))
            cmd('workshop.record',dict(kind='correction',effective_date=day,amount=-10,reference='Согласованный перерасчёт'))
        for source in SOURCES:
            cmd('workshop.record',dict(kind='source_check',effective_date=day,reference=source,channel=source,basis='manual',units=0))
        with Session(engine) as s:w=worksheet(s,month)
        assert not w['problems'] and Decimal(w['totals']['opening'])==500
        closed=cmd('workshop.close',dict(month=month,confirmed=True,fingerprint=w['fingerprint']))
        assert Decimal(closed['balance'])==(500 if month=='2026-09' else 490)



def test_ozon_dispute_requires_evidence_and_blocks_manual_zero(setup):
    from app.db import transaction
    from app.workshop_feeds import SOURCES
    engine,_,cmd=setup
    day='2026-09-04'
    month=day[:7]
    cmd('workshop.refresh',{'month':month})
    act=dict(id='7',reference='Брак-1',date=day,type='DEFECT',state='ACCEPTED',complete=True,
             quantity=1,unidentified=0,supply='4',primary=['Основной акт'],items=[dict(item_id='s',sku='123',quantity=1)])
    with transaction(engine) as s:
        for channel in SOURCES:
            entry=s.get(Entity,'workshop-feed:'+month+':'+channel)
            snap=dict(rows=[],issues={},account='cabinet')
            if channel=='ozon-fbo':
                snap.update(disputes=[act],issues={'Дополнительных или несогласованных актов Ozon для сверки':1})
            entry.data={**entry.data,'state':'partial' if snap['issues'] else 'ready','snapshot':snap,'verified_at':'2026-10-01T10:00:00+00:00'}
    cmd('workshop.record',dict(kind='opening',effective_date=day,reference='Сальдо',amount=0))
    cmd('workshop.record',dict(kind='source_check',channel='ozon-fbo',effective_date=day,reference='Полный комплект',basis='manual',units=0))
    with Session(engine) as s:
        report=worksheet(s,month)
        dispute=next(src for src in report['sources'] if src['source']=='ozon-fbo')['disputes'][0]
    assert report['balance'] is None and not dispute['resolved']
    cmd('workshop.record',dict(kind='act_review',act_id='7',effective_date=day,reference='Согласованный акт сверки',revision=dispute['revision'],treatment='in_primary'))
    with Session(engine) as s:assert Decimal(worksheet(s,month)['balance'])==0
    with transaction(engine) as s:
        e=s.get(Entity,'workshop-feed:'+month+':ozon-fbo')
        e.data={**e.data,'snapshot':{**e.data['snapshot'],'disputes':[{**act,'quantity':2}]}}
    with Session(engine) as s:assert worksheet(s,month)['balance'] is None


def test_old_excel_cannot_overwrite_post_count_movements(setup):
    from app.db import now
    engine,_,cmd=setup
    row=dict(item_id='s',version=balance(engine)['version'],initial=False,total=12,frozen=0)
    with pytest.raises(DomainError,match='были движения'):
        cmd('stock.batch',dict(location='own',source='excel',as_of=(now()-timedelta(days=2)).isoformat(),rows=[row]))
    assert balance(engine)['free']==10



def test_workshop_http_never_requires_workers_private_cache(setup,monkeypatch):
    from app import workshop_feeds
    from app.db import transaction
    engine,_,cmd=setup
    cmd('workshop.refresh',{'month':'2026-09'})
    with transaction(engine) as s:
        e=s.get(Entity,'workshop-feed:2026-09:ozon-fbo')
        e.data={**e.data,'state':'partial','snapshot':dict(rows=[],issues={'Дополнительных или несогласованных актов Ozon для сверки':2})}
    def forbidden(*args):
        raise PermissionError('worker-only')
    monkeypatch.setattr(workshop_feeds,'stored_snapshot',forbidden)
    with Session(engine) as s:
        w=worksheet(s,'2026-09')
        assert w['balance'] is None and next(x for x in w['sources'] if x['source']=='ozon-fbo')['state']=='partial'
