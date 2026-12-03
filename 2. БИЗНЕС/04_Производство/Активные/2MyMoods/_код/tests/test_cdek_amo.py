import copy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cdek_amo as m


UID = '8a9cd305-6736-4d60-8495-722bf652d510'
TRACK = '00123987654'
SENT = 88727602


def order(code='ACCEPTED_AT_PICK_UP_POINT', counts=None):
    rows = [] if counts is None else [{'items': [{'amount': 1, 'delivery_amount': v} for v in counts]}]
    return {'uuid': UID, 'cdek_number': TRACK, 'delivery_point': 'TEST1', 'packages': rows,
            'statuses': [{'code': code, 'date_time': '2026-12-01T10:00:00+03:00', 'name': code}],
            'delivery_detail': {'date': '2026-12-01'}, 'planned_delivery_date': '2026-12-03'}


class Carrier:
    def __init__(self):
        self.data = order()
    def order(self, number):
        if number != self.data['cdek_number']:
            raise m.SyncError('shipment_not_matched')
        return self.data
    def pickup(self, code):
        return code + ', тестовый адрес' if code else ''


class CRM:
    def __init__(self):
        self.leads = {100: {'id': 100, 'pipeline_id': m.SALES, 'status_id': SENT, 'custom_fields_values': [
            {'field_id': m.TRACK, 'values': [{'value': TRACK}]}]}}
        self.writes = []
        self.after_read = None
    def req(self, method, path, body=None):
        if path.startswith('/api/v4/leads?'):
            return 200, {'_embedded': {'leads': [copy.deepcopy(l) for l in self.leads.values() if m.active(l)]}}
        lid = int(path.rsplit('/', 1)[-1])
        if lid not in self.leads:
            return 404, {}
        lead = self.leads[lid]
        if method == 'PATCH':
            self.writes.append(copy.deepcopy(body))
            for f in body.get('custom_fields_values', []):
                lead['custom_fields_values'] = [x for x in lead['custom_fields_values'] if x['field_id'] != f['field_id']]
                if f['values']:
                    lead['custom_fields_values'].append(copy.deepcopy(f))
            if 'status_id' in body:
                lead['status_id'] = body['status_id']
        value = copy.deepcopy(lead)
        if self.after_read and method == 'GET':
            action, self.after_read = self.after_read, None
            action(lead)
        return 200, value


class TestCdekAmo(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        p = patch.object(m, 'ROOT', Path(tmp.name))
        p.start()
        self.addCleanup(p.stop)
        self.api, self.car = CRM(), Carrier()
    def batch(self, full=True, apply=True):
        return m.batch(self.api, self.car, [SENT], full, apply)
    def lead(self):
        return self.api.leads[100]
    def test_fill_and_confirm_handover_once(self):
        self.batch(apply=False)
        self.assertFalse(self.api.writes)
        self.batch()
        self.assertEqual(self.lead()['status_id'], SENT)
        val = m.fields(self.lead())
        self.assertTrue(all(val[k] for k in m.OUTPUT))
        self.assertEqual(m.normalized(m.DATE, val[m.DATE]), '2026-12-03')
        m.enqueue([100,100])
        self.assertEqual(self.batch(False)['actions'], {'unchanged': 1})
        self.assertEqual(len(self.api.writes), 1)
        self.car.data = order('DELIVERED', [1, 0])
        self.batch()
        self.assertEqual(self.lead()['status_id'], m.WON)
        self.assertEqual(m.normalized(m.DATE, m.fields(self.lead())[m.DATE]), '2026-12-01')
        self.batch()
        self.assertEqual(len(self.api.writes), 2)
    def test_legacy_and_lost_remain_in_stage(self):
        self.car.data = order('DELIVERED', [1])
        m.put('hold:100', TRACK)
        self.batch()
        self.assertEqual(self.lead()['status_id'], SENT)
        self.batch()
        self.assertEqual(len(self.api.writes), 1)
        self.assertNotIn('status_id', self.api.writes[0])
        self.lead()['status_id'] = m.LOST
        m.enqueue([100]); self.batch(False)
        self.assertEqual(self.lead()['status_id'], m.LOST)

    def test_removed_waybill_field_in_old_state_is_never_written_or_cleared(self):
        old = 929209
        self.batch()
        self.assertNotIn(old, m.FIELD_TYPES)
        self.assertNotIn(old, [f['field_id'] for f in self.api.writes[0]['custom_fields_values']])
        state = m.get(100)
        state['owned'][str(old)] = TRACK
        state['pending'] = {str(old): TRACK}
        m.put(100, state)
        m.enqueue([100])
        self.assertEqual(self.batch(False)['actions'], {'unchanged': 1})
        self.lead()['custom_fields_values'] = [f for f in self.lead()['custom_fields_values'] if f['field_id'] != m.TRACK]
        self.lead()['custom_fields_values'].append({'field_id': old, 'values':[{'value': TRACK}]})
        m.enqueue([100])
        self.batch(False)
        self.assertNotIn(old, [f['field_id'] for f in self.api.writes[-1]['custom_fields_values']])
    def test_refusal_pickup_locker_bad_evidence(self):
        for code, counts, won in [('NOT_DELIVERED', [0], False), ('POSTOMAT_SEIZED', None, False),
                                   ('POSTOMAT_POSTED', None, False), ('DELIVERED',[0],False),
                                   ('DELIVERED', [2], False), ('POSTOMAT_RECEIVED', None, True)]:
            self.assertEqual(m.delivery(order(code, counts))[2], won)
        data = order()
        data['statuses'].append({'code':'DELIVERED','date_time':'2026-12-02T09:00:00+03:00','name':'Вручен','deleted':True})
        self.assertFalse(m.delivery(data)[2])
    def test_track_changes_and_duplicate(self):
        self.api.leads[101] = dict(copy.deepcopy(self.lead()), id=101)
        self.assertEqual(len(self.batch()['issues']), 2)
        self.assertFalse(self.api.writes)
        del self.api.leads[101]
        self.batch()
        self.lead()['custom_fields_values'][0]['values'][0]['value'] = '0014444444'
        m.enqueue([100])
        self.assertEqual(self.batch(False)['issues'][100], 'shipment_not_matched')
        self.assertEqual(set(m.fields(self.lead())), {m.TRACK})
    def test_temporary_carrier_error_or_crm_change(self):
        self.batch()
        self.car.data = order('DELIVERED', [1])
        with patch.object(self.car, 'order', side_effect=m.SyncError('cdek_http_429')):
            self.assertIn(100, self.batch()['issues'])
        self.assertEqual(len(self.api.writes), 1)
        self.api.after_read = lambda l: l.update(status_id=m.LOST)
        self.assertIn(self.batch()['issues'][100], {'source_changed_during_scan', 'lead_changed_before_write'})
        self.assertEqual(self.lead()['status_id'], m.LOST)
    def test_event_and_foreign_pipeline(self):
        raw = f'account[id]={m.ACCOUNT}&leads[update][0][id]=100&leads[update][0][custom_fields][0][id]={m.TRACK}'
        self.assertEqual(m.event_ids(raw.encode()), {100})
        self.assertEqual(m.event_ids((raw+'&leads[update][0][pipeline_id]=123').encode()), set())
        with self.assertRaises(ValueError):
            m.event_ids(b'account[id]=1&leads[add][0][id]=100')

    def test_forecast_change_and_withdrawal(self):
        self.batch()
        self.car.data['planned_delivery_date'] = '2026-12-05'
        self.batch()
        self.assertEqual(m.normalized(m.DATE, m.fields(self.lead())[m.DATE]), '2026-12-05')
        self.car.data.pop('planned_delivery_date')
        self.batch()
        self.assertNotIn(m.DATE, m.fields(self.lead()))

    def test_wrong_parcel_and_return_are_rejected(self):
        client = m.Carrier()
        for data in [dict(order(), is_return=True), dict(order(), is_client_return=True),
                     dict(order(), cdek_number='002222222'), dict(order(), uuid='invalid')]:
            with patch.object(client, 'fetch', return_value={'entity':data}), self.assertRaises(m.SyncError):
                client.order(TRACK)

    def test_historical_delivery_cannot_close_a_new_unrelated_sale(self):
        self.lead()['created_at'] = 1893456000
        self.car.data = order('DELIVERED', [1])
        self.batch()
        self.assertEqual(self.lead()['status_id'], SENT)
        self.assertEqual(m.get(100)['error'], 'delivery_predates_lead')

    def test_document_authorization_and_refresh(self):
        self.batch()
        class Handler:
            path=m.PREFIX+'/doc/100/'+UID+'/barcode'
            auth=False
            def _authed(h):return h.auth
            def _send(h,code,body,*args):h.code,h.body=code,body
            def _json(h,code,body):h.code,h.body=code,body
        h=Handler()
        m.route(h,'GET'); self.assertEqual(h.code,401)
        class Print:
            def fetch(self,path,body=None,pdf=False):
                if body:return {'entity':{'uuid':UID}}
                if pdf:return b'%PDF-1.7 fixture'
                return {'entity':{'statuses':[{'code':'READY'}]}}
        with patch.object(m,'amo_client',return_value=self.api),patch.object(m,'Carrier',return_value=Print()):
            h.auth=True; m.route(h,'GET')
            self.assertEqual((h.code,h.body[:5]),(200,b'%PDF-'))
            self.lead()['custom_fields_values'][0]['values'][0]['value']='0000099'
            m.route(h,'GET');self.assertEqual(h.code,404)

    def test_existing_links_migrate_once_without_moving_a_historical_sale(self):
        self.car.data = order('DELIVERED', [1])
        m.put('hold:100', TRACK)
        self.batch()
        state = m.get(100)
        for kind, fid in m.DOCUMENT_FIELDS.items():
            old = f'{m.BASE}{m.PREFIX}/doc/100/{UID}/{kind}'
            state['owned'][str(fid)] = old
            row = next(r for r in self.lead()['custom_fields_values'] if r['field_id'] == fid)
            row['values'][0]['value'] = old
        m.put(100, state)
        m.enqueue([100])
        self.assertEqual(self.batch(False)['actions'], {'fields': 1})
        patch_body = self.api.writes[-1]
        self.assertEqual(set(patch_body), {'custom_fields_values'})
        self.assertEqual({r['field_id'] for r in patch_body['custom_fields_values']}, {m.INVOICE, m.BARCODE})
        self.assertEqual(self.batch()['actions'], {'unchanged': 1})
        self.assertEqual(self.lead()['status_id'], SENT)

    def test_forwarded_links_work_only_for_the_current_number_field_and_document(self):
        self.batch()
        urls = m.fields(self.lead())
        class Guest:
            headers = {'Host': m.DOCUMENT_HOST}
            def _send(h, code, body, *args): h.code, h.body = code, body
            def _json(h, code, body): h.code, h.body = code, body
        guest = Guest()
        def open_link(url):
            guest.path = m.PREFIX + m.urllib.parse.urlsplit(url).path
            self.assertTrue(m.route(guest, 'GET'))
            return guest.code
        with patch.object(m, 'amo_client', return_value=self.api) as crm_client, patch.object(m, 'printed', return_value=b'%PDF-fixture'):
            self.assertEqual(open_link(urls[m.INVOICE].replace('invoice.pdf', 'barcode.pdf')), 404)
            crm_client.assert_not_called()
            for fid in (m.INVOICE, m.BARCODE):
                self.assertEqual(open_link(urls[fid]), 200)
                self.assertEqual(guest.body, b'%PDF-fixture')
            self.assertEqual(len(self.api.writes), 1)
            self.lead()['status_id'] = m.WON
            self.assertEqual(open_link(urls[m.INVOICE]), 200)
            self.lead()['status_id'] = SENT
            self.lead()['custom_fields_values'][0]['values'][0]['value'] = '0014444444'
            self.assertEqual(open_link(urls[m.INVOICE]), 404)
            self.car.data['cdek_number'] = '0014444444'
            self.car.data['uuid'] = '73d278aa-a8dc-4fb8-bf1a-211677387550'
            self.batch()
            self.assertEqual(open_link(urls[m.BARCODE]), 404)
            new_link = m.fields(self.lead())[m.BARCODE]
            self.assertEqual(open_link(new_link), 200)
            row = next(r for r in self.lead()['custom_fields_values'] if r['field_id'] == m.BARCODE)
            row['values'].clear()
            self.assertEqual(open_link(new_link), 404)

    def test_pending_print_is_reused_and_pdf_is_not_written_to_disk(self):
        from unittest.mock import Mock
        carrier = Mock()
        carrier.fetch.side_effect = [
            {'entity': {'uuid': UID}}, {'entity': {'statuses': [{'code': 'PROCESSING'}]}},
            {'entity': {'statuses': [{'code': 'READY'}]}}, b'%PDF-body', b'%PDF-body',
            m.SyncError('cdek_http_404'),
        ]
        self.assertIsNone(m.printed(carrier, UID, 'invoice'))
        self.assertEqual(m.printed(carrier, UID, 'invoice'), b'%PDF-body')
        self.assertEqual(m.printed(carrier, UID, 'invoice'), b'%PDF-body')
        self.assertIsNone(m.printed(carrier, UID, 'invoice'))
        self.assertFalse(m.get('print:' + UID + ':invoice'))
        self.assertEqual(list(m.ROOT.glob('*.pdf')), [])


if __name__ == '__main__':
    unittest.main()
