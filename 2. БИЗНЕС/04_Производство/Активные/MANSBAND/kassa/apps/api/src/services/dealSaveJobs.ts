import type { Deal } from "@kassa/shared";
import { sql } from "../db/index.js";
import { withOperationLock } from "../lib/idempotency.js";
import { getByNumber, markSync } from "./deals.js";
import { processSale, type PhotoInput } from "./sale.js";
import { appendAudit } from "./audit.js";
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
  await sql`update deal_save_jobs set state='pending' where deal_number=${number} and state='failed'`;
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
            const saved = await processSale(deal, {who:job.actor_name, photos:job.photos as PhotoInput[], fulfill:job.fulfill});
            await markSync(saved,"synced");
            await appendAudit({actor:{id:job.actor_id,name:job.actor_name,role:job.actor_role},action:"deal.created",entityType:"deal",entityId:String(number)});
            await sql`update deal_save_jobs set state='done', photos='[]' where deal_number=${number}`;
            broadcast("deal.updated",{number});
            await notifyDeal(saved,saved.stage==="Успех"?"success":"created").catch(()=>{});
          } catch (error) {
            const message = (error as Error).message;
            await sql.begin(async tx => {
              await tx`update deals set data=data || ${tx.json({syncStatus:"failed",syncError:message})},sync_status='failed',sync_error=${message} where number=${number}`;
              await tx`update deal_save_jobs set state='failed' where deal_number=${number}`;
            });
            broadcast("deal.updated",{number});
          }
        });
      }).catch(e => { if(e.statusCode!==409) throw e; });
    }
  } finally { running=false; }
}
