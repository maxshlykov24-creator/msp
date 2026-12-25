import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interpret, field, targetStage } from "../src/services/cdekPolicy.ts";

const sale="73900001", uid=randomUUID(), back=randomUUID(), now=new Date().toISOString();
const status=(code,reason_code)=>({code,name:code,date_time:now,reason_code});
const direct=(code,qty=[],reason)=>({entity:{uuid:uid,cdek_number:sale,delivery_mode:"4",planned_delivery_date:"2026-12-03",
  statuses:[status(code,reason)],packages:[{items:qty.map((n,i)=>({name:"SKU "+i,ware_key:"K"+i,amount:1,delivery_amount:n}))}]}});
for(const [code,reason,expected] of [
  ["ACCEPTED_IN_RECIPIENT_CITY",undefined,"transit"],["ACCEPTED_AT_PICK_UP_POINT",undefined,"pickup"],
  ["POSTOMAT_POSTED",undefined,"pickup"],["POSTOMAT_RECEIVED",undefined,"success"],["POSTOMAT_SEIZED",undefined,"refused"],
  ["NOT_DELIVERED","11","refused"],["NOT_DELIVERED","23","refused"],["NOT_DELIVERED","9","review"],
  ["NOT_DELIVERED","31","review"],["NOT_DELIVERED",undefined,"review"],
])assert.equal(interpret(direct(code,[],reason),sale).outcome,expected,code+" "+reason);
const correction=direct("ACCEPTED_AT_PICK_UP_POINT");
correction.entity.statuses.unshift({...status("DELIVERED"),deleted:true});
assert.equal(interpret(correction,sale).outcome,"pickup");
const received=direct("DELIVERED",[1,0],"20");received.entity.delivery_detail={date:"2026-12-02"};
assert.deepEqual(interpret(received,sale).missing,[{item:"SKU 1 · K1",quantity:1}]);
assert.equal(targetStage({pipeline_id:9601214,status_id:143},interpret(received,sale),false),undefined);
assert.throws(()=>interpret({...received,entity:{...received.entity,is_return:true}},sale));
assert.throws(()=>interpret(received,"00000000"));
console.log("Правила СДЭК, исключения и частичный выкуп проверены.");

if(!process.env.CDEK_TEST_PG_SOCKET)process.exit(0);
assert.match(process.env.CDEK_TEST_PG_SOCKET,/^\/(?:private\/)?tmp\/mansband-cdek-[\w-]+$/);
const directory=await mkdtemp(join(tmpdir(),"mansband-cdek-test-"));
Object.assign(process.env,{PGHOST:process.env.CDEK_TEST_PG_SOCKET,PGUSER:"postgres",DATABASE_URL:"postgres:///cdek_regression",
  JWT_SECRET:"test-cdek-only-not-for-service",AMOCRM_API_BASE:"https://crm.invalid/api/v4",AMOCRM_LONG_LIVED_TOKEN:"simulated-token-local-only",
  AMOCRM_PIPELINE_SALES:"9601214",AMOCRM_PIPELINE_COMPLAINTS:"9601246",MOYSKLAD_API_BASE:"https://ms.invalid",
  MOYSKLAD_API_TOKEN:"simulated-token-local-only",WEBHOOK_SECRET:"local-cdek-test-only",CDEK_CONFIG_DIR:directory,
  MESSAGE_TEMPLATES_URL:"https://bridge.invalid",MESSAGE_TEMPLATES_KEY:"local-cdek-notice-test-only",PUBLIC_BASE_URL:"https://local.invalid"});
await writeFile(join(directory,"config.json"),JSON.stringify({clientId:"test",clientSecret:"test",enabled:true,activatedAt:Date.now()-60000}));
const {db,sql}=await import("../src/db/index.ts");
const {migrate}=await import("drizzle-orm/postgres-js/migrator");
await migrate(db,{migrationsFolder:"./drizzle"});
const [{name}]=await sql.unsafe("select current_database() as name");assert.equal(name,"cdek_regression");
await sql.unsafe("delete from app_settings where starts_with(key,'cdek.v1.')");
await sql.unsafe("delete from tasks where created_by='СДЭК'");
const crmLead={id:12345,pipeline_id:9601214,status_id:76655110,custom_fields_values:[
  {field_id:field.number,values:[{value:sale}]},{field_id:field.store,values:[{value:"На Бауманской"}]}]};
let payload=direct("SENT_TO_RECIPIENT_CITY"), writes=0, notices=0, duplicate=false, fail=false;
const response=(body,code=200)=>new Response(JSON.stringify(body),{status:code});
globalThis.fetch=async (input,opts={})=>{
  const u=new URL(String(input));
  if(u.hostname==="crm.invalid"){
    if(u.pathname.endsWith("/leads/pipelines"))return response({_embedded:{pipelines:[{id:9601214,_embedded:{statuses:[{id:76655110},{id:76655114},{id:76828890},{id:142},{id:143}]}}]}});
    if(u.pathname.endsWith("/leads"))return response({_embedded:{leads:crmLead.status_id===142?[]:duplicate?[crmLead,{...crmLead,id:98765}]:[crmLead]}});
    if(u.pathname.endsWith("/leads/12345") || u.pathname.endsWith("/leads/98765")){
      if(opts.method==="PATCH"){
        const body=JSON.parse(opts.body);
        for(const f of body.custom_fields_values||[]){
          crmLead.custom_fields_values=crmLead.custom_fields_values.filter(x=>x.field_id!==f.field_id);
          if(f.values)crmLead.custom_fields_values.push(f);
        }
        if(body.status_id)crmLead.status_id=body.status_id;
        writes++;
      }
      return response({...crmLead,id:Number(u.pathname.split("/").pop())});
    }
  }
  if(u.hostname==="bridge.invalid"){notices++;return response({ok:true});}
  if(u.hostname==="api.cdek.ru"){
    if(u.pathname.endsWith("/oauth/token"))return response({access_token:"test",expires_in:3600});
    if(fail)return response({},503);
    if(u.pathname.endsWith(back))return response({entity:{...direct("ACCEPTED",[0]).entity,uuid:back,is_return:true,
      cdek_number:"returns-test",packages:[{items:[{name:"SKU 1",ware_key:"K1",amount:1}]}]}});
    return response(payload);
  }
  throw Error("Unexpected endpoint in isolated test");
};
const {runSync,enqueue,documentAllowed,validNotice}=await import("../src/services/cdekSync.ts");
try{
  const hold={number:23451,amoLeadId:crmLead.id,kind:"delivery",stage:"Собран",crmState:"pending",syncStatus:"synced"};
  await sql`insert into deals(number,amo_lead_id,data,stage) values(${hold.number},${crmLead.id},${JSON.stringify(hold)}::jsonb,'Собран')`;
  await enqueue([crmLead.id]);
  for(let n=0;n<2;n++){
    const [blocked]=await runSync(true,false);
    assert.equal(blocked.action,"local_work_pending");
    assert.equal(blocked.retry,true);
    assert.equal(writes,0);assert.equal(notices,0);
  }
  await sql`update deals set data=jsonb_set(data,'{crmState}','"review"'::jsonb) where number=${hold.number}`;
  assert.equal((await runSync(true,false))[0].action,"local_work_pending");
  assert.equal(writes,0);assert.equal(notices,0);
  await sql`update deals set data=jsonb_set(data,'{crmState}','"synced"'::jsonb) where number=${hold.number}`;
  assert.notEqual((await runSync(false))[0].action,"local_work_pending");
  await sql`delete from deals where number=${hold.number}`;
  duplicate=true;await runSync(true);assert.equal(writes,0);duplicate=false;
  await runSync(false);assert.equal(writes,0);await runSync(true);assert.equal(writes,1);assert.equal(notices,1);
  assert.equal(await validNotice(crmLead.id,uid),sale);assert.ok(await documentAllowed(crmLead.id,uid));
  await runSync(true);assert.equal(writes,1);assert.equal(notices,1);
  fail=true;await runSync(true);assert.equal(writes,1);fail=false;
  delete payload.entity.planned_delivery_date;await runSync(true);
  assert.ok(!crmLead.custom_fields_values.some(f=>f.field_id===field.date));
  // Exercise document permissions through a normal login against the isolated database.
  const {default:Fastify}=await import("fastify");
  const server=Fastify();
  await server.register((await import("../src/plugins/auth.ts")).default);
  await server.register((await import("../src/routes/auth.routes.ts")).default,{prefix:"/api"});
  await server.register((await import("../src/routes/cdek.routes.ts")).default,{prefix:"/api"});
  const {createUser,changePassword}=await import("../src/services/auth.ts");
  const login="cdek-qa-"+randomUUID(),initial=randomUUID(),password=randomUUID();
  const {user}=await createUser({login,password:initial,name:"CDEK QA",role:"consultant"});
  const file="/api/cdek/doc/"+crmLead.id+"/"+uid+"/invoice/file";
  try {
    const loginAsStaff=async(pass)=>(await server.inject({method:"POST",url:"/api/auth/login",payload:{login,password:pass}})).json().token;
    assert.equal((await server.inject(file)).statusCode,401);
    const getFile=(url,token)=>server.inject({url,headers:{authorization:"Bearer "+token}});
    assert.equal((await getFile(file,await loginAsStaff(initial))).statusCode,403);
    const updated=await changePassword(user.id,initial,password);
    assert.equal(updated?.user.id,user.id);
    assert.equal(updated.user.mustChangePassword,false);
    assert.ok(updated.version);
    const session=await loginAsStaff(password);
    await mkdir(join(directory,"prints"),{recursive:true});
    for(const kind of ["invoice","barcode"]) {
      await writeFile(join(directory,"prints",uid+"-"+kind+".pdf"),"%PDF-1.4 test fixture");
      const doc=await getFile(file.replace("invoice",kind),session);
      assert.equal(doc.statusCode,200);assert.equal(doc.headers["content-type"],"application/pdf");
      assert.equal(doc.rawPayload.subarray(0,5).toString(),"%PDF-");
    }
    assert.equal((await getFile(file.replace(uid,back),session)).statusCode,404);
  } finally {await server.close();}
  payload=direct("ACCEPTED_AT_PICK_UP_POINT");await runSync(true);assert.equal(crmLead.status_id,76655114);
  payload=received;await runSync(true);assert.equal(crmLead.status_id,142);assert.equal(await validNotice(crmLead.id,uid),null);
  const winWrites=writes;await runSync(true);assert.equal(writes,winWrites);
  received.related_entities=[{type:"return_order",uuid:back,cdek_number:"returns-test"}];
  await runSync(true);await runSync(true);
  const tasks=await sql.unsafe("select assignee_role,store,metadata::text as metadata,deal_number from tasks where created_by='СДЭК'");
  assert.equal(tasks.length,1);assert.equal(tasks[0].store,"На Бауманской");assert.equal(tasks[0].assignee_role,"consultant");
  assert.equal(tasks[0].deal_number,null);assert.deepEqual(JSON.parse(tasks[0].metadata).items,[{item:"SKU 1 · K1",quantity:1}]);
  assert.equal(crmLead.status_id,142);
  // A new shipment in the same lead must detach the former invoice and its links.
  crmLead.status_id=76655110;
  crmLead.custom_fields_values.find(f=>f.field_id===field.number).values[0].value="73900002";
  await enqueue([crmLead.id]);await runSync(true,false);
  assert.equal(await documentAllowed(crmLead.id,uid),false);
  assert.ok(!crmLead.custom_fields_values.some(f=>f.field_id===field.invoice));
  const second=randomUUID();payload=direct("ACCEPTED_AT_PICK_UP_POINT");payload.entity.uuid=second;payload.entity.cdek_number="73900002";
  await runSync(true,false);assert.equal(crmLead.status_id,76655114);
  payload.entity.statuses=[status("NOT_DELIVERED","2")];await runSync(true);
  assert.equal(crmLead.status_id,76655114);
  payload.entity.statuses=[status("NOT_DELIVERED","23")];await runSync(true);
  assert.equal(crmLead.status_id,76828890);
  assert.ok(!crmLead.custom_fields_values.some(f=>f.field_id===field.date));
  crmLead.status_id=76655110;await runSync(true);assert.equal(crmLead.status_id,76655110);
  crmLead.custom_fields_values=crmLead.custom_fields_values.filter(f=>f.field_id!==field.number);
  await enqueue([crmLead.id]);await runSync(true,false);
  assert.equal(await documentAllowed(crmLead.id,second),false);
  console.log("Проверены запись, повтор, сбой API, ПВЗ, успех и поздняя обратная накладная с одной задачей магазину.");
} finally {
  await (await import("../src/lib/idempotency.ts")).closeOperationLocks();
  await sql.end(); 
}

