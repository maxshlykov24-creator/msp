import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sql } from "../db/index.js";
import { pushKeys,supportedEndpoint } from "../services/taskPush.js";
import {STORES} from "@kassa/shared";
const sub=z.object({store:z.enum(STORES).optional(),endpoint:z.string().url().max(4096).refine(supportedEndpoint),keys:z.object({p256dh:z.string().regex(/^[A-Za-z0-9_-]{87}={0,2}$/),auth:z.string().regex(/^[A-Za-z0-9_-]{22}={0,2}$/)})});
export default async function pushRoutes(app:FastifyInstance) {
  app.get("/push/key",{preHandler:[app.authenticate]},async()=>({key:(await pushKeys()).publicKey}));
  app.post("/push/subscribe",{preHandler:[app.authenticate]},async(req,reply)=>{
    const parsed=sub.safeParse(req.body);
    if(!parsed.success) return reply.code(400).send({message:"Этот браузер не предоставил поддерживаемую подписку"});
    const item=parsed.data;
    await sql`insert into task_push_devices(endpoint,user_id,subscription) values(${item.endpoint},${req.user.sub},${JSON.stringify(item)}::jsonb)
      on conflict(endpoint) do update set user_id=excluded.user_id,subscription=excluded.subscription,
      registered_at=case when task_push_devices.user_id=excluded.user_id then task_push_devices.registered_at else now() end`;
    return {ok:true};
  });
  app.post("/push/unsubscribe",{preHandler:[app.authenticate]},async(req,reply)=>{
    const parsed=z.object({endpoint:z.string().max(4096)}).safeParse(req.body);
    if(!parsed.success) return reply.code(400).send({message:"Устройство не найдено"});
    await sql`delete from task_push_devices where endpoint=${parsed.data.endpoint} and user_id=${req.user.sub}`;
    return {ok:true};
  });
}
