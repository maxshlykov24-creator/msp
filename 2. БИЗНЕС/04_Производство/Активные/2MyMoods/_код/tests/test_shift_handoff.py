import sys
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import assign_shift as shift
import shift_roster as roster


class ShiftHandoffTests(unittest.TestCase):
    def setUp(self):
        self.on = shift.lib.USER_KRISTINA
        self.off = shift.lib.USER_TANYA

    def test_no_tasks_still_moves_open_sale_and_conversation_contact(self):
        amo = Mock()
        lead = {"id": 11, "responsible_user_id": self.off,
                "_embedded": {"contacts": [{"id": 22}], "companies": []}}
        talk = {"entity_id": 11, "entity_type": "lead", "contact_id": 33, "is_in_work": True}

        def records(client, kind, query):
            return [talk] if kind == "talks" else []

        def lookup(client, kind, ids, **kwargs):
            return [{"id": i, "responsible_user_id": self.off, "_embedded": {"leads": [{"id": 11}]}}
                    for i in ids]

        with (patch.object(shift, "sales", return_value=[lead]),
              patch.object(shift, "records", side_effect=records),
              patch.object(shift, "by_ids", side_effect=lookup)):
            changes = shift.plan(amo, self.on, self.off)
        self.assertEqual(changes, {"leads": {11}, "tasks": set(), "contacts": {22, 33}, "companies": set()})

    def test_shared_contact_is_preserved(self):
        contacts = [{"id": 22, "_embedded": {"leads": [{"id": 11}, {"id": 77}]}}]
        other = {"id": 77, "pipeline_id": 400, "status_id": 555, "responsible_user_id": 3}
        with patch.object(shift, "by_ids", return_value=[other]):
            guarded = shift.safe_relations(Mock(), contacts, self.on, self.off, [11])
        self.assertEqual(guarded, {22})

    def test_late_schedule_change_prevents_writes(self):
        amo = Mock()
        task = {"id": 44, "is_completed": False, "responsible_user_id": self.off}
        with (patch.object(shift, "by_ids", return_value=[task]),
              patch.object(shift, "roster", return_value=(self.off, "Таня")),
              self.assertRaisesRegex(RuntimeError, "График изменился")):
            shift.apply_group(amo, "tasks", [44], self.on, self.off)
        amo.req.assert_not_called()

    def test_completed_task_and_closed_sale_keep_their_owner(self):
        amo = Mock()
        task = {"id": 44, "is_completed": True, "responsible_user_id": self.off}
        lead = {"id": 11, "pipeline_id": shift.lib.PIPELINE_SALES_NEW,
                "status_id": 142, "responsible_user_id": self.off}
        for kind, row in (("leads", lead), ("tasks", task)):
            with patch.object(shift, "by_ids", return_value=[row]):
                shift.apply_group(amo, kind, [row["id"]], self.on, self.off)
        amo.req.assert_not_called()

    def test_api_acknowledgement_requires_readback(self):
        amo = Mock()
        task = {"id": 44, "is_completed": False, "responsible_user_id": self.off}
        amo.req.side_effect = [(200, {"id": self.on, "rights": {"is_active": True}}),
                               (200, {"_embedded": {"tasks": [{"id": 44}]}})]
        with (patch.object(shift, "by_ids", return_value=[task]),
              patch.object(shift, "roster", return_value=(self.on, "Кристина")),
              self.assertRaisesRegex(RuntimeError, "не подтверждён")):
            shift.apply_group(amo, "tasks", [44], self.on, self.off)

    def test_live_stage_order_includes_new_and_processing_but_not_unsorted_or_closed(self):
        amo = Mock()
        stages = [{"id": sid, "sort": sort, "type": typ} for sid, sort, typ in [
            (9, 5, 0), (shift.lib.ST["new"], 10, 0), (89650885, 20, 0),
            (shift.lib.ST["in_work"], 30, 0), (shift.lib.ST["unsorted"], 10, 1), (142, 100, 0), (143, 110, 0)]]
        amo.req.return_value = 200, {"id": shift.lib.PIPELINE_SALES_NEW, "_embedded": {"statuses": stages}}
        self.assertEqual(shift.from_new_stages(amo), {shift.lib.ST["new"], 89650885, shift.lib.ST["in_work"]})
        stages.pop(1)
        with self.assertRaises(RuntimeError):
            shift.from_new_stages(amo)

    def test_polina_rechecks_stage_pipeline_and_owner_before_patch(self):
        amo = Mock()
        lead = dict(id=1, pipeline_id=shift.lib.PIPELINE_SALES_NEW,
                    status_id=89650885, responsible_user_id=shift.lib.USER_POLINA)
        rows = [lead, dict(lead, id=2, status_id=shift.lib.ST["unsorted"]),
                dict(lead, id=3, pipeline_id=shift.lib.PIPELINE_SALES_OLD),
                dict(lead, id=4, pipeline_id=shift.lib.PIPELINE_MKT_NEW),
                dict(lead, id=5, status_id=142), dict(lead, id=6, responsible_user_id=self.off)]
        amo.req.side_effect = [(200, {"id": self.on, "rights": {"is_active": True}}),
                               (200, {"_embedded": {"leads": [{"id": 1}]}})]
        with (patch.object(shift, "by_ids", side_effect=[rows, [dict(lead, responsible_user_id=self.on)]]),
              patch.object(shift, "from_new_stages", return_value={shift.lib.ST["new"], 89650885}),
              patch.object(shift, "roster", return_value=(self.on, "Кристина"))):
            shift.apply_group(amo, "leads", range(1, 7), self.on, shift.lib.USER_POLINA)
        amo.req.assert_called_with("PATCH", "/api/v4/leads", [{"id": 1, "responsible_user_id": self.on}])
        with self.assertRaises(ValueError):
            shift.apply_group(amo, "tasks", [1], self.on, shift.lib.USER_POLINA)

    def test_polina_webhook_moves_only_the_lead(self):
        amo = Mock()
        lead = dict(id=1, pipeline_id=shift.lib.PIPELINE_SALES_NEW,
                    status_id=89650885, responsible_user_id=shift.lib.USER_POLINA)
        with (patch.object(shift, "roster", return_value=(self.on, "Кристина")),
              patch.object(shift, "by_ids", return_value=[dict(lead, responsible_user_id=self.on)]),
              patch.object(shift, "apply_group") as apply):
            for sid in [shift.lib.ST["unsorted"], 142, 143]:
                self.assertIsNone(shift.nudge_lead(amo, dict(lead, status_id=sid)))
            apply.assert_not_called()
            for sid in [shift.lib.ST["new"], 89650885]:
                self.assertEqual(shift.nudge_lead(amo, dict(lead, status_id=sid)), self.on)
                apply.assert_called_once_with(amo, "leads", [1], self.on, shift.lib.USER_POLINA)
                apply.reset_mock()
        amo.req.assert_not_called()

    def test_new_sale_from_polina_is_reassigned_without_changing_stage(self):
        amo = Mock()
        lead = dict(id=7, pipeline_id=shift.lib.PIPELINE_SALES_NEW,
                    status_id=shift.lib.ST["new"], responsible_user_id=shift.lib.USER_POLINA)
        stages = [{"id": shift.lib.ST["new"], "sort": 10, "type": 0}]
        amo.req.side_effect = [(200, {"id": lead["pipeline_id"], "_embedded": {"statuses": stages}}),
                               (200, {"id": self.on, "rights": {"is_active": True}}),
                               (200, {"_embedded": {"leads": [{"id": 7}]}})]
        changed = dict(lead, responsible_user_id=self.on)
        with (patch.object(shift, "roster", return_value=(self.on, "Кристина")),
              patch.object(shift, "by_ids", side_effect=[[lead], [changed], [changed]])):
            self.assertEqual(shift.nudge_lead(amo, lead), self.on)
        amo.req.assert_called_with("PATCH", "/api/v4/leads", [{"id": 7, "responsible_user_id": self.on}])

    def test_inactive_duty_user_blocks_webhook(self):
        amo = Mock()
        amo.req.return_value = 200, {"id": self.on, "rights": {"is_active": False}}
        lead = dict(id=1, pipeline_id=shift.lib.PIPELINE_SALES_NEW,
                    status_id=89650885, responsible_user_id=shift.lib.USER_POLINA)
        with (patch.object(shift, "roster", return_value=(self.on, "Кристина")),
              patch.object(shift, "by_ids", return_value=[lead]),
              patch.object(shift, "from_new_stages", return_value={shift.lib.ST["new"], 89650885})):
            self.assertIsNone(shift.nudge_lead(amo, lead))
        amo.req.assert_called_once_with("GET", f"/api/v4/users/{self.on}")

    def test_poll_filters_polina_and_rejects_unexpected_rows(self):
        amo = Mock()
        lead = dict(id=1, pipeline_id=shift.lib.PIPELINE_SALES_NEW, status_id=89650885,
                    responsible_user_id=shift.lib.USER_POLINA)
        with (patch.object(shift, "from_new_stages", return_value={shift.lib.ST["new"], 89650885}),
              patch.object(shift, "records", return_value=[lead]) as records):
            self.assertEqual(shift.polina_sales(amo), {1})
            query = records.call_args.args[2]
            self.assertIn(f"filter[responsible_user_id][0]={shift.lib.USER_POLINA}", query)
            self.assertIn(f"filter[statuses][0][status_id]={shift.lib.ST['new']}", query)
            self.assertIn("filter[statuses][1][status_id]=89650885", query)
            for bad in [dict(lead, status_id=142), dict(lead, responsible_user_id=self.on),
                        dict(lead, pipeline_id=shift.lib.PIPELINE_SALES_OLD)]:
                records.return_value = [bad]
                with self.assertRaises(RuntimeError):
                    shift.polina_sales(amo)

    def test_periodic_transfer_rechecks_and_batches_only_polina_leads(self):
        amo = Mock()
        amo.req.return_value = 200, {"subdomain": "2my"}
        ids = set(range(1, 52))
        with (patch.object(shift, "amo_client", return_value=amo),
              patch.object(shift, "require_active"),
              patch.object(shift, "roster", return_value=(self.on, "Кристина")),
              patch.object(shift, "polina_sales", side_effect=[ids, ids, set()]),
              patch.object(shift, "plan", return_value={"leads": set()}),
              patch.object(shift, "apply_group") as apply):
            self.assertEqual(shift.run(False), "ok")
            apply.assert_not_called()
            self.assertEqual(shift.run(True), "ok")
            self.assertEqual([c.args for c in apply.call_args_list],
                             [(amo, "leads", group, self.on, shift.lib.USER_POLINA)
                              for group in [list(range(1, 51)), [51]]])

    def test_roster_skips_ambiguous_dates_and_reordered_columns(self):
        day = date(2026, 11, 19)
        row = [roster._serial(day), "чт", True, False]
        header = ["Дата", "День", "Кристина", "Таня"]
        for values in ([header, row, row], [header, row[:2] + [False, False]],
                       [header, row[:2] + [True, True]], [header[:2] + list(reversed(header[2:])), row]):
            with patch.object(roster, "_api", return_value={"values": values}), patch.dict(roster._CACHE):
                self.assertIsNone(roster.duty(day, force=True)[0])


if __name__ == "__main__":
    unittest.main()
