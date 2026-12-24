import type { Deal } from "@kassa/shared";
import { createHash } from "node:crypto";
import { localMode } from "../env.js";
import { sql } from "../db/index.js";
import { withOperationLock } from "../lib/idempotency.js";
import { getByNumber } from "./deals.js";
import { processSale, type PhotoInput } from "./sale.js";
import { notifyDeal } from "./notify.js";
import { broadcast } from "../ws/hub.js";

type Checkout = Pick<
  Deal,
  "store" | "kind" | "total" | "paid" | "items" | "payments" | "linkedDealNumber" | "clientPhone"
>;
export function checkoutSignature(d: Checkout) {
  const data = [
    d.kind,
    d.store,
    d.linkedDealNumber,
    d.clientPhone?.replace(/\D/g, "") || "",
    d.total,
    d.paid,
    d.items.map((i) => [i.productId, i.qty, i.price, i.discountPct, i.discountRub, !!i.isReturn]),
    d.payments.map((p) => [p.id, p.methodId, p.amount, p.certificateNumber]),
  ];
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
export async function markLocalSaved(number: number, signature: string) {
  await sql`insert into idempotency_keys(key,scope,result) values(${"checkout:" + number},'checkout',${JSON.stringify({ signature })})`;
  await sql`update deal_save_jobs set state='done' where deal_number=${number}`;
}
export async function savedByKey(key: string, user: string, signature?: string): Promise<Deal | undefined> {
  const [row] = await sql<
    { data: Deal }[]
  >`select d.data from deal_save_jobs j join deals d on d.number=j.deal_number
    where d.idempotency_key=${key} and j.actor_id=${user}`;
  if (row && signature && localMode()) {
    const [prior] =
      await sql`select result->>'signature' as signature from idempotency_keys where key=${"checkout:" + row.data.number}`;
    if (prior?.signature && prior.signature !== signature)
      throw Object.assign(
        new Error("Заявка с этим ключом уже сохранена с другими данными. Откройте сохранённую заявку."),
        { statusCode: 409 },
      );
  }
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

async function processJob(number: number) {
  await withOperationLock("checkout-job:" + number, async () => {
    const initial = await getByNumber(number);
    if (!initial) return;
    await withOperationLock("deal-edit:" + initial.id, async () => {
      const deal = await getByNumber(number);
      if (!deal) return;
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

// Limit parallel calls to the shared integrations. A slow sale does not hold the other slot.
const active = new Set<number>();
const concurrency = 2;
let selecting = false;
export async function processSaveJobs() {
  if (selecting || active.size >= concurrency) return;
  selecting = true;
  const launched: Promise<void>[] = [];
  try {
    const rows = await sql`select deal_number from deal_save_jobs where state='pending'
      and not (deal_number = any(${sql.array([...active])}::int[]))
      order by created_at, deal_number limit ${concurrency - active.size}`;
    for (const row of rows) {
      const number = Number(row.deal_number);
      if (active.has(number) || active.size >= concurrency) continue;
      active.add(number);
      launched.push(processJob(number).catch(() => console.warn("Не удалось обработать заявку", number))
        .finally(() => { active.delete(number); }));
    }
  } finally {
    selecting = false;
  }
  await Promise.all(launched);
}
