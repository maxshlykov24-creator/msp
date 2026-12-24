// The cron runs this module on stdin in the existing API container (/app).
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { recalculateDealTotals, financialDealError, holdStageError, stageDateError, RENTAL_SERVICE_PRICE, countSuitsInLines } from "@kassa/shared";
const runtime = file => import(pathToFileURL(resolve("dist",file)).href);
const {sql} = await runtime("db/index.js");
const {HttpClient} = await runtime("lib/http.js");
const {withOperationLock,closeOperationLocks} = await runtime("lib/idempotency.js");
const deals = await runtime("services/deals.js");
const routing = await runtime("services/amoRouting.js");
const {suitPartsByMsIds,accessoryCatalogRows} = await runtime("services/catalog.js");
const {priceGroupSuits} = await runtime("services/suitPricing.js");
const {writeKassaLink} = await runtime("services/amoMapping.js");
const {getLead} = await runtime("clients/amo.js");
const catalogId = 15336;
const base = process.env.AMOCRM_API_BASE;
if (new URL(base).hostname!=="mansband.amocrm.ru") throw Error("Аккаунт кассы не совпадает");
const http = new HttpClient({baseUrl:base,headers:{Authorization:"Bearer "+process.env.AMOCRM_LONG_LIVED_TOKEN,"Content-Type":"application/json"},rps:2});
const stockFields="with=catalog_elements,is_price_modified_by_robot";
const prefix="warehouse:order:";
let map,reverse;
const accessoryProducts = new Map();
const accessoryKinds = new Set(["sale", "company", "delivery", "deferred", "promise"]);
const counts={inbound:0,outbound:0,unchanged:0,held:0,failed:0};
async function getState(key) {
  const [row]=await sql`select value from app_settings where key=${key}`;
  return row?.value;
}
async function setState(key,value,db=sql) {
  await db`insert into app_settings(key,value,updated_by) values(${key},${JSON.stringify(value)}::jsonb,'Склад')
    on conflict(key) do update set value=excluded.value,updated_at=now(),updated_by=excluded.updated_by`;
}
function basket(items,kind) {
  const qty={};
  for(const item of items) {
    if(kind==="rental" && item.productId==="rent") continue;
    const id=map[item.productId];
    if(!id) throw Error("Позиции пока нет в каталоге");
    if(!Number.isSafeInteger(item.qty)||item.qty<1) throw Error("Некорректное количество в кассе");
    qty[id]=(qty[id]??0)+item.qty;
  }
  return qty;
}
function crmBasket(lead) {
  if(!Array.isArray(lead._embedded?.catalog_elements)) throw Error("CRM вернула неполную карточку");
  const quantities={};
  for(const row of lead._embedded.catalog_elements) {
    if(row.metadata?.catalog_id!==catalogId) continue;
    if(!reverse.has(row.id)) throw Error("Товар добавлен вне каталога кассы");
    const q=Number(row.metadata.quantity);
    if(!Number.isSafeInteger(q)||q<=0||quantities[row.id]) throw Error("Некорректная строка CRM");
    quantities[row.id]=q;
  }
  return quantities;
}
async function applyBasket(d,wanted) {
  const rows=await sql`select ms_id,name,category,barcode,price from products where ms_id in ${sql(Object.keys(wanted).map(id=>reverse.get(Number(id))).concat([""]))}`;
  const products=new Map([...accessoryProducts, ...rows.map(p=>[p.ms_id,p])]);
  const old=basket(d.items,d.kind), items=[];
  for(const item of d.items){
    if(d.kind==="rental"&&item.productId==="rent"){items.push({...item});continue;}
    const id=map[item.productId];
    if(old[id]===wanted[id]) { items.push({...item}); continue; }
    if(!wanted[id]) continue;
    if(d.items.filter(i=>i.productId===item.productId).length>1)
      throw Error("Изменение общей кратности неоднозначно для нескольких строк одного размера");
    items.push({...item,qty:wanted[id]});
  }
  for(const [id,qty] of Object.entries(wanted)){
    if(old[id]) continue;
    const productId=reverse.get(Number(id)), p=products.get(productId);
    if(!p) throw Error("Нет товара в кассе");
    if(accessoryProducts.has(productId) && !accessoryKinds.has(d.kind)) throw Error("В этом типе заявки нельзя добавить аксессуар из CRM");
    const rental=d.kind==="rental";
    items.push({productId,name:p.name,qty,price:rental?0:p.price/100,category:p.category??undefined,
      barcode:p.barcode??undefined,itemStatus:accessoryProducts.has(productId)?"in_store":"waiting",...(rental?{noPrice:true}:{})});
  }
  if(d.kind==="rental"){
    if(items.length && !items.some(i=>i.productId==="rent")){
      const parts=await suitPartsByMsIds(items.map(i=>i.productId));
      const {suits}=countSuitsInLines(items.map(i=>({qty:i.qty,part:parts.get(i.productId)?.part??null,variation:parts.get(i.productId)?.variation??null})));
      items.unshift({productId:"rent",name:"Аренда комплекта",price:RENTAL_SERVICE_PRICE,qty:Math.max(1,suits)});
    }
    return items;
  }
  const eligible=items.filter(i=>!i.isReturn&&!i.suitSplit&&!i.isGift&&!i.noPrice);
  const sum=new Map();
  for(const i of eligible) sum.set(i.productId,(sum.get(i.productId)??0)+i.qty);
  const {groups}=await priceGroupSuits([...sum].map(([productId,qty])=>({productId,qty})));
  const claims=groups.flatMap(g=>g.parts.map(p=>({id:p.productId,remaining:p.qty,group:g.groupId,
    price:g.matrixUnitPriceRub==null?null:p.distributedUnitPriceRub})));
  return items.flatMap(item=>{
    if(!eligible.includes(item)) return [item];
    const original=item.suitOriginalPrice??item.price, result=[];
    let remaining=item.qty;
    for(const c of claims.filter(c=>c.id===item.productId&&c.remaining>0)){
      if(!remaining) break;
      const qty=Math.min(remaining,c.remaining); c.remaining-=qty; remaining-=qty;
      result.push({...item,qty,suitGroupId:c.group,suitPriceApplied:c.price!==null,suitOriginalPrice:original,price:c.price??original,
        ...(result.length?{lineId:(item.lineId??item.productId)+"#"+result.length}:{})});
    }
    if(remaining) result.push({...item,qty:remaining,price:original,suitGroupId:undefined,suitPriceApplied:undefined,
      ...(result.length?{lineId:(item.lineId??item.productId)+"#rest"}:{})});
    return result;
  });
}
const closed = l => [142,143].includes(l.status_id);
const frozen = d => ["pending","review"].includes(d.crmState) || d.financialSyncRequired || d.localPostedAt || d.msOrderId || d.msDemandId || d.moneyCancellation || d.completedAt ||
  d.paid || d.payments?.length || ["Успех","Провал"].includes(d.stage) ||
  !["sale","company","rental","delivery","deferred","promise"].includes(d.kind);
function links(id,quantity) {
  return {to_entity_type:"catalog_elements",to_entity_id:Number(id),metadata:{catalog_id:catalogId,...(quantity?{quantity}:{})}};
}
async function current(id) { return http.get("/leads/"+id+"?"+stockFields); }
async function reconcile(lead){
  if(lead.account_id!==32417154 || !routing.allowedAmoPipeline(lead.pipeline_id) || routing.migrationBlocked(lead)) return;
  const lid=lead.id, key=prefix+lid;
  let state=await getState(key)??{};
  const rows=await sql`select data from deals where amo_lead_id=${lid} order by number`;
  const real=rows.map(r=>r.data).filter(d=>!d.id.startsWith("amo-"));
  const candidates=real.length?real:rows.map(r=>r.data);
  const statusField=3834470;
  let visibleStatus=String(lead.custom_fields_values?.find(f=>f.field_id===statusField)?.values?.[0]?.value??"");
  async function showStatus(message){
    if(visibleStatus===message) return;
    await http.patch("/leads/"+lid,{custom_fields_values:[{field_id:statusField,values:message?[{value:message}]:null}]});
    visibleStatus=message;
  }
  async function hold(reason) {
    await showStatus(reason);
    if(state.hold!==reason) {await setState(key,{...state,hold:reason}); console.log("hold",lid,reason);}
    counts.held++;
  }
  let remote;
  try { remote=crmBasket(lead); }
  catch(e) { return hold(e.message); }
  const selected=Number(lead.custom_fields_values?.find(f=>f.field_id===3834468)?.values?.[0]?.value);
  let d=candidates[0];
  if(candidates.length>1){
    d=candidates.find(order=>order.number===selected);
    if(!d) return hold("Укажи номер заказа для вкладки Склад: "+candidates.map(order=>order.number).join(", "));
  }
  if(!d){
    if(!Object.keys(remote).length || closed(lead) || (await deals.removedAmoIds()).has(lid)) return;
    if(state.pending) return hold("Связанная заявка недоступна");
    d=await withOperationLock("amo-sync:"+lid,async()=>{
      const full=await getLead(lid);
      if(!full||closed(full)||!routing.allowedAmoPipeline(full.pipeline_id)||routing.migrationBlocked(full)) return null;
      const stage=await deals.stageNameByStatusId(full.status_id,full.pipeline_id);
      if(!stage||stage==="—") return null;
      return deals.ensureLocalFromAmoLead(full,stage);
    });
    if(!d) return hold("Не определена заявка для этого этапа");
    await writeKassaLink(lid,d.number);
  }
  await withOperationLock("deal-edit:"+d.id,async()=>{
    d=await deals.getByNumber(d.number);
    if(!d||d.amoLeadId!==lid) throw Error("Изменилась привязка сделки");
    const [activeSave]=await sql`select 1 from deal_save_jobs where deal_number=${d.number} and state='pending' limit 1`;
    if(activeSave||["pending","review"].includes(d.crmState)||d.syncStatus==="pending"||d.amoEditOutbox) return hold("Касса ещё сохраняет заказ");
    if(d.items.some(item=>!map[item.productId] && !(d.kind==="rental" && item.productId==="rent"))) return hold("В заказе есть позиция без соответствия в товарном каталоге кассы");
    const cash=basket(d.items,d.kind), baseline=state.baseline??{};
    if(state.number && state.number!==d.number){
      if(selected!==d.number || state.pending || !equal(remote,baseline)) return hold("Сначала согласуй изменения в предыдущем заказе");
      state={number:d.number,baseline:remote,pending:{from:remote,target:cash,budget:lead.price}};
      await setState(key,state);
    }
    const remember=async(qty,budget)=>{
      await showStatus("");
      await setState(key,{number:d.number,baseline:qty,budget});
    };
    // One native tab cannot disambiguate several checks. Existing posted orders also
    // must not acquire a different historical budget when amo computes list totals.
    const locked=Boolean(frozen(d)||closed(lead)||d.syncStatus==="failed");
    const setBudget=async(target)=>{
      const actual=await current(lid);
      if(!equal(crmBasket(actual),cash)) throw Error("Состав изменился во время подтверждения");
      if(actual.price!==target){
        if(!actual.is_price_modified_by_robot) throw Error("Бюджет изменён параллельно");
        await http.patch("/leads/"+lid,{price:target});
      }
    };
    if(equal(cash,remote)){
      if(state.pending?.budget!=null) await setBudget(state.pending.budget);
      if(!state.baseline||state.budget==null||state.pending||state.hold||visibleStatus||!equal(baseline,cash)) await remember(cash,state.pending?.budget??lead.price);
      counts.unchanged++;return;
    }
    if(state.pending && !equal(state.pending.target,cash)) return hold("После начала обмена изменился заказ кассы");
    if(!state.pending && !equal(remote,baseline) && !equal(cash,baseline)) return hold("Состав одновременно изменён в CRM и кассе");
    if(!state.pending && !equal(remote,baseline) && equal(cash,baseline) && !locked) {
      const fresh=await current(lid);
      if(!equal(crmBasket(fresh),remote)) return hold("Корзина CRM меняется");
      const items=await applyBasket(d,remote);
      const totals=recalculateDealTotals(d,{items});
      const next={...d,items,...totals};
      const err=financialDealError(next)||holdStageError(next)||stageDateError(next);
      if(err) return hold(err);
      // A single transaction compares the entire source version, then records both
      // the edit and the baseline. Checkout and payment data remain untouched.
      const inboundState={number:d.number,baseline:remote,pending:{target:remote,from:remote,budget:totals.total}};
      await withOperationLock("amo-sync:"+lid,()=>sql.begin(async tx=>{
        const changed=await tx`update deals set data=data || ${JSON.stringify({items,total:totals.total,history:[...(d.history??[]),
          {at:new Date().toISOString(),who:"amoCRM · Склад",action:"Изменён состав заказа"}]})}::jsonb, updated_at=now()
          where number=${d.number} and amo_lead_id=${lid} and data=${JSON.stringify(d)}::jsonb and ms_order_id is null and ms_demand_id is null returning number`;
        if(changed.length!==1) throw Error("Параллельное изменение заявки");
        await setState(key,inboundState,tx);
      }));
      counts.inbound++;
      return; // Budget is verified on next pass; retries never add the same line twice.
    }
    const original=state.pending?.from??remote;
    if(state.pending && Object.keys({...original,...cash,...remote}).some(k=>remote[k]!==original[k]&&remote[k]!==cash[k])) return hold("Товары изменились в процессе отправки");
    // On the first backfill protect historical budgets when catalog list prices differ.
    const newAccessorySale = accessoryKinds.has(d.kind) && !d.id.startsWith("amo-")
      && d.items.some(item => accessoryProducts.has(item.productId))
      && !Object.keys(remote).length && lead.price === Math.abs(d.total);
    if(!newAccessorySale && !state.baseline && !state.pending && (locked || lead.price!==Math.abs(d.total))){
      const ids=Object.keys(cash).map(id=>reverse.get(Number(id)));
      const priced=await sql`select ms_id,price from products where ms_id in ${sql(ids.concat([""]))}`;
      priced.push(...ids.filter(id=>accessoryProducts.has(id)).map(id=>accessoryProducts.get(id)));
      const gross=priced.reduce((s,p)=>s+p.price*cash[map[p.ms_id]]/100,0);
      if(gross!==lead.price) return hold("Товары не перенесены: сумма по каталогу отличается от бюджета сделки");
    }
    const budget=state.pending?.budget??(!state.baseline?lead.price:locked?(state.budget??Math.abs(d.total)):Math.abs(d.total));
    if(!state.pending) {state={...state,number:d.number,pending:{target:cash,from:remote,budget}};await setState(key,state);}
    const fresh=await current(lid);
    if(!equal(crmBasket(fresh),remote)) throw Error("CRM изменена перед отправкой");
    const remove=Object.keys(remote).filter(id=>!cash[id]).map(id=>links(id));
    const add=Object.keys(cash).filter(id=>cash[id]!==remote[id]).map(id=>links(id,cash[id]));
    if(remove.length) await http.post("/leads/"+lid+"/unlink",remove);
    if(add.length) await http.post("/leads/"+lid+"/link",add);
    await setBudget(budget);
    await remember(cash,budget);counts.outbound++;
  });
}
async function discover(){
  // Record newly attached catalog elements before advancing the cursor, including
  // leads that have never been opened in the kassa. Quantity edits on linked
  // orders are always found by rereading the actual basket.
  const now=Math.floor(Date.now()/1000);
  const since=await getState("warehouse:event-cursor")??(now-86400);
  for(let page=1;;page++){
    const response=await http.get("/events?filter[entity]=lead&filter[type][]=entity_linked&filter[created_at][from]="+(since-60)+"&filter[created_at][to]="+now+"&limit=100&page="+page);
    for(const e of response._embedded?.events??[]){
      if(e.entity_type!=="lead" || !e.value_after?.some(v=>reverse.has(v.link?.entity?.id) &&
        [false,"catalog_elements","catalog_element"].includes(v.link?.entity?.type))) continue;
      await sql`insert into app_settings(key,value,updated_by) values(${prefix+e.entity_id},'{}','Склад') on conflict do nothing`;
    }
    if(!response._links?.next) break;
  }
  await setState("warehouse:event-cursor",now);
}
async function run(){
  const c=await http.get("/catalogs/"+catalogId);
  if(c.account_id!==32417154||c.type!=="products") throw Error("Неверный каталог MANSBAND");
  for(const p of await accessoryCatalogRows()) accessoryProducts.set(p.id,{ms_id:p.id,name:p.label,price:p.priceRub*100,category:"Аксессуары"});
  map=await getState("warehouse:catalog-map");
  if(!map || !Object.keys(map).length) throw Error("Справочник ещё не готов");
  reverse=new Map(Object.entries(map).map(([k,v])=>[v,k]));
  if(reverse.size!==Object.keys(map).length) throw Error("Неоднозначные ID каталога");
  const target=process.argv[2];
  if(!target && !await getState("warehouse:catalog-ready")) throw Error("Первичная выгрузка каталога ещё не завершена");
  if(target && (!/^\d+$/.test(target) || !Number.isSafeInteger(Number(target)) || Number(target)<=0)) throw Error("Некорректный ID");
  if(!target) await discover();
  const ids=target?[Number(target)]: (await sql`select distinct amo_lead_id as id from deals where amo_lead_id is not null
    union select substring(key from ${prefix.length+1})::bigint from app_settings where starts_with(key,${prefix}) order by 1`)
    // Number(null) даёт 0, и amoCRM возвращает страницу посторонних сделок.
    .map(r=>Number(r.id)).filter(id=>Number.isSafeInteger(id) && id>0);
  for(let i=0;i<ids.length;i+=40){
    const batch=ids.slice(i,i+40);
    const response=await http.get("/leads?"+stockFields+"&limit=50&"+batch.map(n=>"filter[id][]="+n).join("&"));
    const leads=response._embedded?.leads??[];
    if(leads.some(lead=>!batch.includes(lead.id))) throw Error("Неверный ответ фильтра сделок");
    for(const lead of leads){
      try {await reconcile(lead);}
      catch(e){counts.failed++;console.error("order",lead.id,"retry",e.status??"",e.message?.slice(0,180));}
    }
  }
  console.log("warehouse orders",JSON.stringify(counts));
  if(counts.failed) process.exitCode=1;
}
try {await withOperationLock("warehouse:orders",run);}
catch(e){console.error("warehouse stopped",e.status??"",e.message?.slice(0,180));process.exitCode=1;}
finally{await sql.end();await closeOperationLocks();}
