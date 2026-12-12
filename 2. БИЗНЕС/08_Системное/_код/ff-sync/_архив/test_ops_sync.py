"""Read-only API synchronization, partial history recovery and seller isolation."""
import os,tempfile,json,unittest
from unittest.mock import patch
os.environ['FF_DB']=os.path.join(tempfile.mkdtemp(),'ops.sqlite')
import db,net,orders_pull as orders,shipments_pull as ships,supply_flow,wb_supply,sync_rota
class Response:
 def __init__(self,code=200,data=None,headers=None):self.status_code=code;self.data=data;self.headers=headers or {};self.text='fixture'
 def json(self):return self.data
class Sync(unittest.TestCase):
 @classmethod
 def setUpClass(cls):
  db.init_db();c=db.connect();c.execute("insert into clients(id,code,name) values (1,'T','Test')");c.execute("insert into cabinets(id,client_id,marketplace,active,token) values (1,1,'wb',1,'test')");c.commit();c.close()
 def setUp(self):
  c=db.connect()
  for t in ['shipment_marks','shipments','wb_boxes','wb_supplies','settings']:c.execute('delete from '+t)
  c.commit();c.close();self.client=db.get_client_by_id(1);self.cab=db.get_cabinet(1)
 def order(self,id=123):return dict(id=id,article='ART',skus=['PRODUCT'],createdAt='2026-11-03T10:00:00Z')
 def test_new_orders_survive_truncated_history(self):
  pages=[Response(data={'orders':[self.order()]}),Response(429)]
  with patch.object(orders,'wb_read',side_effect=pages):
   with self.assertRaises(RuntimeError):orders.pull_wb_fbs('test',orders.since_days(14),strict=True,on_new=lambda rows:ships.stage_wb_new(self.client,self.cab,rows))
  rows=db.get_shipments_by_ext(1,'fbs',['123']);self.assertEqual(len(rows),1);self.assertEqual(rows[0]['status_group'],'new')
 def test_existing_work_and_marks_preserved(self):
  ships.stage_wb_new(self.client,self.cab,[self.order()]);r=db.get_shipments_by_ext(1,'fbs',['123'])[0];db.set_work_state([r['id']],'ready');db.replace_shipment_marks(r['id'],[{'code':'existing-mark','article':'ART','gtin':'1'}])
  self.assertEqual(ships.stage_wb_new(self.client,self.cab,[self.order()]),0);self.assertEqual(db.get_shipments_by_ext(1,'fbs',['123'])[0]['work_state'],'ready');self.assertEqual(len(db.list_shipment_marks([r['id']])),1)
 def test_empty_remote_meta_cannot_erase_saved_marks(self):
  ships.stage_wb_new(self.client,self.cab,[self.order()]);r=db.get_shipments_by_ext(1,'fbs',['123'])[0];db.replace_shipment_marks(r['id'],[{'code':'existing-mark','article':'ART','gtin':'1'}])
  with patch.object(ships,'wb_statuses',return_value={'123':{'supplier':'new','wb':'waiting'}}),patch.object(ships,'wb_meta',return_value={'123':[]}):ships.handle_wb_fbs(self.client,self.cab,[self.order()])
  self.assertEqual(len(db.list_shipment_marks([r['id']])),1)
 def test_new_response_requires_order_list(self):
  with patch.object(orders,'wb_read',return_value=Response(data={})):
   with self.assertRaises(RuntimeError):orders.pull_wb_new('test',strict=True)
 def test_duplicate_new_id_rejected(self):
  with self.assertRaises(RuntimeError):ships.stage_wb_new(self.client,self.cab,[self.order(),self.order()])
  self.assertFalse(db.map_shipments(1,'fbs'))
 def test_repeated_history_cursor_rejected(self):
  pages=[Response(data={'orders':[]}),Response(data={'orders':[self.order()],'next':42}),Response(data={'orders':[self.order(124)],'next':42})]
  with patch.object(orders,'wb_read',side_effect=pages),patch.object(orders.time,'sleep'):
   with self.assertRaises(RuntimeError):orders.pull_wb_fbs('test',orders.since_days(14),strict=True)
 def test_history_deduplicates_new_page(self):
  pages=[Response(data={'orders':[self.order()]}),Response(data={'orders':[self.order(),self.order(124)],'next':0})]
  with patch.object(orders,'wb_read',side_effect=pages):self.assertEqual(len(orders.pull_wb_fbs('test',orders.since_days(14),strict=True)),2)
 def test_wb_read_retry_honors_server(self):
  with patch.object(net,'req',side_effect=[Response(429,headers={'X-Ratelimit-Retry':'7'}),Response(data={})]) as call,patch.object(net.time,'sleep') as sleep:
   self.assertEqual(net.wb_read('GET',net.WB_BASE+'/api/v3/orders').status_code,200);sleep.assert_called_once_with(7);self.assertEqual(call.call_count,2)
 def test_wb_read_does_not_retry_mutation(self):
  with patch.object(net,'req') as call:
   with self.assertRaises(ValueError):net.wb_read('POST',net.WB_BASE+'/api/v3/supplies',json={})
   call.assert_not_called()
 def test_wb_long_limit_stays_failed(self):
  with patch.object(net,'req',return_value=Response(429,headers={'Retry-After':'120'})) as call,patch.object(net.time,'sleep') as sleep:
   self.assertEqual(net.wb_read('GET',net.WB_BASE+'/api/v3/orders').status_code,429);self.assertEqual(call.call_count,1);sleep.assert_not_called()
 def test_ozon_pause_isolated_by_seller(self):
  a={'Client-Id':'1','Api-Key':'a'};b={'Client-Id':'2','Api-Key':'b'};net.pause_fbs_list(headers=a);self.assertTrue(net.fbs_list_paused(a));self.assertFalse(net.fbs_list_paused(b));self.assertTrue(net.fbs_list_paused(dict(a,**{'Api-Key':'rotated'})))
  net.pause_fbs_list(headers=b);net.clear_fbs_list_pause(a);self.assertFalse(net.fbs_list_paused(a));self.assertTrue(net.fbs_list_paused(b))
 def test_warehouse_sync_precedes_ms_orders(self):
  events=[]
  with patch.object(ships,'run',side_effect=lambda **kw:events.append('warehouse') or {}),patch.object(orders,'run',side_effect=lambda **kw:events.append('ms') or {}):sync_rota.sync_client(1)
  self.assertEqual(events,['warehouse','ms'])
 def test_quick_poll_imports_new_for_connected_cabinet(self):
  import night_check
  db.record_sync(1,'fbs',count=0)
  with patch.object(orders,'pull_wb_new',return_value=[self.order()]) as fetch,patch.object(night_check,'wb_statuses',return_value={'123':{'supplier':'new','wb':'waiting'}}):
   night_check.check_wb(self.cab,live=True)
  fetch.assert_called_once();self.assertEqual(len(db.get_shipments_by_ext(1,'fbs',['123'])),1)
 def test_never_connected_cabinet_not_probed(self):
  import night_check
  with patch.object(orders,'pull_wb_new') as fetch:night_check.check_wb(self.cab,live=True)
  fetch.assert_not_called()
 def test_manual_refresh_cache_skips_extra_new_request(self):
  import night_check
  db.record_sync(1,'fbs',count=0)
  with patch.object(orders,'pull_wb_new') as fetch:night_check.check_wb(self.cab,live=True,status_cache={})
  fetch.assert_not_called()
 def test_missing_supply_not_retried_each_cycle(self):
  sid=db.insert_wb_supply(1,1,'MISSING','Missing','2026-11-03T10:00:00','test');ships.stage_wb_new(self.client,self.cab,[self.order()]);r=db.get_shipments_by_ext(1,'fbs',['123'])[0];db.set_shipment_supply([r['id']],'MISSING')
  with patch.object(wb_supply,'list_supplies',return_value=[]),patch.object(wb_supply,'info',side_effect=wb_supply.SupplyNotFound('missing')) as fetch,patch.object(supply_flow.time,'sleep'):
   _,first=supply_flow._sync_supply_cabinet(self.cab,'test');_,second=supply_flow._sync_supply_cabinet(self.cab,'test')
  self.assertEqual(fetch.call_count,1);self.assertTrue(first and second);self.assertEqual(db.get_wb_supply(sid)['state'],'open')
 def test_missing_historical_supply_not_source_error(self):
  db.insert_wb_supply(1,1,'OLD','Old','2026-01-01T10:00:00','test')
  with patch.object(wb_supply,'list_supplies',return_value=[]),patch.object(wb_supply,'info',side_effect=wb_supply.SupplyNotFound('missing')),patch.object(supply_flow.time,'sleep'):
   _,notes=supply_flow._sync_supply_cabinet(self.cab,'test')
  self.assertFalse(notes)

class ExchangeRecovery(unittest.TestCase):
    def test_wb_order_crossing_moscow_midnight(self):
        row = dict(id=5, article="A", skus=["s"], createdAt="2026-12-11T21:17:02Z")
        with patch.object(orders, "already_ok", return_value=False), \
             patch.object(orders, "resolve_product", return_value="p"), \
             patch.object(orders, "create_order", return_value=("id", "ok")) as send:
            orders.handle_wb_fbs({"id":1}, {"id":1}, [row])
        self.assertEqual(send.call_args.args[-1], "2026-12-12 00:17:02")
        self.assertEqual(send.call_args.args[-3], send.call_args.args[-1])

    def test_verified_link_required_to_remove_order_from_backlog(self):
        cab = {"id":7,"marketplace":"wb"}
        client = {"id":7}
        db.init_db()
        with db.connect() as conn:
            conn.execute("insert or ignore into clients(id,code,name) values (7,'Q','Queue')")
            conn.execute("insert or ignore into cabinets(id,client_id,marketplace,active) values (7,7,'wb',1)")
        row = {"id":5,"createdAt":"2026-12-11T21:17:02Z"}
        db.upsert_order_log(7, "5", "linked", "ok", "", "")
        self.assertEqual(orders.update_order_backlog(client,cab,"fbs",[row]), 1)
        self.assertEqual(json.loads(db.get_setting("order-backlog:7:fbs"))["5"]["date"], "2026-12-12")
        db.set_setting("ms-order-verified:7:5","linked")
        self.assertEqual(orders.update_order_backlog(client,cab,"fbs",[row]), 0)

    def test_ozon_rejects_another_posting_and_unknown_order_status(self):
        resp = Response(data={"result":{"posting_number":"another","status":"delivered"}})
        with patch.object(ships, "req", return_value=resp), self.assertRaises(RuntimeError):
            ships.pull_ozon_get({}, "fbs", "requested", strict=True)
        self.assertFalse(orders.ozon_order_active({"status":"not_accepted"}))
        with self.assertRaises(RuntimeError):
            orders.ozon_order_active({"status":"unknown"})

    def test_wb_rejects_duplicate_or_empty_status(self):
        valid = {"id":5,"supplierStatus":"new","wbStatus":"waiting"}
        for rows in ([valid, valid], [dict(valid, wbStatus="")], [dict(valid, id=6)]):
            with patch.object(ships, "wb_read", return_value=Response(data={"orders":rows})):
                with self.assertRaises(RuntimeError):
                    ships.wb_statuses("test", ["5"], strict=True)

    def test_wb_fbo_quantity_passes_through_to_ms(self):
        order = {"srid":"1","quantity":3,"barcode":"b","supplierArticle":"s"}
        with patch.object(orders, "already_ok", return_value=False), \
             patch.object(orders, "resolve_product", return_value="p"), \
             patch.object(orders, "create_order", return_value=("id", "ok")) as send:
            orders.handle_wb_fbo({"id":1},{"id":1},[order])
            self.assertEqual(send.call_args.args[4], [{"product_id":"p","qty":3}])
            with self.assertRaises(RuntimeError):
                orders.handle_wb_fbo({"id":1},{"id":1},[dict(order,quantity=0)])

    def test_wb_fbo_resumes_page_after_429_and_malformed_200(self):
        from datetime import datetime
        from uuid import uuid4
        start = datetime(2026, 12, 1)
        token = uuid4().hex
        first = dict(srid="one", lastChangeDate="2026-12-01T10:11:12.345",
                     warehouseType="Склад WB", isCancel=False)
        revised = dict(first, lastChangeDate="2026-12-01T10:11:12.379", isCancel=True)
        replies = [Response(data=[first]), Response(429, headers={"Retry-After": "90"}),
                   Response(data={}), Response(data=[first, revised]), Response(data=[])]
        with patch.object(orders, "req", side_effect=replies) as call:
            for stamp in (1000, 1100, 1200, 1300):
                with patch.object(orders.time, "time", return_value=stamp), self.assertRaises(RuntimeError):
                    orders.pull_wb_fbo(token, start, strict=True)
            with patch.object(orders.time, "time", return_value=1400):
                self.assertEqual(orders.pull_wb_fbo(token, start, strict=True), [revised])
                self.assertEqual(orders.pull_wb_fbo(token, start), [])
        self.assertEqual([c.kwargs["params"]["dateFrom"] for c in call.call_args_list],
                         ["2026-12-01", *[first["lastChangeDate"]] * 3, revised["lastChangeDate"]])

    def test_catalog_stays_intact_after_bad_second_page(self):
        import catalog_pull as catalog
        db.init_db()
        with db.connect() as conn:
            conn.execute("insert into clients(id,code,name) values (2,'C','Catalog')")
            conn.execute("insert into cabinets(id,client_id,marketplace,active) values (2,2,'wb',1)")
        db.replace_cache(2, 2, [{"marketplace":"wb", "ext_key":"old", "ext_article":"Старый"}])
        cards = [dict(nmID=i, vendorCode=str(i), sizes=[dict(chrtID=i, skus=["x"])]) for i in range(1, 101)]
        pages = [Response(data={"cards":cards, "cursor":{"total":100, "updatedAt":"stamp","nmID":100}}),
                 Response(data={"unexpected":[]})]
        with patch.object(catalog,"req",side_effect=pages), self.assertRaises(RuntimeError):
            catalog.pull_one(dict(id=2, client_id=2, marketplace="wb", token="test"))
        self.assertEqual([r["ext_key"] for r in db.list_cache(2) if r["cabinet_id"]==2], ["old"])

    def test_passive_exemplars_map_only_mandatory_marks_by_sku(self):
        items = [{"product_id":99, "article":"XL"},{"product_id":77, "article":"L"}]
        code = "010123456789012321SERIAL"
        row = {"product_exemplars":{"products":[{"sku":77,"exemplars":[
            {"mandatory_mark":code,"seal_number":"x"*22,"imei":"y"*22}]}]}}
        self.assertEqual(ships.ozon_exemplar_marks(row, items), [
            {"code":code,"gtin":ships.gtin_of(code),"article":"L"}])
        row["product_exemplars"]["products"][0]["sku"] = 33
        with self.assertRaises(ValueError):
            ships.ozon_exemplar_marks(row, items)

    def test_order_lost_reply_reconciles_without_second_post(self):
        import uuid, requests
        db.init_db()
        with db.connect() as con:
            con.execute("insert into clients(id,code,name) values (3,'MS','Readback')")
            con.execute("insert into cabinets(id,client_id,marketplace,active) values (3,3,'ozon',1)")
        oid = str(uuid.uuid4())
        client = {"id":3, "ms_org_id":"org", "ms_counterparty_id":"agent", "ms_store_id":"store"}
        cab = {"id":3,"name":"oz","marketplace":"ozon"}
        args = (client, cab, "fbs", "post", [{"qty":2,"product_id":"p"}], "post", "2026-12-12", "status", "2026-12-12")
        with patch.object(orders,"project_id",return_value=None), patch.object(orders,"order_attrs",return_value=[]), \
             patch.object(orders,"ms_headers",return_value={}), patch.object(orders,"find_ms_order",side_effect=[None,oid]), \
             patch.object(orders,"req",side_effect=requests.Timeout("lost")) as post, \
             patch.object(orders,"verify_ms_order") as verify:
            with self.assertRaises(requests.Timeout):
                orders.create_order(*args)
            self.assertFalse(orders.already_ok(3,"post"))
            self.assertEqual(orders.create_order(*args)[0],oid)
            self.assertEqual(post.call_count,1)
            self.assertEqual(verify.call_args.args[1]["syncId"],post.call_args.kwargs["json"]["syncId"])
            self.assertTrue(orders.already_ok(3,"post"))

    def test_split_readback_rejects_wrong_child_sku(self):
        import pack
        state = {"posting":"p", "numbers":["c1","c2"], "packages":[{"products":[{"product_id":i,"quantity":1}]} for i in (1,2)], "marks":[]}
        def child(headers,kind,posting,strict):
            return {"posting_number":posting, "parent_posting_number":"p", "status":"awaiting_deliver",
                    "products":[{"sku":1,"offer_id":"A","quantity":1}]}
        with patch.object(ships,"pull_ozon_get",side_effect=child), self.assertRaises(pack.PackError):
            pack.verify_split({"client_id_ext":"1","token":"test"},state)

    def test_ms_search_rejects_ambiguous_or_incomplete_match(self):
        for payload in ({}, {"rows":[],"meta":{"size":1}}, {"rows":[{},{}],"meta":{"size":2}},
                        {"rows":[{"id":"other","externalCode":"wrong"}],"meta":{"size":1}}):
            with patch.object(orders,"ms_headers",return_value={}), patch.object(orders,"req",return_value=Response(data=payload)):
                with self.assertRaises(RuntimeError):
                    orders.find_ms_order("1-order")

    def test_ms_readback_compares_positions_after_lookup(self):
        from uuid import uuid4
        oid = str(uuid4())
        body = {"externalCode":"1-order", "positions":[{"assortment":{"meta":{"href":"product-1"}},"quantity":2}]}
        doc = Response(data={"id":oid,"externalCode":"1-order"})
        pos = {"id":"row","assortment":{"meta":{"href":"product-1"}},"quantity":1}
        with patch.object(orders,"ms_headers",return_value={}):
            with patch.object(orders,"req",side_effect=[doc,Response(data={"meta":{"size":1},"rows":[pos]})]):
                with self.assertRaisesRegex(RuntimeError, "количество"):
                    orders.verify_ms_order(oid,body)
            pos["quantity"] = 2
            with patch.object(orders,"req",side_effect=[doc,Response(data={"meta":{"size":1},"rows":[pos]})]):
                orders.verify_ms_order(oid,body)


unittest.main()
