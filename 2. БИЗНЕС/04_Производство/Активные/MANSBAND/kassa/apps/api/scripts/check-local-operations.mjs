import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { moscowTodayYmd } from "@kassa/shared";
if (
  process.env.NODE_ENV !== "test" ||
  process.env.KASSA_MODE !== "local" ||
  !/^\/tmp\/mb-local\.[a-zA-Z0-9]+$/.test(process.env.PGHOST ?? "") ||
  process.env.DATABASE_URL !== "postgres:///postgres"
)
  throw Error("Требуется изолированная тестовая БД");
const importTest = process.argv.includes("--import-only");
if (importTest)
  Object.assign(process.env, {
    MS_IMPORT_ENABLED: "true",
    MOYSKLAD_API_BASE: "https://test.invalid",
    MOYSKLAD_API_TOKEN: "isolated-test-only-no-real-token",
  });
let calls = 0;
globalThis.fetch = async () => {
  calls++;
  throw new Error("Forbidden network");
};
const { sql, atomic } = await import("../dist/db/index.js");
const { closeOperationLocks, withOperationLock } = await import("../dist/lib/idempotency.js");
const { verifyMode, postTransfer, applyMovement } = await import("../dist/services/localOperations.js");
const { acceptReceipt } = await import("../dist/services/localImport.js");
const { localLabel } = await import("../dist/services/localLabel.js");
const { syncStock } = await import("../dist/services/bootstrap.js");
const { getProductStockByWarehouses } = await import("../dist/services/catalog.js");
const { default: auth } = await import("../dist/plugins/auth.js");
const { default: routes } = await import("../dist/routes/deals.routes.js");
const { default: legacySale } = await import("../dist/routes/sale.routes.js");
const app = Fastify();
try {
  await verifyMode();
  const { initializeCertificateRegistry } = await import("../dist/services/certificateRegistry.js");
  await initializeCertificateRegistry();
  if (importTest) {
    const { importCatalog } = await import("../dist/services/localImport.js");
    const ms = await import("../dist/clients/ms.js");
    const id = randomUUID(),
      product = randomUUID(),
      folder = randomUUID(),
      row = randomUUID();
    const [store] = await sql`select ms_id from ms_refs where kind='store' order by ms_id limit 1`;
    const warehouse = store.ms_id;
    const meta = (type, id) => ({ meta: { type, href: "https://test.invalid/entity/" + type + "/" + id } });
    let price = 12000,
      short = false,
      version = "01",
      qty = 2;
    const old =
      await sql`select document,version from local_receipts where not historical and jsonb_array_length(lines)>0`;
    globalThis.fetch = async (url, opts) => {
      calls++;
      assert.equal(opts.method, "GET");
      const u = new URL(url);
      assert.equal(u.hostname, "test.invalid");
      const rows = {
        "/entity/productfolder": [{ id: folder, name: "QA" }],
        "/entity/assortment": [
          { ...meta("variant", product), id: product, name: "QA", salePrices: [{ value: price }] },
        ],
        "/entity/enter": [
          ...old.map((d) => ({ id: d.document, updated: d.version, applicable: true })),
          {
            id,
            updated: "2026-12-24 " + version + ":00:00",
            moment: "2026-12-24 01:00:00",
            applicable: true,
            store: meta("store", warehouse),
            positions: { meta: { size: 1 } },
          },
        ],
        ["/entity/enter/" + id + "/positions"]: [
          { id: row, quantity: qty, assortment: meta("variant", product) },
        ],
      }[u.pathname];
      assert.ok(rows);
      return Response.json({
        rows,
        meta: { size: rows.length + Number(short && u.pathname === "/entity/assortment") },
      });
    };
    await assert.rejects(ms.createCounterparty("test"), /запрещён/);
    await assert.rejects(ms.getStockForProduct(product, "variant"), /запрещён/);
    assert.equal(calls, 0);
    assert.equal((await importCatalog()).stock, 1);
    assert.equal((await importCatalog()).stock, 0);
    const current = async () =>
      (
        await sql`select p.price,s.quantity::int qty from products p join stock s on p.ms_id=s.product_ms_id where p.ms_id=${product}`
      )[0];
    assert.deepEqual({ ...(await current()) }, { price, qty });
    price = 15000;
    short = true;
    await assert.rejects(importCatalog(), /полностью/);
    assert.equal((await current()).price, 12000);
    short = false;
    qty = 4;
    version = "02";
    assert.equal((await importCatalog()).stock, 1);
    assert.deepEqual({ ...(await current()) }, { price, qty });
    console.log("Read-only import, new SKU, price, receipt, duplicate, partial page and recovery OK");
  } else {
    const lockKey = randomUUID();
    for (const delay of [0, 999, 1000, 1001]) {
      await new Promise(resolve => setTimeout(resolve, delay));
      assert.equal(await withOperationLock(lockKey, async () => "ready"), "ready");
    }
    const concurrent = await Promise.allSettled(Array.from({ length: 10 }, () =>
      withOperationLock(lockKey, () => new Promise(resolve => setTimeout(resolve, 200)))));
    assert.equal(concurrent.filter(x => x.status === "fulfilled").length, 1);
    assert.ok(concurrent.every(x => x.status === "fulfilled" || x.reason.statusCode === 409));
    assert.equal(await withOperationLock(lockKey, () => withOperationLock(lockKey + ":inner", async () => 1)), 1);
    console.log("Session reuse, conflicting requests and nested locks OK");
    const user = randomUUID(),
      store = "На Бауманской";
    await sql`insert into users(id,name,login,password_hash,role) values(${user},'QA',${user},'none','consultant')`;
    await sql`insert into app_settings(key,value,updated_by) values(${"day_store:" + user},${JSON.stringify({ day: moscowTodayYmd(), store })},'QA')`;
    await app.register(auth, { accountAllowsSession: async () => true });
    await app.register(routes, { prefix: "/api" });
    await app.register((await import("../dist/routes/admin.routes.js")).default, { prefix: "/api" });
    await app.register((await import("../dist/routes/stats.routes.js")).default, { prefix: "/api" });
    await app.register(legacySale, { prefix: "/api" });
    await app.ready();
    const headers = { authorization: "Bearer " + app.jwt.sign({ sub: user, role: "consultant", name: "QA" }) };
    const shift = (shop) => app.inject({ url: "/api/shifts/current?store=" + encodeURIComponent(shop), headers });
    assert.equal((await shift(store)).statusCode, 200);
    const otherShop = "На Пятницкой";
    assert.equal((await shift(otherShop)).statusCode, 403);
    const wrongClose = await app.inject({ method: "POST", url: "/api/shifts/close", headers,
      payload: {store:otherShop, cutoff:new Date().toISOString(), previousId:null,
        openingCash:0, countedCash:0, adjustment:0, reason:"QA"} });
    assert.equal(wrongClose.statusCode, 403);
    assert.match(wrongClose.json().message, /магазин/);
    const setDay = (day) => sql`update app_settings set value=${JSON.stringify({ day, store })} where key=${"day_store:" + user}`;
    await setDay("2000-01-01");
    assert.equal((await shift(store)).statusCode, 403);
    await setDay(moscowTodayYmd());
    const [p] =
      await sql`select * from products where barcode in (select barcode from products group by barcode having count(*)=1) and barcode ~ '^[0-9]{13}$' and price>0 and ms_type='variant' and not exists(select 1 from local_movements where product_id=products.ms_id) order by random() limit 1`;
    const [s] = await sql`select * from ms_refs where kind='store' and name=${store}`;
    const [t] = await sql`select * from ms_refs where kind='store' and name like 'Центральн%'`;
    const product = p.ms_id,
      warehouse = s.ms_id;
    const payload = {
      idempotencyKey: randomUUID(),
      funnel: "offline",
      kind: "sale",
      store,
      consultant: "QA",
      contactDeclined: true,
      channel: "Другое",
      purpose: "Для себя",
      clientName: "",
      clientPhone: "",
      stage: "Успех",
      total: 9000,
      paid: 9000,
      payments: [{ id: randomUUID(), methodId: "cash", amount: 9000 }],
      items: [{ productId: product, barcode: p.barcode, qty: 1, name: p.name, price: 9000 }],
    };
    const send = async (body, url = "/api/deals?background=1", method = "POST") => {
      const response = await app.inject({ method, url, headers, payload: body });
      if (response.statusCode >= 400) throw Error(response.statusCode + " " + response.body.slice(0, 340));
      return response.json();
    };
    const d = await send(payload);
    assert.ok(d.localPostedAt && d.crmState === "pending" && d.syncStatus === "synced");
    assert.equal((await send(payload)).number, d.number);
    await assert.rejects(
      send({ ...payload, items: [{ ...payload.items[0], productId: randomUUID() }] }),
      /409/,
    );
    const [money] =
      await sql`select sum(amount)::int cents,count(*)::int n from ledger where deal_number=${d.number}`;
    assert.equal(money.n, 1);
    assert.equal(money.cents, 900000);
    const [line] = await sql`select * from local_movements where deal_number=${d.number}`;
    assert.equal(Number(line.delta), -1);
    assert.equal(line.discrepancy, true);
    console.log("Sale, duplicate and zero stock OK");
    const other = await send({ ...payload, idempotencyKey: randomUUID(), fulfill: true }, "/api/sale");
    assert.ok(other.localPostedAt);
    const defective = await send({
      ...payload,
      idempotencyKey: randomUUID(),
      kind: "defect",
      funnel: "defects",
      stage: "Новая заявка",
      total: 0,
      paid: 0,
      payments: [],
      comment: "Брак",
      photos: [{ filename: "proof.jpg", contentBase64: "YQ==".repeat(70) }],
    });
    assert.ok(defective.photoAttached);
    assert.equal((await sql`select 1 from local_photos where deal_number=${defective.number}`).length, 1);
    assert.equal(
      (await sql`select 1 from tasks where deal_number=${defective.number} and kind='defect_sticker'`).length,
      1,
    );
    const hold = await send({
      ...payload,
      idempotencyKey: randomUUID(),
      stage: "Товар в магазине",
      paid: 3000,
      payments: [{ id: "deposit", methodId: "cash", amount: 3000 }],
    });
    assert.ok(!hold.localPostedAt);
    assert.equal(
      (await sql`select 1 from tasks where deal_number=${hold.number} and kind='reserve'`).length,
      1,
    );
    console.log("Compatibility endpoint, photos, defect task, paid hold OK");
    const doc = {
      id: randomUUID(),
      updated: "2026-12-24 01:00:00",
      applicable: true,
      positions: { meta: { size: 1 } },
      moment: "2026-12-24 01:00:00",
    };
    const receipt = (n) => [{ product, warehouse, quantity: n }];
    assert.equal(await acceptReceipt(doc, receipt(4)), true);
    assert.equal(await acceptReceipt(doc, receipt(4)), false);
    await acceptReceipt({ ...doc, updated: "2026-12-24 02:00:00" }, receipt(2));
    await acceptReceipt({ ...doc, updated: "2026-12-24 03:00:00", applicable: false }, []);
    const key = randomUUID();
    await Promise.all([1, 2].map(() => postTransfer(key, warehouse, t.ms_id, { [product]: 1 }, "QA")));
    assert.equal((await sql`select 1 from local_movements where operation like ${key + ":%"}`).length, 2);
    await assert.rejects(
      atomic(async () => {
        await applyMovement(key, receipt(8)[0], "QA");
        throw Error("rollback");
      }),
    );
    assert.equal((await sql`select 1 from local_movements where operation=${key}`).length, 0);
    await syncStock();
    const report = await getProductStockByWarehouses(product);
    assert.ok(report.preliminary);
    assert.equal(report.warehouses.find((w) => w.warehouseMsId === warehouse).stock, -3);
    const refund = {
      ...payload,
      idempotencyKey: randomUUID(),
      kind: "refund",
      linkedDealNumber: d.number,
      total: -9000,
      paid: 0,
      payments: [],
      returnStatus: "issued",
      returnPayouts: [{ methodId: "cash", amount: 9000 }],
    };
    const refunded = await send(refund);
    assert.ok(refunded.localPostedAt);
    assert.equal(
      (await sql`select amount from ledger where deal_number=${refunded.number}`)[0].amount,
      -900000,
    );
    await assert.rejects(send({ ...refund, idempotencyKey: randomUUID() }), /400/);
    const replacement = await send({
      ...refund,
      idempotencyKey: randomUUID(),
      kind: "exchange",
      linkedDealNumber: other.number,
      items: [
        { ...payload.items[0], isReturn: true },
        { ...payload.items[0], price: 9500 },
      ],
      returnStatus: undefined,
      returnPayouts: [],
      total: 500,
      paid: 500,
      payments: [{ id: "more", methodId: "cash", amount: 500 }],
    });
    assert.ok(replacement.localPostedAt);
    assert.equal(
      (await sql`select sum(delta)::int n from local_movements where deal_number=${replacement.number}`)[0].n,
      0,
    );
    const invalid = {
      ...payload,
      idempotencyKey: randomUUID(),
      payments: [{ id: "none", methodId: "cert", certificateNumber: "QA-unknown", amount: 9000 }],
    };
    await assert.rejects(send(invalid), /409/);
    assert.equal((await sql`select 1 from deals where idempotency_key=${invalid.idempotencyKey}`).length, 0);
    console.log("Refund, over-return rejection, exchange, invalid certificate rollback OK");
    const certificate = {
      ...payload,
      idempotencyKey: randomUUID(),
      kind: "cert_digital",
      stage: "Сертификат оплачен",
      email: "qa@test.invalid",
      items: [{ productId: "cert", name: "Сертификат", qty: 1, price: 9000 }],
    };
    const gift = await send(certificate);
    assert.ok(gift.certificateNumber);
    assert.equal((await send(certificate)).certificateNumber, gift.certificateNumber);
    const spend = {
      ...payload,
      idempotencyKey: randomUUID(),
      payments: [{ id: "gift", methodId: "cert", certificateNumber: gift.certificateNumber, amount: 9000 }],
    };
    const spent = await send(spend);
    assert.equal((await send(spend)).number, spent.number);
    assert.equal(
      (await sql`select balance from certificates where number=${gift.certificateNumber}`)[0].balance,
      0,
    );
    assert.equal((await sql`select stage from deals where number=${gift.number}`)[0].stage, "Успех");
    await assert.rejects(send({ ...spend, idempotencyKey: randomUUID() }), /409/);
    console.log("Local issue, spend, duplicate and double-spend rejection OK");
    const [reserve] = await sql`select id from tasks where deal_number=${hold.number} and kind='reserve'`;
    const tasksApi = await import("../dist/services/tasks.js");
    await tasksApi.completeTask(reserve.id, "QA");
    assert.equal((await sql`select stage from deals where number=${hold.number}`)[0].stage, "Товар отложен");
    assert.equal((await sql`select 1 from local_movements where deal_number=${hold.number}`).length, 0);
    const completed = await send(
      { stage: "Успех", payments: [...hold.payments, { id: "balance", methodId: "cash", amount: 6000 }] },
      "/api/deals/" + hold.number,
      "PATCH",
    );
    assert.ok(completed.localPostedAt);
    assert.equal(
      (await sql`select sum(amount)::int n from ledger where deal_number=${hold.number}`)[0].n,
      900000,
    );
    console.log("Hold to paid sale OK");
    const { createMovement, scanMovement, completeTask, closeMovementLoss } = await import(
      "../dist/services/tasks.js"
    );
    const task = await createMovement(
      {
        idempotencyKey: randomUUID(),
        fromStoreMsId: warehouse,
        toStoreMsId: t.ms_id,
        positions: [{ productId: product, quantity: 2 }],
        assigneeRole: "consultant",
        title: "QA",
      },
      "QA",
    );
    for (let i = 0; i < 2; i++) await scanMovement(task.id, p.barcode, randomUUID());
    await completeTask(task.id, "QA");
    const [accept] = await sql`select id from tasks where idempotency_key=${task.id + ":accept"}`;
    const batch = { operationId: randomUUID(), version: 0, quantities: { [product]: 1 } };
    await scanMovement(accept.id, p.barcode, randomUUID());
    await completeTask(accept.id, "QA", batch);
    await completeTask(accept.id, "QA", batch);
    assert.equal(
      (await sql`select 1 from local_movements where operation like ${"kassa-move-" + accept.id + "-%"}`)
        .length,
      2,
    );
    await closeMovementLoss(accept.id, accept.id, "QA");
    assert.equal(
      (await sql`select 1 from local_movements where operation like ${"loss:" + accept.id + "%"}`).length,
      1,
    );
    console.log("Scanned movement, partial receipt, replay and shortage OK");
    const company = {
      ...payload,
      idempotencyKey: randomUUID(),
      kind: "company",
      stage: "Счет запрошен",
      companyName: "QA",
      managerName: "QA",
      managerPhone: "79990000001",
      payments: [{ id: "wire", amount: 9000, methodId: "rs_baumanskaya" }],
      invoiceStatus: "draft",
    };
    const c = await send(company);
    assert.equal(c.paymentStatus, "Не оплачено");
    const balance = async () =>
      (await sql`select coalesce(sum(amount),0)::int total from ledger where deal_number=${c.number}`)[0].total;
    assert.equal(await balance(), 0);
    await assert.rejects(send({ ...company, idempotencyKey: randomUUID(), invoiceStatus: "paid" }), /409/);
    const { updateCompanyStatus } = await import("../dist/services/deals.js");
    const invoice = { invoiceNo: "QA", invoiceDate: moscowTodayYmd() };
    await updateCompanyStatus(String(c.number), { ...invoice, invoiceStatus: "awaiting_payment" }, "QA");
    assert.equal(await balance(), 0);
    await updateCompanyStatus(String(c.number), { ...invoice, invoiceStatus: "paid" }, "QA");
    await updateCompanyStatus(String(c.number), { ...invoice, invoiceStatus: "paid" }, "QA");
    assert.equal(await balance(), 900000);
    assert.equal((await sql`select 1 from local_movements where deal_number=${c.number}`).length, 0);
    const { handoverCompany } = await import("../dist/services/deals.js");
    await handoverCompany(String(c.number), { issued: true }, "QA");
    await handoverCompany(String(c.number), { issued: true }, "QA");
    assert.equal((await sql`select 1 from local_movements where deal_number=${c.number}`).length, 1);
    console.log("Company wire confirmation, handover and duplicate confirmation OK");
    const pdf = await localLabel(product, 1);
    assert.equal(pdf.subarray(0, 4).toString(), "%PDF");
    const monitor = "/api/admin/operations";
    assert.equal((await app.inject({ url: monitor, headers })).statusCode, 403);
    const state = await app.inject({
      url: monitor,
      headers: { authorization: "Bearer " + app.jwt.sign({ sub: user, role: "admin", name: "QA" }) },
    });
    assert.equal(state.statusCode, 200);
    assert.ok(state.json().local && state.json().status.discrepancies > 0 && state.json().status.pending > 0);
    const ms = await import("../dist/clients/ms.js");
    await assert.rejects(ms.createCounterparty("QA"), /запрещён/);
    await assert.rejects(ms.getStockForProduct(product, "variant"), /запрещён/);
    assert.equal(calls, 0);
    console.log("Receipt, reversal, concurrent transfer, rollback, label, zero network calls OK");
    // Worker tests only use the above synthetic sale. Defer any other queue entries in this isolated cluster.
    const { flushLocalCrm } = await import("../dist/services/localCrm.js");
    const lead = 1000000000 + d.number;
    await sql`update local_crm_queue set due=now()+interval '1 day' where deal_number<>${d.number}`;
    await sql`insert into amo_meta(kind,amo_id,name,payload) values('field',9876543,'Ссылка на кассу','{"type":"text"}') on conflict do nothing`;
    await sql`update deals set amo_lead_id=${lead},data=jsonb_set(data,'{amoLeadId}',to_jsonb(${lead}::bigint)) where number=${d.number}`;
    let status = 143,
      writes = 0;
    const patches = [];
    globalThis.fetch = async (url, opts) => {
      assert.equal(new URL(url).pathname, "/leads/" + lead);
      if (opts.method === "PATCH") {
        writes++;
        patches.push(JSON.parse(opts.body));
        return Response.json({ id: lead });
      }
      assert.equal(opts.method, "GET");
      return Response.json({ id: lead, status_id: status, pipeline_id: 9601214 });
    };
    const phase = async () =>
      (await sql`select state,reason from local_crm_queue where deal_number=${d.number}`)[0];
    await flushLocalCrm();
    assert.equal((await phase()).state, "review");
    assert.equal(writes, 0);
    status = 142;
    await sql`update local_crm_queue set state='pending',due=now() where deal_number=${d.number}`;
    await flushLocalCrm();
    assert.equal((await phase()).state, "synced");
    assert.ok(patches.some((p) => p.price === 9000));
    const count = writes;
    await flushLocalCrm();
    assert.equal(writes, count);
    assert.equal((await sql`select count(*)::int n from ledger where deal_number=${d.number}`)[0].n, 1);
    console.log("Closed CRM lead preserved, verified sync and no repeated payment OK");
  }
} finally {
  await app.close();
  await sql.end();
  await closeOperationLocks();
}
