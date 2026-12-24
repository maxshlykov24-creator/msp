import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { moscowTodayYmd } from "@kassa/shared";
if(process.env.NODE_ENV!=="test"||process.env.KASSA_MODE!=="local"||
   !/^\/tmp\/mb-local\.[a-zA-Z0-9]+$/.test(process.env.PGHOST??"") ||
   process.env.DATABASE_URL!=="postgres:///postgres")throw Error("Требуется изолированная тестовая БД");
let calls=0;
globalThis.fetch=async()=>{calls++;throw new Error("Forbidden network")};
const {sql,atomic}=await import("../dist/db/index.js");
const {closeOperationLocks}=await import("../dist/lib/idempotency.js");
const {verifyMode,postTransfer,applyMovement}=await import("../dist/services/localOperations.js");
const {acceptReceipt}=await import("../dist/services/localImport.js");
const {localLabel}=await import("../dist/services/localLabel.js");
const {syncStock}=await import("../dist/services/bootstrap.js");
const {getProductStockByWarehouses}=await import("../dist/services/catalog.js");
const {default:auth}=await import("../dist/plugins/auth.js");
const {default:routes}=await import("../dist/routes/deals.routes.js");
const {default:legacySale}=await import("../dist/routes/sale.routes.js");
const app=Fastify();
try{
  await verifyMode();
  const user=randomUUID(),store="На Бауманской";
  await sql`insert into users(id,name,login,password_hash,role) values(${user},'QA',${user},'none','consultant')`;
  await sql`insert into app_settings(key,value,updated_by) values(${'day_store:'+user},${JSON.stringify({day:moscowTodayYmd(),store})},'QA')`;
  await app.register(auth,{accountAllowsSession:async()=>true});
  await app.register(routes,{prefix:"/api"});
  await app.register((await import("../dist/routes/admin.routes.js")).default,{prefix:"/api"});
  await app.register(legacySale,{prefix:"/api"});
  await app.ready();
  const headers={authorization:"Bearer "+app.jwt.sign({sub:user,role:"consultant",name:"QA"})};
  const [p]=await sql`select * from products where barcode in (select barcode from products group by barcode having count(*)=1) and barcode ~ '^[0-9]{13}$' and price>0 and ms_type='variant' and not exists(select 1 from local_movements where product_id=products.ms_id) order by random() limit 1`;
  const [s]=await sql`select * from ms_refs where kind='store' and name=${store}`;
  const [t]=await sql`select * from ms_refs where kind='store' and name like 'Центральн%'`;
  const product=p.ms_id,warehouse=s.ms_id;
  const payload={idempotencyKey:randomUUID(),funnel:"offline",kind:"sale",store,consultant:"QA",contactDeclined:true,
    channel:"Другое",purpose:"Для себя",clientName:"",clientPhone:"",stage:"Успех",total:9000,paid:9000,payments:[{id:randomUUID(),methodId:"cash",amount:9000}],
    items:[{productId:product,barcode:p.barcode,qty:1,name:p.name,price:9000}]};
  const send=async(body,url="/api/deals?background=1",method="POST")=>{
    const response=await app.inject({method,url,headers,payload:body});
    if(response.statusCode>=400)throw Error(response.statusCode+" "+response.body.slice(0,340));
    return response.json();
  };
  const d=await send(payload);
  assert.ok(d.localPostedAt && d.crmState==="pending" && d.syncStatus==="synced");
  assert.equal((await send(payload)).number,d.number);
  const [money]=await sql`select sum(amount)::int cents,count(*)::int n from ledger where deal_number=${d.number}`;
  assert.equal(money.n,1);assert.equal(money.cents,900000);
  const [line]=await sql`select * from local_movements where deal_number=${d.number}`;
  assert.equal(Number(line.delta),-1);assert.equal(line.discrepancy,true);
  console.log("Sale, duplicate and zero stock OK");
  const other=await send({...payload,idempotencyKey:randomUUID(),fulfill:true},"/api/sale");
  assert.ok(other.localPostedAt);
  const defective=await send({...payload,idempotencyKey:randomUUID(),kind:"defect",funnel:"defects",stage:"Новая заявка",
    total:0,paid:0,payments:[],comment:"Брак",photos:[{filename:"proof.jpg",contentBase64:"YQ==".repeat(70)}]});
  assert.ok(defective.photoAttached);
  assert.equal((await sql`select 1 from local_photos where deal_number=${defective.number}`).length,1);
  assert.equal((await sql`select 1 from tasks where deal_number=${defective.number} and kind='defect_sticker'`).length,1);
  const hold=await send({...payload,idempotencyKey:randomUUID(),stage:"Товар в магазине",paid:3000,payments:[{id:"deposit",methodId:"cash",amount:3000}]});
  assert.ok(!hold.localPostedAt);
  assert.equal((await sql`select 1 from tasks where deal_number=${hold.number} and kind='reserve'`).length,1);
  console.log("Compatibility endpoint, photos, defect task, paid hold OK");
  const doc={id:randomUUID(),updated:"2026-12-24 01:00:00",applicable:true,positions:{meta:{size:1}},moment:"2026-12-24 01:00:00"};
  const receipt=n=>[{product,warehouse,quantity:n}];
  assert.equal(await acceptReceipt(doc,receipt(4)),true);
  assert.equal(await acceptReceipt(doc,receipt(4)),false);
  await acceptReceipt({...doc,updated:"2026-12-24 02:00:00"},receipt(2));
  await acceptReceipt({...doc,updated:"2026-12-24 03:00:00",applicable:false},[]);
  const key=randomUUID();
  await Promise.all([1,2].map(()=>postTransfer(key,warehouse,t.ms_id,{[product]:1},"QA")));
  assert.equal((await sql`select 1 from local_movements where operation like ${key+":%"}`).length,2);
  await assert.rejects(atomic(async()=>{await applyMovement(key,receipt(8)[0],"QA");throw Error("rollback")}));
  assert.equal((await sql`select 1 from local_movements where operation=${key}`).length,0);
  await syncStock();
  const report=await getProductStockByWarehouses(product);
  assert.ok(report.preliminary);assert.equal(report.warehouses.find(w=>w.warehouseMsId===warehouse).stock,-3);
  const refund={...payload,idempotencyKey:randomUUID(),kind:"refund",linkedDealNumber:d.number,
    total:-9000,paid:0,payments:[],returnStatus:"issued",returnPayouts:[{methodId:"cash",amount:9000}]};
  const refunded=await send(refund);
  assert.ok(refunded.localPostedAt);
  assert.equal((await sql`select amount from ledger where deal_number=${refunded.number}`)[0].amount,-900000);
  await assert.rejects(send({...refund,idempotencyKey:randomUUID()}),/400/);
  const replacement=await send({...refund,idempotencyKey:randomUUID(),kind:"exchange",linkedDealNumber:other.number,
    items:[{...payload.items[0],isReturn:true},{...payload.items[0],price:9500}],
    returnStatus:undefined,returnPayouts:[],total:500,paid:500,payments:[{id:"more",methodId:"cash",amount:500}]});
  assert.ok(replacement.localPostedAt);
  assert.equal((await sql`select sum(delta)::int n from local_movements where deal_number=${replacement.number}`)[0].n,0);
  const invalid={...payload,idempotencyKey:randomUUID(),payments:[{id:"none",methodId:"cert",certificateNumber:"QA-unknown",amount:9000}]};
  await assert.rejects(send(invalid));
  assert.equal((await sql`select 1 from deals where idempotency_key=${invalid.idempotencyKey}`).length,0);
  console.log("Refund, over-return rejection, exchange, invalid certificate rollback OK");
  const completed=await send({stage:"Успех",payments:[...hold.payments,{id:"balance",methodId:"cash",amount:6000}]},
    "/api/deals/"+hold.number,"PATCH");
  assert.ok(completed.localPostedAt);
  assert.equal((await sql`select sum(amount)::int n from ledger where deal_number=${hold.number}`)[0].n,900000);
  console.log("Hold to paid sale OK");
  const {createMovement,scanMovement,completeTask,closeMovementLoss}=await import("../dist/services/tasks.js");
  const task=await createMovement({idempotencyKey:randomUUID(),fromStoreMsId:warehouse,toStoreMsId:t.ms_id,
    positions:[{productId:product,quantity:2}],assigneeRole:"consultant",title:"QA"},"QA");
  for(let i=0;i<2;i++)await scanMovement(task.id,p.barcode,randomUUID());
  await completeTask(task.id,"QA");
  const [accept]=await sql`select id from tasks where idempotency_key=${task.id+":accept"}`;
  const batch={operationId:randomUUID(),version:0,quantities:{[product]:1}};
  await scanMovement(accept.id,p.barcode,randomUUID());
  await completeTask(accept.id,"QA",batch);
  await completeTask(accept.id,"QA",batch);
  assert.equal((await sql`select 1 from local_movements where operation like ${"kassa-move-"+accept.id+"-%"}`).length,2);
  await closeMovementLoss(accept.id,accept.id,"QA");
  assert.equal((await sql`select 1 from local_movements where operation like ${"loss:"+accept.id+"%"}`).length,1);
  console.log("Scanned movement, partial receipt, replay and shortage OK");
  const company={...payload,idempotencyKey:randomUUID(),kind:"company",stage:"Счет запрошен",companyName:"QA",managerName:"QA",
    managerPhone:"79990000001",payments:[{id:"wire",amount:9000,methodId:"rs_baumanskaya"}],invoiceStatus:"draft"};
  const c=await send(company);
  const balance=async()=> (await sql`select coalesce(sum(amount),0)::int total from ledger where deal_number=${c.number}`)[0].total;
  assert.equal(await balance(),0);
  await assert.rejects(send({...company,idempotencyKey:randomUUID(),invoiceStatus:"paid"}),/409/);
  const {updateCompanyStatus}=await import("../dist/services/deals.js");
  const invoice={invoiceNo:"QA",invoiceDate:moscowTodayYmd()};
  await updateCompanyStatus(String(c.number),{...invoice,invoiceStatus:"awaiting_payment"},"QA");
  assert.equal(await balance(),0);
  await updateCompanyStatus(String(c.number),{...invoice,invoiceStatus:"paid"},"QA");
  await updateCompanyStatus(String(c.number),{...invoice,invoiceStatus:"paid"},"QA");
  assert.equal(await balance(),900000);
  assert.equal((await sql`select 1 from local_movements where deal_number=${c.number}`).length,0);
  console.log("Company wire confirmation and duplicate confirmation OK");
  const pdf=await localLabel(product,1);assert.equal(pdf.subarray(0,4).toString(),"%PDF");
  const monitor="/api/admin/operations";
  assert.equal((await app.inject({url:monitor,headers})).statusCode,403);
  const state=await app.inject({url:monitor,headers:{authorization:"Bearer "+app.jwt.sign({sub:user,role:"admin",name:"QA"})}});
  assert.equal(state.statusCode,200);
  assert.ok(state.json().local && state.json().status.discrepancies>0 && state.json().status.pending>0);
  const ms=await import("../dist/clients/ms.js");
  await assert.rejects(ms.createCounterparty("QA"),/запрещён/);
  await assert.rejects(ms.getStockForProduct(product,"variant"),/запрещён/);
  assert.equal(calls,0);
  console.log("Receipt, reversal, concurrent transfer, rollback, label, zero network calls OK");
}finally{await app.close();await sql.end();await closeOperationLocks()}
