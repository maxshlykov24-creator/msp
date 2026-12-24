import { localMode } from "../env.js";
import { broadcast } from "../ws/hub.js";
import { atomic, sql as localSql } from "../db/index.js";
import { checkedSurchargeItems } from "../services/suitPricing.js";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { withOperationLock } from "../lib/idempotency.js";
import { completedDealEditError } from "../plugins/auth.js";
import type { FastifyInstance } from "fastify";
import {
  financialDealError,
  canonicalCertificateNumber,
  cartLineTotal,
  addCommentSchema,
  recalculateDealTotals,
  isReturnSource,
  returnableItems,
  holdStageError,
  newAgreementError,
  isPartialPayment,
  isPaidHold,
  stageDateError,
  visibleLocalDeals,
  isTestDeal,
  HOLD_DEAL_KINDS,
  AUTOMATIC_HOLD_STAGES,
  RESERVE_UNTIL_KINDS,
  reserveUntilForSave,
  companyHandoverSchema,
  companyStatusSchema,
  convertKindSchema,
  createDealSchema,
  dealsSearchSchema,
  updateDealSchema,
  updateStageSchema,
} from "@kassa/shared";
import { getUserById } from "../services/auth.js";
import { canAccessTask } from "./tasks.routes.js";
import { filterBoard, isDealOverdue, isDealRelevantToUser, moscowTodayYmd, taskTitle } from "@kassa/shared";
import type { Deal } from "@kassa/shared";
import { jobState, savedByKey, retrySave, checkoutSignature, markLocalSaved } from "../services/dealSaveJobs.js";
import * as deals from "../services/deals.js";
import * as sale from "../services/sale.js";
import type { PhotoInput } from "../services/sale.js";
import { notifyDeal } from "../services/notify.js";
import { appendAudit } from "../services/audit.js";
import * as taskService from "../services/tasks.js";
import * as taskFlow from "../services/taskFlow.js";
import * as queueService from "../services/queue.js";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { checkAccessoryPrices } from "../services/catalog.js";
import { dealItemState } from "../db/schema.js";
import { ensureKassaLink } from "../services/amoMapping.js";

// Виды заявок, по которым касса проводит складскую отгрузку/возврат при Успехе.
const FULFILLABLE = new Set(["sale", "company", "deferred", "delivery", "exchange", "refund"]);


export async function validateReturnItems(deal: Deal): Promise<string | null> {
  if (deal.kind !== "refund" && deal.kind !== "exchange") return null;
  const selected = deal.kind === "refund" ? deal.items : deal.items.filter((item) => item.isReturn);
  if (!selected.length) return "Не выбраны позиции возврата";
  if (!deal.linkedDealNumber) return null; // Ручной возврат без найденной продажи проходит отдельную проверку товаров.
  const source =
    (await deals.getByNumber(deal.linkedDealNumber)) ??
    (await deals.getByAmoLeadId(deal.linkedDealNumber));
  if (!source) return "Исходная заявка не найдена";
  if (!isReturnSource(source)) return "Возврат возможен только по успешной выдаче товара";
  const available = new Map<string, number>();
  const sourceRows = new Map<string, { priceKey: string; qty: number }>();
  const priceKey = (item: Deal["items"][number]) => `${item.productId}:${Math.round(cartLineTotal(item) * 100 / item.qty)}`;
  for (const item of returnableItems(source, (await deals.linkedReturns(source)).filter(row => row.id !== deal.id))) {
    const key = priceKey(item);
    available.set(key, (available.get(key) ?? 0) + item.qty);
    if (item.lineId) sourceRows.set(item.lineId, {priceKey:key, qty:item.qty});
  }
  for (const item of selected) {
    const key = priceKey(item);
    if (item.lineId) {
      const row = sourceRows.get(item.lineId);
      if (!row || row.priceKey !== key || row.qty < item.qty) return "Позиция возврата изменилась. Обновите исходную продажу.";
      row.qty -= item.qty;
    }
    const left = available.get(key) ?? 0;
    if (item.qty > left) return `Количество или цена «${item.name}» не совпадают с остатком исходной продажи после скидок. Обновите товары возврата.`;
    available.set(key, left - item.qty);
  }
  return null;
}

async function withReturnLock<T>(deal: Deal, fn: () => Promise<T>): Promise<T> {
  if (!deal.linkedDealNumber || !["exchange","refund"].includes(deal.kind)) return fn();
  const source = await deals.getByNumber(deal.linkedDealNumber) ?? await deals.getByAmoLeadId(deal.linkedDealNumber);
  return source ? withOperationLock("return-source:" + source.id, fn) : fn();
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then((v) => {
      clearTimeout(t);
      resolve(v);
    }).catch(() => {
      clearTimeout(t);
      resolve(fallback);
    });
  });
}

export default async function dealsRoutes(app: FastifyInstance, dependencies: {
  resolveDeal?: typeof deals.resolve;
} = {}) {
  const resolveDeal = dependencies.resolveDeal ?? deals.resolve;
  async function openDeal(ref: string, role: string) {
    const deal = await resolveDeal(ref);
    if (!deal || (role !== "admin" && isTestDeal(deal))) return null;
    return deal;
  }
  app.get("/deals/saved/:key",{preHandler:[app.authenticate]},async(req,reply)=>{
    const saved = await savedByKey((req.params as {key:string}).key,req.user.sub);
    return saved ?? reply.code(404).send({message:"Сохранение не найдено"});
  });
  app.addHook("preHandler", async (req,reply) => {
    if (req.method === "GET" || !req.url.startsWith("/api/deals/") || req.url.endsWith("/sync")) return;
    const ref = (req.params as {ref?:string}).ref;
    if (!ref) return;
    const number = /^\d+$/.test(ref) ? Number(ref) : (await resolveDeal(ref))?.number;
    if (number && await jobState(number) === "pending") return reply.code(409).send({message:"Заявка сохранена. Дождитесь окончания проведения перед изменением."});
  });
  app.get("/deals/:ref/money-cancellation", {preHandler:[app.requireRoles(["admin","rop"])]}, async(req,reply)=>{
    const deal=await openDeal((req.params as {ref:string}).ref,req.user.role);
    return deal ? queueService.cancellationQuote(deal) : reply.code(404).send({message:"Заявка не найдена"});
  });
  app.post("/deals/:ref/money-cancellation",{preHandler:[app.requireRoles(["admin","rop"])]},async(req,reply)=>{
    const parsed=z.object({amount:z.number().positive().finite(),reason:z.string().trim().min(3).max(500),destination:z.string().trim().min(2).max(300)}).strict().safeParse(req.body);
    if(!parsed.success)return reply.code(400).send({message:"Укажите сумму, причину отмены и получателя возврата"});
    const deal=await openDeal((req.params as {ref:string}).ref, req.user.role);
    if(!deal)return reply.code(404).send({message:"Заявка не найдена"});
    return queueService.approveMoneyCancellation(deal.number,parsed.data,{id:req.user.sub,name:req.user.name,role:req.user.role});
  });
  app.post("/deals/:ref/cancelled-rental-received",{preHandler:[app.authenticate]},async(req,reply)=>{
    const deal=await openDeal((req.params as {ref:string}).ref, req.user.role);
    if(!deal)return reply.code(404).send({message:"Заявка не найдена"});
    return queueService.receiveCancelledRental(deal.number,req.user.name);
  });
  // Список заявок: локальное зеркало + amo (короткий потолок — иначе мобильный логин/первый экран стопорятся).
  app.get("/deals/board", { preHandler: [app.authenticate] }, async (req) => {
    const q = req.query as Record<string, string>;
    const [rows, tasks, user] = await Promise.all([deals.compactBoard(req.user.role === "admin"), taskService.boardTasks(), getUserById(req.user.sub)]);
    const byDeal = new Map<number, typeof tasks>();
    for (const task of tasks) {
      if (!task.dealNumber || !canAccessTask(task, req.user)) continue;
      const group = byDeal.get(task.dealNumber) ?? [];
      group.push(task);
      byDeal.set(task.dealNumber, group);
    }
    const overdue = new Set<number>();
    const today = moscowTodayYmd();
    for (const d of rows) {
      const tasks = byDeal.get(d.number) ?? [];
      if (isDealOverdue(d, today, tasks) && (req.user.role === "logist" || isDealRelevantToUser(d, user, tasks))) overdue.add(d.number);
    }
    const filtered = filterBoard(rows, q, overdue);
    const next = q.before ? filtered.filter(d => d.createdAt.localeCompare(q.before!) < 0 || (d.createdAt === q.before && d.number < Number(q.number))) : filtered;
    const page = next.slice(0,60).map(d => {
      const { moneyCancellation, ...row } = d;
      return moneyCancellation ? { ...row, moneyCancellation: true } : row;
    });
    return { rows: page, matched: filtered.length, total: rows.length, overdue: overdue.size, more: next.length > page.length,
      stages: [...new Set(rows.map(d => d.stage))] };
  });

  app.get("/deals", { preHandler: [app.authenticate] }, async (req) => {
    const local = visibleLocalDeals(await deals.listLocal());
    // Открытые: тёплый кэш сразу, холодный старт до 40с. Закрытые с июня
    // подмешиваются из отдельного снимка и этот запрос не ждут.
    const amoDeals = await withTimeout(deals.listAmoBoardDeals().catch(() => [] as Deal[]), 40_000, []);
    const localAmoIds = new Set(local.map((d) => d.amoLeadId).filter(Boolean));
    const merged = [...local, ...amoDeals.filter((d) => !localAmoIds.has(d.amoLeadId))];
    const visible = req.user.role === "admin" ? merged : merged.filter((deal) => !isTestDeal(deal));
    visible.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    return visible;
  });

  // Реальные открытые заявки из amoCRM (экран «Заявки»).
  app.get("/deals/amo", { preHandler: [app.authenticate] }, async (req) => {
    const list = await deals.listAmoOpen();
    const visible = req.user.role === "admin" ? list : list.filter((deal) => !isTestDeal(deal));
    visible.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    return visible;
  });

  app.get("/deals/search", { preHandler: [app.authenticate] }, async (req, reply) => {
    const parsed = dealsSearchSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message });
    const tail = parsed.data.phone?.replace(/\D/g, "").slice(-10);
    const localOnly = (req.query as { local?: string }).local === "1";
    const found = localOnly && tail?.length === 10
      ? await deals.searchLocalSuccessByPhone(tail)
      : await deals.searchAmo(parsed.data);
    if (req.user.role === "admin") return found;
    const hidden = await deals.testDealKeys();
    return found.filter(
      (deal) =>
        !isTestDeal(deal) &&
        !hidden.numbers.has(deal.number) &&
        !(deal.amoLeadId && hidden.amoIds.has(deal.amoLeadId)) &&
        !hidden.amoIds.has(deal.number)
    );
  });

  app.post("/deals/kassa-link", { preHandler: [app.authenticate] }, async (req, reply) => {
    const amoLeadId = Number((req.body as { amoLeadId?: unknown } | null)?.amoLeadId);
    if (!Number.isInteger(amoLeadId) || amoLeadId <= 0) {
      return reply.code(400).send({ message: "Нужен номер сделки amo" });
    }
    try {
      await ensureKassaLink(amoLeadId);
    } catch (err) {
      return reply.code(502).send({ message: (err as Error).message });
    }
    return { ok: true };
  });

  app.get("/deals/:ref", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    let deal = await openDeal(ref, req.user.role);
    if (!deal && /^\d+$/.test(ref)) {
      const number = Number(ref);
      const local = await deals.getByAmoLeadId(number);
      const candidate = local ?? deals.boardSnapshotDetail(number);
      if (candidate && !(await deals.removedAmoIds()).has(number)) {
        const hidden = req.user.role === "admin" ? null : await deals.testDealKeys();
        if (!hidden || (!isTestDeal(candidate) && !hidden.amoIds.has(number) && !hidden.numbers.has(candidate.number) && !hidden.numbers.has(number))) deal = candidate;
      }
    }
    if (!deal) return reply.code(404).send({ message: "Заявка не найдена" });
    return deal;
  });

  // Расположение позиций заявки (П3, созвон 20.08): состояние deal_item_state
  // для карточки — где физически лежит каждая позиция.
  app.get("/deals/:ref/linked-returns", { preHandler: [app.authenticate] }, async (req, reply) => {
    const source = await openDeal((req.params as {ref:string}).ref, req.user.role);
    if (!source) return reply.code(404).send({message:"Заявка не найдена"});
    return (await deals.linkedReturns(source)).filter(d => req.user.role === "admin" || !isTestDeal(d));
  });

  app.get("/deals/:ref/item-state", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const deal = await openDeal(ref, req.user.role);
    if (!deal) return reply.code(404).send({ message: "Заявка не найдена" });
    const rows = await db
      .select()
      .from(dealItemState)
      .where(eq(dealItemState.dealNumber, deal.number));
    return rows.map((r) => ({
      itemId: r.itemId,
      state: r.state,
      location: r.location ?? null,
      updatedAt: r.updatedAt.toISOString(),
    }));
  });

  app.get("/deals/:ref/return-items", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const source = await openDeal(ref, req.user.role);
    if (!source) return reply.code(404).send({ message: "Исходная заявка не найдена" });
    if (!isReturnSource(source)) return reply.code(400).send({ message: "Возврат возможен только по успешной выдаче товара" });
    return { ...source, items: returnableItems(source, await deals.linkedReturns(source)) };
  });

  // Создание/проведение заявки (фронт отправляет полный Deal + опционально photos).
  app.post("/deals", { preHandler: [app.authenticate] }, async (req, reply) => {
    const parsed = createDealSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        message: parsed.error.issues[0]?.message ?? "Некорректная заявка",
        issues: parsed.error.issues,
      });
    }
    const sourceNumber = typeof parsed.data.linkedDealNumber === "number" ? parsed.data.linkedDealNumber : undefined;
    const source = sourceNumber ? (await deals.getByNumber(sourceNumber)) ?? (await deals.getByAmoLeadId(sourceNumber)) : null;
    const operationKey = ["refund", "exchange"].includes(parsed.data.kind) && source
      ? `return-source:${source.id}` : `create:${parsed.data.idempotencyKey ?? parsed.data.id}`;
    return withOperationLock(operationKey, async () => {
    const { photos, number: _ignoredNumber, createdAt, checkoutDay, ...raw } = parsed.data;
    const idempotencyKey = raw.idempotencyKey ?? raw.id!;
    const requested = raw as unknown as Omit<Deal, "number" | "createdAt">;
    requested.id = raw.id ?? idempotencyKey;
    for (const field of ["amoLeadId", "localPostedAt", "crmState", "msOrderId", "msDemandId", "paymentStatus", "syncStatus", "syncError", "amoEditOutbox", "history", "completedAt", "financialSyncRequired", "photoAttached"] as const) delete requested[field];
    if (req.user.role !== "admin") delete requested.isTest;
    requested.subtotal = requested.items.reduce((sum, i) => sum + i.price * i.qty, 0);
    const extras = requested.suitSurcharge == null || requested.kind === "exchange" ? 0
      : requested.suitSurcharge + (requested.deliveryAmount ?? 0) + (requested.atelierAmount ?? 0);
    requested.discountTotal = Math.max(0, requested.subtotal + extras - requested.total);
    if (RESERVE_UNTIL_KINDS.includes(requested.kind)) {
      const until = reserveUntilForSave({
        paid: requested.paid,
        total: requested.total,
        stage: requested.stage,
        chosen: requested.reservedUntil,
      });
      if (until) requested.reservedUntil = until;
    }
    const background = (req.query as {background?:string}).background === "1";
    const signature=localMode()?checkoutSignature(requested):undefined;
    if (background || localMode()) {
      const prior = await savedByKey(idempotencyKey,req.user.sub,signature);
      if (prior) return prior;
      const invalid = financialDealError(requested as Deal, photos?.length ?? 0);
      if (invalid) return reply.code(400).send({message:invalid});
    }
    await checkAccessoryPrices(requested);
    const agreementError = newAgreementError(requested as Deal);
    if (agreementError) return reply.code(400).send({ message: agreementError });
    const returnError = await validateReturnItems(requested as Deal);
    if (returnError) return reply.code(400).send({ message: returnError });

    const fulfillNow = (requested.stage === "Успех" || (requested.kind === "company" && requested.stage === "Товар выдан" && requested.issued === true))
      && (requested.total <= 0 || requested.paid >= requested.total) && FULFILLABLE.has(requested.kind)
      && (requested.kind !== "company" || requested.issued === true);
    if(localMode()) {
      const result=await atomic(async()=>{
        const {deal,duplicate}=await deals.reserveServerDeal({...requested,createdAt},idempotencyKey,{
          checkoutUserId:req.user.sub,checkoutDay,
          saveJob:{actorId:req.user.sub,who:req.user.name,role:req.user.role,photos:[],fulfill:fulfillNow}
        });
        if(duplicate){
          const owned=await savedByKey(idempotencyKey,req.user.sub,signature);
          if(!owned) throw Object.assign(new Error("Ключ сохранения уже занят"),{statusCode:409});
          return {saved:owned,duplicate};
        }
        const saved=await sale.postLocal(deal,req.user.name,photos??[]);
        await markLocalSaved(deal.number,signature!);
        await appendAudit({actor:{id:req.user.sub,name:req.user.name,role:req.user.role},
          action:"deal.created",entityType:"deal",entityId:String(deal.number),after:saved});
        return {saved,duplicate};
      });
      if(!result.duplicate && !result.saved.isTest){
        broadcast("deal.created",{number:result.saved.number});
        void notifyDeal(result.saved,result.saved.stage==="Успех"?"success":"created").catch(()=>{});
      }
      return result.saved;
    }
    const reserved = await deals.reserveServerDeal({ ...requested, createdAt }, idempotencyKey, {
      checkoutUserId: req.user.sub, checkoutDay,
      saveJob: background ? {actorId:req.user.sub, who:req.user.name, role:req.user.role, photos:photos ?? [], fulfill:fulfillNow} : undefined
    });
    if (background && reserved.duplicate) {
      const owned=await savedByKey(idempotencyKey,req.user.sub);
      if(!owned) return reply.code(409).send({message:"Ключ сохранения уже занят"});
      return owned;
    }
    if (background) return reply.code(202).send(reserved.deal);
    const who = req.user.name;
    // Повтор того же idempotencyKey: заявку не дублируем, но задачи по этапу
    // и очередь Эдвина досоздаём (если первый прогон упал до enqueue).
    if (reserved.duplicate) {
      await taskFlow.onDealStage(reserved.deal, who).catch(() => {});
      return sale.synchronizeFinancialDeal(reserved.deal, who, photos as PhotoInput[] | undefined);
    }
    const deal = reserved.deal;
    // Возврат: total ≤ 0; обмен: доплата (total>0) или возврат клиенту (total≤0).
    const paidOk = deal.total <= 0 || deal.paid >= deal.total;
    const fulfillmentStage =
      deal.stage === "Успех" ||
      (deal.kind === "company" && deal.stage === "Товар выдан" && deal.issued === true);
    const fulfill =
      fulfillmentStage &&
      paidOk &&
      FULFILLABLE.has(deal.kind) &&
      (deal.kind !== "company" || deal.issued === true);

    try {
      const saved = await sale.processSale(deal, { fulfill, photos: photos as PhotoInput[] | undefined, who });
      // Заявка без amoLeadId в amo не уехала — не помечаем такую synced, иначе отказ
      // синка виден только в логах и заявка навсегда остаётся только в кассе.
      const synced = saved.amoLeadId
        ? await deals.markSync(saved, "synced")
        : await deals.markSync(saved, "failed", "amoCRM: сделка не создана — см. логи api");
      await appendAudit({
        actor: { id: req.user.sub, name: who, role: req.user.role },
        action: "deal.created",
        entityType: "deal",
        entityId: String(synced.number),
        after: synced,
      });
      // Проброс в Telegram магазина: создание и «Успех» (созвон 20.08, п.8).
      await notifyDeal(synced, synced.stage === "Успех" ? "success" : "created").catch(() => {});
      return synced;
    } catch (error) {
      const message = (error as Error).message;
      await deals.markSync((await deals.getByNumber(deal.number)) ?? deal, "failed", message).catch(() => {});
      return reply.code(502).send({ message, number: deal.number, syncStatus: "failed" });
    }
    });
  });

  app.patch("/deals/:ref", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const parsed = updateDealSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message ?? "Некорректные данные" });
    const initial = await openDeal(ref, req.user.role);
    if (!initial) return reply.code(404).send({ message: "Заявка не найдена" });
    const initialError=completedDealEditError(initial.stage,req.user.role,parsed.data.reason);
    if(initialError) return reply.code(initialError.status).send({message:initialError.message});
    return withReturnLock(initial, () => withOperationLock(`deal-edit:${initial.id}`, async () => {
      const existing = await openDeal(ref, req.user.role);
      if (!existing) return reply.code(404).send({ message: "Заявка не найдена" });
      const { expectedItems, expectedVersion } = req.body as { expectedItems?: unknown; expectedVersion?: Record<string,string> };
      deals.assertEditVersion(existing, expectedVersion);
      // The card also sends the original payment rows for a descriptive edit.
      if (parsed.data.payments && isDeepStrictEqual(parsed.data.payments, existing.payments)) delete parsed.data.payments;
      if (parsed.data.items && expectedItems !== undefined && !isDeepStrictEqual(expectedItems, existing.items)) {
        return reply.code(409).send({ message: "Товары изменились в другой карточке. Обновите товары перед сохранением." });
      }
      const editError = completedDealEditError(existing.stage, req.user.role, parsed.data.reason);
      if (editError) return reply.code(editError.status).send({ message: editError.message });
      if (existing.localPostedAt || existing.msOrderId || existing.msDemandId) {
        const financialFields = ["items", "checkDiscount", "saryBonus", "atelierAmount", "deliveryAmount", "suitSurcharge", "tips", "tipsPayouts", "changePayouts", "returnPayouts", "linkedDealNumber"] as const;
        if (financialFields.some(key => key in parsed.data && !isDeepStrictEqual((parsed.data as Partial<Deal>)[key], existing[key]))) {
          return reply.code(409).send({ message: "Товары, скидки и выплаты уже проведены. Для изменения нужна отдельная корректировка или возврат." });
        }
      }
      const historicalClosed = ["Успех", "Провал", "Не слив"].includes(existing.stage) && existing.suitSurcharge == null && parsed.data.suitSurcharge == null;
      if (!historicalClosed && !existing.localPostedAt && !existing.msOrderId && !existing.msDemandId && (parsed.data.items || parsed.data.suitSurcharge !== undefined)) {
        const amount = parsed.data.suitSurcharge === undefined ? existing.suitSurcharge : parsed.data.suitSurcharge;
        parsed.data.items = await checkedSurchargeItems(existing.kind, parsed.data.items ?? existing.items, amount);
      }
      Object.assign(parsed.data, recalculateDealTotals(existing, parsed.data));
      if (existing.contactDeclined && parsed.data.contactDeclined === undefined && parsed.data.clientPhone?.trim()) {
        parsed.data.contactDeclined = false;
      }
      const merged = { ...existing, ...parsed.data };
      if (existing.contactDeclined && !merged.contactDeclined && (!merged.clientName?.trim() || !merged.clientPhone?.trim())) {
        return reply.code(400).send({ message: "Укажите имя и телефон клиента или отметьте «Отказался»" });
      }
      if (parsed.data.payments) {
        for (const payment of existing.payments) {
          const next = parsed.data.payments.find(p => p.id === payment.id);
          if (!next || next.amount !== payment.amount || next.methodId !== payment.methodId ||
            canonicalCertificateNumber(next.certificateNumber ?? "") !== canonicalCertificateNumber(payment.certificateNumber ?? "")) {
            return reply.code(409).send({ message: "Сохранённые оплаты нельзя удалять или менять. Добавьте доплату или оформите возврат." });
          }
        }
      }

      if (parsed.data.items) await checkAccessoryPrices(merged, existing.items);
      if (merged.stage === "Успех" && (parsed.data.items || parsed.data.stage)) {
        const error = await validateReturnItems(merged);
        if (error) return reply.code(409).send({message:error});
      }
      const financialError = financialDealError(merged);
      if (financialError) return reply.code(400).send({ message: financialError });
      const holdError = holdStageError(merged) || newAgreementError(merged, existing);
      if (holdError) return reply.code(400).send({ message: holdError });
      const dateError = stageDateError(merged);
      if (dateError) return reply.code(400).send({ message: dateError });
      if (parsed.data.stage && parsed.data.stage !== existing.stage && HOLD_DEAL_KINDS.includes(existing.kind) && AUTOMATIC_HOLD_STAGES.includes(parsed.data.stage)) return reply.code(400).send({ message: "Этот этап устанавливается после выполнения задачи" });

      if (
        (existing.kind === "deferred" || existing.kind === "promise") &&
        parsed.data.stage === "Успех" &&
        existing.stage !== "Успех"
      ) {
        return reply.code(400).send({
          message: "Отложку и обещание нельзя закрыть в Успех. Сначала смените тип заявки.",
        });
      }
      if (RESERVE_UNTIL_KINDS.includes(existing.kind) && (isPartialPayment(merged.paid, merged.total) || merged.stage === "Товар отложен")) {
        const until = reserveUntilForSave({
          paid: merged.paid,
          total: merged.total,
          stage: merged.stage,
          chosen: parsed.data.reservedUntil ?? (isPaidHold(merged.paid) !== isPaidHold(existing.paid) ? undefined : existing.reservedUntil),
        });
        if (until) parsed.data.reservedUntil = until;
      } else if (RESERVE_UNTIL_KINDS.includes(existing.kind) && parsed.data.reservedUntil === undefined && !existing.reservedUntil) {
        const until = reserveUntilForSave({
          paid: merged.paid,
          total: merged.total,
          stage: merged.stage,
        });
        if (until) parsed.data.reservedUntil = until;
      }
      const updated = await deals.updateDealFields(ref, parsed.data, req.user.name, expectedVersion);
      if (!updated) return reply.code(404).send({ message: "Заявка не найдена" });
      if (parsed.data.payments || updated.stage !== existing.stage) {
        Object.assign(updated, await sale.synchronizeFinancialDeal(updated, req.user.name));
      }
      if (updated.stage !== existing.stage) {
        await taskFlow.onDealStage(updated, req.user.name).catch(() => {});
        if (updated.stage === "Успех") {
          await sale.enqueueSary(updated, req.user.name).catch(() => {});
          await sale.noteSaryInAmo(updated, req.user.name).catch(() => {});
          await notifyDeal(updated, "success").catch(() => {});
        }
      } else if (
        updated.stage === "Дано обещание" &&
        (updated.comment !== existing.comment || updated.actualUntil !== existing.actualUntil)
      ) {
        // Срок или текст обещания поменяли, не трогая этап — задачу обновляем.
        await taskFlow.onDealStage(updated, req.user.name).catch(() => {});
      }
      // Сменили раскладку возврата → досоздаём задачу Эдвину «Сделать возврат».
      if (
        parsed.data.returnPayouts !== undefined ||
        parsed.data.returnStatus !== undefined ||
        parsed.data.returnDestination !== undefined
      ) {
        await sale.enqueueEdwin(updated).catch(() => {});
      }
      await appendAudit({
        actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
        action: "deal.updated",
        entityType: "deal",
        entityId: String(updated.number),
        before: { stage: existing.stage },
        after: { stage: updated.stage },
        metadata: parsed.data.reason ? { reason: parsed.data.reason } : undefined,
      });
      return updated;
    }));
  });

  // Отложку/обещание проводят как продажу, продажу компании или аренду —
  // тот же номер заявки + обязательные поля целевого типа (п.1.1 правок 10.08).
  app.patch("/deals/:ref/kind", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const parsed = convertKindSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message });
    const existing = await openDeal(ref, req.user.role);
    if (!existing) return reply.code(404).send({ message: "Заявка не найдена" });
    const editError = completedDealEditError(existing.stage, req.user.role, parsed.data.reason);
    if (editError) return reply.code(editError.status).send({ message: editError.message });
    const toHold = parsed.data.kind === "deferred" || parsed.data.kind === "promise";
    if (
      !toHold &&
      existing.kind !== "deferred" &&
      existing.kind !== "promise" &&
      existing.kind !== "sale"
    ) {
      return reply.code(400).send({ message: "Менять тип можно у отложки, обещания и продажи" });
    }
    try {
      const { photos, ...kindPatch } = parsed.data;
      const updated = await deals.convertDealKind(ref, kindPatch, req.user.name);
      if (!updated) return reply.code(404).send({ message: "Заявка не найдена" });
      if (!toHold) {
        await sale.afterKindConverted(updated, req.user.name, photos as PhotoInput[] | undefined);
      }
      await appendAudit({
        actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
        action: "deal.kind_converted",
        entityType: "deal",
        entityId: String(updated.number),
        before: { kind: existing.kind, stage: existing.stage },
        after: {
          kind: updated.kind,
          stage: updated.stage,
          invoiceStatus: updated.invoiceStatus,
          companyName: updated.companyName,
        },
      });
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Не удалось сменить тип заявки";
      return reply.code(400).send({ message });
    }
  });

  app.patch("/deals/:ref/stage", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const parsed = updateStageSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message ?? "Некорректный этап" });
    const initial = await openDeal(ref, req.user.role);
    if (!initial) return reply.code(404).send({ message: "Заявка не найдена" });
    return withReturnLock(initial, async () => {
    const existing = await openDeal(ref, req.user.role);
    if (!existing) return reply.code(404).send({ message: "Заявка не найдена" });
    if (parsed.data.stage === "Успех" && existing.stage !== "Успех") {
      const error = await validateReturnItems(existing);
      if (error) return reply.code(409).send({message:error});
    }
    const editError = completedDealEditError(existing.stage, req.user.role, parsed.data.reason);
    if (editError) return reply.code(editError.status).send({ message: editError.message });
    const financialError = financialDealError({ ...existing, ...parsed.data });
    if (financialError) return reply.code(400).send({ message: financialError });
    const holdError = holdStageError({ ...existing, ...parsed.data }) || newAgreementError({ ...existing, ...parsed.data }, existing);
    if (holdError) return reply.code(400).send({ message: holdError });
    if (parsed.data.stage !== existing.stage && HOLD_DEAL_KINDS.includes(existing.kind) && AUTOMATIC_HOLD_STAGES.includes(parsed.data.stage)) return reply.code(400).send({ message: "Этот этап устанавливается после выполнения задачи" });

    if (
      (existing.kind === "deferred" || existing.kind === "promise") &&
      parsed.data.stage === "Успех" &&
      existing.stage !== "Успех"
    ) {
      return reply.code(400).send({
        message: "Отложку и обещание нельзя закрыть в Успех. Сначала смените тип заявки.",
      });
    }
    if (existing.kind === "company" && parsed.data.stage === "Успех" && parsed.data.issued !== true && !existing.issued) {
      return reply.code(400).send({ message: "Сначала отметьте фактическую выдачу товара" });
    }
    const updated = await deals.updateStage(ref, parsed.data.stage, req.user.name, parsed.data);
    if (!updated) return reply.code(404).send({ message: "Заявка не найдена" });
    Object.assign(updated, await sale.synchronizeFinancialDeal(updated, req.user.name));
    if (updated.kind === "deferred" && parsed.data.stage === "Провал") {
      await taskService.createTask({
        kind: "unreserve",
        dealNumber: updated.number,
        store: updated.store,
        assigneeRole: "consultant",
        title: taskTitle("unreserve", updated.number),
        idempotencyKey: `unreserve:${updated.id}`,
        metadata: { confirmedByRole: req.user.role, route: updated.store },
      }, req.user.name);
    }
    // Новый этап может сам рождать задачи (перемещение, отложка, СДЭК).
    await taskFlow.onDealStage(updated, req.user.name).catch(() => {});
    // Сарафан: задача колл-менеджеру при первом заходе в «Успех» (не только при создании).
    if (updated.stage === "Успех" && existing.stage !== "Успех") {
      await sale.enqueueSary(updated, req.user.name).catch(() => {});
      await sale.noteSaryInAmo(updated, req.user.name).catch(() => {});
      await notifyDeal(updated, "success").catch(() => {});
    }
    await appendAudit({
      actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
      action: "deal.stage_changed",
      entityType: "deal",
      entityId: String(updated.number),
      before: { stage: existing.stage },
      after: { stage: updated.stage, issued: updated.issued },
      metadata: parsed.data.reason ? { reason: parsed.data.reason } : undefined,
    });
    return updated;
    });
  });

  // Счёт и оплата — Эдвин (и Максим), документы и ателье — Миша; консультанту только чтение.
  app.patch(
    "/deals/:ref/company",
    { preHandler: [app.requireFinanceQueues] },
    async (req, reply) => {
      const { ref } = req.params as { ref: string };
      const parsed = companyStatusSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message });
      const existing = await openDeal(ref, req.user.role);
      if (!existing) return reply.code(404).send({ message: "Заявка не найдена" });
      const editError = completedDealEditError(existing.stage, req.user.role, parsed.data.reason);
      if (editError) return reply.code(editError.status).send({ message: editError.message });
      if (existing.kind !== "company") {
        return reply.code(400).send({ message: "Конвейер доступен только для продажи компании" });
      }
      const updated = await deals.updateCompanyStatus(ref, parsed.data, req.user.name);
      if (!updated) return reply.code(404).send({ message: "Заявка не найдена" });
    Object.assign(updated, await sale.synchronizeFinancialDeal(updated, req.user.name));
      await appendAudit({
        actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
        action: "deal.company_updated",
        metadata: parsed.data.reason ? { reason: parsed.data.reason } : undefined,
        entityType: "deal",
        entityId: String(updated.number),
        before: {
          stage: existing.stage,
          invoiceStatus: existing.invoiceStatus,
          documentsStatus: existing.documentsStatus,
          atelierStatus: existing.atelierStatus,
        },
        after: {
          stage: updated.stage,
          invoiceStatus: updated.invoiceStatus,
          documentsStatus: updated.documentsStatus,
          atelierStatus: updated.atelierStatus,
        },
      });
      return updated;
    }
  );

  // Выдача клиенту по продаже компании — действие консультанта в зале.
  app.patch("/deals/:ref/handover", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const parsed = companyHandoverSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message });
    const existing = await openDeal(ref, req.user.role);
    if (!existing) return reply.code(404).send({ message: "Заявка не найдена" });
    const editError = completedDealEditError(existing.stage, req.user.role, parsed.data.reason);
    if (editError) return reply.code(editError.status).send({ message: editError.message });
    if (existing.kind !== "company") {
      return reply.code(400).send({ message: "Выдача с документами есть только у продажи компании" });
    }
    if (parsed.data.documentsHanded && existing.documentsStatus !== "ready" && existing.documentsStatus !== "handed") {
      return reply.code(400).send({ message: "Документы ещё не готовы — их готовит Миша" });
    }
    const updated = await deals.handoverCompany(ref, parsed.data, req.user.name);
    if (!updated) return reply.code(404).send({ message: "Заявка не найдена" });
    Object.assign(updated, await sale.synchronizeFinancialDeal(updated, req.user.name));
    if (parsed.data.documentsHanded) {
      await queueService.closeQueueByDeal(updated.number, "documents", req.user.name);
      await queueService.closeQueueByDeal(updated.number, "documents_hand", req.user.name);
    }
    await appendAudit({
      actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
      action: "deal.handover",
      metadata: parsed.data.reason ? { reason: parsed.data.reason } : undefined,
      entityType: "deal",
      entityId: String(updated.number),
      before: { issued: existing.issued, documentsStatus: existing.documentsStatus },
      after: { issued: updated.issued, documentsStatus: updated.documentsStatus },
    });
    return updated;
  });

  app.post("/deals/:ref/comments", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { ref } = req.params as { ref: string };
    const parsed = addCommentSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: "Пустой комментарий" });
    const updated = await deals.addComment(ref, parsed.data.text, req.user.name);
    if (!updated) return reply.code(404).send({ message: "Заявка не найдена" });
    await appendAudit({
      actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
      action: "deal.comment_added",
      entityType: "deal",
      entityId: String(updated.number),
      metadata: { text: parsed.data.text },
    });
    return updated;
  });

  app.post(
    "/deals/:ref/sync",
    { preHandler: [app.requireRoles(["rop", "admin"])] },
    async (req, reply) => {
      const { ref } = req.params as { ref: string };
      const deal = await openDeal(ref, req.user.role);
      if (!deal) return reply.code(404).send({ message: "Заявка не найдена" });
      if(localMode()) {
        const [job]=await localSql`update local_crm_queue set due=now() where deal_number=${deal.number}
          and state='pending' returning deal_number`;
        if (!job) return reply.code(409).send({message:"Нужна сверка. Повторное проведение отключено."});
        return reply.code(202).send(deal);
      }
      const pendingJob = await jobState(deal.number);
      if (pendingJob === "failed" || pendingJob === "pending") {
        await retrySave(deal.number);
        return reply.code(202).send({...deal, syncStatus:"pending"});
      }
      const paidOk = deal.total <= 0 || deal.paid >= deal.total;
      const fulfillmentStage =
        deal.stage === "Успех" ||
        (deal.kind === "company" && deal.stage === "Товар выдан" && deal.issued === true);
      const fulfill =
        fulfillmentStage &&
        paidOk &&
        FULFILLABLE.has(deal.kind) &&
        (deal.kind !== "company" || deal.issued === true);
      try {
        const saved = await sale.processSale(deal, { fulfill, who: req.user.name });
        const synced = await deals.markSync(saved, "synced");
        await appendAudit({
          actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
          action: "deal.resynced",
          entityType: "deal",
          entityId: String(deal.number),
          after: { syncStatus: "synced" },
        });
        return synced;
      } catch (error) {
        const message = (error as Error).message;
        await deals.markSync((await deals.getByNumber(deal.number)) ?? deal, "failed", message).catch(() => {});
        return reply.code(502).send({ message, syncStatus: "failed" });
      }
    }
  );
}
