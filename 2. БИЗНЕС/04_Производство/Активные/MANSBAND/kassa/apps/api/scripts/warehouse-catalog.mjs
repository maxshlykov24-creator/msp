// Run from the API container's /app directory, using the existing kassa database and amo credentials.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
const runtime = (file) => import(pathToFileURL(resolve("dist", file)).href);
const { sql } = await runtime("db/index.js");
const { HttpClient } = await runtime("lib/http.js");
const { withOperationLock, closeOperationLocks } = await runtime("lib/idempotency.js");
const { accessoryCatalogRows } = await runtime("services/catalog.js");
const catalogId = 15336;
const prefix = "mansband-kassa:";
const base = process.env.AMOCRM_API_BASE;
if (new URL(base).hostname !== "mansband.amocrm.ru") throw Error("Аккаунт кассы не совпадает");
const http = new HttpClient({baseUrl:base,headers:{Authorization:"Bearer "+process.env.AMOCRM_LONG_LIVED_TOKEN,"Content-Type":"application/json"},rps:2});
const root = "/catalogs/"+catalogId;
const getField = (row, code) => row.custom_fields_values?.find(field => field.field_code === code)?.values?.[0]?.value;
const field = (id, value) => ({field_id:id, values:[{value}]});
async function run(){
  const catalog = await http.get(root);
  if (catalog.account_id !== 32417154 || catalog.type !== "products" || catalog.id !== catalogId)
    throw Error("Проверьте товарный каталог MANSBAND");
  // A renamed catalog still accepts our seven IDs. Keep the existing whole-catalog guard.
  const accessoriesOnly = process.argv.includes("--accessories-only") || catalog.name !== "Склад";
  const fields = (await http.get(root+"/custom_fields"))._embedded.custom_fields;
  const ids = Object.fromEntries(fields.map(f => [f.code, f.id]));
  if (!ids.EXTERNAL_ID || !ids.PRICE || !ids.SKU) throw Error("Нет системных полей товара");
  const existing = new Map();
  for(let page=1;;page++){
    const response = await http.get(root+"/elements?limit=250&page="+page);
    for(const row of response._embedded?.elements ?? []){
      const ext = String(getField(row,"EXTERNAL_ID") ?? "");
      if(!ext.startsWith(prefix)) continue;
      if(existing.has(ext)) throw Error("Повтор внешнего ID в каталоге");
      existing.set(ext,row);
    }
    if(!response._links?.next) break;
  }
  const accessories = (await accessoryCatalogRows()).map(p => ({ms_id:p.id,name:p.label,sku:"",price:p.priceRub*100}));
  const products = accessoriesOnly ? [] : await sql`select ms_id,name,coalesce(nullif(article,''),nullif(code,''),'') sku, price
    from products order by ms_id`;
  products.push(...accessories);
  const add=[], edit=[], mapping={};
  for(const p of products){
    const ext = prefix+p.ms_id;
    const row = existing.get(ext);
    if(row) mapping[p.ms_id]=row.id;
    if(row && row.name===p.name && Number(getField(row,"PRICE") ?? 0)===p.price/100 &&
       String(getField(row,"SKU") ?? "")===p.sku) continue;
    const values=[field(ids.EXTERNAL_ID,ext),field(ids.PRICE,p.price/100)];
    if(p.sku || row && getField(row,"SKU")) values.push(p.sku ? field(ids.SKU,p.sku) : {field_id:ids.SKU,values:null});
    const body={name:p.name,custom_fields_values:values,request_id:p.ms_id};
    if(row) edit.push({...body,id:row.id}); else add.push(body);
  }
  console.log("catalog inventory",products.length,"create",add.length,"update",edit.length);
  const limit=process.argv.includes("--sample")?1:Infinity;
  for(const [method,rows] of [["PATCH",edit],["POST",add]]){
    for(let i=0;i<Math.min(rows.length,limit);i+=100){
      const batch=rows.slice(i,Math.min(i+100,limit));
      const response=await http.request(method,root+"/elements",batch);
      const saved=response?._embedded?.elements;
      if(saved?.length!==batch.length) throw Error("Не все товары подтверждены API");
      for(const row of saved){
        if(!row.request_id || !row.id || !batch.some(v=>v.request_id===row.request_id)) throw Error("Не подтверждён внешний ID строки");
        mapping[row.request_id]=row.id;
      }
    }
  }
  if(!process.argv.includes("--sample") && Object.keys(mapping).length===products.length){
    await sql.begin(async tx=>{
      if (accessoriesOnly) {
        const updated = await tx`update app_settings set value=value || ${JSON.stringify(mapping)}::jsonb, updated_at=now()
          where key='warehouse:catalog-map' returning key`;
        if (!updated.length) throw Error("Основной каталог кассы ещё не настроен");
        return;
      }
      await tx`insert into app_settings(key,value,updated_by) values('warehouse:catalog-map',${JSON.stringify(mapping)}::jsonb,'Склад')
        on conflict(key) do update set value=excluded.value,updated_at=now(),updated_by=excluded.updated_by`;
      await tx`insert into app_settings(key,value,updated_by) values('warehouse:catalog-ready',${JSON.stringify(products.length)}::jsonb,'Склад')
        on conflict(key) do update set value=excluded.value,updated_at=now()`;
    });
  }
  console.log("catalog mapped",Object.keys(mapping).length);
}
try { await withOperationLock("warehouse:catalog",run); }
catch(e){ console.error("catalog failed",e.status ?? "", e.body?.["validation-errors"]?.[0]?.errors?.[0]?.code ?? e.message?.slice(0,200));process.exitCode=1; }
finally {await sql.end();await closeOperationLocks();}
