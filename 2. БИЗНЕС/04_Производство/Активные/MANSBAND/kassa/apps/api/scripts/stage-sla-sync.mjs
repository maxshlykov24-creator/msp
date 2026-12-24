import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import postgres from "postgres";
import {taskDeadline} from "@kassa/shared";
import { DIGEST_PIPELINES, REPORT_PIPELINES, SLA_PIPELINES, SLA_STAGES, stageSla, slaDate, slaMidnight, reminderControl, holdControl } from "../reports/crm-analytics-calc.mjs";

const day = 86400000;
const dir = process.env.CRM_ANALYTICS_DIR || "/root/.config/mansband";
const now = Date.now();
const args = new Set(process.argv.slice(2));
const apply = args.has("--apply");
const save = args.has("--publish");
const morning = slaMidnight(now) + 10*3600000;
const activationAt = args.has("--morning") && morning>=now && morning-now<=60000 ? morning : now;
const batch = Number([...args].find(x => x.startsWith("--batch="))?.slice(8) ?? 100);
if (!Number.isInteger(batch) || batch < 1 || batch > 250) throw Error("invalid batch");
const sql = postgres(process.env.DATABASE_URL, { max: 2 });
const base = process.env.AMOCRM_API_BASE?.replace(/\/$/, "");
const token = process.env.AMOCRM_LONG_LIVED_TOKEN;
if (!base || !token) throw Error("amo unavailable");
const sleep = n => new Promise(resolve => setTimeout(resolve, n));
const hash = value => createHash("sha256").update(String(value)).digest("hex").slice(0,24);
const stored = (name, fallback) => fs.existsSync(path.join(dir,name)) ? JSON.parse(fs.readFileSync(path.join(dir,name),"utf8")) : fallback;
function write(name, value) {
  const target = path.join(dir,name), tmp = target + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(tmp,target);
}
const journal = stored("stage-sla-journal.json", {});
const excluded = stored("analytics-test-exclusions.json", {});
const knownTests = new Set(excluded.amoLeadIds || []);
const cashTests = new Set(excluded.kassaNumbers || []);
const durablePolicy=stored('stage-sla-effective.json', {since:now});
const fieldEvents = new Map(), calendarChanges = new Map();
const TECH_DUE = 3279145;
const closed = lead => [142,143].includes(lead.status_id);
const field = (l,id) => l.custom_fields_values?.find(f=>f.field_id===id)?.values?.[0]?.value;
const guard = l => !l || !DIGEST_PIPELINES.includes(l.pipeline_id) || l.is_deleted || knownTests.has(l.id) ||
  l._embedded?.tags?.some(t=>["ТЕСТ НЕ ОТПРАВЛЯТЬ","MB_MIGRATION_IN_PROGRESS"].includes(t.name?.trim().toUpperCase()));
async function amo(route, params={}, method="GET", body) {
  const u = new URL(base+route);
  for (const [k,v] of Object.entries(params)) for (const one of Array.isArray(v)?v:[v]) u.searchParams.append(k,String(one));
  for (let attempt=0;attempt<5;attempt++) {
    await sleep(220);
    const res = await fetch(u, { method, headers:{Authorization:"Bearer "+token, "Content-Type":"application/json"}, body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000) });
    if (method==="GET" && (res.status===429 || res.status>=500)) {await sleep(Math.max(1000*(attempt+1),Number(res.headers.get("retry-after")||0)*1000));continue;}
    if (!res.ok) {
      const error=Error(method+" "+route.split("/").slice(0,2).join("/")+" HTTP "+res.status);
      error.status=res.status;
      if(method!=="GET" && [400,422].includes(res.status)){
        const detail=await res.json().catch(()=>({}));
        error.fields=(detail["validation-errors"]||[]).flatMap(r=>(r.errors||[]).map(e=>
          String(e.code).replace(/[^a-z0-9_]/gi,"")+":"+String(e.path).replace(/[^a-z0-9_.\[\]]/gi,""))).slice(0,8);
      }
      throw error;
    }
    return res.status===204?{}:res.json();
  }
  throw Error("amo read incomplete");
}
async function pages(route,key,params={}) {
  const result=[], seen=new Set(), limit=key==="events"?100:250;
  for(let page=1;page<=600;page++) {
    const data=await amo(route,{...params,limit,page});
    const rows=data._embedded?.[key]||[];
    for(const row of rows){if(seen.has(row.id))throw Error("duplicate pagination "+key);seen.add(row.id);result.push(row);}
    if(!data._links?.next && rows.length<limit)return result;
  }
  throw Error("incomplete pagination "+key);
}
function append(map,id,item){if(!map.has(id))map.set(id,[]);map.get(id).push(item);}
function ymd(ms){return new Date(ms+3*3600000).toISOString().slice(0,10);}
async function members(route,key,ids,extra,groupSize=10) {
  const result=new Map();
  for(let i=0;i<ids.length;i+=groupSize){
    const part=ids.slice(i,i+groupSize), allowed=new Set(part);
    const filter=route==="/leads"?"filter[id]":"filter[entity_id]";
    const params={...extra,[part.length===1?filter:filter+"[]"]:part.length===1?part[0]:part};
    const rows=await pages(route,key,params);
    for(const row of rows){const id=route==="/leads"?row.id:row.entity_id;if(!allowed.has(id))throw Error("ignored member filter "+key);append(result,id,row);}
  }
  return result;
}
const books = new Map(), catalog = new Map();
const tasksByLead = new Map(), histories = new Map(), completed = new Map();
const bindings = new Map(), cashTasks = new Map(), certs = new Map();
const receipts = new Map(), owners = new Map(), held = new Set(), pipelineNames = {};
const health = new Map();
async function evidence(ids) {
  const base = process.env.MESSAGE_TEMPLATES_URL?.replace(/\/$/,"");
  for(let i=0;i<ids.length;i+=50){
    const part=ids.slice(i,i+50);
    const url=new URL(base+"/internal/templates/stage-sla-evidence");
    url.searchParams.set("ids",part.join(","));
    const res=await fetch(url,{headers:{"X-Reminder-Key":process.env.MESSAGE_TEMPLATES_KEY},signal:AbortSignal.timeout(15000)});
    if(!res.ok)throw Error("SLA evidence HTTP "+res.status);
    const data=await res.json();
    if(!Array.isArray(data.jobs)||!Array.isArray(data.held)||!Array.isArray(data.owners))throw Error("invalid SLA evidence");
    const stale = ["checked_at","calendar_checked_at"].some(key=>{
      if(!(key in data))return false;
      const age=Date.now()-Date.parse(data[key]);
      return !Number.isFinite(age) || age>5*60000 || age < -60000;
    });
    const status = {enabled:data.enabled?.slice().sort(), stale};
    for(const id of part){held.delete(id); receipts.delete(id); owners.delete(id); health.set(id,status);}
    for(const id of data.held)held.add(id);
    for(const j of data.jobs)append(receipts,j.lead,j);
    for(const t of data.owners)append(owners,t.lead,t);
  }
}

const issues=[], actions=[], stages=[], tasks=[], scope={};
const issueKeys=new Set();
function issue(id,stage,reason,date_required=false){
  const key=JSON.stringify([id,stage,reason]);
  if(issueKeys.has(key))return;
  issueKeys.add(key);
  issues.push({lead_id:id,stage,reason,date_required,owner:books.get(id)?.responsible_user_id||0});}
const types={new:3946566,qualify:3946570,promise:3946574,wants_visit:2,wants_order:3946594,hold:3946586,meeting_reminder:2,visit_followup:2,transfer:3946582,reserve:3946582,assembly:3946594,courier:3946594,shipped:3946594,pickup:3946594,not_purchased:3946578,rental:3946590,certificate:1,agreement_control:1,failure:3946602,review_certificate:1};
const messages={new:"Ответить клиенту и зафиксировать потребность",qualify:"Обработать потребность и согласовать следующий шаг",promise:"Выполнить согласованное обещание",wants_visit:"Назначить точную дату встречи",wants_order:"Согласовать дату и адрес отправки",hold:"Напомнить об отложке и согласовать дату визита",meeting_reminder:"Проверить напоминание и подтвердить дату встречи",visit_followup:"Уточнить результат встречи и перевести сделку на актуальный этап",shipped:"Проверить прибытие отправления и выяснить причину задержки",pickup:"Проверить получение заказа в пункте выдачи",not_purchased:"Обработать причину невыкупа и согласовать повторную отправку",rental:"Проверить возврат аренды",certificate:"Проверить остаток сертификата в последний день действия",agreement_control:"Проверить действующую договорённость с клиентом",failure:"Зафиксировать причину отказа и обратную связь",courier:"Вызвать курьера и согласовать передачу заказа в СДЭК",review_certificate:"Уточнить по документу выпуска срок действия сертификата и заполнить дату в карточке"};
const shopKinds={transfer:["movement","movement_accept"],reserve:["reserve"],assembly:["assemble_cdek"],courier:["call_courier"],promise:["promise_follow"]};
const normalized = t => String(t||"").replace(/\[MB-(?:AUTO|SLA):[^\]]+\]/g,"").toLowerCase().replace(/ё/g,"е").replace(/[^а-яa-z0-9]+/g," ").trim();
const signatures=new Map();
function addSignature(kind, text){if(text)signatures.set(normalized(text),kind);}
for(const [k,v] of Object.entries(messages))addSignature(k,v);
const native = {
  "new": [
    "1. Ответить клиенту 2. Зафиксировать тип клиента и потребность 3. Поменять этап на Взято в работу"
  ],
  "qualify": [
    "1. Уточнить потребность клиента.\n2. Согласовать следующий шаг: встречу или доставку.\n3. Перевести сделку на этап, соответствующий договорённости.",
    "1. Обработать потребность 2. Согласовать встречу или доставку 3. Поменять этап на Встреча назначена",
    "1. Обработать потребность 2. Согласовать встречу или доставку 3. Поменять этап на Согласована встреча"
  ],
  "promise": [
    "1. Выполнить обещание в согласованный с клиентом срок.\n2. Зафиксировать результат и согласовать следующий шаг.\n3. Перевести сделку на соответствующий этап, если договорённость изменилась.",
    "1. Выполнить обещание 2. Согласовать встречу или доставку 3. Поменять этап на Согласована встреча"
  ],
  "wants_visit": [
    "1. Назначить примерную дату встречи 2. Поменять этап"
  ],
  "wants_order": [
    "1. Согласовать дату и адрес отправки 2. Оформить накладную 3. Передать на сборку"
  ],
  "transfer": [
    "Просрочено перемещение. Выяснить причину в кассе, согласовать срок поступления и проконтролировать исполнителя.",
    "1. Переместить товар в магазин 2. Поменять этап на Товар в магазине"
  ],
  "reserve": [
    "Товар поступил, но отложка не завершена. Проверить исполнение задачи консультантом в кассе.",
    "1. Отложить товар 2. Поменять этап на Товар отложен"
  ],
  "hold": [
    "1. Напомнить о сроках отложки 2. Согласовать дату визита 3. Перевести на этап Встреча назначена",
    "1. Напоминанить клиенту о сроках отложки 2. Согласовать дату визита 3. Перевести на этап Встреча назначена"
  ],
  "visit_followup": [
    "Проверить результат встречи и согласовать следующий шаг",
    "1. Выяснить, приехал ли клиент 2. Назначить дату встречи повторно, если не приехал",
    "1. Выяснить: приехал ли клиент на встречу 2. Назначить дату встречи повторно, если не приехал"
  ],
  "rental": [
    "1. Проверить возврат аренды 2. Связаться при задержке 3. Отметить подтверждённый возврат в кассе",
    "1. Напомнить клиенту о возврате в день окнчения аренды (авт шаблон) 2. Отметить возврат аренды"
  ],
  "assembly": [
    "Сборка просрочена. Проверить задачу консультанта в кассе и устранить причину задержки.",
    "1. Собрать заказ 2. Поменять этап на Собран"
  ],
  "courier": [
    "1. Вызвать курьера и согласовать передачу заказа в СДЭК.\n2. Закрыть задачу после вызова курьера.\n3. После фактической передачи консультант отмечает отправку в кассе. Если заказ ведётся только в amoCRM, перевести сделку на этап «Отправлен» после передачи.",
    "1. Вызвать курьера 3. Поменять этап на Вызван курьер"
  ],
  "shipped": [
    "1. Выяснить, почему заказ ещё не прибыл 2. Взять доставку на контроль",
    "1. Выяснить: почему заказ еще не прибыл 2. Взять на контроль через задачу"
  ],
  "pickup": [
    "1. Выяснить, почему клиент ещё не забрал заказ 2. Взять получение на контроль",
    "1. Выяснить: почему клиент еще не забрал заказ 2. Взять на контроль через задачу"
  ],
  "not_purchased": [
    "1. Выяснить причину невыкупа 2. Согласовать дальнейшие действия",
    "1. Выяснить: почему клиент не выкупил 2. Согласовать новую доставку"
  ],
  "failure": [
    "Выяснить причину отказа и зафиксировать обратную связь"
  ]
};
for(const [k,variants] of Object.entries(native))for(const text of variants)addSignature(k,text);
function kindOf(task){
  const text=String(task.text||"").replace(/\nПодсказка: [^\n]+\n(?=\[MB-SLA:[a-f0-9]{24}\]$)/,"\n");
  return signatures.get(normalized(text));
}
function lastEntry(lead,events) {
  const history=events.filter(e=>e.type==="lead_status_changed").sort((a,b)=>a.created_at-b.created_at);
  const recent=history.at(-1), created=events.find(e=>e.type==="lead_added" && e.created_at===lead.created_at);
  if(!recent) return created?{at:lead.created_at*1000,id:created.id}:null;
  const after=recent.value_after?.[0]?.lead_status;
  if(after?.id!==lead.status_id||after?.pipeline_id!==lead.pipeline_id)return null;
  let index=history.length-1, entry=recent;
  for(;index>=0;index--){
    const e=history[index], before=e.value_before?.[0]?.lead_status, to=e.value_after?.[0]?.lead_status;
    if(index && history[index-1].created_at===e.created_at)return null;
    if(!before||!to)return null;
    if(before.pipeline_id===to.pipeline_id || !SLA_PIPELINES.includes(before.pipeline_id) || !SLA_PIPELINES.includes(to.pipeline_id) || catalog.get(before.pipeline_id+":"+before.id)!==catalog.get(to.pipeline_id+":"+to.id))return {at:e.created_at*1000,id:e.id};
    const previous=history[index-1]?.value_after?.[0]?.lead_status;
    if(previous && (previous.id!==before.id||previous.pipeline_id!==before.pipeline_id))return null;
    entry=e;
  }
  return created && entry.created_at>=created.created_at?{at:created.created_at*1000,id:created.id}:null;
}
function chooseCert(lead,links) {
  const number=String(field(lead,3135463)||"");
  const matches=[...new Map([...certs.get("lead:"+lead.id)||[],...certs.get("number:"+number)||[],...links.flatMap(l=>certs.get("cash:"+l.number)||[])].map(c=>[c.number,c])).values()];
  return matches.length===1?matches[0]:null;
}
async function loadCash(){
  const rows=await sql`select number,amo_lead_id as id,stage,data->>'kind' as kind,data->>'rentalStatus' as rental_status,data->>'isTest' as test,
    data->>'store' as store, data->>'id' like 'amo-%' as mirror, data->>'reservedUntil' as until,
    data->>'amoEditOutbox' as outbox from deals where amo_lead_id is not null`;
  for(const row of rows)append(bindings,Number(row.id),row);
  for(const row of await sql`select t.id,t.kind,t.status,t.deal_number as number,t.assignee_role,split_part(t.idempotency_key,':',1) as origin,d.created_at as deal_created,d.data->>'rentalReturnedAt' as returned,d.data->>'rentalStatus' as rental_status,t.metadata->>'dueDate' as due_date,t.metadata->>'dueAt' as due_at,t.metadata->>'reservedUntil' as reserved_until,t.created_at,t.completed_at,d.amo_lead_id as lead,d.stage,d.data->>'isTest' as test from tasks t join deals d on d.number=t.deal_number where t.kind in ('reserve','movement','movement_accept','assemble_cdek','call_courier','promise_follow') or (t.status='pending' and (t.metadata ? 'dueDate' or t.metadata ? 'dueAt' or t.kind in ('unreserve','reserve_call')))`)append(cashTasks,Number(row.number),row);
  for(const c of await sql`select c.number,c.valid_until,c.balance,c.status,c.buyer_deal_number,n.source_key from certificates c left join certificate_numbers n on c.number=n.number`){
    if(c.source_key?.startsWith("amo:32417154:"))append(certs,"lead:"+c.source_key.split(":").at(-1),c);
    append(certs,"number:"+c.number,c);if(c.buyer_deal_number)append(certs,"cash:"+c.buyer_deal_number,c);
  }
}
function blockedBinding(lead){const b=bindings.get(lead.id)||[];return b.some(l=>l.test==="true" || cashTests.has(l.number))?"Тест кассы":b.length>1?"Несколько связей с кассой":b.some(l=>l.outbox)?"Касса сохраняет правки":null;}
async function load(){
  const pipelines=await pages("/leads/pipelines","pipelines");
  for(const pid of DIGEST_PIPELINES){
    const pipe=pipelines.find(x=>x.id===pid);if(!pipe)throw Error("missing pipeline "+pid);
    pipelineNames[pid]=pipe.name;
    const statuses=pipe._embedded.statuses.filter(s=>s.type!==1);
    for(const s of statuses)catalog.set(pid+":"+s.id,s.name.replace("Счёт","Счет"));
    const params={};statuses.filter(s=>![142,143].includes(s.id)).forEach((s,i)=>{params["filter[statuses]["+i+"][pipeline_id]"]=pid;params["filter[statuses]["+i+"][status_id]"]=s.id;});
    const rows=await pages("/leads","leads",params);scope[pid]=rows.length;
    for(const l of rows){if(l.pipeline_id!==pid||closed(l)||books.has(l.id))throw Error("invalid open scope");books.set(l.id,l);}
  }
  const all=await pages("/tasks","tasks",{"filter[is_completed]":0});
  for(const t of all){if(t.entity_type==="leads"&&!t.is_completed)append(tasksByLead,t.entity_id,t);}
  await loadCash();
  const cashIds=[...cashTasks.values()].flat().filter(t=>t.status==="pending" && t.lead).map(t=>Number(t.lead));
  const outside=[...new Set([...tasksByLead.keys(), ...cashIds])].filter(id=>!books.has(id));
  for(const [id,rows] of await members("/leads","leads",outside,{},40))books.set(id,rows[0]);
  for(const id of outside)if(!books.has(id))issue(id,"","Карточка открытой задачи недоступна");
  const ids=[...books.values()].filter(l=>!guard(l)&&SLA_PIPELINES.includes(l.pipeline_id)&&(SLA_STAGES[catalog.get(l.pipeline_id+":"+l.status_id)]||l.status_id===143)).map(l=>l.id);
  for(const [id,ev] of await members("/events","events",ids,{"filter[entity]":"lead","filter[type]":"lead_status_changed"}))histories.set(id,ev);
  const without=ids.filter(id=>!histories.has(id)||histories.get(id).some(e=>e.value_before?.[0]?.lead_status?.pipeline_id!==e.value_after?.[0]?.lead_status?.pipeline_id));
  for(const [id,ev] of await members("/events","events",without,{"filter[entity]":"lead","filter[type]":"lead_added"}))histories.set(id,[...histories.get(id)||[],...ev]);
  for(const [id,ts] of await members("/tasks","tasks",ids,{"filter[entity_type]":"leads","filter[is_completed]":1},20))completed.set(id,ts);
  for(const [name,id] of [["Встреча назначена",3382311],["В аренде",3322895],["Сертификат оплачен",3169911],
                         ["Товар отложен",3810739],["Товар отложен",3810737]]){
    const cards=ids.filter(key=>catalog.get(books.get(key).pipeline_id+":"+books.get(key).status_id)===name);
    for(const [lid,events] of await members("/events","events",cards,{"filter[entity]":"lead","filter[type]":"custom_field_"+id+"_value_changed"})){
      calendarChanges.set(lid,Math.max(calendarChanges.get(lid)||0,...events.map(e=>e.created_at*1000)));
    }
  }
  await evidence([...books.values()].filter(l=>!guard(l)).map(l=>l.id));
}
function calculate(lead) {
  const stage=catalog.get(lead.pipeline_id+":"+lead.status_id)||"";
  if(guard(lead)||held.has(lead.id))return;
  const links=bindings.get(lead.id)||[], block=blockedBinding(lead);
  if(block==="Тест кассы")return;
  const open=tasksByLead.get(lead.id)||[], done=completed.get(lead.id)||[];
  for(const t of open)tasks.push({id:t.id,lead_id:lead.id,pipeline_id:lead.pipeline_id,stage,owner:t.responsible_user_id,due:t.complete_till*1000,source:"amo",closed:closed(lead)});
  if(block){issue(lead.id,stage,block);return;}
  if(closed(lead)&&!(lead.status_id===143 && open.length))return;
  const entry=lastEntry(lead,histories.get(lead.id)||[]);
  const policy=stageSla(lead,stage,entry?.at,{since:durablePolicy.since});
  if(lead.pipeline_id===9601246 && !closed(lead) && !policy.due && !policy.missing.length)
    issue(lead.id,stage,"В жалобе не указан отдельный срок этапа",true);
  const cert=policy.key==="certificate"?chooseCert(lead,links):null;
  if(cert && !slaDate(lead,3169911) && /^\d{4}-\d{2}-\d{2}$/.test(cert.valid_until)){
    const ms=Date.parse(cert.valid_until+"T00:00:00+03:00");
    if(Number.isFinite(ms)&&entry)Object.assign(policy,stageSla(lead,stage,entry.at,{verifiedDate:ms}));
  }
  if(cert?.status==="used" || cert?.status==="cancelled" || (cert && Number(cert.balance)===0)){
    issue(lead.id,stage,"Сверить этап с погашением или отменой сертификата");return;
  }
  if(policy.key==="rental" && links.length===1 && ["returned","closed"].includes(links[0].rental_status)){
    issue(lead.id,stage,"Возврат аренды уже отмечен в кассе");return;
  }
  if(policy.key && policy.due && entry && !closed(lead) && now-entry.at>=90000 &&
     (links.every(link=>link.stage===stage) || (policy.key==="certificate" && slaDate(lead,3169911)!==null)) &&
     !(["promise","hold"].includes(policy.key) && policy.missing.length) &&
     slaDate(lead,TECH_DUE)!==slaMidnight(policy.due)){
    const old=field(lead,TECH_DUE)??null;
    actions.push({op:"stage_date", lead:lead.id,stage,kind:policy.key,owner:lead.responsible_user_id,
      due:slaMidnight(policy.due),entry:entry.id,old,key:hash([lead.id,entry.id,"stage_date"].join(":"))});
  }
  if(policy.key && links.some(link=>link.stage!==stage))issue(lead.id,stage,"Этап кассы отличается");
  if(!closed(lead)&&policy.due)stages.push({lead_id:lead.id,pipeline_id:lead.pipeline_id,stage,owner:lead.responsible_user_id,entry:entry?.at||null,due:policy.due});
  for(const name of policy.missing)issue(lead.id,stage,name,true);
  if(!entry)return;
  const link=links[0], jobs=receipts.get(lead.id)||[], date=slaDate(lead,3382311);
  const changed=Math.max(entry.at,calendarChanges.get(lead.id)||0);
  const check = (rule, target) => reminderControl({rule,date:target,now,changed,jobs,...health.get(lead.id)});
  let prompt="";
  let skipMeeting=false;
  if(policy.key==="meeting"){
    const reminder=check("legacy-meeting_today",date);
    skipMeeting=reminder.wait;
    prompt=reminder.reason||"";
    if(date && now>=slaMidnight(date,1) && now<slaMidnight(date,2)){
      const follow=check("legacy-meeting_followup",date);
      if(follow.reason)issue(lead.id,stage,"После встречи. "+follow.reason);
    }
  }else if(policy.key==="hold"){
    prompt=holdControl(lead,link);
    if(!prompt && field(lead,3810737)==="Платная")
      prompt=check("legacy-paid_hold",slaDate(lead,3810739)).reason||"";
    if(!prompt && field(lead,3810737)==="Бесплатная"){
      const confirmation=jobs.find(j=>j.rule==="kassa-free-hold-confirmation" && j.source*1000>=entry.at);
      if(confirmation && ["failed","blocked","uncertain","expired"].includes(confirmation.state))
        prompt=confirmation.reason||"Проверь подтверждение бесплатной отложки в переписке";
    }
    if(prompt && !policy.tasks.some(a=>a.kind==="hold"))policy.tasks.push({kind:"hold",start:entry.at,due:slaMidnight(now,1)-1000});
  }
  if(prompt)issue(lead.id,stage,prompt);
  if(policy.key==="certificate" && !policy.due) {
    policy.tasks.push({kind:"review_certificate",start:now,due:slaMidnight(now,2)-1000});
  }
  if(lead.status_id===143 && SLA_PIPELINES.includes(lead.pipeline_id) && ["Не было размера","Нет в ассортименте","Много перешивать","Не устроило качество","Не нравится крой","Другое"].includes(field(lead,3134051)))policy.tasks=[{kind:"failure",due:entry.at+day,start:entry.at}];
  for(const a of policy.tasks){
    const k=a.kind;
    if (k === "courier" && lead.pipeline_id === 9601214 &&
        [true, 1, "true", "1"].includes(field(lead, 3828225))) continue;
    if (k === "visit_followup") {
      // Digital Pipeline owns this timer in Sales. A second writer can race
      // amoCRM and can replay old meetings after a stage re-entry.
      if (lead.pipeline_id === 9601214) continue;
      // Preserve an existing follow-up and its manually agreed deadline.
      if (open.some(t => t.task_type_id === types[k] && kindOf(t) === k)) continue;
      // A missed day must not create an already-overdue task on a later scan.
      if (a.due < now || a.start < entry.at) continue;
    }
    const calendarKind=["certificate","rental","visit_followup","meeting_reminder","hold"].includes(k);
    if(a.start>activationAt && !(calendarKind && open.some(t=>t.task_type_id===types[k] && kindOf(t)===k)))continue;
    if(k==="certificate" && (!cert || Number(cert.balance)<=0)){issue(lead.id,stage,"Подтвердить остаток и статус сертификата");continue;}
    const waiting=k==="meeting_reminder" && skipMeeting;
    const hint = ["meeting_reminder","hold"].includes(k) ? prompt : "";
    const cash=link?(cashTasks.get(link.number)||[]):[];
    if(link && link.stage!==stage){issue(lead.id,stage,"Этап кассы отличается");continue;}
    if(link && shopKinds[k]) {
      const match=cash.filter(t=>shopKinds[k].includes(t.kind) && t.status!=="cancelled" && (t.status==="pending" || new Date(t.completed_at).getTime()>=entry.at));
      for(const t of match.filter(t=>t.status==="pending")){
        const expected=ymd(a.due);
        if(t.due_date && t.due_date!==expected && !t.due_at){issue(lead.id,stage,"Проверить установленный срок кассовой задачи");continue;}
        if(!t.due_at || Date.parse(t.due_at)!==a.due)actions.push({op:"cash",kind:k,lead:lead.id,number:link.number,stage,id:t.id,old:t.due_date,oldAt:t.due_at,due:a.due,owner:t.assignee_role,entry:entry.id});
      }
      if(!match.length)issue(lead.id,stage,"Проверить исполнение задачи в кассе");
      if(!open.some(t=>t.created_at*1000>=entry.at && t.task_type_id===types[k] && kindOf(t)===k))continue;
    }
    const group=[...open,...done].filter(t=>t.created_at*1000>=entry.at && t.task_type_id===types[k] &&
      (!t.is_completed || !calendarKind || t.updated_at*1000>=(calendarChanges.get(lead.id)||0)));
    const occurrence=calendarKind && calendarChanges.has(lead.id) ? ":"+calendarChanges.get(lead.id) : "";
    const key=hash([lead.id,entry.id,k+occurrence].join(":"));
    const marker="[MB-SLA:"+key+"]";
    const own=group.filter(t=>t.text?.includes(marker));
    const native=group.filter(t=>kindOf(t)===k);
    const matching=[...new Map([...own,...native].map(t=>[t.id,t])).values()];
    if(matching.some(t=>t.is_completed)){
      if(matching.some(t=>!t.is_completed))issue(lead.id,stage,"Открыта задача по уже выполненному действию");
      continue;
    }
    if(k==="review_certificate" && matching.length)continue;
    if(matching.length>1){issue(lead.id,stage,"Несколько задач для одного действия");continue;}
    const t=matching[0];
    if(waiting){
      // Clear obsolete advice only on an unchanged reminder that we created.
      if(!t || !t.text?.includes("\nПодсказка: "))continue;
      a.due=t.complete_till*1000;
    }
    if(hint){
      // An existing manual deadline is never moved forward on the next daily scan.
      const end=slaMidnight(now,1)-1000;
      a.due=t ? t.complete_till*1000 : a.due<now ? end : Math.min(a.due,end);
    }
    const taskText=messages[k]+(hint?"\nПодсказка: "+hint:"")+"\n"+marker;
    const common={kind:k,stage,lead:lead.id,pipeline:lead.pipeline_id,status:lead.status_id,owner:lead.responsible_user_id,due:a.due,start:a.start,entry:entry.id,key,marker,version:lead.updated_at};
    if(t){
      const prior=Object.values(journal).filter(j=>j.id===t.id && j.state==="verified" && j.textHash)
        .sort((x,y)=>y.at-x.at)[0];
      const mayEdit=["meeting_reminder","hold"].includes(k) && taskText!==t.text && kindOf(t)===k &&
        (hint || t.text?.includes("\nПодсказка: ")) &&
        (prior ? prior.textHash===hash(t.text) && t.updated_at===prior.updatedAt && prior.lead===lead.id &&
          t.text?.endsWith(prior.marker) : own.length && t.created_by===0 && t.updated_at===t.created_at);
      if(t.complete_till===Math.floor(a.due/1000) && !mayEdit)continue;
      if(t.text?.includes("[MB-AUTO:")){issue(lead.id,stage,"Срок обслуживает серверный исполнитель");continue;}
      const recorded=Object.values(journal).find(j=>j.id===t.id && j.op==="create" && j.state==="verified" && t.text?.includes(j.marker));
      const manualTime=t.updated_by && t.updated_at!==t.created_at && t.complete_till!==(prior?.due??recorded?.due??-1);
      if((!own.length && !recorded && t.created_by!==0) || manualTime){
        const earlier=["new","qualify","wants_visit","wants_order","not_purchased","transfer","assembly"].includes(k) &&
          t.complete_till*1000>=entry.at && t.complete_till*1000<=a.due;
        if(!earlier)issue(lead.id,stage,"Ручной срок задачи выходит за норматив этапа");
        continue;
      }
      actions.push({...common,op:"update",id:t.id,old:t.complete_till,actor:t.responsible_user_id,stamp:t.updated_at,textHash:hash(t.text),
        taskText:mayEdit ? taskText : undefined});
    }else{
      if(a.start>activationAt || k==="failure")continue;
      if(["transfer","reserve","assembly"].includes(k)){issue(lead.id,stage,"Требуется подтверждение исполнителя магазина");continue;}
      if(k!=="review_certificate" && (group.some(t=>!kindOf(t)) || open.some(t=>!kindOf(t) && !t.text?.includes("[MB-SLA:")))){issue(lead.id,stage,"Проверить ручную задачу перед постановкой");continue;}
      const bridgeKind={visit_followup:"visit_followup",pickup:"pickup_control",shipped:"shipping_control",rental:"rental_return",hold:"hold_visit"}[k]||k;
      if((owners.get(lead.id)||[]).some(t=>t.kind===bridgeKind && (t.occurrence==="entry:"+entry.id || t.occurrence.startsWith("date:")) && (lead.pipeline_id!==9601214 || t.id || ["inflight","uncertain","update_uncertain","update_inflight"].includes(t.state)))){issue(lead.id,stage,"Исполнение задачи проверяет мост");continue;}
      if(["pickup","shipped"].includes(k) && lead.pipeline_id===9601214 && now-entry.at<3*60000)continue;
      if(k==="promise" && !slaDate(lead,3815335)){issue(lead.id,stage,"Требуется согласованный срок обещания");continue;}
      if(k==="hold" && !slaDate(lead,3810739) && !hint)continue;
      if(now-entry.at<90000)continue;
      actions.push({...common,op:"create",taskText});
    }
  }
}

function cashObligations(){
  for(const rows of cashTasks.values())for(const t of rows){
    if(t.status!=="pending" || t.test==="true" || cashTests.has(t.number))continue;
    const lead=Number(t.lead)||null, current=lead?books.get(lead):null;
    if(lead && (knownTests.has(lead)||held.has(lead)||current&&guard(current)))continue;
    const day=taskDeadline({kind:t.kind,metadata:{dueDate:t.due_date,reservedUntil:t.reserved_until}});
    const due=t.due_at?Date.parse(t.due_at):day?Date.parse(day+"T23:59:59+03:00"):null;
    let a=actions.find(a=>a.op==="cash"&&a.id===t.id);
    // Standalone or out-of-sync cash-desk tasks still belong to their real queue.
    // The automatic creation event at the initial stage is an independent anchor.
    if(!a && !due && t.origin==="reserve" && t.stage==="Товар в магазине" &&
       Math.abs(new Date(t.created_at)-new Date(t.deal_created))<60000 && (!lead || current&&!blockedBinding(current))){
      a={op:"cash",kind:"reserve",lead,stage:t.stage,id:t.id,number:t.number,old:null,oldAt:null,
         due:slaMidnight(new Date(t.deal_created).getTime(),1)-1000,owner:t.assignee_role};
      actions.push(a);
    }
    if(!due && !a)issue(lead,t.stage,"У открытой кассовой задачи не подтверждён срок");
    if(due)tasks.push({id:t.id,lead_id:lead,number:t.number,stage:t.stage,pipeline_id:current?.pipeline_id??0,source:"cash",owner:0,role:t.assignee_role,due});
  }
}

function signature(ts) {
  return hash(ts.map(t=>[t.id,t.updated_at,t.created_at,t.complete_till,t.is_completed,t.responsible_user_id,t.task_type_id,hash(t.text)].join(":")).sort().join("|"));
}
function fingerprint(l) {
  const relevant=[TECH_DUE,3169911,3815335,3810739,3810737,3382311,3185681,3322895,3135463,3828225,3158921,3825941];
  return hash(JSON.stringify([l.pipeline_id,l.status_id,l.responsible_user_id,l.updated_at,relevant.map(id=>field(l,id))]));
}
function evidenceStamp(id){
  const values = [...(owners.get(id)||[]), ...(receipts.get(id)||[])].map(r=>JSON.stringify(r)).sort();
  return hash(JSON.stringify([held.has(id),values,health.get(id)]));
}
async function freshProof(a){
  const l=await amo("/leads/"+a.lead);
  if(l.id!==a.lead || guard(l) || fingerprint(l)!==a.leadHash)return false;
  if(a.evidenceHash){
    await evidence([a.lead]);
    if(held.has(a.lead) || evidenceStamp(a.lead)!==a.evidenceHash)return false;
  }
  if(a.kind==="certificate" || a.kind==="review_certificate"){
    const certNumber=String(field(l,3135463)||"");
    const fresh=await sql`select c.number,c.valid_until,c.balance,c.status from certificates c left join certificate_numbers n on n.number=c.number
      where c.number::text=${certNumber} or n.source_key=${"amo:32417154:"+a.lead} or c.buyer_deal_number in (select number from deals where amo_lead_id=${a.lead})`;
    const initial=chooseCert(l,bindings.get(a.lead)||[]);
    if(fresh.length>1 || (!!initial!==!!fresh.length) || (initial && ["number","status","balance","valid_until"].some(k=>String(initial[k])!==String(fresh[0][k]))))return false;
  }
  const rows=await sql`select number,stage,coalesce(data->>'isTest','false') as test,data->>'amoEditOutbox' as outbox,
    data->>'store' as store, data->>'id' like 'amo-%' as mirror, data->>'reservedUntil' as until from deals where amo_lead_id=${a.lead}`;
  if(rows.length>1 || rows.some(r=>r.test==="true"||r.outbox||cashTests.has(r.number)))return false;
  if(a.kind==="rental" && rows.length){
    const [r]=await sql`select data->>'rentalStatus' as state,data->>'rentalReturnedAt' as returned from deals where amo_lead_id=${a.lead}`;
    if(r?.returned || ["returned","closed"].includes(r?.state))return false;
  }
  const old=bindings.get(a.lead)||[];
  if(rows.length!==old.length || rows.some(r=>!old.some(o=>o.number===r.number&&o.stage===r.stage&&
      o.store===r.store&&o.until===r.until&&o.mirror===r.mirror)))return false;
  return true;
}
function lastFieldEvent(events){
  const sorted=[...events].sort((a,b)=>b.created_at-a.created_at);
  if(sorted.length>1 && sorted[0].created_at===sorted[1].created_at)return {ambiguous:true};
  return sorted[0]??null;
}
function fieldOwnerMatches(a,event){
  if(event?.ambiguous)return false;
  const stamp=event?.value_after?.[0]?.custom_field_value?.timestamp??null;
  if(event && Number(stamp)!==Number(a.old))return false;
  if(event?.created_by===0 || (!event && a.old===null))return true;
  return !!event && Object.values(journal).some(j=>j.op==="stage_date" && j.lead===a.lead &&
    j.state==="verified" && j.due===Number(a.old) && j.readAt && event.created_at*1000<=j.readAt+1000 &&
    event.created_at*1000>=j.at-1000);
}
async function checkStageDateOwners(){
  const ids=actions.filter(a=>a.op==="stage_date").map(a=>a.lead);
  const changed=await members("/events","events",ids,{"filter[entity]":"lead","filter[type]":"custom_field_3279145_value_changed"});
  for(let i=actions.length-1;i>=0;i--){
    const a=actions[i];
    if(a.op!=="stage_date")continue;
    const event=lastFieldEvent(changed.get(a.lead)||[]);
    const prior=journal[a.key+":stage_date"];
    if(prior?.state==="rejected" && prior.old===a.old && prior.due===a.due/1000){
      issue(a.lead,a.stage,"amoCRM отклонила запись технического срока (HTTP "+prior.status+")");
      actions.splice(i,1);continue;
    }
    if(!fieldOwnerMatches(a,event)){
      issue(a.lead,a.stage,"Проверить автора изменения поля «Переход на след. этап до»");
      actions.splice(i,1);
    }else fieldEvents.set(a.lead,event?.id??null);
  }
}
async function writeStageDate(a){
  const identity=a.key+":stage_date";
  const previous=journal[identity];
  if(previous?.state==="rejected" && previous.old===a.old && previous.due===a.due/1000)return "rejected";
  if(previous?.state==="pending" && (previous.old!==a.old || previous.due!==a.due/1000 ||
     (previous.attempts||1)>=2))return "needs_review";
  if(!await freshProof(a))return "changed";
  const history=await amo("/events",{"filter[entity]":"lead","filter[entity_id]":a.lead,
    "filter[type]":"custom_field_3279145_value_changed",limit:2});
  const events=history._embedded?.events||[];
  if(events.some(e=>e.entity_id!==a.lead || e.type!=="custom_field_3279145_value_changed"))return "changed";
  const event=lastFieldEvent(events);
  if(!fieldOwnerMatches(a,event) || (event?.id??null)!==fieldEvents.get(a.lead))return "changed";
  if(!await freshProof(a))return "changed";
  const due=a.due/1000;
  journal[identity]={op:a.op,state:"pending",lead:a.lead,entry:a.entry,at:Date.now(),attempts:(previous?.attempts||0)+1,old:a.old,due};
  write("stage-sla-journal.json",journal);
  try{
    await amo("/leads/"+a.lead,{},"PATCH",{custom_fields_values:[{field_id:TECH_DUE,values:[{value:due}]}]});
    const check=await amo("/leads/"+a.lead);
    if(check.id!==a.lead || slaDate(check,TECH_DUE)!==a.due)return "uncertain";
    Object.assign(journal[identity],{state:"verified",readAt:Date.now()});
    write("stage-sla-journal.json",journal);
    return "stage_date";
  }catch(error){
    const rejected=[400,403,422].includes(error.status);
    Object.assign(journal[identity],{state:rejected?"rejected":"pending",status:error.status??null,fields:error.fields??[]});
    write("stage-sla-journal.json",journal);
    console.warn("stage_date",a.lead,error.status||"network",error.fields||[]);
    return rejected?"rejected":"uncertain";
  }
}
// Ownership updates mask the last editor of a task. Only deadline events
// establish who set its current date. Never turn a live deadline into arrears.
async function protectShiftDeadlines(list, readEvents, report, at, ledger={}) {
  for (let i=list.length-1;i>=0;i--) {
    const a=list[i];
    if(a.op!=="update" || Math.floor(a.due/1000)===a.old)continue;
    let reason="";
    if(a.old*1000>=at && a.due<at)reason="Норматив истёк, действующий срок задачи сохранён";
    else {
      try {
        const rows=await readEvents("/events","events",{"filter[entity]":"task",
          "filter[entity_id]":a.id,"filter[type]":"task_deadline_changed"});
        if(rows.some(e=>e.entity_id!==a.id || e.entity_type!=="task" ||
          e.type!=="task_deadline_changed" || !Number.isInteger(e.created_at)))throw Error("unexpected event");
        const last=Math.max(...rows.map(e=>e.created_at));
        const latest=rows.filter(e=>e.created_at===last);
        if(!rows.length && Object.values(ledger).some(j=>j.id===a.id && j.lead===a.lead &&
          j.state==="verified" && j.due===a.old && j.op==="create"))continue;
        if(latest.length!==1 || latest[0].value_after?.[0]?.task_deadline?.timestamp!==a.old)
          reason="Автор текущего срока не подтверждён, срок сохранён";
        else if(latest[0].created_by!==0)reason="Сохранён срок, установленный сотрудником";
      } catch {
        reason="История срока недоступна, срок сохранён";
      }
    }
    if(reason){report(a.lead,a.stage,reason);list.splice(i,1);}
  }
}
async function applyChanges(list){
  const outcome={};
  const add=k=>outcome[k]=(outcome[k]||0)+1;
  for(const a of list){
    if(a.op==="create" && a.start>Date.now())await sleep(a.start-Date.now());
    if(a.op==="stage_date"){const result=await writeStageDate(a);add(result);if(result==="uncertain")break;continue;}
    if(a.op==="cash"){
      if(a.lead && !await freshProof(a)){add("changed");continue;}
      const due=new Date(a.due).toISOString();
      const result=await sql.begin(async tx=>{
        const old=await tx`select t.id from tasks t join deals d on d.number=t.deal_number where t.id=${a.id} and t.deal_number=${a.number} and d.stage=${a.stage} and d.amo_lead_id is not distinct from ${a.lead||null} and coalesce(d.data->>'isTest','false')<>'true' and t.status='pending' and t.metadata->>'dueAt' is not distinct from ${a.oldAt||null} and t.metadata->>'dueDate' is not distinct from ${a.old||null} for update of t,d`;
        if(old.length!==1)return false;
        const updated=await tx`update tasks set metadata=coalesce(metadata,'{}'::jsonb)||${tx.json({dueDate:ymd(a.due),dueAt:due})}::jsonb where id=${a.id} returning metadata->>'dueAt' as value`;
        return updated[0].value===due;
      });
      add(result?"cash":"changed");continue;
    }
    const identity=a.key+":"+a.op+":"+(a.id||"new");
    const previous=journal[identity];
    if(previous?.state==="pending"){add("uncertain");continue;}
    if(!await freshProof(a)){add("changed");continue;}
    const ts=await pages("/tasks","tasks",{"filter[entity_type]":"leads","filter[entity_id]":a.lead,"filter[is_completed]":0});
    if(ts.some(t=>t.entity_id!==a.lead||t.entity_type!=="leads")||signature(ts)!==a.taskHash){add("changed");continue;}
    if(a.op==="create"){
      const done=await pages("/tasks","tasks",{"filter[entity_type]":"leads","filter[entity_id]":a.lead,"filter[is_completed]":1});
      if(done.some(t=>t.entity_id!==a.lead||t.entity_type!=="leads")||signature(done)!==a.doneHash||done.some(t=>t.text?.includes(a.marker))){add("changed");continue;}
    }
    if(!await freshProof(a)){add("changed");continue;}
    const due=Math.floor(a.due/1000);
    journal[identity]={state:"pending",at:Date.now(),id:a.id||null,old:a.old??null,due,lead:a.lead,marker:a.marker,op:a.op,
      textHash:a.taskText ? hash(a.taskText) : undefined};
    write("stage-sla-journal.json",journal);
    try{
      let id=a.id;
      if(a.op==="update"){
        const actual=await amo("/tasks/"+id);
        if(actual.entity_id!==a.lead||actual.is_completed||actual.updated_at!==a.stamp||actual.complete_till!==a.old||actual.responsible_user_id!==a.actor||hash(actual.text)!==a.textHash){
          journal[identity].state="changed";write("stage-sla-journal.json",journal);add("changed");continue;
        }
        await amo("/tasks/"+id,{},"PATCH",{complete_till:due,...(a.taskText?{text:a.taskText}:{})});
      }else{
        const result=await amo("/tasks",{},"POST",[{entity_id:a.lead,entity_type:"leads",responsible_user_id:a.owner,task_type_id:types[a.kind],complete_till:due,text:a.taskText}]);
        id=result._embedded?.tasks?.[0]?.id;
      }
      if(!id)throw Error("missing task id");
      const check=await amo("/tasks/"+id);
      if(check.id!==id||check.entity_id!==a.lead||check.complete_till!==due || (a.op==="create"&&!check.text?.includes(a.marker)))throw Error("readback mismatch");
      if(a.taskText && hash(check.text)!==journal[identity].textHash)throw Error("task text mismatch");
      journal[identity]={...journal[identity],state:"verified",id,updatedAt:check.updated_at};
      write("stage-sla-journal.json",journal);add(a.op);
    }catch(error){add("uncertain");console.error("Запись требует сверки:",a.lead,a.kind);break;}
  }
  console.log("Проверено после записи",JSON.stringify(outcome));
}

async function run(){
  const lock=await sql.reserve();
  try{
    const [row]=await lock`select pg_try_advisory_lock(193817424) as acquired`;
    if(!row.acquired)throw Error("SLA scan in progress");
    await load();
    for(const lead of books.values())calculate(lead);
    await protectShiftDeadlines(actions,pages,issue,Date.now(),journal);
    cashObligations();
    await checkStageDateOwners();
    if((apply||save) && !fs.existsSync(path.join(dir,"stage-sla-effective.json"))) write("stage-sla-effective.json",durablePolicy);
    for(const item of Object.values(journal).filter(j=>j.state==="pending")){
      if(item.op==="stage_date"){
        const actual=books.get(item.lead);
        if(actual && slaDate(actual,TECH_DUE)===item.due*1000 && apply){
          Object.assign(item,{state:"verified",readAt:Date.now()});write("stage-sla-journal.json",journal);
        }else if(!actual || slaDate(actual,TECH_DUE)!==item.due*1000)issue(item.lead,"","Требуется подтверждение записи даты этапа");
        continue;
      }
      const ts=[...(tasksByLead.get(item.lead)||[]),...(completed.get(item.lead)||[])];
      const matches=ts.filter(t=>item.op==="create"?t.text?.includes(item.marker):t.id===item.id);
      if(matches.length===1 && matches[0].complete_till===item.due && (!item.textHash||hash(matches[0].text)===item.textHash)){
        if(apply){item.id=matches[0].id;item.state="verified";item.updatedAt=matches[0].updated_at;write("stage-sla-journal.json",journal);}
      }else issue(item.lead,"","Требуется подтверждение предыдущей записи задачи");
    }
    const cards={};
    for(const id of new Set([...stages,...tasks,...issues].map(row=>row.lead_id))){
      const l=books.get(id);
      if(!l)continue;
      cards[id]={outcome:l.status_id===142?"success":l.status_id===143?"fail":"open",
        reason:l.status_id===143 ? String(field(l,3134051)||"Причина не указана") : "Причина не указана"};
    }
    const queue = [...books.values()].filter(lead => !closed(lead) && REPORT_PIPELINES.includes(lead.pipeline_id) &&
      !guard(lead) && blockedBinding(lead) !== "Тест кассы")
      .map(lead => ({id:lead.id, created:lead.created_at * 1000, pipelineId:lead.pipeline_id,
        stage:catalog.get(lead.pipeline_id + ":" + lead.status_id) || "Этап не установлен"}));
    const snapshot={at:now,readThrough:Date.now(),scope,pipelineNames,cards,stages,tasks,issues,queue};
    for(const a of actions){
      if(a.lead && books.has(a.lead)){a.leadHash=fingerprint(books.get(a.lead));a.evidenceHash=evidenceStamp(a.lead);}
      a.taskHash=signature(tasksByLead.get(a.lead)||[]);
      a.doneHash=signature(completed.get(a.lead)||[]);
    }
    const countBy = (items,key)=>items.reduce((acc,row)=>{const k=row[key];acc[k]=(acc[k]||0)+1;return acc;},{});
    console.log(JSON.stringify({at:new Date(now),scope,stages:stages.filter(s=>s.due<now).length,overdueTasks:tasks.filter(t=>t.due<now).length,issues:countBy(issues,"reason"),actions:countBy(actions,"op"),kinds:countBy(actions,"kind")}));
    const audit={at:now,scope,stages,tasks,issues,actions};
    if(args.has("--record")||apply&&actions.length)write("stage-sla-audit-"+now+".json",audit);
    function publish(){
      const file = "stage-sla-incidents.json";
      const ledger = stored(file, {from:now, through:now, gaps:[], rows:{}});
      if (now - ledger.through > 15 * 60000) ledger.gaps.push([ledger.through, now]);
      for (const [kind, rows] of [["stage", stages], ["task", tasks]]) {
        for (const row of rows) {
          if (row.due < ledger.from || Math.floor(row.due / 1000) >= Math.floor(now / 1000)) continue;
          const subject = kind === "stage" ? [row.lead_id, row.pipeline_id, row.stage, row.entry] : [row.source, row.id];
          const key = JSON.stringify([kind, ...subject, row.due]);
          ledger.rows[key] ??= {...row, kind, key, observedAt:now, outcome:cards[row.lead_id]?.outcome,
            reasonAtObservation:cards[row.lead_id]?.reason};
        }
      }
      ledger.through = now;
      write(file, ledger);
      write("crm-queue-day-" + ymd(now) + ".json", {at:now, queue});
      write("stage-sla-current.json",snapshot);
      write("stage-sla-day-"+ymd(now)+".json",snapshot);
    }
    if(save && !apply)publish();
    if(apply){
      const updateDates=args.has("--fields") || fs.existsSync(path.join(dir,"stage-sla-dates-enabled"));
      const work=[...actions.filter(a=>a.op!=="stage_date"), ...actions.filter(a=>a.op==="stage_date" && updateDates)];
      if(work.length)await applyChanges(work.slice(0,batch));
      if(save && !work.length){publish();console.log("SLA_SNAPSHOT_PUBLISHED");}
    }
  }finally{await lock`select pg_advisory_unlock(193817424)`;lock.release();}
}
try{await run();}catch(e){console.error("stage-sla:",String(e.message).slice(0,200));process.exitCode=1;}finally{await sql.end();}

