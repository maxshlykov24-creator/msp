// Default action is read-only. Run from apps/api after building.
import { sql, atomic } from "../dist/db/index.js";
import { closeOperationLocks } from "../dist/lib/idempotency.js";
import { localMode, importEnabled } from "../dist/env.js";
import { receiptHeaders } from "../dist/services/localImport.js";
import { isTestDeal, paymentKindOf, findPaymentMethod } from "@kassa/shared";

const args = process.argv.slice(2);
const run = args[0] ?? "--audit";
const cents = (n) => Math.round(Number(n) * 100);

async function audit() {
  const deals = await sql`select d.number,d.data,d.sync_status,
    case when sync_error like '%paymentin%' and sync_error like '%412%' then 'paymentin'
      when sync_error like '%cashout%' then 'cashout' when sync_error like '%InvalidType%' then 'field_type'
      when amo_lead_id is null then 'unbound' else 'other' end as reason,
    exists(select from deals x where x.number<>d.number and x.amo_lead_id=d.amo_lead_id) as shared,
    exists(select from deals r where r.data->>'kind' in ('refund','exchange') and
      r.data->>'linkedDealNumber' in (d.number::text,d.amo_lead_id::text)) as returned
    from deals d where not exists(select from removed_test_deals x where x.number=d.number or x.amo_id=d.amo_lead_id)
    and not exists(select from removed_test_crm x where x.amo_id=d.amo_lead_id) order by d.number`;
  const entries = await sql`select deal_number,method_id,amount,idempotency_key from ledger`;
  const audit = [];
  for (const row of deals) {
    const d = row.data;
    if (isTestDeal(d)) continue;
    const payments = d.payments ?? [],
      ids = new Set(),
      missing = [];
    const own = entries.filter((x) => x.deal_number === row.number);
    let review = !!(
      d.moneyCancellation ||
      row.shared ||
      row.returned ||
      d.kind !== "sale" ||
      d.paid !== d.total ||
      d.stage !== "Успех" ||
      !d.msDemandId ||
      !payments.length ||
      d.tips ||
      own.some((x) => x.amount < 0) ||
      payments.reduce((n, p) => n + cents(p.amount), 0) !== cents(d.paid)
    );
    for (const p of payments) {
      const key = row.number + ":" + p.id;
      const found = own.filter((l) => l.idempotency_key === key);
      if (
        ids.has(key) ||
        !p.id ||
        !p.methodId ||
        !findPaymentMethod(p.methodId) ||
        !Number.isSafeInteger(cents(p.amount)) ||
        cents(p.amount) <= 0 ||
        ["account", "certificate"].includes(paymentKindOf(p.methodId)) ||
        found.length > 1 ||
        found.some((l) => l.amount !== cents(p.amount) || l.method_id !== p.methodId)
      )
        review = true;
      ids.add(key);
      if (!found.length) {
        const day = p.paidAt || (payments.length === 1 ? d.paymentDate : null);
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(day ?? "") ||
          !Number.isFinite(Date.parse(day)) ||
          new Date(day).toISOString().slice(0, 10) !== day
        )
          review = true;
        missing.push({ key, method: p.methodId, amount: cents(p.amount), day });
      }
    }
    if (own.some((x) => !ids.has(x.idempotency_key))) review = true;
    if (row.sync_status !== "synced" || row.shared)
      audit.push({
        number: row.number,
        status: row.sync_status,
        reason: row.reason,
        shared: row.shared,
        candidate: !review && missing.length > 0 && row.reason === "paymentin",
        missing,
      });
  }
  return audit;
}
async function activate(headers) {
  if (!localMode()) throw Error("Требуется локальный режим");
  if (!headers.length && process.env.NODE_ENV !== "test") throw Error("Требуется стартовый список приходов");
  return atomic(async () => {
    await sql`set local lock_timeout='1s'`;
    await sql`lock table deals,stock,deal_save_jobs,ledger,tasks,shifts in share row exclusive mode`;
    if ((await sql`select 1 from local_cutover`).length) throw Error("Переход уже проведён");
    const [busy] = await sql`select
      exists(select 1 from deal_save_jobs where state not in ('failed','done')) or
      exists(select 1 from idempotency_keys where scope='ms' and result->>'__operation'='started') or
      exists(select 1 from deals where data?'amoEditOutbox') or
      exists(select 1 from tasks where metadata?'activeReceipt' and status='pending') or
      exists(select 1 from shifts where closed_at is null) or
      not exists(select 1 from products) or
      not exists(select 1 from ms_refs where kind='store' and name ilike 'Центральн%') as unsafe`;
    if (busy.unsafe) throw Error("Активная смена, очередь или неполный каталог");
    await sql`insert into local_cutover default values`;
    await sql`insert into local_stock_snapshot select * from stock`;
    await sql`insert into local_baseline(deal_number,snapshot,sync_status,error_class)
      select number,data,sync_status,case when sync_error like '%paymentin%' and sync_error like '%412%' then 'paymentin'
      when sync_error like '%InvalidType%' then 'field_type' when sync_error is not null then 'review' end from deals`;
    for (const d of headers)
      await sql`insert into local_receipts(document,version,revision,lines,historical)
      values(${d.id},${d.updated},0,'[]',${d.applicable})`;
    await sql`update stock set quantity=0,updated_at=now() where quantity<>0`;
  });
}
try {
  if (!["--audit", "--activate", "--history"].includes(run)) throw Error("Неизвестная команда");
  const list = await audit();
  const candidates = list.filter((d) => d.candidate);
  console.log(
    JSON.stringify({
      unresolved: list.length,
      byReason: Object.fromEntries(
        [...new Set(list.map((x) => x.reason))].map((r) => [r, list.filter((x) => x.reason === r).length]),
      ),
      candidates: candidates.length,
      shared: list.filter((x) => x.shared).length,
      missing: list.filter((x) => x.reason === "paymentin").reduce((n, x) => n + x.missing.length, 0),
    }),
  );
  if (args.includes("--details"))
    console.log(JSON.stringify(list.map(({ missing, ...r }) => ({ ...r, missing: missing.length }))));
  if (run === "--activate") {
    if (!args.includes("--writers-drained")) throw Error("Дождитесь завершения старых обработчиков");
    await activate(importEnabled() ? await receiptHeaders() : []);
    console.log("Local mode initialized");
  }
  if (run === "--history") {
    if (!localMode() || !args.includes("--verified") || !args[1]?.match(/^\d+(,\d+)*$/))
      throw Error("Передайте сверенные номера заявок");
    await atomic(async () => {
      for (const number of new Set(args[1].split(",").map(Number))) {
        const [baseline] =
          await sql`select b.*,d.data=b.snapshot as same from local_baseline b join deals d on d.number=b.deal_number
          where b.deal_number=${number} for update`;
        if (baseline?.reconciled_at) continue;
        const candidate = (await audit()).find((x) => x.number === number && x.candidate);
        if (!baseline?.same || !candidate) throw Error("Нужна ручная сверка " + number);
        // Reconciliation is report history only. It must never affect the cash counter of a closed shift.
        for (const p of candidate.missing) {
          const [inserted] =
            await sql`insert into ledger(deal_number,method_id,kind,amount,idempotency_key,created_by,created_at)
            select ${number},${p.method},${"historical_" + paymentKindOf(p.method)},${p.amount},${p.key},'Сверка перехода',
            (${p.day}::date+time '12:00') at time zone 'Europe/Moscow' from local_cutover
            where ${p.day}::date <= (started_at at time zone 'Europe/Moscow')::date returning id`;
          if (!inserted) throw Error("Дата платежа не подтверждена");
        }
        await sql`update local_baseline set reconciled_at=now() where deal_number=${number}`;
      }
    });
  }
} finally {
  await sql.end();
  await closeOperationLocks();
}
