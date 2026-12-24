import { createHash } from "node:crypto";
import { isSaleAccessory, isTestDeal, paymentKindOf, STORE_TO_WAREHOUSE, type Deal } from "@kassa/shared";
import { atomic, inTransaction, sql } from "../db/index.js";
import { localMode } from "../env.js";
import type { PhotoInput } from "./sale.js";

const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });
export type Line = { product: string; warehouse: string; quantity: number };

export async function verifyMode() {
  const [t] = await sql`select to_regclass('public.local_cutover') is not null as installed`;
  const active = t?.installed && (await sql`select singleton from local_cutover`).length === 1;
  if (Boolean(active) !== localMode())
    throw new Error("Режим кассы не соответствует точке перехода. Проверьте версию до переключения.");
}
export async function applyMovement(key: string, line: Line, actor: string, number?: number) {
  if (!inTransaction()) throw new Error("Движение вне транзакции");
  const { product, warehouse, quantity } = line;
  if (!product || !warehouse || !Number.isSafeInteger(quantity) || !quantity)
    throw conflict("Проверьте товар и количество");
  await sql`select pg_advisory_xact_lock(hashtextextended(${key},761))`;
  const [prior] = await sql`select * from local_movements where operation=${key}`;
  if (prior) {
    if (
      prior.product_id !== product ||
      prior.warehouse_id !== warehouse ||
      Number(prior.delta) !== quantity ||
      prior.deal_number !== (number ?? null)
    )
      throw conflict("Операция уже проведена с другим составом");
    return;
  }
  const [ref] = await sql`select name from ms_refs where kind='store' and ms_id=${warehouse}`;
  const name = ref?.name ?? "Не распределено";
  const [row] = await sql`insert into stock(product_ms_id,warehouse_ms_id,warehouse_name,quantity)
    values(${product},${warehouse},${name},${quantity})
    on conflict(product_ms_id,warehouse_ms_id) do update set quantity=stock.quantity+excluded.quantity,updated_at=now()
    returning quantity`;
  await sql`insert into local_movements(operation,deal_number,product_id,warehouse_id,warehouse_name,delta,balance,discrepancy,actor)
    values(${key},${number ?? null},${product},${warehouse},${name},${quantity},${row!.quantity},
      ${!ref || (quantity < 0 && Number(row!.quantity) < 0)},${actor})`;
}
export async function postGoods(deal: Deal, actor: string) {
  if (deal.localPostedAt || deal.msDemandId || deal.msOrderId) return;
  const name = STORE_TO_WAREHOUSE[deal.store as keyof typeof STORE_TO_WAREHOUSE];
  const [store] = await sql`select ms_id from ms_refs where kind='store' and name=${name ?? deal.store ?? ""}`;
  const warehouse = store?.ms_id ?? "unassigned:" + (deal.store || "unknown");
  for (const [index, item] of deal.items.entries()) {
    if (["rent", "cert"].includes(item.productId) || isSaleAccessory(item.productId)) continue;
    const returned = deal.kind === "refund" || item.isReturn;
    await applyMovement(
      "deal:" + deal.number + ":" + index,
      {
        product: item.productId || "manual:" + deal.number + ":" + index,
        warehouse,
        quantity: returned ? item.qty : -item.qty,
      },
      actor,
      deal.number,
    );
  }
  deal.localPostedAt = new Date().toISOString();
}

export async function recordIncoming(deal: Deal, actor: string, before?: Deal) {
  const seen = new Set<string>();
  for (const p of deal.payments) {
    const amount = Math.round(p.amount * 100);
    if (!amount) continue;
    if (!p.id || seen.has(p.id) || amount < 0 || !Number.isSafeInteger(amount))
      throw conflict("Некорректная или повторная строка оплаты");
    seen.add(p.id);
    const old = before?.payments?.find((row) => row.id === p.id);
    if (old) {
      if (old.amount !== p.amount || old.methodId !== p.methodId)
        throw conflict("Сохранённый платёж нельзя менять");
      continue; // historical lines can only enter via reconciliation
    }
    const key = deal.number + ":" + p.id;
    const [entry] = await sql`select * from ledger where idempotency_key=${key}`;
    if (entry) {
      if (entry.amount !== amount || entry.method_id !== p.methodId || entry.deal_number !== deal.number)
        throw conflict("Оплата уже проведена с другими реквизитами");
      continue;
    }
    const kind = paymentKindOf(p.methodId);
    if (deal.kind === "company" && kind === "account" && deal.invoiceStatus !== "paid") continue;
    await sql`insert into ledger(deal_number,method_id,kind,amount,idempotency_key,created_by)
      values(${deal.number},${p.methodId},${kind},${amount},${key},${actor})`;
  }
}
export async function keepPhotos(deal: Deal, photos: PhotoInput[]) {
  for (const photo of photos) {
    const bytes = Buffer.from(photo.contentBase64, "base64");
    if (!bytes.length) throw conflict("Пустое фото");
    const hash = createHash("sha256").update(bytes).digest("hex");
    await sql`insert into local_photos(deal_number,digest,filename,target,content)
      values(${deal.number},${hash},${photo.filename},${photo.target ?? null},${bytes}) on conflict do nothing`;
    deal.photoAttached = true;
  }
}

export async function enqueueCrm(deal: Deal, who: string, before?: Deal, review = false) {
  if (isTestDeal(deal) || deal.moneyCancellation) return;
  const [job] =
    await sql`insert into local_crm_queue(deal_number,actor,state,prior) values(${deal.number},${who},${review ? "review" : "pending"},${before ? JSON.stringify(before) : null}::jsonb)
    on conflict(deal_number) do update set version=gen_random_uuid(),actor=excluded.actor,
    prior=case when local_crm_queue.state='synced' then excluded.prior else local_crm_queue.prior end,
    due=now(),attempts=0,state=case when local_crm_queue.state='review' or excluded.state='review' then 'review' else 'pending' end
    returning state`;
  deal.crmState = job!.state;
}
export async function postTransfer(
  key: string,
  source: string,
  target: string | undefined,
  quantities: Record<string, number>,
  by: string,
  number?: number,
) {
  if (source === target) throw conflict("Склады отправления и назначения совпали");
  return atomic(async () => {
    for (const [product, qty] of Object.entries(quantities).sort()) {
      if (!Number.isSafeInteger(qty) || qty <= 0) throw conflict("Неверное количество в перемещении");
      await applyMovement(
        key + ":" + product + ":out",
        { product, warehouse: source, quantity: -qty },
        by,
        number,
      );
      if (target)
        await applyMovement(
          key + ":" + product + ":in",
          { product, warehouse: target, quantity: qty },
          by,
          number,
        );
    }
    return { id: key };
  });
}
