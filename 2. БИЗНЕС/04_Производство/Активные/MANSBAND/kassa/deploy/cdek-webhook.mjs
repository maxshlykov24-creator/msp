/** Run on the API host. Default is read-only. Secrets and callback URLs stay in process. */
const base=process.env.AMOCRM_API_BASE?.replace(/\/$/,""), token=process.env.AMOCRM_LONG_LIVED_TOKEN;
const secret=process.env.WEBHOOK_SECRET, publicBase=process.env.PUBLIC_BASE_URL||"https://mansband-kassa.ru";
if(!base || !token || !secret || secret.length<16)throw Error("Отсутствуют настройки подписки СДЭК");
const destination=new URL("/api/webhooks/cdek-amo",publicBase);destination.searchParams.set("secret",secret);
const headers={Authorization:"Bearer "+token,"Content-Type":"application/json"};
const events=["add_lead","update_lead","status_lead"];
async function read(){
  const url=new URL(base+"/webhooks");url.searchParams.set("filter[destination]",destination.href);
  const r=await fetch(url,{headers,redirect:"error",signal:AbortSignal.timeout(15000)});
  if(r.status===204)return;
  if(!r.ok)throw Error("Чтение подписок amoCRM, HTTP "+r.status);
  const data=await r.json();return data._embedded?.webhooks?.find(w=>w.destination===destination.href);
}
const active=w=>w && !w.disabled && events.every(e=>w.settings.includes(e));
let webhook=await read();
if(!active(webhook) && process.argv.includes("--apply")){
  const r=await fetch(base+"/webhooks",{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(15000),
    body:JSON.stringify({destination:destination.href,settings:[...new Set([...(webhook?.settings??[]),...events])]})});
  if(!r.ok)throw Error("Регистрация подписки amoCRM, HTTP "+r.status);webhook=await read();
  if(!active(webhook))throw Error("Подписка не подтверждена");
}
console.log(active(webhook)?"Подписка СДЭК включена: "+events.join(", "):"Подписка СДЭК не включена");

