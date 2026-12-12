// Exercise the real sync entry point, including its publication boundary, with isolated sources.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const folder=fs.mkdtempSync(path.join(os.tmpdir(),"telphin-source-test-"));
const keys=["CRM_ANALYTICS_DIR","TELPHIN_APP_ID","TELPHIN_APP_SECRET","AMOCRM_API_BASE","AMOCRM_LONG_LIVED_TOKEN"];
const original=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
const originalFetch=globalThis.fetch;
try {
  Object.assign(process.env,{CRM_ANALYTICS_DIR:folder,TELPHIN_APP_ID:"fixture",TELPHIN_APP_SECRET:"fixture",
    AMOCRM_API_BASE:"https://mansband.amocrm.ru/api/v4",AMOCRM_LONG_LIVED_TOKEN:"fixture"});
  const at=new Date(Date.now()-3*3600000).toISOString().slice(0,19).replace("T"," ");
  const call={flow:"in",call_uuid:"test-uuid",result:"answered",init_time_gmt:at,hangup_time_gmt:at,
    did_number:"fixture",from_username:"anonymous"};
  let failure="";
  globalThis.fetch=async input=>{
    const url=new URL(input),p=url.pathname;
    const json=data=>new Response(JSON.stringify(data));
    if(p.endsWith("/oauth/token")) return json({access_token:"fake"});
    if(p.endsWith("/user/")) return json({client_id:1});
    if(p.endsWith("/notes")) return new Response(null,{status:204});
    const rows=at>=url.searchParams.get("start_datetime") && at<=url.searchParams.get("end_datetime") ? [call] : [];
    if(p.endsWith("/calls/")) return json({page:1,per_page:500,calls:failure==="duplicate" ? [...rows,...rows] : rows});
    if(p.endsWith("/calls/stats/")) {
      const empty={bridged:0,answered:0,busy:0,failed:0,rejected:0,"not answered":0,total:0};
      return json({in:{...empty,answered:rows.length,total:rows.length+(failure==="count"?1:0)},out:empty});
    }
    throw Error("unexpected request");
  };
  const {sync}=await import("./sync-telphin.mjs");
  const output=()=>fs.readFileSync(path.join(folder,"telphin-calls.json"),"utf8");
  await sync();
  const rows=JSON.parse(output()).rows;
  assert.equal(rows.length,1);assert.equal(rows[0].owner,null);
  await sync();assert.deepEqual(JSON.parse(output()).rows,rows);
  const published=output();
  for(failure of ["duplicate","count"]) {
    await assert.rejects(sync);assert.equal(output(),published);
  }
  failure="";await sync();assert.deepEqual(JSON.parse(output()).rows,rows);
  console.log("check-telphin-source: ok");
} finally {
  globalThis.fetch=originalFetch;
  for(const k of keys) if(original[k]==null) delete process.env[k];else process.env[k]=original[k];
  fs.rmSync(folder,{recursive:true,force:true});
}
