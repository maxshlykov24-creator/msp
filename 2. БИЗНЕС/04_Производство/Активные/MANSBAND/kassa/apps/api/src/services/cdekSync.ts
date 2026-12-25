import { getEnv } from "../env.js";
import { sql } from "../db/index.js";
import { HttpClient } from "../lib/http.js";
import { withOperationLock } from "../lib/idempotency.js";
import { type AmoLead, getLead, getPipelines } from "../clients/amo.js";
import { getByAmoLeadId } from "./deals.js";
import { createTask } from "./tasks.js";
import { configuration, getOrder, type CdekConfig } from "./cdekClient.js";
import { eligible, field, interpret, pipelines, targetStage, validNumber, value, type Parcel } from "./cdekPolicy.js";
import type { Store } from "@kassa/shared";

const env = getEnv();
const crm = new HttpClient({baseUrl:env.AMOCRM_API_BASE,headers:{Authorization:"Bearer "+env.AMOCRM_LONG_LIVED_TOKEN,
  "Content-Type":"application/json"},rps:2,maxRetries:2});
const baseUrl=env.PUBLIC_BASE_URL.replace(/\/$/,"");
const PREFIX="cdek.v1.";
const stateKey=(id:number)=>PREFIX+"lead."+id;
type Owned=Record<string,string>;
interface State { number:string; uuid?:string; stage?:number; held?:boolean; owned:Owned; pending?:Owned;
  protectedStage?:number; lastNotified?:string; lastChecked?:number; watch:boolean; issue?:string }
interface Remainder {leadId:number; number:string; uuid:string; store?:Store; rows:Parcel["missing"]; handled:string[]; done?: boolean}
type KV<T> = { key:string; value:T };
async function rows<T>(prefix:string) {
  const records = await sql<KV<string>[]>`select key,value::text as value from app_settings where starts_with(key, ${prefix})`;
  return records.map(r=>({key:r.key,value:JSON.parse(r.value) as T}));
}
async function read<T>(key:string) {
  const [rec] = await sql<KV<string>[]>`select key,value::text as value from app_settings where key=${key}`;
  return rec ? JSON.parse(rec.value) as T : undefined;
}
async function save(key:string,data:object) {
  await sql `insert into app_settings(key,value,updated_by,updated_at) values (${key}, ${JSON.stringify(data)}::jsonb, 'CDEK', now())
    on conflict(key) do update set value=excluded.value,updated_at=now(),updated_by=excluded.updated_by`;
}
function cleanError(err:unknown) {
  const s=err instanceof Error?err.message:"error";
  return /^[a-z0-9_]{2,80}$/.test(s)?s:"integration_error";
}
export async function overview() {
  const states=await rows<State>(PREFIX+"lead.");
  const returns=await rows<Remainder>(PREFIX+"return.");
  return {lastRun:await read(PREFIX+"hour"),tracked:states.filter(x=>x.value.watch).length,
    pendingReturns:returns.filter(x=>!x.value.done).length,
    issues:states.filter(x=>x.value.issue).map(x=>({lead:Number(x.key.split(".").pop()),reason:x.value.issue})),
    queued:(await rows(PREFIX+"event.")).length};
}
async function openLeads() {
  const all:AmoLead[]=[];
  for(const p of await getPipelines()){
    if(!pipelines[p.id]) continue;
    const ids=p._embedded?.statuses?.map(s=>s.id).filter(s=>![142,143].includes(s));
    if(!ids?.length) throw new Error("pipeline_catalog_incomplete");
    for(let page=1;;page++){
      const q=new URLSearchParams({limit:"250",page:String(page)});
      ids.forEach((s,i)=>{q.set("filter[statuses]["+i+"][pipeline_id]",String(p.id));q.set("filter[statuses]["+i+"][status_id]",String(s));});
      const data=await crm.get<{_embedded?:{leads:AmoLead[]};_links?:{next?:unknown}}>("/leads?"+q);
      const group=data?._embedded?.leads||[];
      all.push(...group.filter(l=>l.pipeline_id===p.id && ids.includes(l.status_id)));
      if(!data?._links?.next && group.length<250) break;
      if(page>=1000)throw new Error("crm_listing_incomplete");
    }
  }
  return all;
}
function storeOf(l:AmoLead, local?: Store | "Не определён"):Store|undefined {
  const s=value(l,field.store).toLowerCase();
  if(/пятниц|новокузнец/.test(s)) return "На Пятницкой";
  if(s.includes("бауман")) return "На Бауманской";
  if(s.includes("онлайн")) return "Онлайн-магазин";
  return local === "Не определён" ? undefined : local;
}
const fileLink=(id:number,uuid:string,k:string)=>baseUrl+"/api/cdek/doc/"+id+"/"+uuid+"/"+k;
function stable(l:AmoLead) {
  return JSON.stringify([l.pipeline_id,l.status_id,eligible(l),...Object.values(field).map(id=>value(l,id))]);
}
function crmDateMatches(actual:string,wanted:string) {
  if(actual===wanted) return true;
  if(!actual || !wanted || !Number.isFinite(Number(actual))) return false;
  const localDay=(s:string)=>new Date((Number(s)+10800)*1000).toISOString().slice(0,10);
  return localDay(actual)===localDay(wanted);
}
function equal(id:number,a:string,b:string) {return id===field.date?crmDateMatches(a,b):a===b;}
async function patchLead(l:AmoLead, changes:Owned, stage:number|undefined) {
  const body:Record<string,unknown>={};
  if(Object.keys(changes).length)body.custom_fields_values=Object.entries(changes).map(([k,v])=>({
    field_id:Number(k),values:v===""?null:[{value:Number(k)===field.date?Number(v):v}]}));
  if(stage && stage!==l.status_id)body.status_id=stage;
  if(!Object.keys(body).length)return false;
  const fresh=await getLead(l.id);
  if(!fresh || stable(l)!==stable(fresh))throw new Error("crm_changed_before_write");
  // A PATCH with an unknown result must be reconciled before any retry.
  let response:Response|undefined;
  try {
    response=await fetch(env.AMOCRM_API_BASE.replace(/\/$/,"")+"/leads/"+l.id,{
      method:"PATCH",redirect:"error",signal:AbortSignal.timeout(18000),
      headers:{Authorization:"Bearer "+env.AMOCRM_LONG_LIVED_TOKEN,"Content-Type":"application/json"},body:JSON.stringify(body)});
  } catch { /* The readback below determines whether the CRM committed it. */ }
  if(response && !response.ok && response.status<500)throw new Error("amo_write_"+response.status);

  const check=await getLead(l.id);
  if(!check || value(check,field.number)!==value(l,field.number) || (stage && check.status_id!==stage)
    || Object.entries(changes).some(([k,v])=>!equal(Number(k),value(check,Number(k)),v)))throw new Error("crm_write_unconfirmed");
  return true;
}
async function rememberRemainder(l:AmoLead,n:string,p:Parcel) {
  const key=PREFIX+"return."+l.id+"."+p.uuid;
  const old=await read<Remainder>(key);
  if(old?.done)return;
  const local=await getByAmoLeadId(l.id);
  await save(key,{leadId:l.id,number:n,uuid:p.uuid,rows:p.missing,store:storeOf(l,local?.store),handled:old?.handled??[]});
}
async function pendingCheckout(id: number) {
  const local = await getByAmoLeadId(id);
  return local?.crmState === "pending" || local?.crmState === "review";
}

async function processRemainder(key:string,r:Remainder) {
  if(r.done || await pendingCheckout(r.leadId))return;
  const d=await getOrder(r.uuid,true);
  const p=interpret(d,r.number);
  if(p.outcome!=="success" || !p.returns.length)return;
  const l=await getLead(r.leadId);
  if(!l || !eligible(l))return;
  const local=await getByAmoLeadId(l.id);
  const store=r.store||storeOf(l,local?.store);
  if(!store)throw new Error("return_store_missing");
  // One task per physical return. Use the reverse waybill's items when split into parcels.
  const accounted=new Map<string,number>();
  for(const rel of p.returns){
    const reverse=(await getOrder(rel.uuid,true)).entity;
    if(!reverse?.is_return || reverse.uuid!==rel.uuid || !reverse.cdek_number)throw new Error("return_not_confirmed");
    const statuses=reverse.statuses?.filter(s=>!s.deleted)??[];
    if(!statuses.some(s=>!["INVALID","REMOVED","CANCELED"].includes(s.code)) ||
      ["INVALID","REMOVED","CANCELED"].includes([...statuses].sort((a,b)=>Date.parse(b.date_time)-Date.parse(a.date_time))[0]?.code??""))continue;
    const reverseItems=(reverse.packages??[]).flatMap(box=>box.items??[]).filter(it=>Number(it.amount)>0)
      .map(it=>({item:[it.name,it.ware_key].filter(Boolean).join(" · "),quantity:Number(it.amount)}));
    const items=reverseItems.length?reverseItems:p.returns.length===1?p.missing:[];
    if(p.missing.length && items.some(i=>!p.missing.some(m=>m.item===i.item && m.quantity>=i.quantity)))
      throw new Error("return_positions_need_review");
    if(!items.length)throw new Error("return_items_missing");
    for(const i of items)accounted.set(i.item,(accounted.get(i.item)??0)+i.quantity);
    if(r.handled.includes(rel.uuid))continue;
    const link="https://mansband.amocrm.ru/leads/detail/"+l.id;
    const products=items.map(i=>i.item+" × "+i.quantity).join(", ");
    await createTask({kind:"manual_check",store,dealNumber:local?.number,assigneeRole:"consultant",
      title:"Принять возврат СДЭК "+reverse.cdek_number+" по сделке "+l.id+". "+products,
      idempotencyKey:"cdek-return:"+r.uuid+":"+rel.uuid,
      metadata:{source:"cdek_partial_return",amoLeadId:l.id,amoUrl:link,waybill:reverse.cdek_number,items,
        comment:link+" · Подтвердить после приёмки перечисленных позиций."}},"СДЭК");
    r.handled.push(rel.uuid);await save(key,r);
  }
  r.done=p.missing.length>0 && p.missing.every(i=>(accounted.get(i.item)??0)>=i.quantity);
  await save(key,r);
}
async function requestNotice(l:AmoLead,p:Parcel) {
  const url=env.MESSAGE_TEMPLATES_URL?.replace(/\/$/,"");
  if(!url || !env.MESSAGE_TEMPLATES_KEY)throw new Error("sender_not_configured");
  const res=await fetch(url+"/internal/templates/cdek-shipment",{method:"POST",redirect:"error",signal:AbortSignal.timeout(12000),
    headers:{"X-Reminder-Key":env.MESSAGE_TEMPLATES_KEY,"Content-Type":"application/json"},
    body:JSON.stringify({lead_id:l.id,uuid:p.uuid,number:value(l,field.number),source_at:Math.floor(p.firstMovement!/1000)})});
  if(!res.ok)throw new Error("sender_http_"+res.status);
}
export async function validNotice(id:number,uuid:string) {
  const c=await configuration(), state=await read<State>(stateKey(id)), l=await getLead(id);
  if(!c?.enabled || !l || !eligible(l) || !state || state.uuid!==uuid || state.issue || l.status_id!==pipelines[l.pipeline_id]?.shipped)return null;
  const n=value(l,field.number), old=value(l,field.oldTrack);
  if(n!==state.number || (old && old!==n) || await pendingCheckout(id))return null;
  const p=interpret(await getOrder(n),n);
  return p.uuid===uuid && p.outcome==="transit" && (p.firstMovement??0)>=c.activatedAt?n:null;
}
export async function documentAllowed(id:number,uuid:string) {
  const l=await getLead(id), s=await read<State>(stateKey(id));
  return !!l && !!s && eligible(l) && s.uuid===uuid && value(l,field.number)===s.number && !s.issue?.includes("conflict");
}
const emptyState=(n:string):State=>({number:n,owned:{},watch:true});
async function one(id:number, duplicate:Set<string>, c:CdekConfig, apply:boolean) {
  const l=await getLead(id);
  const prior=await read<State>(stateKey(id));
  if(!l || !eligible(l) || l.status_id===143 || (!prior && l.status_id===142)) {
    if(apply && prior?.watch)await save(stateKey(id),{...prior,watch:false});
    return {action:"skipped"};
  }
  const n=value(l,field.number);
  const state=prior??emptyState(n);
  const oldClosure=[142,143].includes(l.status_id);
  if(oldClosure && (prior?.number!==n || !prior?.pending)) {
    if(apply && state.watch)await save(stateKey(id),{...state,watch:false});
    return {action:"closed"};
  }
  const local=await getByAmoLeadId(id);
  if(local?.crmState==="pending" || local?.crmState==="review")
    return {action:"local_work_pending",retry:local.crmState==="pending"};
  if(local?.isTest || local?.moneyCancellation || local?.amoEditOutbox || ["pending","failed"].includes(local?.syncStatus??""))return {action:"local_work_pending"};
  if(state.pending){
    for(const [k,v] of Object.entries(state.pending)) if(equal(+k,value(l,+k),v))state.owned[k]=v;
  }
  if(state.number!==n){
    const clear:Owned={};
    for(const [k,v] of Object.entries(state.owned))if(v && equal(+k,value(l,+k),v))clear[k]="";
    if(apply){await patchLead(l,clear,undefined);await save(stateKey(id),emptyState(n));}
    if(Object.keys(clear).length || n)return {action:"rebind",retry:true};
  }
  if(!n){if(apply && prior)await save(stateKey(id),{...emptyState(""),watch:false});return {action:"empty"};}
  if(!validNumber(n) || duplicate.has(n))throw new Error(duplicate.has(n)?"number_conflict":"invalid_number");
  const p=interpret(await getOrder(n),n);
  const target:Owned={ [field.status]:p.status,[field.invoice]:fileLink(id,p.uuid,"invoice"),[field.barcode]:fileLink(id,p.uuid,"barcode") };
  if(p.date)target[field.date]=String(p.date);
  else if(state.owned[field.date] && equal(field.date,value(l,field.date),state.owned[field.date]!))target[field.date]="";
  const changes:Owned={};
  for(const [k,v] of Object.entries(target)) {
    const current=value(l,+k);
    if(equal(+k,current,v))continue;
    if(state.owned[k]!==undefined && !equal(+k,current,state.owned[k]!) && (!state.pending || !equal(+k,current,state.pending[k]??""))) throw new Error("external_field_conflict");
    if(!state.uuid && (Number(k)===field.invoice || Number(k)===field.barcode) && current && current!==v)throw new Error("legacy_document_conflict");
    changes[k]=v;
  }
  const pp=pipelines[l.pipeline_id]!;
  if(state.stage && l.status_id!==state.stage && ([pp.ready,pp.refused].includes(state.stage) || ![pp.shipped,pp.ready].includes(l.status_id)))state.held=true;
  const stage=targetStage(l,p,!!state.held || (state.protectedStage===pp.refused && l.status_id!==pp.refused));
  const result={id,outcome:p.outcome,stage:stage??l.status_id,fields:Object.keys(changes).map(Number),partial:p.partial};
  if(!apply)return result;
  // A checkout could have started while waiting for the carrier.
  if(await pendingCheckout(id))return {action:"local_work_pending",retry:true};
  // Persist the return obligation and intended CRM values before a possibly ambiguous response.
  if(p.partial) await rememberRemainder(l,n,p);
  state.uuid=p.uuid;state.pending=changes;state.issue=undefined;
  await save(stateKey(id),state);
  const wrote=await patchLead(l,changes,stage);
  state.owned={...state.owned,...changes};state.pending=undefined;state.stage=stage??l.status_id;
  if(stage===pp.refused)state.protectedStage=stage;
  state.watch=state.stage!==142;state.lastChecked=Date.now();
  if(p.outcome==="review")state.issue="carrier_review";
  const oldTrack=value(l,field.oldTrack);
  if(oldTrack && oldTrack!==n)state.issue="notification_track_conflict";
  await save(stateKey(id),state);
  if(!state.issue && p.outcome==="transit" && l.status_id===pp.shipped && (p.firstMovement??0)>=c.activatedAt && state.lastNotified!==p.uuid) {
    await requestNotice(l,p);state.lastNotified=p.uuid;await save(stateKey(id),state);
  }
  return {...result,wrote};
}
export async function enqueue(ids:number[]) {
  for(const id of new Set(ids))if(Number.isSafeInteger(id) && id>0)await save(PREFIX+"event."+id,{at:Date.now()});
}
export async function runSync(apply:boolean, hourly=true) {
  const c=await configuration();if(!c || (apply && !c.enabled))throw new Error("cdek_disabled");
  return withOperationLock("cdek-sync",async ()=>{
    const pending=await rows<{at:number}>(PREFIX+"event.");
    if(!hourly && !pending.length)return [];
    const identified=(await openLeads()).filter(l=>eligible(l)&&value(l,field.number));
    const indexed=new Map<string,number>(),duplicates=new Set<string>();
    for(const l of identified){const n=value(l,field.number);if(indexed.has(n)&&indexed.get(n)!==l.id)duplicates.add(n);indexed.set(n,l.id);}
    const ids=new Set(pending.map(e=>Number(e.key.split(".").pop())));
    if(hourly){identified.forEach(l=>ids.add(l.id));for(const row of await rows<State>(PREFIX+"lead."))if(row.value.watch)ids.add(Number(row.key.split(".").pop()));}
    const result=[];
    for(const id of ids){
      try{
        const entry=await withOperationLock("amo-sync:"+id,()=>one(id,duplicates,c,apply));result.push(entry);
        const event=pending.find(e=>e.key===PREFIX+"event."+id);
        if(apply && "retry" in entry && entry.retry)await enqueue([id]);
        else if(apply && event)await sql `delete from app_settings where key=${event.key} and value->>'at'=${String(event.value.at)}`;
      }catch(err){
        const issue=cleanError(err);result.push({id,issue});
        if(apply){const k=stateKey(id);const s=await read<State>(k)??emptyState(value(identified.find(l=>l.id===id)??({} as AmoLead),field.number));await save(k,{...s,issue,watch:true});
          const event=pending.find(e=>e.key===PREFIX+"event."+id);
          if(event)await sql `delete from app_settings where key=${event.key} and value->>'at'=${String(event.value.at)}`;}
      }
    }
    if(apply && hourly){
      for(const row of await rows<Remainder>(PREFIX+"return."))if(!row.value.done){
        try{await processRemainder(row.key,row.value);}catch(e){result.push({id:row.value.leadId,issue:cleanError(e)});}
      }
      await save(PREFIX+"hour",{at:new Date().toISOString(),checked:ids.size,writes:result.filter(i=>"wrote" in i&&i.wrote).length,
        issues:result.filter(i=>"issue" in i)});
    }
    return result;
  });
}

