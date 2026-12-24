import copy,unittest,importlib.util
from datetime import date
import account
import accept as a
def doc(id,party,day,qty,kind='supply'):
 return dict(id=id,name=id,kind=kind,party=party,store='s',posted=True,moment=day+'T00:00:00',positions=[dict(id=id+'p',product='p',qty=qty)])
class Transfer(unittest.TestCase):
 def setUp(self):
  old=doc('receipt','wb','2026-09-09',10);current=doc('receipt','wb','2026-09-09',7);dest=doc('transfer','ozon','2026-10-28',3)
  self.s=dict(products={'p':dict(article='p',name='p',liters=1,pick_rate=10)},documents=[current,dest,doc('shipped','wb','2026-10-15',4,'demand')],stock={'p':6},receipt_transfers=[dict(source_before=old,source_after=current,destination=dest)])
 def test_balance_storage_no_duplicate_pick(self):
  p=a.build_plan(self.s,[]);self.assertEqual(p['qty'],6);self.assertEqual(sum(m['qty'] for m in p['moves'].values() if m['kind']=='pick'),4)
  sums={};perday={}
  for key,l in p['lots'].items():
   days={}
   for m in p['moves'].values():
    if m['lot_key']==key:days[m['created_at'][:10]]=days.get(m['created_at'][:10],0)+m['qty']
   v=account.storage_of(dict(l,id=0,billed_until='2026-10-25' if l['party']=='wb' else None),{},date_to=date(2026,11,1),ship_days=days)
   sums[l['party']]=sums.get(l['party'],0)+v['storage']
   for d in v['by_day']:perday[d['day']]=perday.get(d['day'],0)+d['qty']
  self.assertAlmostEqual(sums['wb'],4.5);self.assertAlmostEqual(sums['ozon'],1.8)
  self.assertEqual(set(perday.values()),{6})
 def test_raw_source_unchanged(self):
  before=copy.deepcopy(self.s);a.build_plan(self.s,[]);self.assertEqual(self.s,before)
 def test_config_repeated_stable(self):self.assertEqual(a.build_plan(self.s,[]),a.build_plan(self.s,[]))
 def test_future_source_edit_blocked(self):
  self.s['documents'][0]['positions'][0]['qty']=6
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
 def test_missing_destination_blocked(self):
  self.s['documents'].pop(1)
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
 def test_wrong_transfer_quantity_blocked(self):
  self.s['receipt_transfers'][0]['source_before']['positions'][0]['qty']=11
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
 def test_shared_group_blocked(self):
  with self.assertRaises(ValueError):a.build_plan(self.s,[['wb','ozon']])
 def test_insufficient_at_transfer_blocked(self):
  self.s['documents'][2]['positions'][0]['qty']=8;self.s['stock']['p']=2
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
 def test_ozon_cannot_consume_wb_after_transfer(self):
  self.s['documents'].append(doc('ozon-demand','ozon','2026-10-29',4,'demand'));self.s['stock']['p']=2
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
 def test_global_stock_mismatch_blocked(self):
  self.s['stock']['p']=7
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
class ReadRetry(unittest.TestCase):
 def test_rate_limit_retry(self):
  from unittest.mock import patch,Mock
  limited=Mock(status_code=429,headers={'Retry-After':'4'})
  done=Mock(status_code=200)
  with patch.object(a,'req',side_effect=[limited,done]) as req,patch.object(a,'ms_headers',return_value={}),patch('time.sleep') as sleep:
   self.assertIs(a.ledger_get('/x'),done);self.assertEqual(req.call_count,2);sleep.assert_called_once_with(4)
 def test_long_cooldown_no_early_retry(self):
  from unittest.mock import patch,Mock
  limited=Mock(status_code=429,headers={'Retry-After':'90'})
  with patch.object(a,'req',return_value=limited) as req,patch.object(a,'ms_headers',return_value={}),patch('time.sleep') as sleep:
   self.assertIs(a.ledger_get('/x'),limited);self.assertEqual(req.call_count,1);sleep.assert_not_called()
 def test_bounded_attempts(self):
  from unittest.mock import patch,Mock
  limited=Mock(status_code=429,headers={})
  with patch.object(a,'req',return_value=limited) as req,patch.object(a,'ms_headers',return_value={}),patch('time.sleep'):
   self.assertIs(a.ledger_get('/x'),limited);self.assertEqual(req.call_count,5)
class LateReceipt(unittest.TestCase):
 def setUp(self):
  d=doc('late','andreeva','2026-09-23',10)
  self.rule=dict(source_key='ms:supply:late:latep',party='andreeva',ms_store_id='s',accepted_at=d['moment'],ms_product_id='p',qty_in=10,storage_from='2026-10-15',closed_through='2026-10-25')
  self.s=dict(products={'p':dict(article='p',name='p',liters=1,pick_rate=10)},documents=[d],stock={'p':10},late_receipts=[self.rule])
 def test_separate_physical_date_and_charged_date(self):
  lot=dict(next(iter(a.build_plan(self.s,[])['lots'].values())),id=1,billed_until=None)
  self.assertEqual(lot['accepted_at'][:10],'2026-09-23')
  v=account.storage_of(lot,{},date_to=date(2026,10,25),ship_days={})
  self.assertEqual(v['from'],'2026-10-15');self.assertEqual(v['days'],11);self.assertEqual(v['storage'],16.5)
  self.assertEqual(account.storage_of(dict(lot,billed_until='2026-11-01'),{},date_to=date(2026,11,1),ship_days={})['storage'],0)
 def test_changed_quantity_rejected(self):
  self.rule['qty_in']=11
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
 def test_date_before_actual_receipt_rejected(self):
  self.rule['storage_from']='2026-09-20'
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
 def test_duplicate_rule_rejected(self):
  self.s['late_receipts'].append(self.rule)
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
 def test_first_open_day(self):
  self.rule.update(mode='first_open_day',storage_from='2026-10-26',reason='confirmed',source_sha256='a'*64)
  plan=a.build_plan(self.s,[])
  lot=dict(plan['lots'][self.rule['source_key']],id=1,billed_until=None)
  self.assertEqual(account.storage_of(lot,{},date_to=date(2026,10,25),ship_days={})['storage'],0)
  self.assertEqual(account.storage_of(lot,{},date_to=date(2026,10,26),ship_days={})['storage'],1.5)
  for change in ({'mode':''},{'storage_from':'2026-10-27'},{'source_sha256':''},{'qty_in':11}):
   with self.assertRaises(ValueError):a.build_plan(dict(self.s,late_receipts=[dict(self.rule,**change)]),[])
  self.s['documents'].append(doc('out','andreeva','2026-10-25',1,'demand'))
  self.s['stock']['p']=9
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
class PartialReceipt(unittest.TestCase):
 def setUp(self):
  receipt=doc('in','oz','2026-12-12',51)
  orders=[doc('a','oz','2026-12-08',1,'demand'),doc('b','oz','2026-12-11',2,'demand')]
  def ref(d):
   return dict(id=d['id'],moment=d['moment'],position=d['positions'][0]['id'],qty=d['positions'][0]['qty'])
  self.rules=[dict(party='oz',store='s',product='p',receipt=ref(receipt),demand=ref(d),
                   matched_qty=ref(d)['qty'],reason='confirmed',source_sha256='b'*64) for d in orders]
  self.s=dict(products={'p':dict(article='p',name='p',liters=1,pick_rate=10)},documents=[receipt]+orders,
              stock={'p':48},matched_late_postings=self.rules)
 def test_multiple_demands(self):
  p=a.build_plan(self.s,[])
  lot=p['lots']['ms:supply:in:inp']
  self.assertEqual(lot['qty_left'],48)
  self.assertEqual(sum(x['qty'] for x in p['moves'].values() if x['kind']=='pick'),3)
  days={x['created_at'][:10]:x['qty'] for x in p['moves'].values() if x['kind']=='ship'}
  self.assertEqual(account.storage_of(dict(lot,id=1,billed_until=None),{},date_to=date(2026,12,13),ship_days=days)['liter_days'],48)
 def test_wrong_shortage_or_duplicate(self):
  for change in ({'matched_qty':1},{'matched_qty':0},{'matched_qty':3},{'reason':''},{'source_sha256':''}):
   with self.assertRaises(ValueError):a.build_plan(dict(self.s,matched_late_postings=[self.rules[0],dict(self.rules[1],**change)]),[])
  self.rules.append(self.rules[0])
  with self.assertRaises(ValueError):a.build_plan(self.s,[])
 def test_overallocated(self):
  self.s['documents'][0]['positions'][0]['qty']=2
  for r in self.rules:r['receipt']['qty']=2
  with self.assertRaisesRegex(ValueError,'Некорректная сверка'):a.matched_late_postings(self.s,self.s['documents'])
class IndependentScopes(unittest.TestCase):
 def test_registered_client(self):
  self.assertEqual(a.independent_scopes({'parties':{'gay':{}},'independent_scopes':[['gay']]}),{('gay',)})
 def test_unknown_client_blocked(self):
  with self.assertRaises(ValueError):a.independent_scopes({'parties':{},'independent_scopes':[['missing']]})
 def test_overlap_blocked(self):
  s={'parties':{'wb':{},'ozon':{}},'receipt_transfers':[{'source_before':{'party':'wb'},'destination':{'party':'ozon'}}],'independent_scopes':[['wb']]}
  with self.assertRaises(ValueError):a.independent_scopes(s)
 def test_default_no_added_scope(self):
  self.assertEqual(a.independent_scopes({'parties':{}}),set())
class ClosedCorrections(unittest.TestCase):
 def setUp(self):
  self.old=dict(id=1,client_id=11,source_key='k',ms_product_id='p',qty_in=24,accepted_at='2026-08-26',ledger_kind='receipt',storage_from=None,billed_until='2026-10-25',source_active=1)
  self.before=[('2026-09-28','ship',17)]
  self.after=[('2026-09-28','ship',15)]
  self.rule=dict(mode='replace_closed_moves',lot={k:self.old.get(k) for k in a.CORRECTION_FIELDS},before=[list(x) for x in self.before],after=[list(x) for x in self.after],reason='confirmed photo',source_sha256='a'*64)
 def check(self,**kw):
  return a.approved_closed_correction(self.old,self.before,self.after,self.rule,**kw)
 def test_exact_pair_allowed(self):self.assertTrue(self.check())
 def test_wrong_after_rejected(self):
  self.after=[('2026-09-28','ship',16)];self.assertFalse(self.check())
 def test_already_corrected_not_permission_for_another_change(self):
  self.before=self.after;self.after=[('2026-09-28','ship',14)];self.assertFalse(self.check())
 def test_new_invoice_cutoff_invalidates_permission(self):
  self.old['billed_until']='2026-11-01';self.assertFalse(self.check())
 def test_missing_or_other_product_rejected(self):
  self.assertFalse(a.approved_closed_correction(self.old,self.before,self.after,None))
  self.old['ms_product_id']='other';self.assertFalse(self.check())
 def retirement(self):
  self.old.update(ledger_kind='assembly',qty_in=0)
  self.after=[];self.rule.update(mode='retire_uninvoiced_assembly',lot={k:self.old.get(k) for k in a.CORRECTION_FIELDS})
 def test_retire_uninvoiced_only(self):
  self.retirement();self.assertTrue(self.check(retired=True));self.assertFalse(self.check(retired=True,invoiced=True))
 def test_retirement_idempotent_but_reactivation_rejected(self):
  self.retirement();self.old['source_active']=0;self.before=[]
  self.assertTrue(self.check(retired=True));self.assertFalse(self.check())
 def test_receipt_cannot_be_retired(self):
  self.rule['mode']='retire_uninvoiced_assembly';self.after=[];self.assertFalse(self.check(retired=True))
class ReceiptPositionTransfer(unittest.TestCase):
 def setUp(self):
  self.early=doc('opening','wb','2026-11-20',3)
  self.prior=doc('source','wb','2026-11-23',5)
  self.current=doc('source','wb','2026-11-23',3)
  self.later=doc('second','wb','2026-12-01',4)
  self.amended=doc('second','wb','2026-12-01',3)
  self.earlier_target=doc('target','oz','2026-11-29',2)
  self.target=copy.deepcopy(self.earlier_target)
  self.target['positions'] += [dict(id='extra',product='p',qty=2),dict(id='later',product='p',qty=1)]
  rule=dict(source_before=self.prior,source_after=self.current,destination=self.target,
            destination_before=self.earlier_target,other_sources=[dict(before=self.later,after=self.amended)],
            position_sources={'extra':dict(document='source',position='sourcep'),
                              'later':dict(document='second',position='secondp',earlier_receipt='opening')})
  self.snapshot=dict(products={'p':dict(article='p',name='p',liters=1,pick_rate=10)},stock={'p':14},
                     documents=[self.early,self.current,self.amended,self.target],receipt_transfers=[rule])
 def test_only_added_rows_transfer_and_days_conserved(self):
  plan=a.build_plan(self.snapshot,[])
  baseline=dict(self.snapshot,receipt_transfers=[],documents=[self.early,self.prior,self.later,self.earlier_target])
  original=a.build_plan(baseline,[])
  self.assertEqual(plan['qty'],original['qty'])
  self.assertEqual(plan['lots']['ms:supply:target:targetp']['source_document'],'Приёмка №target')
  self.assertEqual(plan['closing_transfers'],{'ms:supply:target:extra','ms:supply:target:later'})
  self.assertFalse(any(m['kind']=='pick' for m in plan['moves'].values()))
  def daily(p):
   daily_qty={}
   for key,lot in p['lots'].items():
    moves={}
    for m in p['moves'].values():
     if m['lot_key']==key:
      day=m['created_at'][:10]
      moves[day]=moves.get(day,0)+m['qty']
    storage=account.storage_of(dict(lot,id=0),{},date_from=date(2026,11,23),date_to=date(2026,12,6),ship_days=moves)
    for row in storage['by_day']:
     daily_qty[row['day']]=daily_qty.get(row['day'],0)+row['qty']
   return daily_qty
  self.assertEqual(daily(original),daily(plan))
 def test_future_funding_rejected(self):
  self.snapshot['receipt_transfers'][0]['position_sources']['later']['earlier_receipt']='second'
  with self.assertRaises(ValueError):a.build_plan(self.snapshot,[])
 def test_unmatched_increment_rejected(self):
  self.target['positions'][1]['qty']=3
  with self.assertRaises(ValueError):a.build_plan(self.snapshot,[])
 def test_unchanged_target_line_protected(self):
  self.target['positions'][0]['qty']=9
  with self.assertRaises(ValueError):a.build_plan(self.snapshot,[])
 def test_duplicate_prior_target_position_rejected(self):
  self.earlier_target['positions'].append(dict(self.earlier_target['positions'][0]))
  with self.assertRaises(ValueError):a.build_plan(self.snapshot,[])
 def test_duplicate_source_position_rejected(self):
  self.current['positions'].append(dict(self.current['positions'][0]))
  with self.assertRaises(ValueError):a.build_plan(self.snapshot,[])
 def test_source_without_reduction_rejected(self):
  unused=doc('unchanged','wb','2026-11-18',1)
  self.snapshot['documents'].append(unused)
  self.snapshot['receipt_transfers'][0]['other_sources'].append(dict(before=unused,after=unused))
  with self.assertRaisesRegex(ValueError,'источник'):a.transfer_documents(self.snapshot)

unittest.main()
