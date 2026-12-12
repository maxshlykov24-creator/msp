import React,{useEffect,useState} from 'react';
import {Choice,DialogFrame,confirmAction} from './UI';
import {DatePicker} from './DatePicker';
import {ProductPicker} from './ProductPicker';

type Row=Record<string,any>;
const kinds:Record<string,string>={receipt:'Приёмка по акту',rate:'Ставка пошива',opening:'Начальное сальдо',advance:'Аванс',payment:'Платёж',correction:'Корректировка',act_review:'Решение по акту',source_check:'Сверка источника по актам'};
const states:Record<string,string>={empty:'Ещё не загружено',queued:'В очереди',running:'Загружается',ready:'Проверено',partial:'Нужна сверка',error:'Ошибка загрузки'};
const rub=(v:any)=>v==null?'—':Number(v).toLocaleString('ru-RU',{style:'currency',currency:'RUB'});
const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow'}).format(new Date());
const receiptSource=(r:Row)=>[r.platform==='wb'?'WB':'Ozon',r.scheme?.toUpperCase()].filter(Boolean).join(' ');

export function Workshop({api,items,refreshRequest,onRead}:{api:(url:string,body?:any)=>Promise<any>;items:Row[];refreshRequest:number;onRead:()=>void}){
 const [month,setMonth]=useState(today().slice(0,7)),[data,setData]=useState<Row|null>(null),[form,setForm]=useState<Row|null>(null);
 const [error,setError]=useState(''),[readError,setReadError]=useState(''),[busy,setBusy]=useState(false),[revision,refresh]=useState(0),[limit,setLimit]=useState(50);
 useEffect(()=>{setData(null);setError('');setForm(null);setLimit(50)},[month]);
 useEffect(()=>{
  let here=true,timer:ReturnType<typeof setTimeout>|undefined;
  setReadError('');
  async function load(){
   try{
    const report=await api('workshop/'+month);
    if(!here)return;
    setData(report);setReadError('');onRead();
    if(report.sources?.some((s:Row)=>['queued','running'].includes(s.state)))timer=setTimeout(load,5000);
   }catch(e){if(here)setReadError((e as Error).message)}
  }
  if(month)void load();
  return()=>{here=false;clearTimeout(timer)}
 },[month,revision,refreshRequest]);
 const name=(id:string)=>items.find(i=>i.id===id)?.name||id;
 function patch(k:string,v:string){setForm(f=>f?{...f,[k]:v,op:crypto.randomUUID()}:null)}
 function add(kind='receipt',item_id='',effective_date=month===today().slice(0,7)?today():month+'-01',channel='wb-fbo'){
  const [platform,scheme]=channel.split('-');
  setError('');setForm({kind,platform,scheme,channel,basis:'manual',units:'',item_id,effective_date,reference:'',amount:'',quantity:'',unidentified_quantity:'0',op:crypto.randomUUID()});
 }
 async function send(command:'record'|'close'|'refresh'){
  if(busy)return;
  if(command==='close'&&!await confirmAction('Закрыть расчёт за '+month+'?','Подтверди, что сверены все приёмки, ставки на дату, сальдо, авансы и оплаты. Итог сохранится с этими значениями.','Подтвердить расчёт'))return;
  setBusy(true);setError('');
  try{
   const payload:Row=command==='record'?{...form,month}:command==='close'?{month,confirmed:true,fingerprint:data?.fingerprint}:{month};
   delete payload.op;
   await api('commands',{command:'workshop.'+command,operation_id:command==='record'?form!.op:crypto.randomUUID(),payload,
    reason:command==='record'?form!.reference:command==='close'?'Подтверждён расчёт за '+month:'Загрузка приёмок за '+month});
   setForm(null);refresh(v=>v+1)
  }catch(e){setError((e as Error).message)}finally{setBusy(false)}
 }
 const processing=data?.sources?.some((s:Row)=>s.state==='queued'||s.state==='running');
 const sources:Row[]=data?.sources||[],receipts:Row[]=data?.receipts||[];
 const issues:string[]=data?.problems||[];
 const missing=new Map<string,string>();
 for(const line of receipts)if(line.rate==null&&Number(line.quantity)>0){
  const prior=missing.get(line.item_id);if(!prior||line.effective_date<prior)missing.set(line.item_id,line.effective_date);
 }
 function downloadRates(){
  const escape=(v:string)=>'"'+(/^[=+@-]/.test(v)?"'":'')+v.replaceAll('"','""')+'"';
  const rows=[['Изделие','Размер','Идентификатор','Ставка нужна с','Ставка за штуку, ₽','Основание'],...Array.from(missing,([id,day])=>[name(id),String(items.find(i=>i.id===id)?.size||''),id,day,'',''])];
  const url=URL.createObjectURL(new Blob(['\ufeff'+rows.map(row=>row.map(escape).join(';')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
  const link=document.createElement('a');link.href=url;link.download='Ставки цеха '+month+'.csv';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000)
 }
 return <div className="stock-edit-stack"><div className="toolbar workshop-toolbar">
  <label>Расчётный месяц<DatePicker label="Расчётный месяц" type="month" value={month} onChange={setMonth}/></label>
  {data&&!data.closed&&<><button disabled={busy||processing||month>today().slice(0,7)} onClick={()=>void send('refresh')}>{processing?'Загрузка приёмок…':'Загрузить отгрузки'}</button>
  <button className="secondary" disabled={busy} onClick={()=>add()}>Добавить запись</button></>}
 </div>{!form&&error&&<div className="error" role="alert">{error}</div>}
 {readError&&<div className="error" role="alert">Не удалось обновить расчёт. {readError} <button className="secondary" onClick={()=>refresh(v=>v+1)}>Повторить чтение</button></div>}
 {!data&&!readError&&<p className="muted" role="status">{month?'Открываю расчёт…':'Выбери расчётный месяц'}</p>}
 {data&&<><section className="panel workshop-summary">
  <h2>{data.closed?'Закрытый расчёт':'Расчёт за месяц'}</h2>
  <dl>{[['Начислено по строкам со ставкой',rub(missing.size && !receipts.some(r=>r.rate!=null&&Number(r.quantity)>0)?null:data.accrued)],['Авансы',rub(data.totals.advance)],['Оплачено',rub(data.totals.payment)],['Корректировки',rub(data.totals.correction)],['Остаток к оплате за месяц',rub(data.monthly_due)],['Начальное сальдо',data.opening_from?rub(data.totals.opening)+' · из '+data.opening_from:data.entries.some((e:Row)=>e.kind==='opening')?rub(data.totals.opening):'Не задано']].map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
  <strong>Осталось к оплате с учётом сальдо {rub(data.balance)}</strong>
  {issues.length>0&&<details open><summary>Что нужно для расчёта</summary><ul>{issues.map(p=><li key={p}>{p}</li>)}</ul></details>}
 </section>
 {sources.length>0&&<section className="panel"><h3>Приёмки площадок</h3>{processing&&<p role="status">Источников в очереди или в работе: {sources.filter(s=>['queued','running'].includes(s.state)).length} из {sources.length}. Данные обновляются автоматически.</p>}<div className="table-wrap"><table><thead><tr><th>Источник</th><th>Принято по распознанным изделиям, шт.</th><th>Безличка по акту, шт.</th><th>Проверка</th></tr></thead><tbody>{sources.map(s=><tr key={s.source}><td>{s.title}</td><td>{s.units??'—'}</td><td>{s.unidentified??'—'}</td><td>{states[s.state]}{s.incomplete&&<div>Показаны только уже прочитанные акты.</div>}{s.basis==='manual'&&<div>По внесённым актам · {s.reference}</div>}{s.error&&<div>{s.error}</div>}{Object.entries(s.issues||{}).map(([label,count])=><div key={label}>{label}: {String(count)}</div>)}{['error','partial'].includes(s.state)&&!data.closed&&<div className="actions"><button className="secondary" onClick={()=>add('receipt','',undefined,s.source)}>Внести приёмку</button><button className="secondary" onClick={()=>add('source_check','',undefined,s.source)}>Сверить по актам</button></div>}{s.at&&<small> Проверка от {new Date(s.at).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})} МСК</small>}{s.last_complete_at&&<small>Полное чтение: {new Date(s.last_complete_at).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})} МСК</small>}</td></tr>)}</tbody></table></div></section>}
 {sources.flatMap(s=>(s.disputes||[]).map((act:Row)=><details className="panel" key={s.source+act.id}><summary>{act.type==='SURPLUS'?'Излишки':act.type==='DEFECT'?'Брак':'Акт'} · {act.reference} · {act.resolved?'сверен':'на сверке'}</summary><p>Поставка {act.supply} · {act.date} · факт {act.quantity??'—'} шт. · безличка {act.unidentified??'—'} шт.</p>{act.items.map((line:Row,i:number)=><p key={i}>{line.item_id?name(line.item_id):line.sku||'Без привязки'} · {line.quantity} шт.</p>)}<p>Основные акты поставки: {act.primary.join(', ')||'нет в комплекте'}</p>{act.decision&&<p>Основание: {act.decision}</p>}{!data.closed&&act.complete&&act.state==='ACCEPTED'&&<button className="secondary" onClick={()=>{setError('');setForm({kind:'act_review',act_id:act.id,revision:act.revision,treatment:'excluded',reference:'',effective_date:act.date,op:crypto.randomUUID()})}}>Записать решение Жени</button>}</details>))}
 {missing.size>0&&!data.closed&&<details className="panel"><summary>Нужна ставка пошива · {missing.size} поз.</summary><button className="secondary" onClick={downloadRates}>Скачать таблицу ставок</button>{Array.from(missing).map(([id,day])=><div className="toolbar" key={id}><span>{name(id)} · с {day}</span><button className="secondary" onClick={()=>add('rate',id,day)}>Внести ставку</button></div>)}</details>}
 {receipts.length>0&&<section className="panel"><h3>Изделия в расчёте</h3><div className="table-wrap"><table><thead><tr><th>Дата</th><th>Площадка</th><th>Акт или отправление</th><th>Изделие</th><th>К начислению, шт.</th><th>Ставка</th><th>Начислено</th></tr></thead><tbody>{receipts.slice(0,limit).map(r=><tr key={r.id}><td>{r.effective_date}</td><td>{receiptSource(r)}</td><td>{r.reference}</td><td>{name(r.item_id)}</td><td>{r.quantity}</td><td>{rub(r.rate)}</td><td>{rub(r.accrual)}</td></tr>)}</tbody></table></div>{receipts.length>limit&&<button className="secondary" onClick={()=>setLimit(limit+100)}>Показать ещё</button>}</section>}
 <section className="panel"><h3>Внесённые записи</h3><div className="table-wrap"><table><thead><tr><th>Дата</th><th>Основание</th><th>Вид</th><th>Изделие</th><th>Количество к начислению</th><th>Сумма</th></tr></thead><tbody>{data.entries.slice().sort((a:Row,b:Row)=>b.effective_date.localeCompare(a.effective_date)).map((r:Row)=><tr key={r.id}><td>{r.effective_date}</td><td>{r.reference}</td><td>{kinds[r.kind]}</td><td>{r.item_id?name(r.item_id):'—'}</td><td>{r.quantity??'—'}{Number(r.unidentified_quantity)>0&&<small> · исключено {r.unidentified_quantity}</small>}</td><td>{rub(r.amount??receipts.find(x=>x.id===r.id)?.accrual)}</td></tr>)}</tbody></table></div></section>
 {!data.closed&&!issues.length&&<button disabled={busy||month>=today().slice(0,7)} onClick={()=>void send('close')}>Закрыть месяц</button>}</>}
 {form&&<DialogFrame title="Запись цеха" close={()=>setForm(null)} busy={busy}><form className="stock-edit-stack" onSubmit={e=>{e.preventDefault();void send('record')}}>
 <label>Вид<Choice label="Вид" value={form.kind} onChange={e=>patch('kind',e.target.value)}>{Object.entries(kinds).filter(([k])=>form.kind==='act_review'?k==='act_review':k!=='act_review').map(([k,v])=><option key={k} value={k}>{v}</option>)}</Choice></label>
 <label>Дата документа<DatePicker label="Дата документа" required value={form.effective_date} onChange={v=>patch('effective_date',v)}/></label>
 {['receipt','rate'].includes(form.kind)&&<ProductPicker label="Изделие цеха" items={items.filter(i=>i.kind==='garment')} value={form.item_id} onChange={v=>patch('item_id',v)}/>}
 {form.kind==='act_review'?<label>Подтверждённое решение<Choice label="Подтверждённое решение" value={form.treatment} onChange={e=>patch('treatment',e.target.value)}><option value="excluded">Исключить из начисления</option><option value="in_primary">Уже учтено в основной приёмке</option><option value="manual_receipt">Учесть по сверенным ручным строкам этого акта</option></Choice></label>:form.kind==='source_check'?<><label>Источник<Choice label="Источник" value={form.channel} onChange={e=>patch('channel',e.target.value)}>{sources.map(s=><option key={s.source} value={s.source}>{s.title}</option>)}</Choice></label>
 <label>Основание расчёта<Choice label="Основание расчёта" value={form.basis} onChange={e=>patch('basis',e.target.value)}><option value="manual">Полный комплект внесённых актов за месяц</option><option value="automatic">Вернуться к данным площадки</option></Choice></label>
 {form.basis==='manual'&&<label>Итого за месяц по актам без безлички, шт.<input type="number" required min="0" step="1" value={form.units} onChange={e=>patch('units',e.target.value)}/></label>}</>:form.kind==='receipt'?<><label>Площадка<Choice label="Площадка" value={form.platform} onChange={e=>patch('platform',e.target.value)}><option value="wb">Wildberries</option><option value="ozon">Ozon</option></Choice></label>
 <label>Схема<Choice label="Схема" value={form.scheme} onChange={e=>patch('scheme',e.target.value)}><option value="fbo">FBO</option><option value="fbs">FBS</option></Choice></label>
 <label>Количество по акту, шт.<input required type="number" min="1" step="1" value={form.quantity} onChange={e=>patch('quantity',e.target.value)}/></label>
 <label>Из них безличка, шт.<input required type="number" min="0" max={form.quantity||undefined} step="1" value={form.unidentified_quantity} onChange={e=>patch('unidentified_quantity',e.target.value)}/></label>
 </>:<label>{form.kind==='rate'?'Ставка пошива за штуку, ₽':'Сумма, ₽'}<input required type="number" step=".01" value={form.amount} onChange={e=>patch('amount',e.target.value)}/></label>}
 {form.kind==='correction'&&data?.opening_document&&issues.some(p=>p.includes('Внесённое сальдо расходится'))&&<label><input type="checkbox" checked={!!form.opening_ack} onChange={e=>patch('opening_ack',e.target.checked?data.opening_document:'')}/>Сверено с перенесённым сальдо {rub(data.totals.opening)}. В сумму введи только подтверждённое изменение.</label>}
 <label>Документ или основание<input required maxLength={200} value={form.reference} onChange={e=>patch('reference',e.target.value)}/></label>
 {error&&<div className="error" role="alert">{error}</div>}<button disabled={busy}>Сохранить запись</button></form></DialogFrame>}
 </div>
}
