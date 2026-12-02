import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from app import AwaitingConfirmation, journal, match_key, process, recover
from amocrm import merge_form


def contact(i, email="one@example.invalid"):
    return {"id": i, "created_at": i, "name": "Pilot " + str(i),
            "_embedded": {"leads": []}, "custom_fields_values": [
                {"field_id": 41, "field_code": "EMAIL", "values": [{"value": email}]}
            ]}


class MergeTests(unittest.TestCase):
    def setUp(self):
        self.rule = {"name_prefix": "Pilot ", "equal_fields": ["EMAIL"],
                     "exclude_values": [], "keep": "oldest"}

    def test_conflicting_or_excluded_contact_data(self):
        row = contact(1, " ONE@example.invalid ")
        self.assertEqual(match_key("contacts", row, self.rule), ("one@example.invalid",))
        self.assertIsNone(match_key("contacts", row, dict(self.rule, exclude_values=["ONE@example.invalid"])))
        row["custom_fields_values"][0]["values"].append({"value": "second@example.invalid"})
        self.assertIsNone(match_key("contacts", row, self.rule))

    def test_leads_require_main_contact_and_allowed_stage_on_both(self):
        rule = dict(self.rule, stages=[[10, 20]], equal_fields=["name"])
        row = {"name": "Pilot Order", "pipeline_id": 10, "status_id": 20,
               "_embedded": {"contacts": [{"id": 8, "is_main": True}]}}
        self.assertEqual(match_key("leads", row, rule), (8, "pilot order"))
        self.assertIsNone(match_key("leads", dict(row, status_id=99), rule))
        row["_embedded"]["contacts"][0]["is_main"] = False
        self.assertIsNone(match_key("leads", row, rule))

    def test_ambiguous_group_skipped(self):
        crm = Mock()
        crm.cards.return_value = [contact(i) for i in [1, 2, 3]]
        process(crm, None, "contacts", self.rule, True)
        crm.save.assert_not_called()

    def test_form_preserves_owner_and_related_ids(self):
        data = {"controls": {}, "compare_values": {}}
        for key, suffix, values in [("NAME", "", ["Old", "New"]),
                                    ("LEADS", "[]", [{"5": "x"}, {"6": "y"}])]:
            data["controls"][key] = {"name": f"result_element[{key}]{suffix}"}
            data["compare_values"][key] = {str(i): {"values": [{"value": v}]}
                                           for i, v in zip((1, 2), values)}
        params = merge_form(data, 2, 1)
        self.assertIn(("result_element[NAME]", "New"), params)
        self.assertNotIn(("result_element[NAME]", "Old"), params)
        self.assertEqual([v for k, v in params if k == "result_element[LEADS][]"], ["6", "5"])

    def test_timeout_after_write_is_reconciled_without_second_save(self):
        crm = Mock()
        cards = {i: contact(i) for i in (1, 2)}
        crm.cards.return_value = list(cards.values())
        crm.card.side_effect = lambda kind, i: cards.get(i)
        crm.merge_events.return_value = set()
        crm.save.side_effect = TimeoutError("simulated lost response")
        with tempfile.TemporaryDirectory() as folder, journal(Path(folder), 1) as db:
            with patch("app.merge_form", return_value=[]), self.assertRaises(TimeoutError):
                process(crm, db, "contacts", self.rule, True)
            with self.assertRaises(AwaitingConfirmation):
                recover(crm, db)
            cards.pop(2)
            crm.merge_events.return_value = {"second"}
            recover(crm, db)
            recover(crm, db)
            self.assertEqual(db.execute("SELECT state FROM merges").fetchall(), [("verified",)])
            self.assertEqual(crm.save.call_count, 1)


if __name__ == "__main__":
    unittest.main()
