// node --import tsx scripts/check-workspace-preview.mjs /path/to/snapshot.json.gz
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import * as m from "../../web/src/workspace/model.ts";
const fake = randomBytes(40).toString("hex");
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "postgres://localhost:1/none",
  JWT_SECRET: fake,
  AMOCRM_API_BASE: "https://example.invalid",
  MOYSKLAD_API_BASE: "https://example.invalid",
  AMOCRM_LONG_LIVED_TOKEN: fake,
  MOYSKLAD_API_TOKEN: fake,
  AMOCRM_PIPELINE_SALES: "1",
  AMOCRM_PIPELINE_COMPLAINTS: "2",
});
const { workspacePreview } = await import("../src/routes/workspacePreview.ts");
const { default: auth } = await import("../src/plugins/auth.ts");
const dir = mkdtempSync(join(tmpdir(), "panel-access-"));
writeFileSync(join(dir, "workspace-v1.json.gz"), gzipSync('{"version":1}'));
writeFileSync(join(dir, "workspace-access.json"), JSON.stringify({ subject: "allowed" }));
const users = {
  admin: "admin",
  allowed: "logist",
  other: "logist",
  staff: "consultant",
  finance: "finance",
  changed: "admin",
};
const app = Fastify();
await app.register(auth, { accountAllowsSession: async () => true });
workspacePreview(
  app,
  async (id) => (users[id] ? { id, role: users[id], mustChangePassword: id === "changed" } : null),
  dir,
);
app.get("/finance-check", { preHandler: [app.requireFinanceQueues] }, async () => ({ ok: true }));
const path = "/stats/workspace-preview";
for (const id of ["admin", "allowed", "other", "staff", "finance", "changed", "missing", ""]) {
  const headers = id
    ? { authorization: "Bearer " + app.jwt.sign({ sub: id, role: users[id] || "admin" }) }
    : {};
  const response = await app.inject({ url: path, headers });
  const ok = id === "admin" || id === "allowed";
  assert.equal(response.statusCode, ok ? 200 : id ? 403 : 401, id);
  const probe = await app.inject({ method: "HEAD", url: path, headers });
  assert.equal(probe.statusCode, response.statusCode, id);
  assert.equal(probe.body, "");
  if (ok) {
    assert.match(response.headers["cache-control"], /no-store/);
    assert.equal(response.json().version, 1);
    const gz = await app.inject({ url: path, headers: { ...headers, "accept-encoding": "gzip" } });
    assert.equal(gunzipSync(gz.rawPayload).toString(), response.body);
  }
  if (id === "allowed") assert.equal((await app.inject({ url: "/finance-check", headers })).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: path, headers })).statusCode, 404);
}
if (process.argv[2]) {
  const original = readFileSync(process.argv[2]);
  const full = JSON.parse(gunzipSync(original));
  writeFileSync(join(dir, "workspace-v1.json.gz"), original);
  const headers = { authorization: "Bearer " + app.jwt.sign({ sub: "allowed", role: "logist" }) };
  const panel = (await app.inject({ url: path + "?view=panel", headers })).json();
  const catalog = (await app.inject({ url: path + "?view=catalog", headers })).json();
  assert.equal(panel.revision, catalog.revision);
  assert.deepEqual(panel.sales, full.sales);
  assert.deepEqual(panel.movements, full.movements);
  assert.deepEqual(panel.payroll, full.payroll);
  const refs = new Set(panel.sales.flatMap((sale) => sale.items.map((item) => item.product)));
  assert.equal(panel.products.filter(Boolean).length, refs.size);
  assert.equal(catalog.products.length, full.products.length);
  for (const index of refs) assert.deepEqual(catalog.products[index], panel.products[index]);
  assert.equal(m.seed(panel).orders.length, m.seed(full).orders.length);
  const preview = m.seed(panel);
  assert.equal(preview.referrals.length, full.referrals?.length ?? 0);
  for (const r of preview.referrals) {
    assert.match(r.phone, /^\+7 \(000\)/);
    assert.equal(!!r.request, !!m.dueReferral(r) && !r.review && !r.blocked);
    if (r.request) assert.equal(r.request.to, r.phone);
  }
  const pending = preview.referrals.filter((r) => !r.blocked && m.dueReferral(r));
  if (pending.length >= 2) {
    const [first, second] = pending;
    const ids = [first.sale, second.sale];
    const day = m.stamp().slice(0, 10);
    const amount = m.dueReferral(first);
    assert.throws(() => m.forwardReferrals(preview, ids, "Эдвин"));
    for (const r of [first, second]) {
      if (r.review) m.confirmReferral(r, day);
      assert.throws(() => m.confirmReferral(r, day));
      m.verifyReferral(r, "Банк", r.phone);
    }
    assert.throws(() => m.forwardReferrals(preview, [first.sale, first.sale], "Эдвин"));
    m.forwardReferrals(preview, ids, "Эдвин");
    assert.throws(() => m.forwardReferrals(preview, ids, "Эдвин"));
    const receipt = { size: 150 };
    const settle = (id) => m.settleReferral(preview, id, "bank", receipt, "receipt");
    assert.throws(() => m.settleReferral(preview, first.sale, "bank", null, ""));
    settle(first.sale);
    assert.throws(() => settle(first.sale));
    assert.throws(() => settle(second.sale));
    assert.equal(first.receipt.to, first.phone);
    assert.equal(first.receipt.amount, amount);
    assert.equal(m.dueReferral(first), 0);
    assert.equal(m.referralStatus(second), "У Эдвина");
    assert.equal(preview.entries.length, 1);
    assert.equal(preview.entries[0].amount, -amount);
    console.log("OK · сарафанка, проверка, список, отдельные чеки, расход без дублей");
  }
  const variants = await Promise.all(
    ["panel", "catalog"].map((view) =>
      app.inject({ url: path + "?view=" + view, headers: { ...headers, "accept-encoding": "gzip" } }),
    ),
  );
  assert.ok(variants[0].rawPayload.length * 20 < original.length);
  for (const [index, view] of ["panel", "catalog"].entries()) {
    assert.equal(variants[index].statusCode, 200);
    assert.match(variants[index].headers["cache-control"], /private, no-store/);
    assert.equal(
      (
        await app.inject({
          url: path + "?view=" + view,
          headers: {
            authorization: "Bearer " + app.jwt.sign({ sub: "other", role: "logist" }),
          },
        })
      ).statusCode,
      403,
    );
  }
  console.log("OK · срез", original.length, "→", variants[0].rawPayload.length, "байт; каталог по запросу");
}
await app.close();
console.log("OK · доступ, запрет записи, изоляция действующих финансов, сжатие");
if (process.argv[2]) {
  const d = JSON.parse(gunzipSync(readFileSync(process.argv[2])));
  const seed = m.seed(d),
    ids = seed.orders.slice(0, 3).map((o) => o.id);
  assert.equal(new Set(d.sales.map((t) => t.id)).size, d.sales.length);
  for (const t of d.sales)
    assert.equal(
      m.sum(t.items, (l) => l.amount),
      t.amount,
    );
  assert.equal(m.groups(seed, ids).length, 2);
  assert.throws(() => m.groups(seed, [ids[0], ids[0]]));
  assert.throws(() => m.send(structuredClone(seed), ids));
  Object.assign(seed.orgs[1], { source: "Тест", inn: "0000000012", bank: "Банк" });
  seed.orders[0].fee = 1000;
  m.send(seed, ids);
  assert.throws(() => m.send(seed, ids));
  const b = seed.bills.at(-2);
  assert.deepEqual(b.ids, ids.slice(0, 2));
  const amount = b.sum;
  const edit = structuredClone(seed);
  m.revise(edit, ids[0]);
  assert.equal(m.billOf(edit, b.id).voided, true);
  assert.equal(m.orderOf(edit, ids[1]).bill, undefined);
  assert.equal(m.sum(m.billOf(edit, b.id).copies, m.total), amount);
  const pdf = { type: "application/pdf" };
  const today = m.stamp().slice(0, 10);
  m.registerBill(seed, b, "Test", today, pdf);
  assert.throws(() => m.registerBill(seed, seed.bills.at(-1), " Test ", today, pdf));
  assert.throws(() => m.pay(seed, b, 1, "bank", today));
  b.forwarded = today;
  assert.throws(() => m.remind(seed, b, m.shift(today, 4)));
  m.remind(seed, b, m.shift(today, 5));
  assert.throws(() => m.remind(seed, b, m.shift(today, 6)));
  m.pay(seed, b, 10, "bank", today);
  assert.throws(() => m.revise(seed, ids[0]));
  assert.throws(() => m.handover(seed, b, "A", ids[0]));
  assert.throws(() => m.pay(seed, b, amount, "bank", today));
  m.pay(seed, b, amount - 10, "bank", today);
  assert.throws(() => m.handover(seed, b, "A", ids[0]));
  assert.throws(() => m.pay(seed, b, 1, "bank", today));
  b.ready = today;
  m.handover(seed, b, "A", ids[0]);
  assert.throws(() => m.handover(seed, b, "A", ids[0]));
  assert.equal(seed.jobs.filter((j) => j.category === "Ателье").length, 0);
  m.handover(seed, b, "B");
  assert.throws(() => m.handover(seed, b, "B"));
  assert.equal(seed.jobs.filter((j) => j.category === "Ателье").length, 1);
  const o = m.orderOf(seed, ids[1]);
  o.inStore = false;
  assert.throws(() => m.handover(seed, b, "C", o.id));
  o.inStore = true;
  m.handover(seed, b, "C", o.id);
  assert.equal(m.tasks(seed, today).filter((t) => t.bill === b.id && t.done).length, 1);
  assert.equal(
    m.sum(seed.entries, (e) => e.amount),
    amount,
  );
  const part = { account: "cash", amount: 1 };
  assert.throws(() => m.expense(seed, [part, part], "Чаевые", today, ""));
  m.expense(seed, [part, { account: "bank", amount: 999 }], "Ателье", today, "", seed.jobs.at(-1));
  assert.throws(() => m.expense(seed, [part], "Ателье", today, "", seed.jobs.at(-1)));
  assert.equal(
    m.sum(seed.entries, (e) => e.amount),
    amount - 1000,
  );
  const change = seed.jobs.find((j) => j.category === "Сдача");
  assert.equal(m.tasks(seed, today).find((t) => t.job === change.id).status, "Сверить выплату");
  const balance = m.sum(seed.entries, (e) => e.amount);
  m.verifyPayout(seed, change, "Проверка");
  assert.equal(m.tasks(seed, today).find((t) => t.job === change.id).done, true);
  assert.equal(
    m.sum(seed.entries, (e) => e.amount),
    balance,
  );
  assert.throws(() => m.expense(seed, [part], "Сдача", today, "", change));
  assert.throws(() => m.verifyPayout(seed, change, "Проверка"));
  const salary = seed.jobs.find((j) => j.category === "Зарплата");
  salary.payrollChecked = false;
  assert.equal(m.tasks(seed, today).find((t) => t.job === salary.id).status, "Сверить ведомость");
  assert.throws(() => m.expense(seed, [part], "Зарплата", today, "", salary));
  assert.throws(() => m.verifyPayout(seed, salary, "Проверка"));
  salary.payrollChecked = true;
  const salaryTask = () => m.tasks(seed, today).find((t) => t.job === salary.id);
  assert.equal(salaryTask().status, "К выплате");
  m.expense(seed, [part], "Зарплата", today, "", salary);
  assert.equal(salaryTask().status, "Частично выплачено");
  assert.throws(() => m.verifyPayout(seed, salary, "Проверка"));
  m.expense(seed, [{ amount: salary.amount - 1, account: "bank" }], "Зарплата", today, "", salary);
  assert.equal(salaryTask().status, "Сверить выплату");
  const paid = m.payoutMovements(seed, salary);
  paid[0].amount -= 1;
  assert.throws(() => m.verifyPayout(seed, salary, "Проверка"));
  paid[0].amount += 1;
  m.verifyPayout(seed, salary, "Проверка");
  assert.equal(salaryTask().status, "Выплата сверена");

  // Открытые задачи разных видов сортируются по дате следующего действия.
  const timeline = m.seed(d);
  const invoice = timeline.bills.find((bill) => bill.forwarded && !bill.paid);
  const reference = m.shift(invoice.date, 4);
  const future = m.shift(reference, 1);
  const past = m.shift(reference, -1);
  const job = (day, id) => ({ day, category: "Возврат", id, amount: 100, paid: 0, title: "Проверка" });
  timeline.jobs = [
    job(m.shift(reference, 2), 40),
    job(reference, 41),
    job(past, 42),
    { ...job(past, 43), finished: past, paid: 100, verified: { at: past, by: "Проверка" } },
  ];
  const rows = (day) => m.tasks(timeline, day).filter((t) => t.job || t.bill === invoice.id);
  const keys = (day) => rows(day).map((t) => t.job || t.status);
  assert.deepEqual(keys(reference), [42, 41, "Ждёт оплаты", 40, 43]);
  assert.equal(rows(reference)[2].day, future);
  assert.deepEqual(keys(future), [42, 41, "Напомнить об оплате", 40, 43]);
  m.remind(timeline, invoice, future);
  assert.deepEqual(keys(future), [42, 41, 40, "Ждёт оплаты", 43]);
  assert.equal(rows(future)[3].day, "");
  assert.equal(new Set(d.sales.map((t) => t.id)).size, d.sales.length);
  console.log(
    "OK · срок, ожидание, закрытые, группировка, отмена, напоминание, платежи, документы, выдача, ателье, разбивка",
  );
}
