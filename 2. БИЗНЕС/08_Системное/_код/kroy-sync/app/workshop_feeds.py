"""Read accepted workshop shipments. No marketplace or warehouse writes."""
import json
import time
from collections import Counter
from datetime import date, datetime, timedelta
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.orm import Session

from .db import Entity, now, transaction
from .order_feed import index
from .service import require


MSK = ZoneInfo('Europe/Moscow')
SOURCES = {'ozon-fbs': 'Ozon FBS', 'wb-fbs': 'Wildberries FBS',
           'wb-fbo': 'Wildberries FBW', 'ozon-fbo': 'Ozon FBO'}


class SourceError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Reader:
    def __init__(self, source, env):
        self.source = source
        self.host = {'wb-fbs': 'marketplace-api.wildberries.ru', 'wb-fbo': 'supplies-api.wildberries.ru',
                     'ozon-fbo': 'api-seller.ozon.ru'}.get(source)
        self.headers = ({'Authorization': env['WB_TOKEN']} if source.startswith('wb') else
                        {'Client-Id': env['OZON_CLIENT_ID'], 'Api-Key': env['OZON_API_KEY']})
        self.opener = build_opener(NoRedirect)
        self.last = 0.0

    def read(self, path, body=None, **params):
        url = 'https://' + self.host + path + ('?' + urlencode(params) if params else '')
        request = Request(url, data=json.dumps(body).encode() if body is not None else None,
                          headers={**self.headers, 'Content-Type': 'application/json'})
        for attempt in range(5):
            time.sleep(max(0, self.last + 2.2 - time.monotonic()))
            self.last = time.monotonic()
            try:
                with self.opener.open(request, timeout=20) as response:
                    return json.load(response)
            except HTTPError as err:
                if err.code == 403 and self.source == 'wb-fbo':
                    raise SourceError('WB отклонил чтение поставок. Проверь категорию «Поставки» у ключа.') from None
                if err.code == 429 and attempt < 4:
                    delay = err.headers.get('Retry-After') or err.headers.get('X-Ratelimit-Retry') or '0'
                    if delay.isdigit() and int(delay) <= 65:
                        time.sleep(max(int(delay)+1, 5*(2**attempt)))
                        continue
                raise SourceError('HTTP '+str(err.code)+' при чтении '+path+'. Повтори загрузку позже.') from None


def day(value):
    if not value:
        return ''
    if len(value) == 10:
        return date.fromisoformat(value).isoformat()
    stamp = datetime.fromisoformat(value.replace('Z','+00:00'))
    if stamp.tzinfo is None:
        raise SourceError('Площадка вернула дату без часового пояса.')
    return stamp.astimezone(MSK).date().isoformat()


class ShipmentRows:
    def __init__(self, month):
        self.month = month
        self.counts = Counter()
        self.problems = Counter()
        self.unidentified = 0

    def add(self, when, reference, item, units):
        if not when.startswith(self.month) or not reference or type(units) is not int or units < 0:
            raise SourceError('Некорректная дата или количество в приёмке.')
        if units and not item:
            self.problems['Единиц без однозначной связи с изделием'] += units
        elif units:
            self.counts[when, str(reference), item] += units

    def result(self):
        return {'rows': [dict(effective_date=d, reference=r, item_id=i, quantity=n)
                         for (d,r,i),n in sorted(self.counts.items())],
                'issues': dict(self.problems), 'unidentified': self.unidentified}


def linked(lookups, barcode, sku=None):
    codes, skus, _ = lookups
    ids = set(codes.get(str(barcode or ''), ())) | set(skus.get(str(sku or ''), ()))
    return next(iter(ids)) if len(ids) == 1 else None


def ozon_fbs(engine, rows):
    # handed_at is the actual delivering_date; shipment_due is the planned date.
    from .workshop import month_bounds
    start, end = month_bounds(rows.month)
    begin = datetime.fromisoformat(start).replace(tzinfo=MSK)
    finish = datetime.fromisoformat(end).replace(tzinfo=MSK) + timedelta(days=1)
    from datetime import timezone
    handed = Entity.data['handed_at'].as_string()
    query = select(Entity.data).where(Entity.kind=='market_order', Entity.data['platform'].as_string()=='ozon',
            Entity.data['scheme'].as_string()=='fbs', handed>=begin.astimezone(timezone.utc).isoformat(),
            handed<finish.astimezone(timezone.utc).isoformat())
    with Session(engine) as s:
        state = s.get(Entity,'order-sync:ozon-fbs')
        if not state or state.data.get('state')!='ready':
            rows.problems['Обновление отправлений Ozon FBS не подтверждено'] += 1
        history = s.get(Entity,'order-sync:ozon-history-fbs')
        coverage = (history.data.get('history_from') or history.data.get('cursor')) if history else None
        if not coverage or str(coverage)[:10] > start:
            rows.problems['Начало периода требует сверки с актом Ozon'] += 1
        for order in s.scalars(query):
            if not order.get('lines'):
                rows.problems['Отправлений без состава'] += 1
            for line in order.get('lines',[]):
                rows.add(day(order['handed_at']),order['external_id'],line.get('item_id'),line['quantity'])


def wb_fbs(engine, rows, reader):
    cursor, seen, supplies, orders_seen = 0, set(), set(), set()
    while cursor not in seen:
        seen.add(cursor)
        page = reader.read('/api/v3/supplies', limit=1000, next=cursor)
        for supply in page['supplies']:
            sid = supply['id']
            if sid in supplies: raise SourceError('Повтор поставки WB при чтении списка.')
            supplies.add(sid)
            when = day(supply.get('scanDt'))
            if not when and day(supply.get('closedAt')).startswith(rows.month):
                rows.problems['Закрытых поставок без даты сканирования WB'] += 1
            if not when.startswith(rows.month): continue
            info = reader.read('/api/marketplace/v3/supplies/'+quote(sid,safe='')+'/order-ids')
            ids = list(map(str,info['orderIds']))
            if len(ids)!=len(set(ids)) or orders_seen.intersection(ids): raise SourceError('Повтор сборочного задания WB.')
            orders_seen.update(ids)
            with Session(engine) as s:
                orders={o['external_id']:o for o in s.scalars(select(Entity.data).where(
                    Entity.kind=='market_order',Entity.data['source'].as_string()=='wb-fbs',
                    Entity.data['external_id'].as_string().in_(ids)))}
            for key in ids:
                o = orders.get(key)
                if not o or not o.get('lines') or o.get('raw_status') not in ('sorted','on_way_to_client','ready_for_pickup','accepted_by_client','sold'):
                    rows.problems['Заданий без подтверждения поштучной приёмки WB'] += 1
                    continue
                for line in o['lines']: rows.add(when,sid,line.get('item_id'),line['quantity'])
        cursor = page['next']
        if not cursor or not page['supplies']: return
    raise SourceError('WB повторил страницу поставок.')


def wb_fbo(rows, reader, lookup):
    from .workshop import month_bounds
    start,end = month_bounds(rows.month)
    body={'dates':[{'from':start,'till':end,'type':'factDate'}],'statusIDs':[4,5,6]}
    seen=set()
    for offset in range(0,1000000,1000):
        page=reader.read('/api/v1/supplies',body,limit=1000,offset=offset)
        for supply in page:
            sid=supply['supplyID']
            if not sid or sid in seen: raise SourceError('Некорректный список поставок WB.')
            seen.add(sid)
            if supply['statusID']!=5:
                rows.problems['Поставок на приёмке WB']+=1
                continue
            path='/api/v1/supplies/'+str(int(sid))
            detail=reader.read(path)
            unidentified=detail['depersonalizedQuantity']
            if type(unidentified) is not int or unidentified<0: raise SourceError('Нет количества безлички WB.')
            rows.unidentified+=unidentified
            accepted=0
            for pos in range(0,1000000,1000):
                goods=reader.read(path+'/goods',limit=1000,offset=pos)
                for line in goods:
                    qty=line['acceptedQuantity']
                    rows.add(day(supply['factDate']),sid,linked(lookup,line['barcode']),qty)
                    accepted+=qty
                if len(goods)<1000:break
            else:raise SourceError('Не дочитан состав поставки WB.')
            if accepted!=detail['acceptedQuantity'] or unidentified:
                rows.problems['Актов WB с расхождением или безличкой для сверки']+=1
        if len(page)<1000:return
    raise SourceError('Не дочитан список поставок WB.')


def ozon_fbo(rows,reader,lookup):
    from .workshop import month_bounds
    start,end=month_bounds(rows.month)
    cursor=''; seen=set(); seen_acts=set()
    states=['COMPLETED','REPORTS_CONFIRMATION_AWAITING','REPORT_REJECTED']
    while True:
        query={'filter':{'states':states},'limit':100,'sort_by':'ORDER_CREATION','sort_dir':'DESC'}
        if cursor:query['last_id']=cursor
        page=reader.read('/v3/supply-order/list',query)
        ids=page['order_ids']
        if not ids:break
        if seen.intersection(ids):raise SourceError('Ozon повторил страницу поставок.')
        seen.update(ids)
        for pos in range(0,len(ids),20):
            group=ids[pos:pos+20]
            details=reader.read('/v3/supply-order/get',{'order_ids':group})['orders']
            if {str(o['order_id']) for o in details}!=set(map(str,group)):raise SourceError('Ozon вернул не все заявки.')
            for order in details:
                if day(order['created_date'])>end or day(order['state_updated_date'])<start:continue
                oid=order['order_id']
                summary=reader.read('/v1/supply-order/act/summary/get',{'order_id':oid})
                for supply in summary['supplies_acts']:
                    sid=supply['supply_id']
                    for act in supply['supply_acts']:
                        when=day(act['created_date'])
                        if not when.startswith(rows.month):continue
                        aid=act['act_id']
                        if aid in seen_acts:raise SourceError('Ozon повторил акт.')
                        seen_acts.add(aid)
                        if act['type']!='ACCEPTANCE' or act['act_state']!='ACCEPTED':
                            rows.problems['Дополнительных или несогласованных актов Ozon для сверки']+=1
                            continue
                        product=reader.read('/v1/supply-order/act/product/get',{'order_id':oid,'supply_id':sid,'act_id':aid})
                        parts=[p for p in product['supply_acts'] if p['act_id']==aid and p['type']=='ACCEPTANCE']
                        if len(parts)!=1:raise SourceError('Ozon не вернул состав запрошенного акта.')
                        part=parts[0]
                        if type(part['unidentified_quantity']) is not int or part['unidentified_quantity']<0:raise SourceError('Нет количества безлички Ozon.')
                        rows.unidentified+=part['unidentified_quantity']
                        for line in part['items']:
                            sku=line['sku_info']
                            rows.add(when,act['act_number'],linked(lookup,sku.get('barcode'),sku['sku']),line['fact_quantity'])
        if len(ids)<100:break
        cursor=page.get('last_id')
        if not cursor:raise SourceError('Нет продолжения списка поставок Ozon.')


def read_source(engine,month,source,env):
    rows=ShipmentRows(month)
    if source=='ozon-fbs':ozon_fbs(engine,rows)
    elif source=='wb-fbs':wb_fbs(engine,rows,Reader(source,env))
    else:
        with Session(engine) as session:lookup=index(session)
        if source=='wb-fbo':wb_fbo(rows,Reader(source,env),lookup)
        else:ozon_fbo(rows,Reader(source,env),lookup)
    result=rows.result()
    if source.endswith('-fbs'):result['unidentified']=None
    return result


def enqueue(s,month):
    from .workshop import month_bounds
    start,_=month_bounds(month)
    require(start<=str(datetime.now(MSK).date()),'Выбери текущий или прошедший месяц',422)
    require(not s.get(Entity,'workshop:'+month),'Месяц закрыт')
    for source in SOURCES:
        key='workshop-feed:'+month+':'+source
        e=s.get(Entity,key)
        if not e:
            e=Entity(id=key,kind='workshop_feed',version=0,data={});s.add(e)
        if e.data.get('state') in ('queued','running') or (e.data.get('finished_at') and
                now()-datetime.fromisoformat(e.data['finished_at'])<timedelta(minutes=1)):continue
        e.data={**e.data,'month':month,'source':source,'state':'queued','requested_at':now().isoformat()}
        e.version+=1
    return {'month':month}


def run_next(engine,env):
    with Session(engine) as s:
        pending=list(s.scalars(select(Entity).where(Entity.kind=='workshop_feed',
                     Entity.data['state'].as_string().in_(['queued','running']))))
        due=[e for e in pending if e.data['state']=='queued' or
             now()-datetime.fromisoformat(e.data['started_at'])>timedelta(minutes=30)]
        if not due:return
        key=min(due,key=lambda e:(e.data['requested_at'],e.id)).id
    with transaction(engine) as s:
        e=s.get(Entity,key)
        if e.data['state']=='running' and now()-datetime.fromisoformat(e.data['started_at'])<=timedelta(minutes=30):return
        if e.data['state'] not in ('running','queued'):return
        month,source=e.data['month'],e.data['source']
        run=now().isoformat();e.data={**e.data,'state':'running','started_at':run};e.version+=1
    try:
        snapshot=read_source(engine,month,source,env)
        result={'state':'partial' if snapshot['issues'] else 'ready','snapshot':snapshot,'verified_at':now().isoformat(),'error':None}
    except Exception as err:
        result={'state':'error','error':str(err) if isinstance(err,SourceError) else 'Не удалось проверить полный ответ площадки. Повтори загрузку.'}
    with transaction(engine) as s:
        e=s.get(Entity,key)
        if e.data.get('started_at')==run and e.data['state']=='running':
            e.data={**e.data,**result,'finished_at':now().isoformat()};e.version+=1
