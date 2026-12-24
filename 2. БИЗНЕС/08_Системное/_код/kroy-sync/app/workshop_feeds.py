"""Read accepted workshop shipments. No marketplace or warehouse writes."""
import fcntl
import json
import hashlib
import os
import time
from collections import Counter
from datetime import date, datetime, timedelta
from pathlib import Path
from tempfile import NamedTemporaryFile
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


class RateLimited(SourceError):
    def __init__(self, path, delay):
        self.delay = delay
        self.progress = None
        self.advanced = False
        self.stage = {'/v3/supply-order/list':'список заявок', '/v3/supply-order/get':'состав заявок',
                      '/v1/supply-order/act/summary/get':'список актов', '/v1/supply-order/act/product/get':'изделия в акте'}.get(path)
        super().__init__('Площадка временно ограничила чтение '+path+'.')


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Reader:
    def __init__(self, source, env, request_id=None, cached_only=False):
        self.source = source
        self.host = {'wb-fbs': 'marketplace-api.wildberries.ru', 'wb-fbo': 'supplies-api.wildberries.ru',
                     'ozon-fbo': 'api-seller.ozon.ru'}.get(source)
        self.headers = ({'Authorization': env['WB_TOKEN']} if source.startswith('wb') else
                        {'Client-Id': env['OZON_CLIENT_ID'], 'Api-Key': env['OZON_API_KEY']})
        self.opener = build_opener(NoRedirect)
        self.last = 0.0
        self.cache = Path(env['KROY_SALES_CACHE'])/'workshop-acts' if source=='ozon-fbo' and env.get('KROY_SALES_CACHE') else None
        self.request_id = request_id
        self.cached_only = cached_only
        self.saved_pages = 0

    def save_cache(self, dest, result):
        self.cache.mkdir(mode=0o700,parents=True,exist_ok=True)
        with NamedTemporaryFile(dir=self.cache,mode='w',delete=False) as temp:
            json.dump(result,temp)
        os.replace(temp.name,dest)
        self.saved_pages+=1

    def act(self, path, body, revision):
        # Only accepted-document quantities and reconciliation fields are cached.
        if self.cache:
            identity=[2,self.headers['Client-Id'],path,body,revision]
            dest=self.cache/(hashlib.sha256(json.dumps(identity,sort_keys=True).encode()).hexdigest()+'.json')
            if dest.exists() and (self.cached_only or time.time()-dest.stat().st_mtime<86400):
                return json.loads(dest.read_text())
        result=self.read(path,body)
        if path.endswith('/summary/get'):
            result={'supplies_acts':[{'supply_id':s['supply_id'],'is_agreement_completed':s['is_agreement_completed'],'supply_acts':[
                {**{k:a[k] for k in ('act_id','act_number','type','act_state','created_date')},
                 'summary':{k:a['summary'].get(k) for k in ('fact_quantity','unidentified_quantity')}} for a in s['supply_acts']]}
                for s in result['supplies_acts']]}
        else:
            result={'supply_id':result['supply_id'],'supply_acts':[{'act_id':a['act_id'],'type':a['type'],'unidentified_quantity':a['unidentified_quantity'],
                   'items':[{'sku_info':{'sku':i['sku_info']['sku'],'barcode':i['sku_info'].get('barcode')},'fact_quantity':i['fact_quantity']}
                            for i in a['items']]} for a in result['supply_acts']]}
        if self.cache:
            self.save_cache(dest,result)
        return result

    def read(self, path, body=None, **params):
        # Keep successful pages for this refresh. Retrying a later page after a
        # 429 must not spend the next quota on the first page again.
        if self.cache and self.request_id and path in ('/v3/supply-order/list','/v3/supply-order/get'):
            month,request_date=self.request_id
            key=[self.headers['Client-Id'],month,path,body]
            dest=self.cache/('page-'+hashlib.sha256(json.dumps(key,sort_keys=True).encode()).hexdigest()+'.json')
            if dest.exists():
                saved=json.loads(dest.read_text())
                if saved['request']==request_date:return saved['page']
            page=self.request(path,body,**params)
            if path.endswith('/list'):
                page={'order_ids':page['order_ids'],'last_id':page.get('last_id')}
            else:
                page={'orders':[{k:o[k] for k in ('order_id','created_date','state_updated_date')} for o in page['orders']]}
            self.save_cache(dest,{'request':request_date,'page':page})
            return page
        return self.request(path,body,**params)

    def request(self, path, body=None, **params):
        if self.cached_only:
            raise SourceError('В сохранённом комплекте нет нужной страницы')
        url = 'https://' + self.host + path + ('?' + urlencode(params) if params else '')
        request = Request(url, data=json.dumps(body).encode() if body is not None else None,
                          headers={**self.headers, 'Content-Type': 'application/json'})
        interval = 0.8 if self.source == 'wb-fbs' else 2.2
        for attempt in range(5):
            time.sleep(max(0, self.last + interval - time.monotonic()))
            self.last = time.monotonic()
            try:
                with self.opener.open(request, timeout=20) as response:
                    return json.load(response)
            except HTTPError as err:
                if err.code == 403 and self.source == 'wb-fbo':
                    raise SourceError('WB отклонил чтение поставок. Проверь категорию «Поставки» у ключа.') from None
                if err.code == 429:
                    delay = err.headers.get('Retry-After') or err.headers.get('X-Ratelimit-Retry') or '0'
                    seconds = int(delay) if delay.isdigit() else 60
                    if self.source=='ozon-fbo':
                        raise RateLimited(path,max(1,seconds)) from None
                    if attempt < 4 and seconds <= 65:
                        time.sleep(max(seconds+1, 5*(2**attempt)))
                        continue
                    raise RateLimited(path,max(1,seconds)) from None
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
        self.disputes = []

    def add(self, when, reference, item, units, document_id=None):
        if not when.startswith(self.month) or not reference or type(units) is not int or units < 0:
            raise SourceError('Некорректная дата или количество в приёмке.')
        if units and not item:
            self.problems['Единиц без однозначной связи с изделием'] += units
        elif units:
            self.counts[when, str(reference), item, str(document_id or '')] += units

    def result(self):
        return {'rows': [dict(effective_date=d, reference=r, item_id=i, quantity=n, **({'document_id':doc} if doc else {}))
                         for (d,r,i,doc),n in sorted(self.counts.items())],
                'issues': dict(self.problems), 'unidentified': self.unidentified, **({'disputes':self.disputes} if self.disputes else {})}


def linked(lookups, barcode, sku=None):
    codes, skus, _ = lookups
    ids = set(codes.get(str(barcode or ''), ())) | set(skus.get(str(sku or ''), ()))
    return next(iter(ids)) if len(ids) == 1 else None


def fbs_item(line, lookups, platform):
    """Resolve old order lines without rewriting their stock or accounting history."""
    if line.get('item_id'):
        return line['item_id']
    if line.get('mapping') == 'ambiguous':
        return None
    codes, skus, variants = lookups
    if platform == 'ozon':
        matches = set(skus.get(str(line.get('sku') or ''), ()))
    else:
        matches = set(variants.get(str(line.get('sku') or ''), ()))
        matches.update(codes.get(str(line.get('barcode') or ''), ()))
    return next(iter(matches)) if len(matches) == 1 else None


def ozon_fbs(engine, rows, account):
    # handed_at is the actual delivering_date; shipment_due is the planned date.
    from .workshop import month_bounds
    start, end = month_bounds(rows.month)
    begin = datetime.fromisoformat(start).replace(tzinfo=MSK)
    finish = datetime.fromisoformat(end).replace(tzinfo=MSK) + timedelta(days=1)
    from datetime import timezone
    handed = Entity.data['handed_at'].as_string()
    query = select(Entity.data).where(Entity.kind=='market_order', Entity.data['platform'].as_string()=='ozon',
            Entity.data['account'].as_string()==account, Entity.data['scheme'].as_string()=='fbs', handed>=begin.astimezone(timezone.utc).isoformat(),
            handed<finish.astimezone(timezone.utc).isoformat())
    with Session(engine) as s:
        state = s.get(Entity,'order-sync:ozon-fbs')
        if not state or state.data.get('state')!='ready':
            rows.problems['Обновление отправлений Ozon FBS не подтверждено'] += 1
        elif not state.data.get('success_at') or day(state.data['success_at'])<min(end,datetime.now(MSK).date().isoformat()):
            rows.problems['Отправления Ozon FBS ещё не обновлены до конца периода'] += 1
        history = s.get(Entity,'order-sync:ozon-history-fbs')
        coverage = (history.data.get('history_from') or history.data.get('cursor')) if history else None
        if not coverage or str(coverage)[:10] > start:
            rows.problems['Начало периода требует сверки с актом Ozon'] += 1
        lookups = index(s, account)
        for order in s.scalars(query):
            if not order.get('lines'):
                rows.problems['Отправлений без состава'] += 1
            for line in order.get('lines',[]):
                rows.add(day(order['handed_at']),order['external_id'],fbs_item(line,lookups,'ozon'),line['quantity'])


def wb_fbs(engine, rows, reader, account):
    cursor, seen, supplies, orders_seen = 0, set(), set(), set()
    lookups = None
    previous_month = (date.fromisoformat(rows.month+'-01')-timedelta(days=1)).strftime('%Y-%m')
    confirmed = {'sorted','on_way_to_client','ready_for_pickup','accepted_by_client','sold'}
    while cursor not in seen:
        seen.add(cursor)
        page = reader.read('/api/v3/supplies', limit=1000, next=cursor)
        for supply in page['supplies']:
            sid = supply['id']
            if sid in supplies: raise SourceError('Повтор поставки WB при чтении списка.')
            supplies.add(sid)
            when = day(supply.get('scanDt'))
            closed = day(supply.get('closedAt'))
            if not when and closed[:7] in (rows.month, previous_month):
                detail = reader.read('/api/v3/supplies/'+quote(sid,safe=''))
                if detail.get('id') != sid:
                    raise SourceError('WB вернул сведения о другой поставке.')
                when = day(detail.get('scanDt'))
            undated = not when and closed.startswith(rows.month)
            if undated:
                rows.problems['Закрытых поставок без даты сканирования WB'] += 1
            elif not when.startswith(rows.month): continue
            info = reader.read('/api/marketplace/v3/supplies/'+quote(sid,safe='')+'/order-ids')
            ids = list(map(str,info['orderIds']))
            if len(ids)!=len(set(ids)) or orders_seen.intersection(ids): raise SourceError('Повтор сборочного задания WB.')
            orders_seen.update(ids)
            with Session(engine) as s:
                if not undated and lookups is None:
                    lookups = index(s,account)
                orders={o['external_id']:o for o in s.scalars(select(Entity.data).where(
                    Entity.kind=='market_order',Entity.data['account'].as_string()==account,Entity.data['source'].as_string()=='wb-fbs',
                    Entity.data['external_id'].as_string().in_(ids)))}
            for key in ids:
                o = orders.get(key)
                if undated:
                    # A downstream status does not establish a receipt date or a sewing rate.
                    status = (o or {}).get('raw_status')
                    if status == 'sold':
                        label = 'выкуплены'
                    elif status in confirmed:
                        label = 'отсортированы или переданы дальше'
                    elif status in ('canceled_by_client','canceled','cancelled','cancel'):
                        label = 'отменены'
                    else:
                        label = 'другой или неизвестный статус'
                    rows.problems['Задания без даты приёмки, вне расчёта · '+label] += 1
                    continue
                if not o or not o.get('lines') or o.get('raw_status') not in confirmed:
                    rows.problems['Заданий без подтверждения поштучной приёмки WB'] += 1
                    continue
                for line in o['lines']: rows.add(when,sid,fbs_item(line,lookups,'wb'),line['quantity'])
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
                summary=reader.act('/v1/supply-order/act/summary/get',{'order_id':oid},order['state_updated_date'])
                if not summary['supplies_acts'] or any(not s['supply_acts'] for s in summary['supplies_acts']):
                    rows.problems['Заявок Ozon без полного комплекта актов']+=1
                for supply in summary['supplies_acts']:
                    sid=supply['supply_id']
                    product=None
                    for act in supply['supply_acts']:
                        when=day(act['created_date'])
                        if not when.startswith(rows.month):continue
                        aid=act['act_id']
                        if aid in seen_acts:raise SourceError('Ozon повторил акт.')
                        seen_acts.add(aid)
                        if product is None:
                            product=reader.act('/v1/supply-order/act/product/get',{'supply_id':sid},order['state_updated_date'])
                        if product['supply_id']!=sid:raise SourceError('Ozon не подтвердил номер поставки для товаров в акте.')
                        if act['type']!='ACCEPTANCE' or act['act_state']!='ACCEPTED' or not supply['is_agreement_completed']:
                            parts=[p for p in product['supply_acts'] if p['act_id']==aid and p['type']==act['type']]
                            summary=act['summary']
                            details=[dict(item_id=linked(lookup,line['sku_info'].get('barcode'),line['sku_info'].get('sku')),
                                          sku=str(line['sku_info'].get('sku','')),quantity=line['fact_quantity']) for part in parts for line in part['items']]
                            dispute=dict(id=str(aid),reference=act['act_number'],supply=str(sid),type=act['type'],state=act['act_state'],date=when,
                                quantity=summary.get('fact_quantity'),unidentified=summary.get('unidentified_quantity'),items=details,
                                complete=len(parts)==1 and sum(x['quantity'] for x in details)==summary.get('fact_quantity')
                                    and parts[0].get('unidentified_quantity')==summary.get('unidentified_quantity'),
                                primary=[a['act_number'] for a in supply['supply_acts'] if a['type']=='ACCEPTANCE' and a['act_id']!=aid])
                            rows.disputes.append(dispute)
                            rows.problems['Дополнительных или несогласованных актов Ozon для сверки']+=1
                            continue
                        parts=[p for p in product['supply_acts'] if p['act_id']==aid and p['type']=='ACCEPTANCE']
                        if len(parts)!=1:raise SourceError('Ozon не вернул состав запрошенного акта.')
                        part=parts[0]
                        if type(part['unidentified_quantity']) is not int or part['unidentified_quantity']<0:raise SourceError('Нет количества безлички Ozon.')
                        if (sum(line['fact_quantity'] for line in part['items'])!=act['summary']['fact_quantity'] or
                            part['unidentified_quantity']!=act['summary']['unidentified_quantity']):
                            rows.problems['Актов Ozon с расхождением между итогом и составом']+=1
                        rows.unidentified+=part['unidentified_quantity']
                        for line in part['items']:
                            sku=line['sku_info']
                            rows.add(when,act['act_number'],linked(lookup,sku.get('barcode'),sku['sku']),line['fact_quantity'],document_id=aid)
        if len(ids)<100:break
        cursor=page.get('last_id')
        if not cursor:raise SourceError('Нет продолжения списка поставок Ozon.')


def stored_snapshot(s,feed):
    snapshot=feed.get('snapshot') or {}
    issue='Дополнительных или несогласованных актов Ozon для сверки'
    if ('disputes' in snapshot or feed.get('source')!='ozon-fbo' or not snapshot.get('issues',{}).get(issue)
            or not feed.get('requested_at')):
        return snapshot
    cache=os.environ.get('KROY_SALES_CACHE','/opt/kroy-app-stage/sales-cache')
    if not (Path(cache)/'workshop-acts').is_dir():
        return snapshot
    account=os.environ.get('OZON_CLIENT_ID') or snapshot.get('account')
    if not account:
        seller=Entity.data['account'].as_string()
        accounts=s.scalars(select(seller).where(Entity.kind=='market_order',Entity.data['platform'].as_string()=='ozon').distinct().limit(2)).all()
        if len(accounts)!=1:return snapshot
        account=accounts[0]
    env={'OZON_CLIENT_ID':account,'OZON_API_KEY':'','KROY_SALES_CACHE':cache}
    reader=Reader('ozon-fbo',env,(feed['month'],feed['requested_at']),cached_only=True)
    archived=ShipmentRows(feed['month'])
    try:
        ozon_fbo(archived,reader,index(s,account))
    except (SourceError,OSError,ValueError,KeyError,TypeError):
        return snapshot
    result=archived.result()
    legacy_rows=[{k:v for k,v in row.items() if k!='document_id'} for row in result['rows']]
    if (snapshot.get('rows') in (legacy_rows,result['rows']) and result.get('issues')==snapshot.get('issues')
            and result.get('unidentified')==snapshot.get('unidentified')):
        return {**snapshot,'rows':result['rows'],'account':account,'disputes':result.get('disputes',[])}
    return snapshot


def read_source(engine,month,source,env,request_id=None):
    rows=ShipmentRows(month)
    if source.startswith('wb-'):
        from .order_sync import hashlib_account
        with Session(engine) as session:
            identity=session.get(Entity,'order-sync:wb-identity')
            if not identity or not identity.data.get('account') or identity.data.get('token_fingerprint')!=hashlib_account(env['WB_TOKEN']):
                raise SourceError('Кабинет по действующему ключу WB ещё не подтверждён.')
            account=identity.data['account']
    else:
        account=str(env['OZON_CLIENT_ID'])
    if source=='ozon-fbs':ozon_fbs(engine,rows,account)
    elif source=='wb-fbs':wb_fbs(engine,rows,Reader(source,env),account)
    else:
        with Session(engine) as session:lookup=index(session,account)
        if source=='wb-fbo':wb_fbo(rows,Reader(source,env),lookup)
        else:
            reader=Reader(source,env,request_id)
            try:
                ozon_fbo(rows,reader,lookup)
            except RateLimited as err:
                err.advanced=reader.saved_pages>0
                if rows.counts or rows.unidentified or rows.disputes:
                    err.progress={**rows.result(),'account':account}
                raise
    result={**rows.result(),'account':account}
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
        e.data={**e.data,'month':month,'source':source,'state':'queued','requested_at':now().isoformat(),
                'retry_at':None,'retries':0,'interruptions':0,'progress':None,'error':None}
        e.version+=1
    return {'month':month}


def run_next(engine,env,lock_path=None):
    if lock_path is None:
        return _run_next(engine,env,recover=False)
    # The OS releases the lock if the worker dies. A running row left behind
    # then belongs to an interrupted job, even if its lease is still fresh.
    with open(lock_path,'a') as lock:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            return
        _run_next(engine,env,recover=True)


def _run_next(engine,env,recover):
    with Session(engine) as s:
        pending=list(s.scalars(select(Entity).where(Entity.kind=='workshop_feed',
                     Entity.data['state'].as_string().in_(['queued','running']))))
        due=[e for e in pending if (e.data['state']=='queued' and
             (not e.data.get('retry_at') or datetime.fromisoformat(e.data['retry_at'])<=now())) or
             (e.data['state']=='running' and (recover or now()-datetime.fromisoformat(e.data['started_at'])>timedelta(minutes=30)))]
        if not due:return
        key=min(due,key=lambda e:(e.data['requested_at'],e.id)).id
    with transaction(engine) as s:
        e=s.get(Entity,key)
        if e.data['state']=='running' and not recover and now()-datetime.fromisoformat(e.data['started_at'])<=timedelta(minutes=30):return
        if e.data['state'] not in ('running','queued'):return
        if e.data.get('retry_at') and datetime.fromisoformat(e.data['retry_at'])>now():return
        month,source=e.data['month'],e.data['source']
        retries=e.data.get('retries',0)
        previous_progress=e.data.get('progress') or {}
        interruptions=e.data.get('interruptions',0)+int(e.data['state']=='running')
        if interruptions>2:
            e.data={**e.data,'state':'error','finished_at':now().isoformat(),
                    'error':'Загрузка прервалась повторно. Повтори загрузку или внеси приёмки по актам.'}
            e.version+=1
            return
        request_id=(month,e.data['requested_at'])
        run=now().isoformat();e.data={**e.data,'state':'running','started_at':run,'retry_at':None,'error':None,'interruptions':interruptions};e.version+=1
    try:
        snapshot=read_source(engine,month,source,env,request_id)
        if not snapshot['issues']:
            snapshot['complete_at']=now().isoformat()
        result={'state':'partial' if snapshot['issues'] else 'ready','snapshot':snapshot,'progress':None,'verified_at':now().isoformat(),'error':None}
    except RateLimited as err:
        if err.advanced or (err.progress and len(err.progress['rows'])>len(previous_progress.get('rows',[]))):
            retries=0
        if retries<6:
            delay=max(err.delay+1,60 if err.advanced else min(90*2**retries,900))
            retry=now()+timedelta(seconds=delay)
            stage=' ('+err.stage+')' if err.stage else ''
            result={'state':'queued','retry_at':retry.isoformat(),'retries':retries+1,
                    'error':'Площадка ограничила частоту запросов'+stage+'. Продолжим в '+retry.astimezone(MSK).strftime('%H:%M')+' МСК.'}
        else:
            result={'state':'error','error':'Площадка продолжает ограничивать чтение. Повтори загрузку позже.'}
        if err.progress:
            result.update(progress=err.progress,progress_at=now().isoformat())
    except Exception as err:
        result={'state':'error','error':str(err) if isinstance(err,SourceError) else 'Не удалось проверить полный ответ площадки. Повтори загрузку.'}
    with transaction(engine) as s:
        e=s.get(Entity,key)
        if e.data.get('started_at')==run and e.data['state']=='running':
            complete=e.data.get('last_complete_at')
        if not complete and e.data.get('snapshot') and not e.data['snapshot'].get('issues'):
            complete=e.data.get('verified_at')
        if result.get('state')=='ready':complete=result['verified_at']
        e.data={**e.data,**result,'last_complete_at':complete,'finished_at':now().isoformat()};e.version+=1
