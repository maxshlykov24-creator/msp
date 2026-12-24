// Run from /app in the existing API container via node --input-type=module -.
// Only derived values leave the database. The separate access list stays on the server.
import postgres from "postgres";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import {
  isTestDeal,
  isUnconductedAmoMirror,
  visibleLocalDeals,
  settledItems,
  cartLineTotal,
  dealAccountingDay,
  AD_SOURCES,
  PAYMENT_METHODS,
  findPaymentMethod,
  EXPENSE_CATEGORIES,
  countSuitsInLines,
  SARY_BONUS,
  SARY_MIN_CHECK_DEFAULT,
} from "@kassa/shared";
const dir = process.env.CRM_ANALYTICS_DIR || "/root/.config/mansband";
const exclude = JSON.parse(readFileSync(join(dir, "analytics-test-exclusions.json"), "utf8"));
const db = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 6 });
const day = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Europe/Moscow" });
const cents = (x) => Math.round(Number(x) * 100);
const other = new Map();
function method(id) {
  const known = findPaymentMethod(id) || PAYMENT_METHODS.find((p) => p.label === id);
  if (known) return known.id;
  if (!other.has(id))
    other.set(
      id,
      (/^(cash|нал)/i.test(id) ? "Наличные" : /^сбе/i.test(id) ? "Сбер" : "Счёт") + " №" + (other.size + 1),
    );
  return other.get(id);
}
const saleKinds = ["sale", "company", "delivery", "refund", "exchange"];
const salesId = new Map();
const access = join(dir, "workspace-access.json");
const dest = join(dir, "workspace-v1.json.gz");
async function build(tx) {
  const [{ now }] = await tx`select current_timestamp as now`;
  const accounts = await tx`select id from users where role='logist' and lower(trim(name))='дмитрий'`;
  if (accounts.length !== 1) throw Error("Проверь учётную запись Димы");
  const subject = accounts[0].id;
  if (existsSync(access) && JSON.parse(readFileSync(access)).subject !== subject)
    throw Error("Учётная запись сменилась");
  const raw = (await tx`select data from deals order by created_at,number`).map((r) => r.data);
  const blocked = new Set([
    ...(exclude.amoLeadIds || []),
    ...raw
      .filter(isTestDeal)
      .map((d) => d.amoLeadId)
      .filter(Boolean),
    ...(await tx`select amo_id from removed_test_deals union select amo_id from removed_test_crm`).map((r) =>
      Number(r.amo_id),
    ),
  ]);
  const valid = visibleLocalDeals(raw).filter(
    (d) =>
      !isTestDeal(d) &&
      !isUnconductedAmoMirror(d) &&
      !d.moneyCancellation &&
      !exclude.kassaNumbers?.includes(d.number) &&
      !blocked.has(d.amoLeadId),
  );
  const duplicated = new Set(
    valid
      .filter((d, i) => d.amoLeadId && valid.findIndex((t) => t.amoLeadId === d.amoLeadId) !== i)
      .map((d) => d.amoLeadId),
  );
  const source = valid.filter((d) => !duplicated.has(d.amoLeadId));
  const byId = new Map();
  const products = [];
  const wh = [];
  const rows =
    await tx`select p.ms_id,p.name,p.article,p.category,p.variation,p.size,p.height,p.color,p.suit_part,p.price,p.ms_type,
 coalesce(jsonb_agg(jsonb_build_array(s.warehouse_name,s.quantity,s.updated_at) order by s.warehouse_name) filter(where s.warehouse_name is not null),'[]') bins
 from products p left join stock s on s.product_ms_id=p.ms_id group by p.id order by p.ms_id`;
  for (const p of rows) {
    const bins = p.bins.map(([name, qty, date]) => {
      if (!wh.includes(name)) wh.push(name);
      return [wh.indexOf(name), Number(qty), day(date)];
    });
    byId.set(p.ms_id, products.length);
    products.push({
      name: p.name,
      article: p.article || "",
      group: p.category || "Без группы",
      model: p.variation || "",
      size: p.size || "",
      height: p.height || "",
      color: p.color || "",
      part: p.suit_part || "",
      price: p.price,
      service: p.ms_type === "service",
      bins,
    });
  }
  const stores = new Set(["На Бауманской", "На Пятницкой", "На Новокузнецкой", "Онлайн-магазин"]);
  const sales = [];
  const referrals = [];
  const recipients = new Map();
  const [threshold] = await tx`select value from app_settings where key='saryMinCheck'`;
  const minimum = Number.isFinite(threshold?.value) && threshold.value >= 0
    ? threshold.value : SARY_MIN_CHECK_DEFAULT;
  const payouts = await tx`select ref_deal_number,phone,amount,status,sent_at from sary where ref_deal_number is not null`;
  const digits = (value) => String(value || "").replace(/\D/g, "").slice(-10);
  const returns = new Set(source.filter((d) => ["refund", "exchange"].includes(d.kind) && d.stage === "Успех")
    .map((d) => d.linkedDealNumber).filter(Boolean));
  const demandIds = new Set();
  for (const d of source) {
    if (!saleKinds.includes(d.kind) || d.stage !== "Успех" || !dealAccountingDay(d)) continue;
    if (d.msDemandId && demandIds.has(d.msDemandId)) throw Error("Повтор отгрузки");
    if (d.msDemandId) demandIds.add(d.msDemandId);
    const items = (["refund", "exchange"].includes(d.kind) ? d.items : settledItems(d)).map((i) => {
      const sign = d.kind === "refund" || i.isReturn || i.price < 0 ? -1 : 1;
      return {
        product: byId.get(i.productId) ?? -1,
        qty: sign * i.qty,
        amount: sign * cents(cartLineTotal(i)),
      };
    });
    const original = source.find(
      (r) => d.linkedDealNumber && (r.number === d.linkedDealNumber || r.amoLeadId === d.linkedDealNumber),
    );
    const channel = original?.channel || d.channel;
    const id = sales.length + 1;
    salesId.set(d.number, id);
    if (d.saryPhone?.trim() && !["refund", "exchange"].includes(d.kind)) {
      const phone = digits(d.saryPhone);
      if (!recipients.has(phone)) recipients.set(phone, recipients.size + 1);
      const { suits } = countSuitsInLines(items.filter((i) => i.amount > 0).map((i) => ({
        qty: i.qty, part: products[i.product]?.part, variation: products[i.product]?.model,
      })));
      const rows = payouts.filter((row) => row.ref_deal_number === d.number);
      const amount = (status) => rows.filter((row) => row.status === status).reduce((n, row) => n + row.amount, 0);
      const credited = cents(d.saryBonus || 0);
      const earned = cents(SARY_BONUS * (suits || Number(d.total + (d.saryBonus || 0) >= minimum)));
      const paid = amount("sent");
      const balance = earned - credited - paid;
      const self = phone === digits(d.clientPhone);
      const conflict = phone.length !== 10 || returns.has(d.number) || returns.has(d.amoLeadId)
        || rows.some((row) => digits(row.phone) !== phone)
        || (amount("in_check") > 0 && amount("in_check") !== credited)
        || amount("pending") > balance || balance < 0;
      referrals.push({
        sale: id, recipient: recipients.get(phone), suits, earned, credited, paid,
        review: !self && (conflict || (balance > 0 && amount("pending") !== balance)),
        blocked: !self && conflict, self,
        sentDay: rows.filter((row) => row.sent_at).map((row) => day(row.sent_at)).sort().at(-1),
      });
    }
    sales.push({
      id,
      day: dealAccountingDay(d),
      store: stores.has(d.store) ? d.store : "Без магазина",
      source: AD_SOURCES.includes(channel) ? channel : "Без источника",
      kind: d.kind,
      amount: cents(d.total),
      items,
      shipped: !!(d.localPostedAt || d.msDemandId),
    });
  }
  const movements = [],
    seen = new Set();
  const allowed = new Set(source.map((d) => d.number));
  const cats = { cash_out: "Выдача наличных", change_out: "Сдача", tips_out: "Чаевые", refund_out: "Возврат" };
  for (const l of await tx`select deal_number,method_id,kind,amount,ms_payment_id,idempotency_key,created_at from ledger order by created_at,id`) {
    if (!allowed.has(l.deal_number) || l.kind === "certificate") continue;
    const key = l.ms_payment_id || l.idempotency_key;
    if (seen.has(key)) throw Error("Повтор платежа");
    seen.add(key);
    movements.push({
      day: day(l.created_at),
      account: method(l.method_id),
      amount: l.amount,
      category: cats[l.kind] || (l.amount > 0 ? "Поступление" : "Выплата"),
      sale: salesId.get(l.deal_number),
    });
  }
  for (const e of await tx`select spent_at,account,amount,splits,category from expenses order by spent_at,id`) {
    const parts = e.splits?.length ? e.splits : [{ methodId: e.account, amount: e.amount }];
    if (parts.reduce((s, p) => s + p.amount, 0) !== e.amount) throw Error("Разбивка расхода");
    for (const p of parts)
      movements.push({
        day: day(e.spent_at),
        account: method(p.methodId),
        amount: -p.amount,
        category: EXPENSE_CATEGORIES.includes(e.category) ? e.category : "Расход",
      });
  }
  const balances = (await tx`select account,balance,updated_at from account_balances order by account`).map(
    (r) => ({ account: method(r.account), balance: r.balance, day: day(r.updated_at) }),
  );
  if (new Set(balances.map((b) => b.account)).size !== balances.length) throw Error("Сверьте счета");
  return { subject, data: { version: 1, today: day(now), wh, products, sales, movements, balances, referrals } };
}
try {
  const { subject, data } = await db.begin("isolation level repeatable read read only", build);
  const { payrollReport, lastWeekRange } = await import("./dist/services/payroll.js");
  const { from, to } = lastWeekRange();
  const report = await payrollReport(from, to);
  data.payroll = {
    from,
    to,
    confirmed: report.warnings.length === 0,
    rows: report.rows.map((r) => ({
      base: cents(r.basePay),
      bonus: cents(r.conversionBonus + r.uptBonus),
      penalty: cents(r.conversionPenalty + r.uptPenalty),
      total: cents(r.total),
      days: r.days.map((d) => ({ date: d.date, revenue: cents(d.revenue), amount: cents(d.payout) })),
    })),
  };
  if (!data.products.length || !data.wh.length || !data.sales.length || !data.movements.length)
    throw Error("Срез неполный");
  if (
    data.sales.some(
      (t) =>
        !Number.isSafeInteger(t.amount) ||
        t.items.some((i) => i.product < 0) ||
        t.items.reduce((acc, i) => acc + i.amount, 0) !== t.amount,
    )
  )
    throw Error("Проверьте состав чеков");
  const body = gzipSync(JSON.stringify(data));
  if (process.argv.includes("--publish")) {
    if (!existsSync(access)) writeFileSync(access, JSON.stringify({ subject }), { mode: 0o600, flag: "wx" });
    const temp = dest + "." + process.pid;
    writeFileSync(temp, body, { mode: 0o600, flag: "wx" });
    renameSync(temp, dest);
    console.log({
      bytes: body.length,
      day: data.today,
      sales: data.sales.length,
      products: data.products.length,
      movements: data.movements.length,
    });
  } else process.stdout.write(body);
} finally {
  await db.end();
  const { sql } = await import("./dist/db/index.js");
  await sql.end();
}
