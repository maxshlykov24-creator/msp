import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { providerCall, crmNote, relateCalls, makeProviderSnapshot } from "./crm-analytics-calls.mjs";

const day = 86400000, msk = 10800000;
const iso = ms => new Date(ms).toISOString().slice(0,19).replace("T"," ");
const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
const root = process.env.CRM_ANALYTICS_DIR || "/root/.config/mansband";
const start = Date.UTC(2026,0,1)-msk;
function read(name,fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(root,name),"utf8")); }
  catch(e) { if(e.code==="ENOENT" && fallback!==undefined) return fallback; throw e; }
}
function write(name,value) {
  const target=path.join(root,name), tmp=target+"."+process.pid+".tmp";
  fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600}); fs.renameSync(tmp,target);
}
async function request(url,options={},empty=false) {
  for(let i=0;i<4;i++) {
    let r;
    try { r=await fetch(url,{...options,redirect:"error",signal:AbortSignal.timeout(30000)}); }
    catch { if(i===3) throw Error("Сеть недоступна: "+new URL(url).hostname); }
    if(r?.status===204 && empty) return null;
    if(r?.ok) return r.json();
    if(r && r.status!==429 && r.status<500 || i===3) {
      const error=Error(new URL(url).hostname+" HTTP "+(r?.status ?? "timeout"));
      error.status=r?.status; throw error;
    }
    await wait(Math.min(60000,Math.max(1000*2**i,1000*(Number(r?.headers.get("Retry-After"))||0))));
  }
}

async function telphin() {
  const key=process.env.TELPHIN_APP_SECRET ? {id:process.env.TELPHIN_APP_ID,secret:process.env.TELPHIN_APP_SECRET} : read("telphin-credentials.json");
  if(!key.id || !key.secret) throw Error("Нет реквизитов приложения Телфин");
  const base="https://apiproxy.telphin.ru";
  async function token() {
    const auth=await request(base+"/oauth/token",{method:"POST",body:new URLSearchParams({
      grant_type:"client_credentials",client_id:key.id,client_secret:key.secret})});
    if(!auth.access_token) throw Error("Телфин не вернул токен");
    return auth.access_token;
  }
  let bearer=await token();
  async function get(endpoint,params) {
    const u=new URL(base+"/api/ver1.0/"+endpoint);
    u.search=new URLSearchParams(params);
    const fetchData=()=>request(u,{headers:{Authorization:"Bearer "+bearer}});
    try{return await fetchData();}catch(e){if(e.status!==401) throw e; bearer=await token();return fetchData();}
  }
  const user=await get("user/",{});
  if(!Number(user.client_id)) throw Error("Не определена АТС");
  return {account:user.client_id,get:(endpoint,args)=>get("client/"+user.client_id+"/"+endpoint+"/",args)};
}

async function loadPeriod(api,from,to) {
  const args={start_datetime:iso(from),end_datetime:iso(to-1000)};
  const records=[], ids=new Set(), counts=new Map();
  for(let page=1;;page++) {
    const data=await api.get("calls",{...args,page,per_page:500,order:"asc"});
    if(Number(data.page)!==page || Number(data.per_page)!==500 || !Array.isArray(data.calls) || data.calls.length>500)
      throw Error("Повреждена страница Телфин");
    for(const raw of data.calls) {
      const c=providerCall(raw);
      if(ids.has(c.id) || c.at<from || c.at>=to) throw Error("Повтор UUID или неверная граница периода Телфин");
      ids.add(c.id); records.push(c);
      const k=(c.inbound?"in":"out")+":"+c.result; counts.set(k,(counts.get(k)||0)+1);
    }
    if(data.calls.length<500) break;
  }
  const stats=await api.get("calls/stats",args);
  for(const dir of ["in","out"]) {
    const controls=stats[dir];
    if(!controls || !Number.isSafeInteger(controls.total) ||
        controls.total!==records.filter(r=>r.inbound===(dir==="in")).length)
      throw Error("Не совпало количество "+dir+" за "+iso(from));
    for(const result of ["bridged","answered","failed","busy","rejected","not answered"])
      if(controls[result]!== (counts.get(dir+":"+result) || 0))
        throw Error("Не совпал статус "+dir+" "+result+" за "+iso(from));
  }
  return records;
}

export async function loadNotes(previous,through,full) {
  const base=process.env.AMOCRM_API_BASE, token=process.env.AMOCRM_LONG_LIVED_TOKEN;
  if(!base || new URL(base).origin!=="https://mansband.amocrm.ru" || !token) throw Error("Нет подключения MANSBAND amoCRM");
  const notes=new Map((full?[]:previous.notes).map(n=>[n.kind+":"+n.noteId,n]));
  for(const kind of ["leads","contacts"]) {
    const seen=new Set();
    for(let page=1;;page++) {
      const u=new URL(base.replace(/\/$/,"")+"/"+kind+"/notes");
      for(const t of ["call_in","call_out"]) u.searchParams.append("filter[note_type][]",t);
      for(const [k,v] of Object.entries({"filter[updated_at][from]":Math.floor((full ? start-2*day : previous.notesAt-2*day)/1000),limit:250,page,"order[id]":"asc"})) u.searchParams.set(k,v);
      const data=await request(u,{headers:{Authorization:"Bearer "+token}},true);
      if(data===null) break;
      const batch=data._embedded?.notes;
      if(!Array.isArray(batch) || !batch.length && data._links?.next) throw Error("Неполная страница amoCRM");
      for(const n of batch) {
        if(!n.id || seen.has(n.id)) throw Error("Повтор страницы amoCRM");
        seen.add(n.id);
        const k=kind+":"+n.id, row=crmNote(kind,n);
        if(row && row.at>=start-2*day) notes.set(k,row); else notes.delete(k);
      }
      if(!data._links?.next) break;
      await wait(350);
    }
  }
  return {notes:[...notes.values()], notesAt:through};
}

export async function sync() {
  const api=await telphin(), cache=read("telphin-cache.json",null);
  if(cache && cache.account!==api.account) throw Error("Изменился аккаунт Телфин");
  // Leave time for calls being finalized by the PBX. Re-read recent history every run.
  const to=Math.floor((Date.now()-120000)/1000)*1000;
  if(cache && to<cache.to) throw Error("Обратный ход времени среза");
  const full=!cache || cache.schema!==3 || Date.now()-cache.fullAt>=day || process.argv.includes("--full");
  const since=full ? start-2*day : Math.max(start-2*day,Math.min(cache.to,to)-2*day);
  const calls=full ? [] : cache.calls.filter(c=>c.at<since);
  for(let from=since;from<to;) {
    const d=new Date(from+msk), next=Math.min(to,Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1)-msk);
    calls.push(...await loadPeriod(api,from,next)); from=next;
  }
  if(new Set(calls.map(c=>c.id)).size!==calls.length) throw Error("UUID повторился между периодами");
  let enrichment;
  try { enrichment=await loadNotes(cache,to,full || !cache?.notesAt); }
  catch(e) {
    if(!cache?.notesAt || cache.schema!==3) throw e;
    enrichment={notes:cache.notes,notesAt:cache.notesAt};
    console.warn("Привязки CRM остались на предыдущем срезе");
  }
  const tests=read("analytics-test-exclusions.json",{amoLeadIds:[]});
  const reconciliation=[];
  const associated=relateCalls(calls,enrichment.notes.filter(n=>n.at<to),new Set(tests.amoLeadIds ?? []),reconciliation);
  const {snapshot,audit,facts}=makeProviderSnapshot(calls,associated,start,to-1);
  snapshot.crmThrough=enrichment.notesAt;
  const decision={};
  for(const r of audit) if(r.at>=start) decision[r.decision]=(decision[r.decision] || 0)+1;
  if(snapshot.inbound+snapshot.outgoing!== (decision.included || 0)) throw Error("Нарушен баланс отчёта");
  write("telphin-cache.json",{schema:3,account:api.account,calls,...enrichment,to,fullAt:full?to:cache.fullAt});
  write("telphin-audit.json",{from:start,through:to-1,decision,rows:audit,reconciliation});
  write("telphin-touch.json",{from:start-2*day,through:to-1,facts});
  write("telphin-calls.json",snapshot);
  console.log(JSON.stringify({through:new Date(to-1).toISOString(),inbound:snapshot.inbound,outgoing:snapshot.outgoing,
    missed:snapshot.rows.length,decision,crmUpdated:enrichment.notesAt===to}));
}
export async function runWorker(args = []) {
  if (process.platform === "linux" && !args.includes("--locked")) {
    const child=spawnSync("flock",["-n","-E","75",path.join(root,"telphin-sync.lock"),
      process.execPath,fileURLToPath(import.meta.url),"--locked",...args],{stdio:"inherit"});
    if (child.error) throw Error("Не удалось получить блокировку синхронизации");
    if (child.status !== 0 && child.status !== 75) throw Error("Синхронизация Телфин завершилась с ошибкой");
    return;
  }
  return sync();
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) runWorker(process.argv.slice(2)).catch(e=>{
  console.error(e instanceof SyntaxError ? "Телфин: неверный формат ответа или файла" : e.message);
  process.exitCode=1;
});
