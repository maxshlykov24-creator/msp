import copy
import io
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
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
            group = list(self.leads.values())
            if 'query=' not in path:
                if '[status_id]=142' in path:
                    field = 'updated_at' if '[updated_at]' in path else 'closed_at'
                    since = int(path.split(f'[{field}][from]=')[1].split('&')[0])
                    group = [l for l in group if l['status_id'] == m.WON and l.get(field, 0) >= since]
                else:
                    group = [l for l in group if m.active(l)]
            return 200, {'_embedded': {'leads': copy.deepcopy(group)}}
        lid = int(path.split('?')[0].rsplit('/', 1)[-1])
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
    def test_poll_checkpoint_and_missing_track_coverage(self):
        self.lead()['custom_fields_values'] = [
            {'field_id': m.SHIPPING_METHOD, 'values': [{'value': 'СДЭК'}]}]
        result = self.batch()
        self.assertEqual(m.get('missing_tracks'), [100])
        slot = result['at'] // m.POLL_SECONDS
        m.record_poll(slot, result)
        m.record_poll(slot, result)
        self.assertEqual(len(m.poll_status()['history']), 1)
        with patch.object(m.time, 'time', return_value=result['at'] + 1800):
            self.assertTrue(m.poll_status()['overdue'])
        self.lead()['custom_fields_values'][0]['values'][0]['value'] = 'Самовывоз'
        self.batch()
        self.assertEqual(m.get('missing_tracks'), [])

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

    def handover_api(self, code=202, talks=None):
        self.lead()['custom_fields_values'].append(
            {'field_id': m.SHIPPING_METHOD, 'values': [{'value': 'СДЭК'}]}
        )
        self.lead()['_embedded'] = {'contacts': [{'id': 101, 'is_main': True}]}
        clock = patch.object(m.time, 'time', return_value=1796108460)
        clock.start()
        self.addCleanup(clock.stop)
        self.person = {
            'id': 101,
            'first_name': 'Имя',
            'custom_fields_values': [
                {'field_id': 928609, 'field_code': 'PHONE', 'values': [{'value': '+70000000000'}]},
                {'field_id': 936125, 'values': [{'value': '12345678'}]},
            ],
        }
        self.notes = []
        calls = []
        original = self.api.req

        def request(method, path, body=None):
            if path.startswith('/api/v4/contacts/101'):
                return 200, self.person
            if '/notes' in path:
                return 200, {'_embedded': {'notes': self.notes}}
            if path.startswith('/api/v4/events?'):
                self.assertIn('filter[entity][]=contact&filter[entity_id][]=101', path)
                incoming = 'filter[type]=incoming_chat_message' in path
                row = {
                    'id': 'a',
                    'type': 'incoming_chat_message',
                    'entity_type': 'lead',
                    'entity_id': 100,
                    'created_at': 1796000000,
                    'value_after': [
                        {'message': {'id': 'first', 'talk_id': 8, 'origin': 'instagram_business'}}
                    ],
                }
                return 200, {'_embedded': {'events': [row] if incoming else []}}
            if path.startswith('/api/v4/chats/templates/'):
                return 200, {
                    'account_id': m.ACCOUNT,
                    'name': m.HANDOVER_NAME,
                    'content': 'Здравствуйте, {{contact.first_name}}!\n\nТекст',
                }
            if path.startswith('/api/v4/talks?'):
                self.assertIn('contact_id]=101', path)
                return 200, {
                    '_embedded': {
                        'talks': talks
                        if talks is not None
                        else [
                            {
                                'contact_id': 101,
                                'chat_id': 'existing',
                                'entity_type': 'lead',
                                'entity_id': 100,
                                'talk_id': 8,
                                'created_at': 1795000000,
                                'source_id': 23496967,
                                'origin': 'instagram_business',
                            }
                        ]
                    }
                }
            if path == '/api/v4/bots/555/run':
                self.assertEqual(method, 'POST')
                calls.append(body)
                return code, {}
            return original(method, path.removesuffix('?with=contacts'), body)

        self.api.req = request
        m.put('handover_bot', {'id': 555, 'since': 1, 'mode': 'live'})
        return calls

    def close_order(self):
        now = int(m.time.time())
        self.lead().update(status_id=m.WON, closed_at=now - 3600, updated_at=now)

    def test_closed_before_delivery_discovered_without_webhook_and_watched_until_handover(self):
        calls = self.handover_api()
        self.close_order()
        self.batch()
        self.assertTrue(m.get(100)['watch'])
        self.assertFalse(calls)
        self.lead()['updated_at'] -= 3600
        self.car.data = order('DELIVERED', [1])
        self.batch()
        self.assertFalse(m.get(100)['watch'])
        self.assertEqual(m.fields(self.lead())[m.STATUS], 'DELIVERED')
        self.assertTrue(all('status_id' not in w for w in self.api.writes))
        m.dispatch_handovers(self.api)
        m.enqueue([100, 100])
        self.batch(False)
        self.batch()
        m.dispatch_handovers(self.api)
        self.assertEqual(len(calls), 1)

    def test_shared_track_uses_sibling_chat_and_only_one_reservation(self):
        calls = self.handover_api()
        self.close_order()
        self.api.leads[99] = dict(copy.deepcopy(self.lead()), id=99)
        self.car.data = order('DELIVERED', [1])
        self.batch()
        self.assertEqual(m.get('handover:' + UID)['lead'], 99)
        m.dispatch_handovers(self.api)
        self.assertEqual(m.get('handover:' + UID)['lead'], 100)
        self.assertEqual(calls, [{'entity_id': 100, 'entity_type': 'leads'}])
        m.enqueue([99, 100])
        self.batch(False)
        m.dispatch_handovers(self.api)
        self.assertEqual(len(calls), 1)
        self.assertFalse(any('status_id' in w for w in self.api.writes))

    def test_same_track_different_owners_prevent_send_even_after_queueing(self):
        calls = self.handover_api()
        self.close_order()
        self.car.data = order('DELIVERED', [1])
        self.batch()
        self.api.leads[99] = dict(copy.deepcopy(self.lead()), id=99,
                                  _embedded={'contacts': [{'id': 102}]})
        m.dispatch_handovers(self.api)
        self.assertEqual(m.get('handover:' + UID)['reason'], 'shared_track_conflict')
        self.assertFalse(calls)

    def test_reservation_survives_different_uuid_and_different_deal(self):
        calls = self.handover_api()
        self.close_order()
        self.car.data = order('DELIVERED', [1])
        m.put('handover:prior', {'lead': 88, 'number': TRACK, 'state': 'delivered'})
        self.batch()
        m.dispatch_handovers(self.api)
        self.assertIsNone(m.get('handover:' + UID))
        self.assertFalse(calls)

    def test_closed_historical_or_cancelled_never_gets_message_or_patch(self):
        calls = self.handover_api()
        self.close_order()
        self.car.data = order('DELIVERED', [1])
        m.put('handover_bot', {'mode': 'live', 'id': 555, 'since': 1796108461})
        self.batch()
        self.assertEqual(m.get(100)['finished'], TRACK)
        self.lead()['status_id'] = m.LOST
        m.enqueue([100])
        self.batch(False)
        m.dispatch_handovers(self.api)
        self.assertIsNone(m.get('handover:' + UID))
        self.assertFalse(self.api.writes or calls)

    def test_closed_confirmed_without_field_change_reserves_once(self):
        calls = self.handover_api()
        self.close_order()
        self.car.data = order('DELIVERED', [1])
        with patch.object(m, 'desired', return_value=(UID, 1796108400, {m.DATE: ''})):
            self.batch()
        self.assertFalse(self.api.writes)
        m.dispatch_handovers(self.api)
        self.assertEqual(len(calls), 1)

    def test_event_close_during_transit_does_not_drop_watch(self):
        self.handover_api()
        self.batch()
        self.close_order()
        m.enqueue([100])
        self.batch(False)
        self.assertTrue(m.get(100)['watch'])
        self.assertEqual(m.get(100)['stage'], m.WON)
        self.assertEqual(self.lead()['status_id'], m.WON)

    def test_absent_method_requires_real_track_explicit_other_method_stays_excluded(self):
        calls = self.handover_api()
        self.close_order()
        self.car.data = order('DELIVERED', [1])
        self.lead()['custom_fields_values'][-1]['values'][0]['value'] = 'Самовывоз'
        self.batch()
        self.assertFalse(self.api.writes)
        self.lead()['custom_fields_values'].pop()
        m.enqueue([100])
        self.batch(False)
        m.dispatch_handovers(self.api)
        self.assertEqual(len(calls), 1)

    def test_missing_telegram_id_requires_confirmed_carrier_recipient(self):
        self.handover_api()
        self.close_order()
        self.person['custom_fields_values'].pop()
        self.car.data = order('DELIVERED', [1])
        self.batch()
        self.car.data['recipient'] = {'phones': [{'number': '+70000000000'}]}
        hist = {'source': m.TG, 'lead': 100, 'talk': 8, 'message': 'msg'}
        with patch.object(m, 'talk_history', return_value=hist), patch.object(
            m, 'Carrier', return_value=self.car
        ), patch.object(m, 'wz_request', return_value=(201, {'messageId': UID})) as send:
            self.assertFalse(m.recipient_matches('handover:' + UID, {'number': TRACK}, '70000000001'))
            self.assertFalse(m.recipient_matches('handover:different', {'number': TRACK}, '70000000000'))
            m.dispatch_handovers(self.api)
            m.dispatch_handovers(self.api)
            self.assertEqual(send.call_count, 1)
            self.assertEqual(send.call_args.args[2]['phone'], '70000000000')
            self.assertNotIn('chatId', send.call_args.args[2])
            m.record_receipts({'statuses': [{'messageId': UID, 'status': 'delivered'}]})
            m.next_attempt(self.api, 'handover:' + UID, m.get('handover:' + UID))
            self.assertEqual(m.get('handover:' + UID)['state'], 'delivered')

    def test_message_created_before_verified_talk(self):
        self.handover_api()
        old = self.api.req
        def delayed(method, path, body=None):
            code, data = old(method, path, body)
            if '/talks?' in path:
                data['_embedded']['talks'][0]['created_at'] = 1796000001
            if '/events?' in path:
                start = int(path.split('[from]=')[1].split('&')[0])
                self.assertLessEqual(start, 1796000000)
            return code, data
        self.api.req = delayed
        self.assertEqual(m.talk_history(self.api, 100, 101)['talk'], 8)

    def test_confirmed_handover_sends_only_once_to_the_verified_contact(self):
        calls = self.handover_api()
        self.car.data = order('DELIVERED', [1, 0])
        self.batch(apply=False)
        m.dispatch_handovers(self.api)
        self.assertEqual(calls, [])
        self.batch()
        self.assertEqual(m.get('handover:' + UID)['state'], 'ready')
        m.dispatch_handovers(self.api)
        m.enqueue([100])
        self.batch(False)
        self.batch()
        m.dispatch_handovers(self.api)
        self.assertEqual(calls, [{'entity_id': 100, 'entity_type': 'leads'}])
        self.assertEqual(m.get('handover:' + UID)['state'], 'waiting')

    def test_no_messages_on_held_manual_historical_or_failed_delivery(self):
        calls = self.handover_api()
        for status in ('ACCEPTED_AT_PICK_UP_POINT', 'NOT_DELIVERED'):
            self.car.data = order(status, [0])
            self.batch()
        m.put('hold:100', TRACK)
        self.car.data = order('DELIVERED', [1])
        self.batch()
        m.put('hold:100', '')
        m.put('handover_bot', {'id': 555, 'since': 1893456000})
        self.batch()
        self.assertEqual(self.lead()['status_id'], m.WON)
        m.put('handover_bot', {'id': 555, 'since': 1, 'mode': 'live'})
        m.enqueue([100])
        self.batch(False)
        m.dispatch_handovers(self.api)
        self.assertIsNone(m.get('handover:' + UID))
        self.assertFalse(calls)

    def test_unknown_post_is_never_repeated_across_worker_restarts(self):
        calls = self.handover_api(code=0)
        self.car.data = order('DELIVERED', [1])
        self.batch()
        m.dispatch_handovers(self.api)
        self.assertEqual(m.get('handover:' + UID)['state'], 'needs_review')
        m.dispatch_handovers(self.api)
        self.assertEqual(len(calls), 1)

    def test_contact_without_previous_supported_chat_is_skipped(self):
        calls = self.handover_api(
            talks=[{'contact_id': 101, 'chat_id': 'other', 'source_id': 42, 'origin': 'email'}]
        )
        self.car.data = order('DELIVERED', [1])
        self.batch()
        m.dispatch_handovers(self.api)
        self.assertFalse(calls)
        self.assertEqual(m.get('handover:' + UID)['reason'], 'no_previous_chat')

    def test_lost_stage_response_does_not_start_a_message(self):
        calls = self.handover_api()
        self.car.data = order('DELIVERED', [1])
        original = self.api.req

        def dropped(method, path, body=None):
            result = original(method, path, body)
            return (0, {}) if method == 'PATCH' else result

        self.api.req = dropped
        self.batch()
        self.assertEqual(self.lead()['status_id'], m.WON)
        m.dispatch_handovers(self.api)
        self.assertFalse(calls)
        self.assertEqual(m.get('handover:' + UID)['state'], 'stage_pending')

    def test_script_uses_one_last_active_chat_and_name_fallback(self):
        body = 'Здравствуйте, {{contact.first_name}}!\n\nТекст'
        with patch.object(
            m, 'crm', return_value={'name': m.HANDOVER_NAME, 'account_id': m.ACCOUNT, 'content': body}
        ):
            script = m.handover_script(self.api)
        conditions = [op['params'] for op in script['0']['question'] if op['handler'] == 'condition']
        self.assertEqual([c['operation'] for c in conditions], ['!=', '='])
        parts = [c['result'][0]['params'] for c in conditions]
        self.assertEqual([p['message']['text'] for p in parts], [body, 'Здравствуйте!\n\nТекст'])
        for part in parts:
            self.assertEqual(
                part['recipient'], {'type': 'main_contact', 'way_of_communication': 'last_active'}
            )
            self.assertEqual({c['id'] for c in part['channels']}, {m.IG})

    def test_fallback_requires_two_separate_terminal_refusals(self):
        self.handover_api()
        self.car.data = order('DELIVERED', [1])
        self.batch()
        m.dispatch_handovers(self.api)
        key = 'handover:' + UID
        job = m.get(key)
        m.next_attempt(self.api, key, job)
        self.assertEqual(m.get(key)['state'], 'waiting')
        self.notes = [
            {
                'id': 88,
                'created_by': 0,
                'created_at': job['started_at'],
                'entity_id': 100,
                'params': {'text': m.IG_REFUSAL},
            }
        ]
        m.next_attempt(self.api, key, m.get(key))
        self.assertEqual(m.get(key)['state'], 'reserve_tg')
        with patch.object(m, 'wz_request', return_value=(201, {'messageId': UID})) as send:
            m.next_attempt(self.api, key, m.get(key))
            self.assertEqual(send.call_args.args[2]['phone'], '70000000000')
        m.record_receipts(
            {
                'statuses': [
                    {'messageId': UID, 'status': 'error', 'error': {'error': 'CONTACT_CAN_NOT_CREATE'}}
                ]
            }
        )
        m.next_attempt(self.api, key, m.get(key))
        self.assertEqual(m.get(key)['state'], 'reserve_wa')
        m.put('wa-consent:101', '70000000000')
        wa_id = '00000000-0000-4000-8000-111111111111'

        def early_receipt(method, path, data):
            m.record_receipts({'statuses': [{'messageId': wa_id, 'status': 'delivered'}]})
            return 201, {'messageId': wa_id}

        with patch.object(m, 'wz_request', side_effect=early_receipt) as send:
            m.next_attempt(self.api, key, m.get(key))
            m.next_attempt(self.api, key, m.get(key))
            m.dispatch_handovers(self.api)
            self.assertEqual(send.call_count, 1)
        self.assertEqual(m.get(key)['state'], 'delivered')

    def test_instagram_refusal_then_telegram_read_finishes_without_whatsapp(self):
        self.handover_api()
        self.car.data = order('DELIVERED', [1])
        self.batch()
        m.dispatch_handovers(self.api)
        key = 'handover:' + UID
        job = m.get(key)
        note = {'id': 91, 'entity_id': 100, 'created_at': job['started_at'], 'params': {'text': m.IG_REFUSAL}}
        self.notes = [dict(note, created_by=123)]
        m.next_attempt(self.api, key, job)
        self.assertEqual(m.get(key)['state'], 'waiting')
        self.notes = [dict(note, created_by=0)]
        m.capture_amo_outgoing({
            'contact_id': 101, 'element_id': 100, 'element_type': 2, 'talk_id': job['history']['talk'],
            'author': {'type': 'bot'}, 'created_at': job['started_at'], 'id': 'amo-bot-message',
            'origin': 'instagram_business',
            'text': 'Здравствуйте! Надеемся, ваше новое изделие 2MY. Очень ценно. команда 2MY',
        })
        m.next_attempt(self.api, key, m.get(key))
        with patch.object(m, 'wz_request', return_value=(201, {'messageId': UID})) as sender:
            m.next_attempt(self.api, key, m.get(key))
            m.record_receipts({'statuses': [{'messageId': UID, 'status': 'read'}]})
            m.next_attempt(self.api, key, m.get(key))
            m.dispatch_handovers(self.api)
        self.assertEqual(sender.call_count, 1)
        job = m.get(key)
        self.assertEqual(job['state'], 'delivered')
        self.assertEqual(job['attempts'][str(m.IG)]['amo_message_id'], 'amo-bot-message')
        self.assertEqual(job['attempts'][str(m.IG)]['refusal_note'], 91)
        self.assertNotIn(str(m.WA), job['attempts'])

    def test_receiver_error_echo_does_not_mark_manual_send(self):
        key = 'handover:' + UID
        m.put(key, {'state': 'waiting', 'message_id': UID})
        body = {'messages': [{
            'isEcho': True, 'messageId': UID, 'channelId': m.WZ_CHANNELS[m.TG], 'chatId': '1166',
            'status': 'error', 'error': {'error': 'CONTACT_CAN_NOT_CREATE'},
            'text': 'Здравствуйте! Надеемся, ваше новое изделие 2MY. Очень ценно. команда 2MY',
        }]}
        m.record_receipts(body)
        self.assertIsNone(m.get(m.echo_key('wz', '1166')))
        self.assertEqual(m.get('receipt:' + UID)['code'], 'CONTACT_CAN_NOT_CREATE')

    def test_second_unresolved_instagram_attempt_is_held(self):
        self.handover_api()
        m.put('handover:prior', {'state': 'needs_review', 'channel': m.IG, 'lead': 100})
        self.car.data = order('DELIVERED', [1])
        self.batch()
        key = 'handover:pilot-another'
        m.put(key, {'state': 'ready', 'lead': 100})
        self.assertFalse(m.move_notice(key, 100, 'ready', 'requesting', channel=m.IG, started_at=1796108460))
        self.assertEqual(m.get(key)['reason'], 'other_unresolved_instagram_attempt')

    def test_missing_phone_and_ambiguous_telegram_refusal(self):
        self.handover_api()
        self.car.data = order('DELIVERED', [1])
        self.batch()
        m.dispatch_handovers(self.api)
        key = 'handover:' + UID
        job = m.get(key)
        with patch.object(m, 'wz_request') as send:
            self.person['custom_fields_values'] = []
            m.move_notice(key, 100, 'waiting', 'reserve_tg', phone=None)
            m.next_attempt(self.api, key, m.get(key))
            self.assertEqual(m.get(key)['reason'], 'no_verified_phone')
            self.assertFalse(send.called)
        m.put(key, dict(job, state='waiting', channel=m.TG, reserve=True, message_id=UID))
        m.record_receipts(
            {'statuses': [{'messageId': UID, 'status': 'error', 'error': {'error': 'UNAVAILABLE'}}]}
        )
        m.next_attempt(self.api, key, m.get(key))
        self.assertEqual(m.get(key)['state'], 'needs_review')

    def test_webhook_persists_before_ack_and_can_retry_after_db_error(self):
        import webhook_server as hook
        req = Mock(path='/wazzup/test', headers={'Content-Length': '15'})
        events = []
        req._send.side_effect = lambda status, body: events.append(status)
        raw = b'{"statuses":[]}'
        with patch.object(hook, 'token', return_value='test'), patch.object(
            m, 'record_receipts', side_effect=sqlite3.OperationalError('busy')
        ):
            req.rfile = io.BytesIO(raw)
            hook.Handler.do_POST(req)
        with patch.object(hook, 'token', return_value='test'), patch.object(
            m, 'record_receipts', side_effect=lambda body: events.append('saved')
        ):
            req.rfile = io.BytesIO(raw)
            hook.Handler.do_POST(req)
        self.assertEqual(events, [503, 'saved', 200])

    def test_bot_echo_and_manual_template_do_not_promote_fresh_deals(self):
        import wazzup_in
        import webhook_server as hook
        self.handover_api()
        self.car.data = order('DELIVERED', [1])
        self.batch()
        m.dispatch_handovers(self.api)
        key = 'handover:' + UID
        job = m.get(key)
        template = 'Здравствуйте! Надеемся, ваше новое изделие 2MY. Для нас очень ценно ваше мнение. команда 2MY'
        row = {'text': template, 'id': 'msg', 'element_id': 100, 'element_type': 2,
               'contact_id': 101, 'talk_id': job['history']['talk'], 'created_at': job['started_at'],
               'origin': 'instagram_business'}
        fields = {'outgoing_message[add][0][author][type]': 'bot', 'outgoing_message[add][0][author][user_id]': '0'}
        author = hook.parse_outgoing(m.urllib.parse.urlencode(fields).encode(), 'application/x-www-form-urlencoded')[0]['author']
        m.capture_amo_outgoing(dict(row, author=author))
        self.assertEqual(m.get(key)['amo_message_id'], 'msg')
        self.assertIsNone(m.get(m.echo_key('amo', 100)))
        m.capture_amo_outgoing(dict(row, author={'type': 'user', 'user_id': 9}))
        self.assertIsNotNone(m.get(m.echo_key('amo', 100)))
        with patch.object(wazzup_in, '_reply_wazzup') as reply, patch.object(wazzup_in.lib, 'Amo') as crm:
            wazzup_in.handle_body({'messages': [dict(row, status='sent', isEcho=True)]})
            wazzup_in.reply_from_amo(row)
            reply.assert_not_called()
            crm.assert_not_called()

    def test_late_telegram_receipt_cancels_whatsapp_and_preserves_attempts(self):
        self.handover_api()
        key = 'handover:' + UID
        m.put(key, {'lead': 100, 'contact': 101, 'state': 'reserve_wa', 'channel': m.TG,
                    'started_at': 1796108400, 'handed_at': 1796108300,
                    'message_id': UID, 'reason': 'CONTACT_CAN_NOT_CREATE'})
        m.record_receipts({'statuses': [{'messageId': UID, 'status': 'delivered'}]})
        self.assertFalse(m.move_notice(key, 100, 'reserve_wa', 'requesting', channel=m.WA, started_at=1796108460))
        job = m.get(key)
        self.assertEqual((job['state'], job['channel'], job['message_id']), ('needs_review', m.TG, UID))
        self.assertEqual(job['attempts'][str(m.TG)]['reason'], 'CONTACT_CAN_NOT_CREATE')
        self.assertNotIn(str(m.WA), job['attempts'])
        m.next_attempt(self.api, key, job)
        self.assertEqual(m.get(key)['state'], 'delivered')

    def test_delayed_native_refusal_is_only_used_within_handover_deadline(self):
        self.handover_api()
        self.car.data = order('DELIVERED', [1])
        self.batch()
        m.dispatch_handovers(self.api)
        key = 'handover:' + UID
        job = m.get(key)
        m.move_notice(key, 100, 'waiting', 'needs_review', reason='instagram_receipt_unconfirmed')
        self.notes.append({'id': 7, 'entity_id': 100, 'created_by': 0, 'created_at': job['started_at'],
                           'params': {'text': m.IG_REFUSAL}})
        with patch.object(m.time, 'time', return_value=job['handed_at'] + m.NOTICE_AGE + 1):
            m.next_attempt(self.api, key, m.get(key))
        self.assertEqual(m.get(key)['state'], 'needs_review')
        m.next_attempt(self.api, key, m.get(key))
        self.assertEqual(m.get(key)['state'], 'reserve_tg')

    def test_missing_track_note_reconciles_a_lost_response_without_repeating_post(self):
        lead = self.lead()
        lead['custom_fields_values'] = [{'field_id': m.SHIPPING_METHOD, 'values': [{'value': 'СДЭК'}]}]
        m.put('missing_tracks', [100])
        notes = []
        def request(api, method, path, body=None):
            if method == 'POST':
                notes.append(body[0])
                raise OSError('response lost')
            return {'_embedded': {'notes': notes}}
        with patch.object(m, 'fresh', return_value=lead), patch.object(m, 'crm', side_effect=request):
            with self.assertRaises(OSError):
                m.report_missing_tracks(self.api)
            with patch.object(m.time, 'time', return_value=m.time.time() + 601):
                m.report_missing_tracks(self.api)
                m.report_missing_tracks(self.api)
        self.assertEqual(len(notes), 1)
        self.assertTrue(m.get('missing-track-note:100')['recorded'])

    def test_neighbouring_deal_is_not_proof_of_conversation(self):
        self.handover_api(
            talks=[
                {
                    'contact_id': 101,
                    'entity_id': 99,
                    'entity_type': 'lead',
                    'talk_id': 8,
                    'chat_id': 'other',
                    'source_id': m.IG,
                    'origin': 'instagram_business',
                }
            ]
        )
        self.car.data = order('DELIVERED', [1])
        self.batch()
        m.dispatch_handovers(self.api)
        self.assertEqual(m.get('handover:' + UID)['reason'], 'no_previous_chat')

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
