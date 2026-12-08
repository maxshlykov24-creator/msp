import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { getEnv } from "../env.js";
import { configuration, printable } from "../services/cdekClient.js";
import { documentAllowed, enqueue, overview, runSync, validNotice } from "../services/cdekSync.js";
import { field, uuidPattern } from "../services/cdekPolicy.js";
import { parseAmoWebhookBody } from "../services/amoWebhook.js";
import { getUserById } from "../services/auth.js";

const page = '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Документ СДЭК · MANSBAND</title><p id="status">Открываем документ СДЭК…</p><p><a id="login" href="/" target="_blank" rel="noopener" hidden>Войти в кассу</a> <button onclick="openFile()" hidden id="again">Открыть документ</button></p><script>async function openFile(){const s=document.getElementById("status"),l=document.getElementById("login"),a=document.getElementById("again");try{const t=/iPhone|iPod|Android.+Mobile|Windows Phone/i.test(navigator.userAgent)?localStorage.getItem("kassa_token"):document.cookie.split("; ").find(v=>v.startsWith("kassa_desk_session="))?.slice("kassa_desk_session=".length);if(!t){s.textContent="Войди в кассу и вернись к документу.";l.hidden=a.hidden=false;return}const r=await fetch(location.pathname+"/file",{headers:{Authorization:"Bearer "+t},cache:"no-store"});if(r.status===202){s.textContent="СДЭК формирует PDF…";setTimeout(openFile,3000);return}if(!r.ok){s.textContent=r.status===401?"Войди в кассу и открой документ снова.":r.status===404?"Номер отправления изменился или документ недоступен.":"Документ временно недоступен.";l.hidden=r.status!==401;a.hidden=false;return}location.replace(URL.createObjectURL(await r.blob()))}catch{s.textContent="Не удалось загрузить документ.";a.hidden=false}}openFile()</script></html>';
function same(a:unknown,b:string|undefined) {
  if(typeof a!=="string" || !b || !a || a.length>1024)return false;
  const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length && timingSafeEqual(x,y);
}
const cdekRoutes:FastifyPluginAsync=async app=>{
  app.addContentTypeParser("application/x-www-form-urlencoded",{parseAs:"string"},(_r,b,done)=>done(null,b));
  app.post("/webhooks/cdek-amo",{bodyLimit:1024*1024},async(req,reply)=>{
    if(!same((req.query as {secret?:string}).secret,getEnv().WEBHOOK_SECRET))return reply.code(403).send();
    const leads=parseAmoWebhookBody(req.body).leads as Record<string,unknown[]>|undefined;
    const ids:number[]=[];
    for(const group of ["add","update","status"]){
      const bucket=leads?.[group];if(!bucket)continue;
      for(const row of Object.values(bucket) as {id?:string;custom_fields?:{id?:string}[];custom_fields_values?:{field_id?:number}[]}[]) {
        const fields=Object.values(row.custom_fields??row.custom_fields_values??{}) as {id?:string;field_id?:number}[];
        // Some update events only contain the lead id. Re-read CRM in the worker.
        if(group!=="update" || !fields.length || fields.some(f=>[field.number,field.carrier].includes(Number(f.id??f.field_id))))ids.push(Number(row.id));
      }
    }
    await enqueue(ids);return {ok:true};
  });
  app.get("/cdek/status",{preHandler:app.requireAdmin},async()=>overview());
  app.get("/cdek/shipping-check/:lead/:uuid",async(req,reply)=>{
    if(!same(req.headers["x-reminder-key"],getEnv().MESSAGE_TEMPLATES_KEY))return reply.code(403).send();
    const {lead,uuid}=req.params as {lead:string;uuid:string};
    if(!/^\d+$/.test(lead)||!uuidPattern.test(uuid))return reply.code(400).send();
    reply.header("Cache-Control","private, no-store");
    return {number:await validNotice(Number(lead),uuid)};
  });
  app.get("/cdek/doc/:lead/:uuid/:kind",async(_req,reply)=>reply.header("Cache-Control","no-store")
    .header("Referrer-Policy","no-referrer").header("X-Content-Type-Options","nosniff")
    .header("Content-Security-Policy","default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
    .type("text/html; charset=utf-8").send(page));
  app.get("/cdek/doc/:lead/:uuid/:kind/file",{preHandler:app.requireRoles(["admin","rop","consultant","logist","seller","crm"])},async(req,reply)=>{
    const {lead,uuid,kind}=req.params as {lead:string;uuid:string;kind:string};
    reply.header("Cache-Control","private, no-store");
    const user=await getUserById(req.user.sub);
    if(!user || user.mustChangePassword || user.role!==req.user.role)return reply.code(403).send();
    if(!/^\d+$/.test(lead) || !uuidPattern.test(uuid) || !["invoice","barcode"].includes(kind) || !await documentAllowed(Number(lead),uuid))
      return reply.code(404).send();
    const bytes=await printable(uuid,kind as "invoice"|"barcode");
    if(!bytes)return reply.header("Retry-After","3").code(202).send({pending:true});
    return reply.header("X-Content-Type-Options","nosniff").header("Content-Disposition","inline; filename=cdek-"+kind+".pdf")
      .type("application/pdf").send(bytes);
  });
  let running=false, lastHour=-1;
  async function tick(){
    if(running)return;running=true;
    try{
      const c=await configuration();if(!c?.enabled)return;
      const hour=Math.floor(Date.now()/3600000);
      if(lastHour!==hour){await runSync(true,true);lastHour=hour;} else await runSync(true,false);
    }catch{app.log.warn("Не завершилась сверка СДЭК");}
    finally{running=false;}
  }
  let timer:ReturnType<typeof setInterval>;
  app.addHook("onReady",async()=>{timer=setInterval(()=>void tick(),10000);timer.unref();});
  app.addHook("onClose",async()=>clearInterval(timer));
};
export default cdekRoutes;

