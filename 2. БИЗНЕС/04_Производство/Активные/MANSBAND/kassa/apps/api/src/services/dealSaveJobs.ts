import type { Deal } from "@kassa/shared";
import { sql } from "../db/index.js";
import { withOperationLock } from "../lib/idempotency.js";
import { getByNumber } from "./deals.js";
import { processSale, type PhotoInput } from "./sale.js";
import { notifyDeal } from "./notify.js";
import { broadcast } from "../ws/hub.js";

export async function savedByKey(key: string, user: string): Promise<Deal | undefined> {
  const [row] = await sql<{data:Deal}[]>`select d.data from deal_save_jobs j join deals d on d.number=j.deal_number
    where d.idempotency_key=${key} and j.actor_id=${user}`;
  return row?.data;
}

export async function jobState(number: number) {
  const [row] = await sql`select state from deal_save_jobs where deal_number=${number}`;
  return row?.state as string | undefined;
}

export async function retrySave(number: number) {
  await sql.begin(async tx => {
    const changed=await tx`update deal_save_jobs set state='pending' where deal_number=${number} and state='failed' returning deal_number`;
    if(changed.length) await tx`update deals set sync_status='pending',data=(data - 'syncError') || '{"syncStatus":"pending"}'::jsonb,sync_error=null where number=${number}`;
  });
}

let running = false;
export async function processSaveJobs() {
  if (running) return;
  running = true;
  try {
    const rows = await sql`select deal_number from deal_save_jobs where state='pending' order by created_at limit 8`;
    for (const {deal_number:number} of rows) {
      await withOperationLock("checkout-job:" + number, async () => {
        const deal = await getByNumber(number);
        if (!deal) return;
        await withOperationLock("deal-edit:" + deal.id, async () => {
          const [job] = await sql`select * from deal_save_jobs where deal_number=${number} and state='pending'`;
          if (!job) return;
          try {
            const saved = deal.isTest ? deal : await processSale(deal, {who:job.actor_name, photos:job.photos as PhotoInput[], fulfill:job.fulfill});
            await sql.begin(async tx => {
              await tx`update deals set data=(data-'syncError') || '{"syncStatus":"synced"}'::jsonb,sync_status='synced',sync_error=null where number=${number}`;
              await tx`insert into audit_log(actor_id,actor_name,actor_role,action,entity_type,entity_id,source) values
                (${job.actor_id},${job.actor_name},${job.actor_role},'deal.created','deal',${String(number)},'manual')`;
              await tx`update deal_save_jobs set state='done', photos='[]' where deal_number=${number}`;
            });
            broadcast("deal.updated",{number});
            if (!saved.isTest) await notifyDeal(saved,saved.stage==="Успех"?"success":"created").catch(()=>{});
          } catch (error) {
            const message = (error as Error).message;
            await sql.begin(async tx => {
              await tx`update deals set data=data || ${JSON.stringify({syncStatus:"failed",syncError:message})}::jsonb,sync_status='failed',sync_error=${message} where number=${number}`;
              await tx`update deal_save_jobs set state='failed' where deal_number=${number}`;
            });
            broadcast("deal.updated",{number});
          }
        });
      }).catch(e => { if(e.statusCode!==409) throw e; });
    }
  } finally { running=false; }
}
