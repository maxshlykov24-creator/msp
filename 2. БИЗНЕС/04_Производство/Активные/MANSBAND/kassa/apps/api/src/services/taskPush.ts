import webpush from "web-push";
import { taskDeadline } from "@kassa/shared";
import { sql } from "../db/index.js";

export function supportedEndpoint(endpoint: string) {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && !url.port && !url.username && !url.password &&
      (["fcm.googleapis.com","push.services.mozilla.com","updates.push.services.mozilla.com","web.push.apple.com"].includes(url.hostname)
       || url.hostname.endsWith(".push.apple.com") || url.hostname.endsWith(".notify.windows.com"));
  } catch { return false; }
}

let keys: {publicKey:string;privateKey:string} | undefined;
export async function pushKeys() {
  if (keys) return keys;
  let [row] = await sql`select public_key,private_key from task_push_keys where id=true`;
  if (!row) {
    const pair = webpush.generateVAPIDKeys();
    await sql`insert into task_push_keys values(true,${pair.publicKey},${pair.privateKey}) on conflict do nothing`;
    [row] = await sql`select public_key,private_key from task_push_keys where id=true`;
  }
  keys={publicKey:row!.public_key,privateKey:row!.private_key};
  return keys;
}

type Candidate={id:string;kind:string;deal_number:number|null;assignee_role:string;store:string|null;metadata:Record<string,unknown>;assigned:Date|string;};
const msk = new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Moscow"});
const assignmentWindowMs = 24 * 60 * 60 * 1000;
export function pushEvent(task:Candidate,registered:Date|string,now:Date) {
  const due=taskDeadline(task);
  const assigned=new Date(task.assigned).getTime();
  const registeredAt=new Date(registered).getTime();
  const day=msk.format(now);
  const assignmentAge = now.getTime() - assigned;
  if(due) {
    const automatic = !task.metadata?.dueDate && ["reserve_call","unreserve"].includes(task.kind);
    const start=Date.parse(due+"T"+(automatic?"10":"12")+":00:00+03:00");
    const overdue=start+86400000;
    for(const [at,label,kind] of [[overdue,"Задача просрочена","late"],[start,"Сегодня срок задачи","due"]] as const){
      if(at>=registeredAt && now.getTime()>=at && msk.format(new Date(at))===day && assigned<=at) {
        return {key:task.id+":"+assigned+":"+kind+":"+due,title:label};
      }
    }
  }
  if (assigned >= registeredAt && assignmentAge >= 0 && assignmentAge < assignmentWindowMs) {
    return {key:task.id+":"+assigned+":assigned",title:"Вам назначена задача"};
  }
  return null;
}

let busy=false;
export async function deliverTaskPush() {
  if(busy) return; busy=true;
  try {
    const devices=await sql`select d.*,u.name,u.role,u.store from task_push_devices d join users u on u.id=d.user_id`;
    if(!devices.length) return;
    const pending=await sql<Candidate[]>`select t.id,t.kind,t.deal_number,t.assignee_role,t.store,t.metadata,
      coalesce(t.push_assigned_at,t.created_at) assigned from tasks t left join deals d on d.number=t.deal_number
      where t.status='pending' and t.kind<>'sary_send' and coalesce(d.data->>'isTest','false')<>'true'
      and coalesce(d.data->>'clientName','') !~* '(^|[[:space:]·_—-])(тест|test)([[:space:]·_—-]|$)'`;
    const vapid=await pushKeys();
    for(const device of devices) for(const task of pending) {
      const person=String(task.metadata?.assigneeName ?? "").trim().toLowerCase();
      const role=({seller:"consultant",callmanager:"crm",supply:"logist"} as Record<string,string>)[device.role] ?? device.role;
      const recipientId = task.kind === "defect_sticker" ? task.metadata?.assigneeUserId : undefined;
      if (recipientId ? recipientId !== device.user_id : person ? person!==String(device.name).trim().toLowerCase() : role!==task.assignee_role || (role==="consultant" && task.store && (device.store || device.subscription.store)!==task.store)) continue;
      const event=pushEvent(task,device.registered_at,new Date()); if(!event) continue;
      const [claim]=await sql`insert into task_push_deliveries(endpoint,event_key,retry_at,attempts)
        values(${device.endpoint},${event.key},now()+interval '10 minutes',1)
        on conflict(endpoint,event_key) do update set attempts=task_push_deliveries.attempts+1,retry_at=now()+interval '10 minutes'
        where task_push_deliveries.delivered_at is null and task_push_deliveries.retry_at<=now() and task_push_deliveries.attempts<4 returning attempts`;
      if(!claim) continue;
      const link="#tasks/"+task.assignee_role+"/all/"+task.id;
      try {
        await webpush.sendNotification(device.subscription,JSON.stringify({title:event.title,body:task.deal_number?"Заявка №"+task.deal_number:"Задача в кассе",link,user:device.user_id,tag:event.key}),{TTL:1800,timeout:6000,vapidDetails:{subject:"https://mansband-kassa.ru",...vapid}});
        await sql`update task_push_deliveries set delivered_at=now() where endpoint=${device.endpoint} and event_key=${event.key}`;
      } catch(e) {
        if([404,410].includes((e as {statusCode:number}).statusCode)) await sql`delete from task_push_devices where endpoint=${device.endpoint} and user_id=${device.user_id}`;
      }
    }
  } finally {busy=false;}
}
