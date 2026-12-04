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
        self.wb_deliver = stack.enter_context(patch.object(supply_flow.wb_supply, "deliver"))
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

    def test_audit_failure_blocks_put(self):
        with patch.object(kiz.wb_marks,'audit',side_effect=OSError(28,'full')):
            with self.assertRaisesRegex(kiz.KizError,'журнал'):
                kiz.submit(1,[self.a])
        self.assertFalse(self.puts)


if __name__ == "__main__":
    unittest.main()
