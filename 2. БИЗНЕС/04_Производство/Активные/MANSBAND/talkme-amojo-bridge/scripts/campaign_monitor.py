"""Independent host watchdog. Private config/state are never committed."""
import json
import sys
import time
from pathlib import Path
from urllib.request import Request,urlopen

root=Path('/root/mansband-campaign-monitor')

def telegram(config,body):
    req=Request('https://api.telegram.org/bot'+config['token']+'/sendMessage',data=json.dumps({'chat_id':config['chat_id'],'text':body}).encode(),headers={'Content-Type':'application/json'})
    try:
        with urlopen(req,timeout=15) as r:return json.load(r).get('ok') is True
    except Exception:return False

def main():
    config=json.loads((root/'config.json').read_text())
    state_path=root/'state.json'
    state=json.loads(state_path.read_text()) if state_path.exists() else {}
    if '--test' in sys.argv:
        ok=telegram(config,'MANSBAND · Проверка внешнего мониторинга\nНаблюдение работает с отдельного сервера.\nПри недоступности обработчика рассылки придёт сигнал, после восстановления — подтверждение.')
        print(json.dumps({'test_alert_sent':ok}));return
    try:
        with urlopen(config['health_url'],timeout=15) as r:healthy=json.load(r).get('ok') is True
    except Exception:healthy=False
    stamp=time.time()
    if healthy:
        state['failures']=0
        if state.get('notified'):
            if telegram(config,'MANSBAND · Рассылка\nВосстановлено: обработчик снова отвечает.\nРежим отправки не изменён автоматически.'):
                state['notified']=False
    else:
        state['failures']=state.get('failures',0)+1
        if state['failures']>=3 and stamp-state.get('last_sent',0)>=1800:
            if telegram(config,'MANSBAND · Требует внимания\nОбработчик рассылки не отвечает или не обновляет состояние.\nПроверка выполнена с другого сервера.\nДействие: проверить сервер и очередь. Не запускать повторную отправку вручную до сверки журнала.'):
                state.update(notified=True,last_sent=stamp)
    state['checked_at']=stamp
    temp=state_path.with_suffix('.tmp');temp.write_text(json.dumps(state));temp.chmod(0o600);temp.replace(state_path)
    print(json.dumps({'healthy':healthy,'failures':state.get('failures',0),'incident_notified':state.get('notified',False)}))



# One read-only cash register snapshot. No network access during calculation.
PURCHASE_CALC = r'''
function cashReport(rows, exclusions, now) {
 const crypto=require('crypto');
 const testNumbers=new Set(exclusions.kassaNumbers), testLeads=new Set(exclusions.amoLeadIds);
 const valid=rows.filter(r=>!r.test && !testNumbers.has(r.number) && !testLeads.has(r.amo_lead_id));
 const sales=valid.filter(r=>['sale','company','delivery','deferred','promise'].includes(r.kind));
 const byNumber=new Map(sales.map(r=>[r.number,r])), byLead=new Map(), refunds=new Map();
 for(const row of sales){
  if(row.amo_lead_id) byLead.set(row.amo_lead_id,byLead.has(row.amo_lead_id)?null:row);
 }
 const cents=n=>Math.round(Number(n)*100);
 for(const r of valid){
  if(!['refund','exchange'].includes(r.kind) || !r.linked || r.cancelled) continue;
  const sale=byNumber.get(r.linked) || byLead.get(r.linked);
  if(!sale) continue;
  const amount=r.kind==='refund'?Math.abs(cents(r.total)):Math.max(0,-cents(r.total));
  refunds.set(sale.number,(refunds.get(sale.number)||0)+amount);
 }
 const records=[],reportSales=[],promoIssues=[];
 const today=new Date(now+10800000).toISOString().slice(0,10);
 for(const row of sales){
  const total=cents(row.total), paid=cents(row.paid), tips=cents(row.tips||0);
  if(row.cancelled || row.status!=='Оплачено' || !Number.isSafeInteger(total) || total<=0) continue;
  const parts=Array.isArray(row.payments)?row.payments.filter(p=>p && p.amount!==0):[];
  const recorded=parts.reduce((sum,p)=>sum+cents(p.amount),0);
  const completed=Date.parse(row.completed);
  if(!Number.isFinite(completed) || completed>now) continue;
  if(!Number.isSafeInteger(tips) || tips<0 || !Number.isSafeInteger(paid) || paid<total+tips ||
     !parts.length || new Set(parts.map(p=>p.id)).size!==parts.length ||
     parts.some(p=>!p.id || !p.methodId || !Number.isSafeInteger(cents(p.amount)) || cents(p.amount)<=0 ||
       (p.paidAt && p.paidAt>today)) || recorded!==paid){
   // Wire compatibility: these counts and sums refer to the register's payment lines.
   if(row.amo_lead_id)promoIssues.push({lead:row.amo_lead_id,number:row.number,reason:'order_payment',
    cash_kopecks:Number.isSafeInteger(paid)?paid:0,ledger_entries:parts.length,
    ledger_kopecks:Number.isSafeInteger(recorded)?recorded:0,order_paid_kopecks:null});
   continue;
  }
  const at=new Date(completed).toISOString();
  const refund=Math.min(total,refunds.get(row.number)||0);
  let phone=String(row.phone||'').replace(/\D/g,'');
  if(phone.length===11 && phone.startsWith('8'))phone='7'+phone.slice(1);
  const person=/^\d{10,15}$/.test(phone)?crypto.createHash('sha256').update(phone).digest('hex'):'';
  const lead=row.amo_lead_id||0;
  if(!lead && !person)continue;
  // The existing feed calls the sale key a document. Both dates denote the
  // completed cash sale, never the creation of a CRM enquiry or draft.
  records.push({document_id:'sale-'+row.number,person,amo_lead_id:lead,posted:true,paid:true,
   cancelled:false,test:false,amount_kopecks:total,refund_kopecks:refund,at,order_created_at:at});
  if(total>refund)reportSales.push({source:'kassa',document:String(row.number),number:row.number,
   lead,person,at,net:total-refund});
 }
 return {records,reportSales,promoIssues};
}
'''
PURCHASE_EXPORT = PURCHASE_CALC + r'''
const fs=require('fs');
(async()=>{
 const rows=JSON.parse(fs.readFileSync(0,'utf8'));
 const exclusions=JSON.parse(fs.readFileSync(require('path').join(process.env.CRM_ANALYTICS_DIR||'/root/.config/mansband','analytics-test-exclusions.json'),'utf8'));
 if(!Array.isArray(exclusions.kassaNumbers)||!Array.isArray(exclusions.amoLeadIds))throw Error('missing_test_registry');
 const {records,reportSales,promoIssues}=cashReport(rows,exclusions,Date.now());
 if(!records.length && !promoIssues.length)throw Error('empty_cash_report');
 const endpoint=process.env.MESSAGE_TEMPLATES_URL.replace(/\/$/,'')+'/internal/templates/campaign/purchases';
 const r=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json','X-Reminder-Key':process.env.MESSAGE_TEMPLATES_KEY},
  body:JSON.stringify({source:'kassa',checked_at:new Date().toISOString(),records,promo_issues:promoIssues,report_sales:reportSales}),signal:AbortSignal.timeout(25000)});
 if(!r.ok)throw Error('campaign_feed_http_'+r.status);
 console.log(JSON.stringify({source_rows:rows.length,verified_documents:records.length,result:await r.json()}));
})().catch(e=>{console.error(e.message);process.exit(1)});
'''

PURCHASE_SQL = """select coalesce(json_agg(x),'[]'::json) from (
    select number,amo_lead_id,data->>'kind' kind,data->>'clientPhone' phone,
       data->>'total' total,data->>'paid' paid,data->>'tips' tips,payment_status status,
       data->'payments' payments, data->>'moneyCancellation' is not null cancelled,
       case when data->>'linkedDealNumber' ~ '^[0-9]{1,15}$' then (data->>'linkedDealNumber')::bigint end linked,
       (coalesce(data->>'isTest','false')='true' or coalesce(data->>'clientName','') ~* '(^|[[:space:]·_—-])(тест|test)($|[[:space:]·_—-])') as test,
       coalesce(nullif(data->>'completedAt',''),(select h->>'at' from
          jsonb_array_elements(data->'history') with ordinality as event(h,seq)
          where h->>'action' like '%→ Успех%' order by seq desc limit 1)) as completed
    from deals where stage='Успех'
) x"""

def purchases():
    import subprocess
    sql=PURCHASE_SQL
    data=subprocess.run(['docker','exec','mansband-kassa-db-1','sh','-c',
        'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$1"','sh',sql],capture_output=True,check=True).stdout
    p=subprocess.run(['docker','exec','-i','mansband-kassa-api-1','node','-e',PURCHASE_EXPORT],input=data,capture_output=True)
    if p.returncode:
        config=json.loads((root/'config.json').read_text())
        state=root/'purchase-failure.json'
        old=json.loads(state.read_text()) if state.exists() else {}
        if time.time()-old.get('notified',0)>=1800:
            if telegram(config,'MANSBAND · Учёт покупок\nСверка документов временно недоступна. Статистика покупок может быть неполной.\nОтправки не повторяются. Действие: проверить доступность кассы и отчёта.'):
                state.write_text(json.dumps({'notified':time.time()}));state.chmod(0o600)
        raise RuntimeError('purchase_sync_failed')
    state=root/'purchase-failure.json'
    old=json.loads(state.read_text()) if state.exists() else {}
    if old.get('notified'):
        config=json.loads((root/'config.json').read_text())
        if telegram(config,'MANSBAND · Учёт покупок восстановлен\nДанные о завершённых продажах и возвратах снова поступают из кассы.\nСтатистика обновлена. Продажи вне кассы требуют отдельной сверки.'):
            state.write_text(json.dumps({'notified':0,'recovered_at':time.time()}));state.chmod(0o600)
    print(p.stdout.decode().strip())

if __name__=='__main__':
    purchases() if '--purchases' in sys.argv else main()
