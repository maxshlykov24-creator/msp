"""WB scanning, dispatch and audit regressions. Temporary DB, no marketplace traffic."""
import json
import os
import stat
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import db
import kiz
import supply_flow
import wb_supply
import net
import requests


def mark(gtin, serial):
    return "01" + gtin + "21" + serial + "\x1d91abcd\x1d92" + "A" * 44


class Warehouse(unittest.TestCase):
    gtin = "04607398213263"
    other_gtin = "04607398213300"

    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        directory = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.dict(os.environ, FF_DB=str(directory / "test.db")))
        db.init_db()
        with db.connect() as conn:
            conn.execute("INSERT INTO clients (id,code,name) VALUES (1,'demo','Demo')")
            conn.execute("INSERT INTO cabinets (id,client_id,marketplace,token) VALUES (1,1,'wb','test')")
            for pos, article, gtin in [(1, "326", self.gtin), (2, "330", self.other_gtin), (3, "326", self.gtin)]:
                conn.execute("INSERT INTO shipments (id,client_id,cabinet_id,marketplace,kind,ext_id,article,"
                             "barcode,status_group,supply_ext) VALUES (?,1,1,'wb','fbs',?,?,?,'assembling',?)",
                             (pos, str(100+pos), article, "bar" + article, "s" + str(pos)))
                if pos != 3:
                    for barcode, g in [("bar" + article, ""), (gtin[1:], gtin)]:
                        conn.execute("INSERT INTO catalog_cache (client_id,cabinet_id,marketplace,ext_key,"
                                     "ext_article,ext_barcode,gtin) VALUES (1,1,'wb',?,?,?,?)", (article, article, barcode, g))
            conn.execute("INSERT INTO wb_supplies (id,client_id,cabinet_id,ext_id,created_at) VALUES (1,1,1,'s1','today')")
        self.file = directory / "wb-kiz-audit" / "1-101.jsonl"
        self.state = {str(n): ("required", None) for n in (101, 102, 103)}
        self.puts = []
        self.after = "optional"
        self.fail_put = False
        stack.enter_context(patch.object(kiz, "req", side_effect=self.market))
        self.original_deliver = wb_supply.deliver
        self.card = stack.enter_context(patch.object(supply_flow.wb_supply, "info", return_value={"id":"s1","done":False}))
        self.wb_deliver = stack.enter_context(patch.object(supply_flow.wb_supply, "deliver", return_value=204))
        self.members = stack.enter_context(patch.object(supply_flow.wb_supply, "order_ids", return_value=["101"]))
        self.a = mark(self.gtin, "123456789012A")
        self.b = mark(self.gtin, "123456789012B")

    def market(self, method, url, **kw):
        if method == "POST" and url == kiz.WB_META:
            return Mock(status_code=200, json=lambda: {"orders": [
                {"id": n, "metaDetails": [{"key":"sgtin","decision":self.state[str(n)][0],
                                           "value":self.state[str(n)][1]}]}
                for n in kw["json"]["orders"] if str(n) in self.state]})
        self.assertEqual(method, "PUT")
        self.assertFalse(kw["retry_safe"])
        self.assertIn("/meta/sgtin", url)
        ext = url.split("/")[-3]
        codes = kw["json"]["sgtins"]
        self.puts.append(ext)
        if self.fail_put:
            raise TimeoutError()
        self.state[ext] = (self.after, codes[0])
        return Mock(status_code=204)

    def test_optional_order_explains_catalog_marking(self):
        self.state["101"] = ("optional", None)
        row = kiz._row(1)
        self.assertEqual(kiz.wb_dispatch_gap([row]), "")
        with db.connect() as conn:
            conn.execute("UPDATE catalog_cache SET need_kiz=1 WHERE ext_article='326'")
        self.assertIn("В карточке WB включена маркировка", kiz.wb_dispatch_gap([row]))
        self.state["101"] = ("optional", self.a)
        self.assertEqual(kiz.wb_dispatch_gap([row]), "")

    def test_missing_sgtin_field_in_returned_order(self):
        row = kiz._row(1)
        with patch.object(kiz, "_wb_meta_many", return_value={"101": {"id": 101, "metaDetails": []}}):
            self.assertEqual(kiz.wb_dispatch_gap([row]), "")
            with db.connect() as conn:
                conn.execute("UPDATE catalog_cache SET need_kiz=1 WHERE ext_article='326'")
            self.assertIn("нет поля для КиЗ", kiz.wb_dispatch_gap([row]))
        with patch.object(kiz, "_wb_meta_many", return_value={}):
            self.assertIn("WB не отдал данные", kiz.wb_dispatch_gap([row]))

    def test_string_response_and_read_only_refresh(self):
        self.assertEqual(kiz.submit(1,[self.a])["sent"],1)
        self.assertFalse(kiz.plan(1)["can_submit"])
        self.state["101"] = ("pending", [self.a])
        self.assertFalse(kiz.plan(1)["can_submit"])
        self.state["101"] = ("sgtinIntroduced", self.a)
        self.assertEqual(kiz.plan(1)["codes"], [self.a])
        self.assertEqual(self.puts, ["101"])

    def test_wrong_article_and_size(self):
        with self.assertRaisesRegex(kiz.KizError, "330.*326"):
            kiz.submit(2, [self.a])
        self.assertFalse(self.puts)

    def test_concurrent_same_serial_different_crypto(self):
        def scan(pair):
            try:
                return kiz.submit(*pair)["sent"]
            except kiz.KizError as exc:
                return str(exc)
        with ThreadPoolExecutor(2) as pool:
            result = list(pool.map(scan, [(1,[self.a]),(3,[self.a[:-1]+"B"])]))
        self.assertEqual(len(self.puts),1)
        self.assertIn(1,result)
        self.assertIn(self.puts[0],str(result))

    def test_dispatch_conflict_added_in_wb(self):
        self.state.update({"101":("filled",self.a),"103":("sgtinIntroduced",[self.a])})
        with self.assertRaisesRegex(ValueError, "103"):
            supply_flow.deliver(1,confirm=True,force=True)
        self.wb_deliver.assert_not_called()
        self.state["103"] = ("filled",self.b)
        self.state["101"] = ("filled", mark(self.other_gtin, "abcdefghijklm"))
        with self.assertRaisesRegex(ValueError, "330"):
            supply_flow.deliver(1,confirm=True)
        self.wb_deliver.assert_not_called()
        self.members.return_value = ["101", "104"]
        with self.assertRaisesRegex(ValueError, "Состав"):
            supply_flow.deliver(1,confirm=True)

    def test_exact_dispatch_evidence_survives_replacement(self):
        kiz.submit(1,[self.a])
        self.state["101"] = ("sgtinNotFound", self.b)
        with self.assertRaisesRegex(ValueError, "нет в Честном знаке"):
            supply_flow.deliver(1,confirm=True)
        self.state["101"] = ("sgtinIntroduced", self.a)
        kiz.plan(1)
        events = [json.loads(line) for line in self.file.read_text().splitlines()]
        e = next(e for e in events if e["stage"]=="dispatch")
        self.assertEqual((e["order"],e["supply"],e["decision"],e["wb_value"],e["local_codes"]),
                         (101,"s1","sgtinNotFound",self.b,[self.a]))
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode),0o600)
        self.assertEqual(stat.S_IMODE(self.file.parent.stat().st_mode),0o700)
        self.state["101"] = ("sgtinNotFound", None)
        with self.assertRaises(ValueError):
            supply_flow.deliver(1,confirm=True)
        self.assertIsNone(json.loads(self.file.read_text().splitlines()[-1])["wb_value"])

    def test_ambiguous_put_reserves_across_orders_and_recovers(self):
        self.fail_put = True
        with self.assertRaisesRegex(kiz.KizError, "Нет подтверждения"):
            kiz.submit(1,[self.a])
        with self.assertRaisesRegex(kiz.KizError,"101"):
            kiz.submit(3,[self.a])
        self.assertEqual(self.puts,["101"])
        self.state["101"] = ("filled", self.a)
        kiz.plan(1)
        self.assertEqual(db.list_shipment_marks([1])[0]["code"],self.a)
        self.assertFalse(kiz.wb_marks.outstanding(kiz._row(1)))

    def test_explicit_rejection_without_value_allows_corrected_scan(self):
        self.fail_put = True
        with self.assertRaises(kiz.KizError):
            kiz.submit(1,[self.a])
        self.fail_put = False
        self.state["101"] = ("sgtinNotFound", None)
        self.assertTrue(kiz.plan(1)["can_submit"])
        self.assertEqual(kiz.submit(1,[self.b])["sent"],1)
        self.assertFalse(kiz.wb_marks.outstanding(kiz._row(1)))

    def test_temporary_empty_read_does_not_free_a_confirmed_unit(self):
        kiz.submit(1,[self.a])
        self.state["101"] = ("required", None)
        with self.assertRaisesRegex(kiz.KizError, "101"):
            kiz.submit(3,[self.a])
        self.assertEqual(self.puts,["101"])

    def test_lost_put_and_old_filled_never_release_or_dispatch(self):
        self.fail_put = True
        with self.assertRaises(kiz.KizError):
            kiz.submit(1, [self.b])
        self.assertIsInstance(json.loads(kiz.wb_marks.pending_path(kiz._row(1)).read_text()), list)
        for value in (self.a, self.b[:-1] + "X", [self.b,self.a], None):
            self.state["101"] = ("filled", value)
            kiz.plan(1)
            self.assertTrue(kiz.wb_marks.outstanding(kiz._row(1)))
            with self.assertRaisesRegex(ValueError, "неподтверждённая"):
                supply_flow.deliver(1,confirm=True)
        self.wb_deliver.assert_not_called()
        self.state["101"] = ("filled", [self.b])
        kiz.plan(1)
        self.assertFalse(kiz.wb_marks.outstanding(kiz._row(1)))
        self.assertTrue(supply_flow.deliver(1,confirm=True)["ok"])
        self.assertEqual(self.wb_deliver.call_count,1)

    def test_manual_gtin_checked_before_any_put(self):
        with db.connect() as c:
            c.execute("UPDATE catalog_cache SET gtin='' WHERE ext_article='326'")
        self.assertTrue(kiz.plan(1)["manual_gtin_check"])
        with self.assertRaisesRegex(kiz.KizError,"подтверди"):
            kiz.submit(1,[self.a])
        self.assertFalse(self.puts)
        self.assertEqual(kiz.submit(1,[self.a],gtin_checked=True)["sent"],1)
        self.assertIn("manual_gtin_checked",self.file.read_text())

    def foreign_order(self, mp, ext):
        with db.connect() as c:
            c.execute("INSERT INTO cabinets (id,client_id,marketplace,token) VALUES (2,1,?,'test')",(mp,))
            c.execute("INSERT INTO shipments (id,cabinet_id,client_id,marketplace,kind,ext_id,article,status_group) "
                      "VALUES (9,2,1,?,'fbs',?,'326','new')",(mp,ext))
        return kiz._row(9)

    def test_foreign_market_block_and_both_orders_in_review(self):
        self.foreign_order("ozon","oz-101")
        db.replace_shipment_marks(9,[{"code":self.a,"article":"326"}])
        with self.assertRaisesRegex(kiz.KizError,"OZON oz-101"):
            kiz.submit(1,[self.a])
        self.assertFalse(self.puts)
        self.state['101']=('filled',self.a)
        with self.assertRaisesRegex(ValueError,"OZON oz-101"):
            supply_flow.deliver(1,confirm=True)
        self.wb_deliver.assert_not_called()
        db.replace_shipment_marks(1,[{"code":self.a,"article":"326"}])
        groups = kiz.wb_marks.review_conflicts(kiz.normalize_wb_code)
        self.assertEqual({o["order"] for o in groups[0]},{"101","oz-101"})
        self.assertNotIn(self.a,json.dumps(groups))
        with self.assertRaisesRegex(kiz.KizError,"WB 101"):
            kiz.submit(9,[self.a])

    def test_pending_in_other_cabinet_blocks_same_serial(self):
        self.foreign_order("wb","108")
        self.fail_put = True
        with self.assertRaises(kiz.KizError):
            kiz.submit(1,[self.a])
        with self.assertRaisesRegex(kiz.KizError,"WB 101"):
            kiz.submit(9,[self.a])
        self.assertEqual(self.puts,["101"])

    def test_dispatch_rejection_records_result_and_new_wb_observation(self):
        self.state["101"]=("sgtinIntroduced",self.a)
        def rejection(*args):
            self.state["101"]=("sgtinNotFound",self.b)
            raise wb_supply.DispatchError("Отказ WB",409,"marking denied")
        self.wb_deliver.side_effect=rejection
        with self.assertRaisesRegex(ValueError,"открыта"):
            supply_flow.deliver(1,confirm=True)
        events=[json.loads(line) for line in self.file.read_text().splitlines()]
        before,after=events[-2:]
        self.assertEqual((before["wb_value"],after["wb_value"],after["decision"]),(self.a,self.b,"sgtinNotFound"))
        self.assertEqual(before["attempt"],after["attempt"])
        eventfile=kiz.wb_marks.dispatch_log(supply_flow._supply(1))
        events=[json.loads(x) for x in eventfile.read_text().splitlines()]
        self.assertEqual([x["stage"] for x in events],["requested","response","open_rechecked"])
        self.assertEqual((events[1]["http"],events[1]["attempt"]),(409,after["attempt"]))
        self.assertEqual(stat.S_IMODE(eventfile.stat().st_mode),0o600)
        self.assertEqual(db.get_wb_supply(1)["state"],"open")

    def test_lost_dispatch_reply_reconciles_closed_without_repeat(self):
        self.state["101"]=("filled",self.a)
        self.wb_deliver.side_effect=wb_supply.DispatchError("нет ответа")
        self.card.side_effect=[{"id":"s1","done":False},{"id":"s1","done":True}]
        self.assertTrue(supply_flow.deliver(1,confirm=True)["ok"])
        self.assertEqual(self.wb_deliver.call_count,1)
        self.assertEqual(db.get_wb_supply(1)["state"],"ready")

    def test_crash_before_commit_does_not_repeat_dispatch(self):
        s=supply_flow._supply(1)
        kiz.wb_marks.dispatch_event(s,[kiz._row(1)],"old","requested")
        with self.assertRaisesRegex(ValueError,"подтверди передачу заново"):
            supply_flow.deliver(1,confirm=True)
        self.wb_deliver.assert_not_called()
        kiz.wb_marks.dispatch_event(s,[kiz._row(1)],"sent","accepted",http=204)
        with self.assertRaisesRegex(ValueError,"ранее подтвердил"):
            supply_flow.deliver(1,confirm=True)
        self.wb_deliver.assert_not_called()

    def test_two_cabinets_scanning_one_unit_at_once(self):
        self.foreign_order("wb", "108")
        self.state["108"] = ("required", None)
        def scan(order):
            try:
                return kiz.submit(order, [self.a], gtin_checked=True)["sent"]
            except kiz.KizError as exc:
                return str(exc)
        with ThreadPoolExecutor(2) as pool:
            outcomes = list(pool.map(scan, (1, 9)))
        self.assertIn(1, outcomes)
        self.assertEqual(len(self.puts), 1)
        self.assertIn("другом кабинете", str(outcomes))

    def test_closed_and_scanned_settles_without_second_dispatch(self):
        self.card.return_value = {"id": "s1", "done": True, "scanDt": "2026-12-01T10:00:00Z"}
        self.assertTrue(supply_flow.deliver(1, confirm=True)["ok"])
        self.assertEqual(db.get_wb_supply(1)["state"], "delivered")
        self.assertEqual(kiz._row(1)["status_group"], "shipped")
        self.wb_deliver.assert_not_called()

    def test_ozon_ambiguous_request_releases_only_after_exact_readback(self):
        row = self.foreign_order("ozon", "oz-a")
        kiz.wb_marks.reserve(row, [self.a], set())
        with patch.object(kiz, "_ozon_edit_note", return_value=""), \
                patch.object(kiz, "_ozon_create", return_value={"products": []}), \
                patch.object(kiz, "_ozon_product_info", return_value=[]), patch.object(kiz, "_ozon_state", return_value="validation_in_process"):
            with self.assertRaisesRegex(kiz.KizError, "не подтвердил"):
                kiz.clear_ozon_marks(9)
        for observed in (self.b, self.a):
            remote = {"products": [], "_remote_marks": [{"code": observed, "gtin": self.gtin, "article": "326"}]}
            remote["_remote_products"] = [{"product_id": 1, "exemplars": [{"exemplar_id": 7,
                "marks": [{"mark_type": "mandatory_mark", "mark": observed}]}]}]
            with patch.object(kiz, "_ozon_plan", return_value=remote), patch.object(kiz, "_ozon_state", return_value="ship_available"):
                kiz.plan(9)
            self.assertEqual(bool(kiz.wb_marks.outstanding(row)), observed != self.a)
        self.assertEqual([r["code"] for r in db.list_shipment_marks([9])], [self.a])

    def test_ozon_waits_for_final_status_and_exact_exemplars(self):
        row = self.foreign_order("ozon", "oz-wait")
        import copy
        expected = [{"product_id":8, "exemplars":[
            {"exemplar_id":41, "weight":128, "rnpt":"rn", "marks":[{"mark_type":"mandatory_mark","mark":self.a}]},
            {"exemplar_id":42, "marks":[{"mark_type":"mandatory_mark","mark":self.b},
                                         {"mark_type":"seal_number","mark":"seal"}]}]}]
        kiz.wb_marks.reserve(row,[self.a,self.b],set(),expected)
        def poll(state, products):
            remote = {"products":[], "_remote_products":products, "_remote_marks":[
                {"code":m["mark"], "article":"326", "gtin":self.gtin}
                for p in products for e in p["exemplars"] for m in e["marks"] if m["mark_type"]=="mandatory_mark"]}
            with patch.object(kiz,"_ozon_plan",return_value=remote), patch.object(kiz,"_ozon_state",return_value=state):
                kiz.plan(row["id"])
        poll("validation_in_process",expected)
        self.assertTrue(kiz.wb_marks.outstanding(row))
        changed = copy.deepcopy(expected)
        first, second = changed[0]["exemplars"]
        first["marks"][0], second["marks"][0] = second["marks"][0], first["marks"][0]
        poll("ship_available",changed)
        self.assertTrue(kiz.wb_marks.outstanding(row))
        self.assertEqual(db.list_shipment_marks([row["id"]]), [])
        poll("ship_available",expected)
        self.assertFalse(kiz.wb_marks.outstanding(row))
        self.assertEqual(kiz.wb_marks.confirmed_ozon(row), expected)
        self.assertEqual({m["code"] for m in db.list_shipment_marks([row["id"]])}, {self.a,self.b})

    def test_ozon_converts_read_fields_and_preserves_other_marks(self):
        ex = {"exemplar_id":41, "imei":"123", "jw_uin":"jw", "seal_number":"s",
              "gtd":"A", "rnpt":"B", "is_rnpt_absent":False, "weight":180,
              "marks":[{"mark_type":"mandatory_mark","mark":"full-code"}]}
        body = kiz._ozon_exemplar(ex)
        self.assertNotIn("is_gtd_absent",body)
        self.assertEqual(body["weight"],180)
        self.assertFalse(body["is_rnpt_absent"])
        self.assertEqual({m["mark_type"] for m in body["marks"]}, {"mandatory_mark","seal_number","imei","jw_uin"})
        self.assertEqual(kiz._ozon_exemplar(body),body)

    def test_server_error_keeps_http_status_without_retry(self):
        response = requests.Response()
        response.status_code = 503
        response._content = b"unavailable"
        session = Mock()
        session.request.return_value = response
        with patch.object(net, "session", return_value=session), patch.object(net, "pause"):
            with self.assertRaises(wb_supply.DispatchError) as err:
                self.original_deliver({"token": "test"}, "s1")
        self.assertEqual((err.exception.status, err.exception.detail), (503, "unavailable"))
        self.assertIs(session.request.call_args.kwargs["allow_redirects"], False)
        self.assertEqual(session.request.call_count, 1)

    def test_transport_timeout_makes_one_request(self):
        # Exercise the actual transport policy without a network connection.
        session=Mock()
        session.request.side_effect=requests.Timeout("lost")
        with patch.object(net,"session",return_value=session), patch.object(net,"drop_session"), patch.object(net,"pause"):
            with patch.object(wb_supply,"deliver",self.original_deliver):
                with self.assertRaises(wb_supply.DispatchError):
                    wb_supply.deliver({"token":"test"},"s1")
        self.assertEqual(session.request.call_count,1)

    def test_audit_failure_blocks_put(self):
        with patch.object(kiz.wb_marks,'audit',side_effect=OSError(28,'full')):
            with self.assertRaisesRegex(kiz.KizError,'журнал'):
                kiz.submit(1,[self.a])
        self.assertFalse(self.puts)


if __name__ == "__main__":
    unittest.main()
