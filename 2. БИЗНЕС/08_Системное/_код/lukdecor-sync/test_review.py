"""Acceptance regression on the local, read-only sample. No external API access."""
import importlib.util
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException
from pydantic import ValidationError

ROOT = Path(__file__).resolve().parent


@unittest.skipUnless(Path(os.environ.get('LUK_REVIEW_SOURCE', ROOT / 'data/review-source.json')).exists(),
                     'Нужен снимок первой проверки')
class ReviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        with patch.dict(os.environ, {'LUK_REVIEW_DB': str(Path(tmp.name) / 'test.sqlite')}):
            spec = importlib.util.spec_from_file_location('review_test_app', ROOT / 'review.py')
            self.app = a = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(a)
        order = next(o for o in a.orders.values() if o['number'] == 'УТ-23152')
        line = next(l for l in order['lines'] if l['qty'] == 8)
        slot = next(s for s in a.slots.values() if s['name'] == 'A-1-1' and s['store'] == order['store'])
        self.line = line['id']
        self.order = order['id']
        self.item = dict(line=self.line, barcode=a.products[line['product']]['barcodes'][0],
                         qty=7, batch='ТЕСТ-0125', slot=slot['id'], address=slot['name'])

    def body(self, revision=0, gaps=None, items=None):
        return self.app.Receipt(request=uuid4(), order=self.order, revision=revision,
                                items=items or [self.item], shortages=gaps or [])

    def test_shortage_is_closed_and_movement_reloaded(self):
        self.app.post(self.body(gaps=[self.line]))
        doc, = self.app.history()
        self.assertEqual(doc['shortages'], {self.line: 1})
        item, = doc['items']
        self.assertEqual([item[k] for k in ('before','qty','after')], [0,7,7])
        with self.assertRaises(HTTPException):
            self.app.post(self.body(1, items=[dict(self.item, qty=1)]))
        self.assertEqual(len(self.app.history()), 1)

    def test_partial_delivery_two_batches_and_repeat(self):
        first = [dict(self.item, qty=3), dict(self.item, batch='ТЕСТ-0126', qty=2)]
        self.app.post(self.body(items=first))
        self.app.post(self.body(1, items=[dict(self.item, qty=3)]))
        second, first = self.app.history()
        self.assertEqual([x['after'] for x in first['items']], [3, 5])
        self.assertEqual(second['items'][0]['after'], 8)
        self.assertEqual(second['items'][0]['batch'], first['items'][0]['batch'])
        self.assertNotEqual(first['items'][0]['batch'], first['items'][1]['batch'])

    def test_invalid_and_mixed_receipts_are_atomic(self):
        for changes in ({'barcode':'bad'}, {'address':'bad'}, {'slot':'bad'}, {'batch':'  '},
                        {'line':'bad'}, {'qty':9}):
            with self.subTest(changes=changes), self.assertRaises(HTTPException):
                self.app.post(self.body(items=[dict(self.item,qty=1),dict(self.item,**changes)]))
        for n in (0, -1, 2.5, True):
            with self.assertRaises(ValidationError):
                self.body(items=[dict(self.item,qty=n)])
        with self.assertRaises(HTTPException):
            self.app.post(self.body(gaps=['missing']))
        self.assertEqual(self.app.history(), [])

    def test_retries_same_operation(self):
        body = self.body()
        with ThreadPoolExecutor(max_workers=5) as pool:
            ids = list(pool.map(lambda _: self.app.post(body)['id'], range(5)))
        self.assertEqual(ids, [1]*5)
        body.items[0].qty = 1
        with self.assertRaises(HTTPException):
            self.app.post(body)
        self.assertEqual(len(self.app.history()), 1)

    def test_parallel_receipts(self):
        def attempt(_):
            try:
                self.app.post(self.body())
                return 200
            except HTTPException as err:
                return err.status_code
        with ThreadPoolExecutor(max_workers=5) as pool:
            codes = sorted(pool.map(attempt, range(5)))
        self.assertEqual(codes, [200,409,409,409,409])
        self.assertEqual(len(self.app.history()), 1)

    def card_product(self):
        if "cardOptions" not in self.app.snapshot:
            self.skipTest("Нужен расширенный каталог")
        return next(p for p in self.app.products.values() if "4811375050912" in p["barcodes"])

    def test_card_import_full(self):
        sample=self.card_product()
        a=self.app
        self.assertEqual(len(a.products),len(a.snapshot["cardSource"]["links"]))
        current={p["id"]:p for p in a.source()["products"]}
        for uid,p in a.products.items():
            self.assertEqual(current[uid],p)
            self.assertEqual(a.catalog.ProductSpec(**p["spec"]).model_dump(exclude_unset=True),p["spec"])
            supplier=p["spec"].get("supplier")
            if supplier:
                self.assertTrue(supplier in a.snapshot["cardOptions"]["suppliers"] or
                                any(x["id"]==supplier for x in a.snapshot["companies"]))
        self.assertNotIn("cardSource",a.common_state()["source"])
        s=sample["spec"]
        self.assertEqual((s["description"],s["brand"],s["country"],s["origin"],s["color"],s["vat"]),
                         ("Коллекция Антураж","LOOKDECOR","Беларусь","Беларусь","Бежевый","22"))
        self.assertEqual([s[k] for k in ["weight","volume","length","width","bulky"]],[0.95,0,10.05,0.53,False])
        self.assertNotIn("height",s)
        self.assertTrue(s["label"].endswith("Россия"))

    @unittest.skipUnless(os.getenv("LUK_REVIEW_BROWSER"), "Для браузерной проверки укажи канал Playwright")
    def test_product_history_in_browser(self):
        """Use the real UI and revision data without exposing a server or writing shared data."""
        from playwright.sync_api import sync_playwright

        a, product = self.app, self.card_product()
        uid = product["id"]
        manual = a.catalog.Edit(section="products", id=uuid4(), name="Проверка истории", spec={"unit":"шт"})
        a.edit(manual)
        state = a.common_state()
        state["source"]["photos"] = {}
        files = {"": "index.html", "review.css": "review.css", "review.js": "review.js"}

        def local(route):
            path = route.request.url.removeprefix("http://localhost/")
            if path in files:
                return route.fulfill(path=a.WEB / files[path])
            if path == "api/state":
                return route.fulfill(json=state)
            if path.startswith("api/changes/products/"):
                return route.fulfill(json=a.changes("products", path.split("/")[-1]))
            route.abort()

        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel=os.environ["LUK_REVIEW_BROWSER"])
            page = browser.new_page()
            page.set_default_timeout(5000)
            page.route("**/*", local)
            page.goto("http://localhost/#products")
            page.wait_for_selector("#search")
            dialog = page.locator("#dialog")
            for key in (str(manual.id), uid):
                page.evaluate("id => card(id)", key)
                self.assertNotIn("Обновлено", dialog.inner_text())
                dialog.locator("[data-action=historyItem]").click()
                dialog.locator(".empty").wait_for()
                self.assertNotIn(a.snapshot["time"], dialog.inner_text())
                dialog.locator("#backToCard").click()
                self.assertTrue(dialog.locator("#skuInfo").is_visible())

            # Even two edits in the same minute must survive hiding the original row.
            for index, note in enumerate(("Проверка", "Готово")):
                a.edit(a.catalog.Edit(section="products", **product, version=index, note=note))
            dialog.locator("[data-action=historyItem]").click()
            dialog.locator(".timeline").wait_for()
            self.assertEqual(dialog.locator("dd").all_text_contents(), ["Проверка → Готово", "— → Проверка"])
            self.assertEqual(dialog.locator("article").count(), 2)
            self.assertNotIn("МойСклад", dialog.inner_text())
            browser.close()

    def test_card_patch_history_and_older_client(self):
        p=self.card_product()
        a=self.app
        base={k:v for k,v in p.items() if k!="spec"}
        def change(version,**values):
            result=a.edit(a.catalog.Edit(section="products",**base,version=version,**values))
            return next(x["spec"] for x in result["source"]["products"] if x["id"]==p["id"])
        self.assertEqual(change(0,note="Короткая форма"),p["spec"])
        label="  Линия 1\n\nЛиния 2  \n"
        new=change(1,spec=dict(height=0,weight=None,bulky=True,label=label,prices={"buy":105}))
        expected=dict(p["spec"],height=0,weight=None,bulky=True,label=label,prices={**p["spec"]["prices"],"buy":105})
        self.assertEqual(expected,new)
        self.assertEqual(change(2,spec={"label":""}),dict(expected,label=""))
        self.assertEqual(a.changes("products",p["id"])[1]["record"]["spec"],expected)
        with self.assertRaises(HTTPException) as er:
            change(2,spec={"width":2})
        self.assertEqual(er.exception.status_code,409)
        self.assertEqual(a.snapshot["products"][list(a.products).index(p["id"])],p)

    def test_card_archive_new_unit_and_slot(self):
        self.card_product()
        a=self.app
        uid=uuid4()
        def save(version,**values):
            state=a.edit(a.catalog.Edit(id=uid,name="Тест ввода",section="products",barcodes=["00000012"],
                                        version=version,**values))
            return next(x for x in state["source"]["products"] if x["id"]==str(uid))
        spec=dict(unit="кг",lot="Не складской остаток",vat="off",bulky=False,weight=0,prices={"min":0})
        self.assertEqual(save(0,spec=spec)["spec"],spec)
        self.assertEqual(a.source()["stockReport"]["units"][str(uid)],"кг")
        self.assertFalse(any(lot["product"]==str(uid) for lot in a.common_state()["lots"]))
        self.assertEqual(save(1,archived=True)["spec"],spec)
        self.assertEqual(save(2,archived=False)["spec"],spec)
        self.assertEqual(save(3,spec={"unit":"м"})["spec"]["unit"],"м")
        a.create_supply(a.catalog.Supply(id=uuid4(),number="QA-021",date="2026-12-22",store=a.snapshot["main"],
                       supplier=next(iter(a.orders.values()))["supplier"],lines=[{"product":uid,"qty":1}]))
        with self.assertRaises(HTTPException):
            save(4,spec={"unit":"шт"})

    def test_card_unknown_unit_and_locked_stock(self):
        p=self.card_product()
        a=self.app
        def set_unit(r,u):
            return a.edit(a.catalog.Edit(section="products",**dict(r,spec={"unit":u})))
        with self.assertRaises(HTTPException):
            set_unit(p,"кг")
        q=next(x for x in a.products.values() if not x["spec"]["unit"])
        with self.assertRaises(HTTPException):
            set_unit(q,"неизвестная")
        self.assertEqual(set_unit(q,"шт")["source"]["stockReport"]["units"][q["id"]],"шт")
        self.assertFalse(a.snapshot["stockReport"]["units"][q["id"]])

    def test_card_no_prices_disclosure(self):
        p=self.card_product()
        a=self.app
        base={k:v for k,v in p.items() if k!="spec"}
        a.edit(a.catalog.Edit(section="products",**base,spec={"prices":{"buy":105}}))
        with patch.object(a,"USERS",True),patch.object(a,"ACCOUNTS",{"local":{"role":"warehouse"}}):
            for data in [a.source(),a.common_state()["source"]]:
                self.assertNotIn("buy",data["cardOptions"]["prices"])
                self.assertFalse(data["cardOptions"]["editPrices"])
                self.assertTrue(all("buy" not in x["spec"]["prices"] for x in data["products"]))
            a.edit(a.catalog.Edit(section="products",**base,version=1,spec={"brand":"Пример"}))
            for change in a.changes("products",p["id"]):
                self.assertNotIn("buy",change["record"]["spec"]["prices"])
            for role in ["warehouse","accountant","buyer"]:
                a.ACCOUNTS["local"]["role"]=role
                for key in ("buy","min"):
                    with self.assertRaises(HTTPException) as er:
                        a.edit(a.catalog.Edit(section="products",**base,version=2,spec={"prices":{key:1}}))
                    self.assertEqual(er.exception.status_code,403)
            self.assertIn("buy",a.source()["cardOptions"]["prices"])
        self.assertEqual(a.changes("products",p["id"])[0]["record"]["spec"]["prices"]["buy"],105)

    def test_card_invalid_fields_and_links(self):
        p=self.card_product()
        a=self.app
        for spec in ({"bulky":1},{"weight":-1},{"height":float("inf")},{"volume":True},
                     {"prices":{"buy":1.23}},{"vat":"101"},{"unknown":"x"}):
            with self.assertRaises(ValidationError):
                a.catalog.ProductSpec(**spec)
        for spec in ({"supplier":str(uuid4())},{"prices":{"x":0}},{"size":"XL"}):
            with self.assertRaises(HTTPException):
                a.edit(a.catalog.Edit(section="products",**dict(p,spec=spec)))
        supplier=next(c for c in a.snapshot["companies"] if c["id"]==p["spec"]["supplier"])
        with self.assertRaises(HTTPException):
            a.edit(a.catalog.Edit(section="companies",**supplier,archived=True))
        self.assertEqual(a.serial(),[0,0])

    def test_catalog_conflict_and_duplicate(self):
        a = self.app
        p = next(r for r in a.snapshot['products'] if self.item['barcode'] in r['barcodes'])
        edit = a.catalog.Edit(section='products', **p, note='Образец')
        a.edit(edit)
        with self.assertRaises(HTTPException) as stale:
            a.edit(edit)
        self.assertEqual(stale.exception.status_code,409)
        with self.assertRaises(HTTPException):
            a.edit(a.catalog.Edit(section='products',id=uuid4(),name='Товар',barcodes=p['barcodes']))
        self.assertEqual(a.serial(), [0,1])
        self.assertEqual(a.changes('products',p['id'])[0]['record']['note'], 'Образец')

    def test_labels_survive_rename(self):
        a = self.app
        a.post(self.body())
        doc, = a.history()
        product = doc['items'][0]['product']
        previous = doc['labels']['products'][product]
        p = next(r for r in a.snapshot['products'] if r['id']==product)
        a.edit(a.catalog.Edit(section='products',**{**p,'article':'OTHER'}))
        self.assertEqual(a.history()[0]['labels']['products'][product],previous)
        self.assertNotEqual(previous,'OTHER')
        with self.assertRaises(HTTPException):
            a.post(self.body(1,items=[dict(self.item,qty=1)]))

    def test_new_order_and_store_separation(self):
        a = self.app
        place, cell, firm, sku, order = (uuid4() for _ in range(5))
        def save(section, uid, name, **kwargs):
            a.edit(a.catalog.Edit(section=section,id=uid,name=name,**kwargs))
        save('stores',place,'Контроль склада')
        save('companies',firm,'Контроль поставщика')
        save('slots',cell,'A-1-1',store=str(place))
        with self.assertRaises(HTTPException):
            save('slots',uuid4(),'A-1-1',store=str(place))
        save('products',sku,'Контроль товара',barcodes=['000240011'])
        supply = a.catalog.Supply(id=order,number='001',date='2026-12-22',store=place,
                    supplier=firm,lines=[dict(product=sku,qty=8)])
        a.create_supply(supply)
        with self.assertRaises(HTTPException):
            a.create_supply(supply)
        receipt = a.Receipt(request=uuid4(),serial=5,order=str(order),revision=0,
            items=[dict(self.item,barcode='000240011',line=str(order)+'-0',slot=str(cell))])
        wrong=receipt.model_copy(deep=True)
        wrong.items[0].slot=self.item['slot']
        with self.assertRaises(HTTPException):
            a.post(wrong)
        a.post(receipt)
        self.assertEqual(a.history()[0]['items'][0]['after'],7)
        self.assertEqual(a.source()['balances'][str(sku)],0)
        with self.assertRaises(HTTPException):
            save('products',sku,'Контроль товара',barcodes=['000240011'],version=1,archived=True)

    def test_full_stock_and_non_main_receipt(self):
        a=self.app
        r=a.snapshot.get('stockReport')
        if not r:
            self.skipTest('Требуется полный отчёт остатков')
        self.assertEqual(set(r['values']),{p['id'] for p in a.products.values() if p['kind']!='service'})
        self.assertEqual(set(r['stores']),{s['id'] for s in a.snapshot['stores']})
        self.assertTrue(all(len(v)==len(r['stores']) for v in r['values'].values()))
        cell=next(x for x in a.slots.values() if x['store']!=a.snapshot['main'])
        index=r['stores'].index(cell['store'])
        sku=next(p for p in a.products.values() if p['barcodes'] and r['units'].get(p['id'])=='шт'
                 and r['values'][p['id']][index][0]>0)
        doc=uuid4()
        a.create_supply(a.catalog.Supply(id=doc,number='T-02',date='2026-12-22',store=cell['store'],
            supplier=a.orders[self.order]['supplier'],lines=[dict(product=sku['id'],qty=2)]))
        a.post(a.Receipt(request=uuid4(),serial=1,order=str(doc),revision=0,
            items=[dict(self.item,qty=2,line=str(doc)+'-0',slot=cell['id'],address=cell['name'],barcode=sku['barcodes'][0])]))
        item=a.history()[0]['items'][0]
        expected=r['values'][sku['id']][index][0]
        self.assertEqual([item['before'],item['after']],[expected,expected+2])
        self.assertEqual(a.source()['balances'][sku['id']],a.snapshot['balances'][sku['id']])

    def test_archive_respects_all_stores_and_slots(self):
        a=self.app
        r=a.snapshot.get('stockReport')
        if not r:
            self.skipTest('Требуется полный отчёт остатков')
        pos=r['stores'].index(a.snapshot['main'])
        nonmain=next(k for k,v in r['values'].items() if not any(v[pos]) and any(any(t) for t in v))
        reserved=next(k for k,v in r['values'].items() if not v[pos][0] and v[pos][1])
        cell=next(k for k,v in r['slots'].items() if any(v.values()))
        for section,row in [('products',a.products[nonmain]),('products',a.products[reserved]),('slots',a.slots[cell])]:
            with self.subTest(section=section),self.assertRaises(HTTPException):
                a.edit(a.catalog.Edit(section=section,archived=True,**row))
        self.assertEqual(a.serial(),[0,0])

    def test_duplicate_shortage_and_empty_note(self):
        a=self.app
        with self.assertRaises(HTTPException):
            a.post(self.body(gaps=[self.line,self.line]))
        self.assertEqual(a.history(),[])
        with self.assertRaises(HTTPException):
            a.review_report(a.Report(status=['Замечание']+['']*5,comment='   ',serial=0,count=0))

    def test_restore_and_protocol(self):
        a = self.app
        r=a.catalog.Edit(section='companies',id=uuid4(),name='Контроль архива')
        a.edit(r)
        for v in (1,2):
            r.version=v
            r.archived=v==1
            a.edit(r)
            self.assertEqual(a.changes('companies',str(r.id))[0]['record']['archived'],v==1)
        report=a.Report(status=['Совпало']*5+[''],comment='Проверено',serial=3,count=0)
        a.review_report(report)
        self.assertEqual(a.common_state()['report']['comment'],report.comment)
        report.status[-1]='Совпало'
        with self.assertRaises(HTTPException):
            a.review_report(report)


    def stock_setup(self):
        a=self.app
        report=a.snapshot.get("stockReport")
        if not report:
            self.skipTest("Нужен полный снимок")
        self.sku=next(p for p in a.products.values() if '6979940673145' in p['barcodes'])
        self.main=a.snapshot['main']
        self.code='6979940673145'
        self.a=self.addr('A-1-1')
        self.b=self.addr('A-1-2')
        self.fbs=self.addr('FBS')
        self.defect=dict(store=a.DEFECT_STORE,slot=a.DEFECT_STORE,scan='Брак')

    def addr(self,name):
        c=next(r for r in self.app.slots.values() if r['name']==name)
        return dict(store=c['store'],slot=c['id'],scan=c['barcode'] or name)

    def op(self,kind='enter',qty=7,batch='0125',**changes):
        a=self.app
        line=dict(product=self.sku['id'],barcode=self.code,batch=batch,qty=qty)
        count,serial,seq=(a.serial()+[0])[:3]
        data=dict(id=uuid4(),kind=kind,lines=[line],serial=serial,receipts=count,sequence=seq,
                  source=None if kind=='enter' else self.a,target=self.a if kind=='enter' else self.b if kind=='move' else None,
                  reason={'enter':'Начальные остатки','move':'','loss':'Образцы'}[kind])
        data.update(changes)
        return a.Operation(**data)

    def apply(self,*args,**kwargs):
        return self.app.post_operation(self.op(*args,**kwargs))['source']['operations'][-1]

    def test_stock_transfer_loss_preserves_origin_and_batches(self):
        self.stock_setup()
        first=self.apply(qty=5)
        second=self.apply(qty=2)
        other=self.apply(qty=4,batch='0130')
        transfer=self.apply('move',6,target=self.fbs)
        self.assertEqual([l['qty'] for l in transfer['items']],[-6,6])
        self.assertEqual(transfer['items'][1]['origins'],{first['id']:5,second['id']:1})
        loss=self.apply('loss',3,source=self.fbs)
        self.assertEqual(loss['items'][0]['origins'],{first['id']:3})
        self.assertEqual(loss['items'][0]['cellAfter'],3)
        state=self.app.common_state()
        lots={(l['batch'],l['slot']):l for l in state['lots'] if l['product']==self.sku['id'] and l['batch']}
        self.assertEqual(lots['0125',self.a['slot']]['origins'],{second['id']:1})
        self.assertEqual(lots['0125',self.fbs['slot']]['origins'],{first['id']:2,second['id']:1})
        self.assertEqual(lots['0130',self.a['slot']]['origins'],{other['id']:4})
        self.assertEqual(state['docs'],[])
        self.assertEqual(self.app.serial(),[0,0,5])

    def test_invalid_stock_documents_are_atomic(self):
        self.stock_setup()
        self.apply()
        line=self.op().lines[0].model_dump()
        for args in [dict(source=None),dict(target=None),dict(target=self.a),
                     dict(target=dict(self.b,scan='A-1-1')),dict(target=dict(self.b,scan='А-1-2')),
                     dict(source=dict(self.a,scan='A-1-2')),dict(source=dict(self.a,store=self.fbs['store'])),
                     dict(source=dict(store=self.main,slot=self.main,scan="НОВЫЙ СКЛАД")),
                     dict(target=dict(store=self.main,slot=self.main,scan="НОВЫЙ СКЛАД")),
                     dict(batch='0130'),dict(batch=''),dict(qty=8),dict(qty=0.5),
                     dict(lines=[line,dict(line,qty=1)]),dict(lines=[line,dict(line,barcode='1234')])]:
            with self.subTest(args=args),self.assertRaises(HTTPException):
                self.apply('move',**args)
        for kind,args in [('enter',dict(batch='   ')),('loss',dict(reason='Утилизация брака')),
                          ('loss',dict(reason='')),('loss',dict(reason='Другое основание',note=' ')),
                          ('enter',dict(source=self.a)),('loss',dict(target=self.b))]:
            with self.subTest(args=args),self.assertRaises(HTTPException):
                self.apply(kind,**args)
        for qty in [-1,0,True,'1',float("inf")]:
            with self.assertRaises(ValidationError):
                self.op(qty=qty)
        self.assertEqual(self.app.serial(),[0,0,1])

    def test_internal_transfer_and_defect_disposal(self):
        self.stock_setup()
        self.apply()
        move=self.apply('move',2)
        self.assertEqual(move['items'][0]['before'],move['items'][1]['after'])
        self.assertEqual([x['cellAfter'] for x in move['items']],[5,2])
        self.apply('move',2,source=self.b,target=self.defect)
        disposal=self.apply('loss',2,source=self.defect,reason='Утилизация брака')
        self.assertEqual(disposal['items'][0]['qty'],-2)
        with self.assertRaises(HTTPException):
            self.apply('loss',1,source=self.defect,reason='Утилизация брака')

    def test_opening_balance_never_invents_a_batch(self):
        self.stock_setup()
        old=self.addr('PRIEMKA')
        with self.assertRaises(HTTPException):
            self.apply('move',source=old)
        move=self.apply('move',source=old,batch='')
        self.assertEqual(move['items'][1]['origins'],{'opening':7})
        with self.assertRaises(HTTPException):
            self.apply('loss',source=self.b)
        self.apply('loss',source=self.b,batch='')

    def test_receipt_and_stock_journal_share_balances_and_protect_reserve(self):
        self.stock_setup()
        a=self.app
        self.sku=next(p for p in a.products.values() if self.item['barcode'] in p['barcodes'])
        self.code=self.item['barcode']
        a.post(self.body())
        with self.assertRaises(HTTPException):
            self.apply('move',qty=1,batch=self.item['batch'])
        self.apply(qty=50,batch='x')
        move=self.apply('move',7,batch=self.item['batch'],target=self.fbs)
        self.assertEqual(move['items'][0]['origins'],{'r1':7})
        self.assertEqual(move['items'][0]['after'],50)
        with self.assertRaises(HTTPException):
            self.apply('loss',3,batch='x')
        a.post(self.body(1,items=[dict(self.item,qty=1)]))
        self.assertEqual(a.history()[0]['items'][0]['after'],51)
        self.assertEqual(a.serial(),[2,0,2])

    def test_parallel_stock_writers_with_replay(self):
        self.stock_setup()
        a=self.app
        body=self.op()
        with ThreadPoolExecutor(max_workers=5) as pool:
            results=list(pool.map(lambda _: len(a.post_operation(body)['source']['operations']),range(5)))
        self.assertEqual(results,[1]*5)
        body.lines[0].qty=1
        with self.assertRaises(HTTPException):
            a.post_operation(body)
        def write(b):
            try:
                a.post_operation(b)
                return 200
            except HTTPException as error:
                return error.status_code
        jobs=[self.op('loss') for i in range(5)]
        with ThreadPoolExecutor(max_workers=5) as pool:
            self.assertEqual(sorted(pool.map(write,jobs)),[200,409,409,409,409])
        self.assertEqual(a.serial(),[0,0,2])

    def test_independent_work_and_intersecting_drafts(self):
        self.stock_setup()
        a=self.app
        independent=self.op(target=self.fbs)
        stale=self.op()
        self.apply()
        a.post_operation(independent)
        with self.assertRaises(HTTPException):
            a.post_operation(stale)
        self.assertEqual(a.serial(),[0,0,2])

    def test_permissions_and_archive_with_operation_history(self):
        self.stock_setup()
        a=self.app
        with patch.object(a,'USERS',True),patch.object(a,'ACCOUNTS',{'local':{'operations':['move']}}):
            self.assertEqual(a.permissions(),['move'])
            with self.assertRaises(HTTPException) as denied:
                self.apply()
            self.assertEqual(denied.exception.status_code,403)
        uid=uuid4()
        a.edit(a.catalog.Edit(id=uid,section='slots',store=self.main,name='ИСП-01'))
        target=dict(store=self.main,slot=str(uid),scan='ИСП-01')
        self.apply(target=target)
        with self.assertRaises(HTTPException):
            a.edit(a.catalog.Edit(id=uid,version=1,section='slots',store=self.main,name='ИСП-01',archived=True))
        with self.assertRaises(HTTPException):
            a.edit(a.catalog.Edit(id=uid,version=1,section='slots',store=self.fbs['store'],name='ИСП-01'))

    def test_measured_goods_preserve_fractional_quantity(self):
        self.stock_setup()
        a=self.app
        self.sku=next(p for p in a.products.values() if a.snapshot['stockReport']['units'].get(p['id'])=='м' and p['barcodes'])
        self.code=self.sku['barcodes'][0]
        self.apply(qty=0.1)
        self.apply(qty=0.2)
        move=self.apply('move',0.3)
        self.assertEqual(move['items'][1]['cellAfter'],0.3)
        self.assertFalse(any(l['slot']==self.a['slot'] and l['product']==self.sku['id'] and l['batch']=='0125'
                             for l in a.common_state()['lots']))
        with self.assertRaises(HTTPException):
            self.apply(qty=1.0001)

    def revise(self, d, qty, **kw):
        a=self.app
        counts=(a.serial()+[0])[:3]
        old=d['items'][0]
        line=dict(product=old['product'],qty=qty,batch=old['batch'],
                  source=(d['source'] or {}).get('slot'),target=(d['target'] or {}).get('slot'))
        payload=dict(request=uuid4(),revision=d.get("revision",0),receipts=counts[0],serial=counts[1],
                     sequence=counts[2],lines=[line],src=(d['source'] or {}).get('store'),
                     dst=(d['target'] or {}).get('store'))
        return a.amend(d['kind'],d['id'],a.Amendment(**{**payload,**kw}))

    def test_manual_product_is_not_logged_as_scanned(self):
        self.stock_setup()
        a=self.app
        line=dict(product=self.sku["id"],qty=3,batch="П1",manual=True)
        created=self.apply(lines=[line])
        self.assertEqual(created["items"][0]["barcode"],"")
        self.assertTrue(created["items"][0]["manual"])
        with self.assertRaises(HTTPException):
            self.apply(lines=[dict(line,barcode=self.code)])
        with self.assertRaises(HTTPException):
            self.apply(lines=[dict(line,manual=False)])
        with self.assertRaises(HTTPException):
            self.apply(lines=[dict(line,product=uuid4())])
        self.assertEqual(a.serial(),[0,0,1])

    def test_metadata_versions_retry_permissions_and_conflict(self):
        self.stock_setup()
        a=self.app
        doc=self.apply()
        before=a.common_state()["lots"]
        with patch.dict(a.snapshot,context={"states":{"enter":["Возврат"]}}):
            body=a.Amendment(revision=0,status="Возврат",note="Пересчитано",request=uuid4())
            with patch.object(a,"USERS",True),patch.object(a,"ACCOUNTS",{}):
                with self.assertRaises(HTTPException) as err:
                    a.amend("enter",doc["id"],body)
                self.assertEqual(err.exception.status_code,403)
            for _ in range(2):
                after=a.amend("enter",doc["id"],body)
                self.assertEqual(after["lots"],before)
                self.assertEqual(after["source"]["operations"][0]["updated"],doc["updated"])
            for change in (dict(note="Другое"),dict(request=uuid4(),note="Из параллельной вкладки"),
                           dict(request=uuid4(),revision=1,status="В дороге")):
                with self.assertRaises(HTTPException):
                    a.amend("enter",doc["id"],a.Amendment(**{**body.model_dump(),**change}))
            history=a.document_history("enter",doc["id"])
            self.assertEqual(len(history),2)
            self.assertEqual(history[-1]["record"]["status"],"Возврат")
            self.assertEqual(history[0]["record"]["note"],"")

    def test_correct_posting_and_protect_downstream_consumption(self):
        self.stock_setup()
        a=self.app
        gain=self.apply()
        move=self.apply("move",5,target=self.fbs)
        loss=self.apply("loss",3,source=self.fbs)
        with self.assertRaises(HTTPException):
            self.revise(move,2)
        with self.assertRaises(HTTPException):
            self.revise(gain,4)
        self.assertEqual(len(a.document_history('move',move['id'])),1)
        state=self.revise(move,4)
        self.assertEqual(state["source"]["operations"][2]["items"][0]["before"],4)
        state=self.revise(loss,2)
        state=self.revise(gain,8)
        lots={l['slot']:l['count'] for l in state["lots"] if l['product']==self.sku['id'] and l['batch']=='0125'}
        self.assertEqual(lots,{self.a["slot"]:4,self.fbs["slot"]:2})
        self.assertEqual([r["id"] for r in state["source"]["operations"]],[gain["id"],move["id"],loss["id"]])
        self.assertEqual(len(a.document_history("loss",loss["id"])),2)
        self.assertEqual(a.document_history("enter",gain["id"])[0]["record"]["items"][0]["qty"],7)

    def test_concurrent_revisions_one_winner(self):
        self.stock_setup()
        a=self.app
        doc=self.apply()
        def race(note):
            try:
                a.amend("enter",doc["id"],a.Amendment(request=uuid4(),revision=0,note=note))
                return 200
            except HTTPException as err:
                return err.status_code
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sorted(pool.map(race,["Вариант А","Вариант Б"])),[200,409])
        self.assertEqual(len(a.document_history("enter",doc["id"])),2)

    def test_archived_replacement_only_applies_net_change(self):
        self.stock_setup()
        a=self.app
        entries=a.snapshot.get('archiveDocs',{}).get('docs',[])
        base=next((r for r in entries if r['kind']=='enter' and r['inOpening'] and len(r["items"])==1),None)
        if not base:
            self.skipTest("Нужен снимок с оприходованиями")
        item=base["items"][0]
        for version,n in enumerate([2,3,0]):
            _,serial,_=(a.serial()+[0])[:3]
            body=a.Amendment(request=uuid4(),revision=version,serial=serial,sequence=0,receipts=0,dst=base["dst"],
                             lines=[dict(product=item['product'],qty=item['qty']+n,target=item["target"] or None)])
            state=a.amend("enter",base['id'],body)
            _,delta,_=a.stock_book(state["source"],state["docs"])
            self.assertEqual(delta[item["product"],base["dst"]],n)
            self.assertEqual(a.document_history("enter",base["id"])[0]["record"]["items"],base["items"])
        self.assertEqual(a.serial()[0],0)

    def test_archived_unposted_and_after_cut_never_affect_stock(self):
        self.stock_setup()
        a=self.app
        entries=a.snapshot.get("archiveDocs",{}).get("docs",[])
        if not entries:
            self.skipTest("Нужна история")
        before=a.common_state()["lots"]
        for posted in (True,False):
            d=next(d for d in entries if d["kind"]=="move" and not d["inOpening"] and d["posted"]==posted and d["items"])
            lines=[dict(product=i["product"],source=i["source"] or None,target=i["target"] or None,qty=i["qty"]+1) for i in d["items"]]
            state=a.amend("move",d["id"],a.Amendment(request=uuid4(),revision=0,serial=a.serial()[1],sequence=0,receipts=0,
                                                   src=d["src"],dst=d["dst"],lines=lines))
            self.assertEqual(state["lots"],before)
            self.assertEqual(len(a.document_history("move",d["id"])),2)

    def test_purchase_and_receipt_history_are_separate(self):
        a=self.app
        receipt=a.post(a.Receipt(request=uuid4(),order=self.order,revision=0,items=[self.item]))
        for kind,uid in (("purchaseorder",self.order),("supply",str(receipt["id"]))):
            state=a.amend(kind,uid,a.Amendment(request=uuid4(),revision=0,note="Принял"))
            self.assertEqual(len(a.document_history(kind,uid)),2)
            self.assertEqual(state["lots"],receipt["lots"])
        self.assertEqual(a.history()[0]["note"],"Принял")
        self.assertEqual(a.document_history("supply",str(receipt["id"]))[0]["record"]["items"],receipt["docs"][0]["items"])


    def test_new_document_notes_keep_the_original_value(self):
        a=self.app
        original = a.post(a.Receipt(request=uuid4(),order=self.order,revision=0,
                                   items=[self.item], note="  Первая поставка  "))
        uid=str(original["id"])
        self.assertEqual(original["docs"][0]["note"],"Первая поставка")
        a.amend("supply",uid,a.Amendment(request=uuid4(),revision=0,note="Сверено"))
        self.assertEqual([r["record"]["note"] for r in a.document_history("supply",uid)],["Первая поставка","Сверено"])
        order=a.orders[self.order]
        pk=uuid4()
        a.create_supply(a.catalog.Supply(id=pk,number="Проверка",supplier=order["supplier"],store=order["store"],
            date=order["date"],lines=[dict(product=order["lines"][0]["product"],qty=1)],note="Проверить упаковку"))
        self.assertEqual(a.document_history("purchaseorder",str(pk))[0]["record"]["note"],"Проверить упаковку")

    def test_photos_only_for_archived_items_in_included_orders(self):
        from unittest.mock import Mock
        import review_import as imp
        first, second = str(uuid4()), str(uuid4())
        sample = dict(stores=[], orders=[], products=[
            dict(id=pid, kind="product", archived=True) for pid in (first,second)])
        orders = [dict(lines=[dict(product=first)])]
        client = Mock()
        client.get.return_value = dict(id=first, archived=True, meta=dict(type="product"),
                                       images=dict(meta=dict(size=1), rows=[{"name":"A"}]))
        with patch.object(imp, "pages", return_value=[]):
            self.assertEqual(imp.photo_inventory(client,sample),{})
            client.get.assert_not_called()
            self.assertEqual(imp.photo_inventory(client,sample,extra_orders=orders),{first:[{"name":"A"}]})
            client.get.assert_called_once_with("/entity/product/"+first, expand="images")
            sample["orders"] = orders
            client.get.return_value["id"] = second
            with self.assertRaises(imp.ReadError):
                imp.photo_inventory(client,sample)


    def test_private_photo_pair_and_shared_original(self):
        import json
        a=self.app
        first, second, third=list(a.products)[:3]
        key=str(uuid4())
        entry={"id":key}
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            for size in ("thumb","original"):
                (root/(key+"."+size)).write_bytes(b"data")
                entry[size]=dict(mime="image/jpeg",size=4)
            (root/"index.json").write_text(json.dumps({first:[entry],second:[entry]}))
            photos=a.photo_index(root)
            with patch.object(a,'PHOTOS',photos),patch.object(a,'MEDIA',root):
                for pid in (first,second):
                    self.assertEqual(a.photo(pid,key,"thumb").media_type,"image/jpeg")
                with self.assertRaises(HTTPException) as err:
                    a.photo(third,key,"original")
                self.assertEqual(err.exception.status_code,404)
                self.assertEqual(a.common_state()["source"]["photos"],{first:[key],second:[key]})
                (root/(key+".thumb")).write_bytes(b"bad")
                with self.assertRaises(ValueError):
                    a.photo_index(root)
                with self.assertRaises(HTTPException):
                    a.photo(first,key,"thumb")

    def test_media_pair_validation(self):
        import json
        a=self.app
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            for index in ({str(uuid4()):[]},{next(iter(a.products)):[{"id":"bad"}]}):
                (root/"index.json").write_text(json.dumps(index))
                with self.assertRaises(ValueError):
                    a.photo_index(root)

    def test_archive_is_excluded_from_live_stock(self):
        self.stock_setup()
        a=self.app
        state=a.common_state()
        history=state['source'].get('archiveDocs',{}).get('docs',[])
        self.assertEqual(len(history),len({d['id'] for d in history}))
        self.assertFalse(state['source']['operations'])
        self.assertFalse(state['docs'])
        self.assertFalse(any(l['batch'] for l in state['lots']))
        self.assertEqual(a.serial(),[0,0])


if __name__ == '__main__':
    unittest.main()
