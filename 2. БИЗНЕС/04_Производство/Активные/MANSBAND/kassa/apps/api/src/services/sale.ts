import { targetPipeline } from "./amoRouting.js";
import { HttpError } from "../lib/http.js";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { atomic, db, sql as pg } from "../db/index.js";
import { isDeepStrictEqual } from "node:util";
import { localMode } from "../env.js";
import { enqueueCrm, keepPhotos, postGoods, recordIncoming } from "./localOperations.js";
import { ledger, stock } from "../db/schema.js";
import * as amo from "../clients/amo.js";
import * as ms from "../clients/ms.js";
import * as deals from "./deals.js";
import { attachPhotos } from "./files.js";
import * as catalog from "./catalog.js";
import { getEnv } from "../env.js";
import { isSaleAccessory } from "@kassa/shared";
import { resolveAssortment } from "./catalog.js";
import { getMsRef, getWarehouseForStore, getStatusId, extractIdFromHref, getFieldIdByName } from "./bootstrap.js";
import { buildLeadCustomFields, ensureLeadCompany, invalidateLeadFieldCache, paymentStatusLabel, writeKassaLink } from "./amoMapping.js";
import { withIdempotency, withOperationLock } from "../lib/idempotency.js";
import { toKopecks } from "../lib/money.js";
import {
  settledItems,
  financialDealError,
  cartLineTotal,
  AMO_LEAD_FIELDS,
  AMO_CERTIFICATE_NOMINAL_FIELD_ID,
  AMO_PIPELINE_COMPLAINTS,
  AMO_PIPELINE_SALES,
  countSuitsInLines,
  isSuitCategory,
  mansbandPayoutAmount,
  paymentKindOf as paymentKind,
  paymentMethodLabel,
  PAYMENT_METHODS,
  SARY_BONUS,
  selfPayouts,
  taskTitle,
} from "@kassa/shared";
import type { Deal, DealKind, Payment, Payout } from "@kassa/shared";
import { broadcast } from "../ws/hub.js";
import * as certs from "./certificates.js";
import { getAppSettings } from "./settings.js";
import * as financeQueue from "./queue.js";
import * as taskService from "./tasks.js";
import * as taskFlow from "./taskFlow.js";
import { noteSuitBreaks } from "./suitBreaks.js";

export interface PhotoInput {
  filename: string;
  contentBase64: string;
  // Не задан → фото уходит в сделку amoCRM (нет складского документа МойСклад,
  // напр. аренда/брак/сертификат). Задан → к конкретному документу МС при fulfill.
  target?: "shipment" | "order" | "return";
}

/** Виды заявок → воронка Жалобы (всегда новая сделка, не схлопываем в Продажи). */
const COMPLAINTS_KINDS = new Set<DealKind>([
  "defect",
  "drycleaning",
  "resew",
  "wrong_size",
  "wrong_label",
  "refund",
  "exchange",
]);

const CLOSED_OR_JUNK_STATUS_IDS = new Set([142, 143]);

function dealItemsToPositions(deal: Deal) {
  return settledItems(deal)
    .map(i => ({ productId: i.productId, qty: i.qty, price: toKopecks(cartLineTotal(i) / i.qty) }));
}

function returnLineItems(deal: Deal) {
  if (deal.kind === "refund") return deal.items.filter((i) => i.qty > 0);
  return deal.items.filter((i) => i.isReturn && i.qty > 0);
}

function saleLineItems(deal: Deal) {
  if (deal.kind === "refund") return [];
  if (deal.kind === "exchange") return settledItems(deal);
  return deal.items.filter((i) => i.qty > 0);
}

// The original snapshot is immutable. A historical payment is never re-created by editing a deal.
export async function postLocal(deal: Deal, who: string, photos: PhotoInput[] = [], before?: Deal) {
  return atomic(async () => {
    const [row] = await pg`select data from deals where number=${deal.number} for update`;
    const current = row?.data as Deal | undefined;
    if (!current || current.moneyCancellation || deal.moneyCancellation)
      throw Object.assign(new Error("Заявка недоступна для проведения"), { statusCode: 409 });
    if (
      current.id !== deal.id ||
      (before &&
        (!isDeepStrictEqual(current.history ?? [], before.history ?? []) ||
          current.localPostedAt !== before.localPostedAt ||
          !isDeepStrictEqual(current.payments, before.payments)))
    )
      throw Object.assign(new Error("Заявка уже изменилась. Обновите карточку."), { statusCode: 409 });
    if (current.amoLeadId) deal.amoLeadId = current.amoLeadId;
    if (current.crmState) deal.crmState = current.crmState;
    if (deal.isTest) return deals.persist({ ...deal, syncStatus: "synced" });
    const baseline = before
      ? (
          await pg`select snapshot,sync_status,reconciled_at from local_baseline where deal_number=${deal.number}`
        )[0]
      : undefined;
    const historical = baseline?.snapshot as Deal | undefined;
    const closedBefore =
      historical &&
      ["Успех", "Товар выдан", "Сертификат оплачен", "Сертификат продан"].includes(historical.stage);
    const unresolved = baseline && baseline.sync_status !== "synced" && !baseline.reconciled_at;
    const commentOnly = before && deal.history?.at(-1)?.action?.startsWith("Комментарий: ");
    const validation = commentOnly ? null : financialDealError(deal, photos.length);
    if (validation) throw Object.assign(new Error(validation), { statusCode: 400 });
    await keepPhotos(deal, photos);
    const unconfirmed =
      deal.kind === "company" && deal.invoiceStatus !== "paid"
        ? deal.payments
            .filter((p) => paymentKind(p.methodId) === "account")
            .reduce((sum, p) => sum + p.amount, 0)
        : 0;
    deal.paymentStatus = paymentStatusLabel({ ...deal, paid: deal.paid - unconfirmed });
    if (deal.stage === "Успех") deal.completedAt ??= new Date().toISOString();
    if (!before && deal.kind === "company" && deal.invoiceStatus === "paid")
      throw Object.assign(new Error("Оплату счёта подтверждают из очереди проверки"), { statusCode: 409 });
    if (
      closedBefore &&
      before &&
      (!isDeepStrictEqual(deal.items, before.items) || !isDeepStrictEqual(deal.payments, before.payments))
    )
      throw Object.assign(new Error("Для завершённой заявки нужна отдельная корректировка"), {
        statusCode: 409,
      });
    const confirmAccount =
      deal.kind === "company" && deal.invoiceStatus === "paid" && before?.invoiceStatus !== "paid";
    const prior =
      confirmAccount && before
        ? { ...before, payments: before.payments.filter((p) => paymentKind(p.methodId) !== "account") }
        : before;
    if (!commentOnly) await recordIncoming(deal, who, prior);
    if (!commentOnly && !closedBefore && !deal.localPostedAt && !deal.msDemandId && !deal.msOrderId) {
      await issueCertificateIfNeeded(deal);
      const fulfill =
        ["sale", "company", "delivery", "refund", "exchange"].includes(deal.kind) &&
        (deal.stage === "Успех" || (deal.kind === "company" && deal.issued && deal.stage !== "Провал")) &&
        (deal.kind !== "company" ||
          (deal.issued &&
            (deal.invoiceStatus === "paid" ||
              (!deal.invoiceNo && !deal.payments.some((p) => paymentKind(p.methodId) === "account"))))) &&
        (deal.total <= 0 || deal.paid >= deal.total);
      if (fulfill) {
        await postGoods(deal, who);
        await processCashOuts(deal, undefined, undefined, who);
        await noteSuitBreaks(deal);
      }
      await enqueueOperationalTasks(deal, who);
      await enqueueEdwin(deal);
      await enqueueSary(deal, who);
    }
    if (!commentOnly) await taskFlow.cancelObsoleteStageTasks(deal, who);
    await enqueueCrm(deal, who, before, Boolean(unresolved && !deal.amoLeadId));
    if (!unresolved) {
      deal.syncStatus = "synced";
      deal.syncError = undefined;
      deal.financialSyncRequired = false;
    }
    if (!commentOnly && !closedBefore && (!before || !isDeepStrictEqual(before.payments, deal.payments))) {
      const oldIds = new Set(before?.payments.map((p) => p.id));
      await redeemCertificatesFromPayments({
        ...deal,
        payments: deal.payments.filter((p) => !oldIds.has(p.id)),
      });
    }
    return deals.persist(deal);
  });
}

// Полное проведение продажи: amo (контакт+сделка+Успех) + МойСклад (заказ+отгрузка+платежи)
// + фотофиксации + writeback в amo. Идемпотентно по deal.id.
export async function processSale(
  deal: Deal,
  opts: { fulfill: boolean; photos?: PhotoInput[]; who: string }
): Promise<Deal> {
  if(localMode()) throw new Error("Повтор внешнего проведения отключён");
  return withOperationLock(`sale:${deal.id}`, async () => {
    const current = await deals.getByNumber(deal.number);
    if(deal.isTest || current?.isTest)throw Object.assign(new Error("Подтверждённая тестовая заявка исключена из финансового проведения"),{statusCode:409});
    if(deal.moneyCancellation || current?.moneyCancellation)throw Object.assign(new Error("По заявке подтверждена денежная отмена"),{statusCode:409});
    const enriched = { ...deal };
    const validation = financialDealError(enriched, opts.photos?.length ?? 0);
    if (validation) throw new Error(validation);
    await redeemCertificatesFromPayments(enriched);
    enriched.paymentStatus = paymentStatusLabel(enriched);
    if (enriched.stage === "Успех") enriched.completedAt ??= new Date().toISOString();

    // 1. amoCRM: контакт + сделка
    const amoLeadId = await ensureAmoLead(enriched);
    enriched.amoLeadId = amoLeadId ?? undefined;
    if (!amoLeadId) throw new Error("amoCRM: не удалось создать или связать сделку");
    await deals.persist(enriched);
    await issueCertificateIfNeeded(enriched);
    await enqueueOperationalTasks(enriched, opts.who);
    // Очередь Эдвина (сдача / чаевые / возврат / счёт компании) — до МойСклад:
    // отгрузка/возврат МС может упасть, а выплату клиенту всё равно нужно поставить.
    // addQueue дедуплицирует по заявке/виду/сумме/реквизитам.
    await enqueueEdwin(enriched);

    // 2. МойСклад
    if (opts.fulfill) {
      if (enriched.kind === "refund" || enriched.kind === "exchange") {
        await fulfillReturnOrExchange(enriched, opts.photos ?? [], opts.who);
      } else {
        await fulfillMoysklad(enriched, opts.photos ?? [], opts.who);
      }
    } else {
      if (enriched.payments.some(p => p.amount > 0 && paymentKind(p.methodId) !== "certificate")) {
        const { org, agent } = await resolveMsParty(enriched);
        await processPayments(enriched, org.meta, agent.meta, undefined, opts.who);
      }
      if (amoLeadId && opts.photos?.length) await attachPhotosToLead(amoLeadId, opts.photos);
    }

    if (opts.photos?.length) { enriched.photoAttached = true; await deals.persist(enriched); }

    // 3. writeback статуса оплаты + ссылок в amo
    if (amoLeadId) await writeback(amoLeadId, enriched);

    // 4. Флажки на ИСХОДНОЙ сделке amo (не меняем её этап)
    if (
      (enriched.kind === "refund" || enriched.kind === "exchange") &&
      enriched.linkedDealNumber &&
      enriched.stage === "Успех"
    ) {
      await markOriginalReturnFlags(enriched.linkedDealNumber, enriched.kind).catch(() => {});
    }

    // Certificate issuance is completed before the CRM writeback.

    // 4c. Оплата сертификатом → списание баланса
    // Сертификаты списаны атомарно до внешних документов.

    // 4d. Полупарк от этой продажи — в журнал разбитых костюмов.
    await noteSuitBreaks(enriched).catch(() => {});

    await enqueueSary(enriched, opts.who).catch(() => {});
    await noteSaryInAmo(enriched, opts.who).catch(() => {});

    // 5. локальное зеркало
    await deals.persist(enriched);
    broadcast("deal.created", { number: enriched.number });
    return enriched;
  });
}

/** Сдача / чаевые / возврат / счёт — в очередь Эдвина. Идемпотентно (можно звать повторно). */
export async function enqueueEdwin(deal: Deal): Promise<void> {
  const common = {
    dealNumber: deal.number,
    client: deal.clientName,
    status: "pending" as const,
  };
  // В очередь Эдвина уходит только та часть выплаты, где выбрана строка
  // «Переведёт Mansband». Остальное консультант выдал сам из кассы.
  const change = Math.max(0, deal.paid - Math.max(0, deal.total) - (deal.tips ?? 0));
  const changeViaMansband = deal.changePayouts
    ? mansbandPayoutAmount(deal.changePayouts)
    : deal.changeStatus === "pending"
      ? change
      : 0;
  if (changeViaMansband > 0) {
    await financeQueue.addQueue({
      ...common,
      kind: "change",
      amount: changeViaMansband,
      destination: deal.changeDestination ?? "",
      metadata: { source: "deal", consultant: deal.consultant },
    });
  }
  const tipsViaMansband = deal.tipsPayouts
    ? mansbandPayoutAmount(deal.tipsPayouts)
    : (deal.tips ?? 0) > 0 && deal.tipsDestination
      ? deal.tips!
      : 0;
  if (tipsViaMansband > 0) {
    await financeQueue.addQueue({
      ...common,
      kind: "tips",
      amount: tipsViaMansband,
      destination: deal.tipsDestination ?? deal.consultant,
      metadata: { source: "deal", consultant: deal.consultant },
    });
  }
  const refundAmount = refundClientAmount(deal);
  const refundViaMansband = deal.returnPayouts?.length
    ? mansbandPayoutAmount(deal.returnPayouts)
    : deal.returnStatus === "pending"
      ? refundAmount
      : 0;
  if (refundViaMansband > 0) {
    await financeQueue.addQueue({
      ...common,
      kind: "refund",
      amount: refundViaMansband,
      destination: deal.returnDestination ?? "",
      metadata: { source: "deal", linkedDealNumber: deal.linkedDealNumber },
    });
  }
  await enqueueCompanyChain(deal, common);
}

/** Сколько денег должны вернуть клиенту (возврат или обмен с минусом). */
export function refundClientAmount(deal: Deal): number {
  if (deal.kind === "refund") return Math.max(0, Math.abs(deal.total ?? 0));
  if (deal.kind === "exchange" && (deal.total ?? 0) < 0) return Math.abs(deal.total);
  if (deal.returnPayouts?.length) {
    return deal.returnPayouts.reduce((s, r) => s + Math.max(0, r.amount || 0), 0);
  }
  return 0;
}

/**
 * Продажа компании: в очередь падает ровно один текущий шаг цепочки
 * (правки владельца 10.08.2026, пп.8–9). Дальше её двигает
 * `deals.updateCompanyStatus` по мере закрытия задач.
 */
/**
 * После смены типа отложки/обещания → компания / продажа / аренда:
 * снимаем задачи резерва, ставим цепочку компании (счёт Эдвину), задачи этапа.
 */
export async function afterKindConverted(
  deal: Deal,
  who: string,
  photos?: PhotoInput[]
): Promise<void> {
  if (localMode()) {
    if(photos?.length)await atomic(async()=>{
      const [row]=await pg`select data from deals where number=${deal.number} for update`;
      const latest=row?.data as Deal;
      if(!latest||latest.kind!==deal.kind)throw new Error("Заявка уже изменилась");
      await keepPhotos(latest,photos);
      await enqueueCrm(latest,who,latest);
      Object.assign(deal,await deals.persist(latest));
    });
    return;
  }
  if (!["Дано обещание", "Ждет товар", "Товар в пути", "Товар в магазине", "Товар отложен"].includes(deal.stage)) await taskFlow.cancelOnKindConvert(deal.number);
  if (deal.kind === "company") {
    await enqueueCompanyChain(deal, {
      dealNumber: deal.number,
      client: deal.companyName?.trim() || deal.clientName,
      status: "pending",
    });
    if (deal.amoLeadId) {
      const companyId = await ensureLeadCompany(deal).catch(() => null);
      if (companyId) {
        await amo.linkCompanyToLead(deal.amoLeadId, companyId).catch(() => {});
      }
      const customFields = await buildLeadCustomFields(deal);
      if (customFields.length) {
        await amo.updateLead(deal.amoLeadId, { customFields }).catch(() => {});
      }
      await writeKassaLink(deal.amoLeadId, deal.number).catch(() => {});
    }
  }
  if (deal.kind === "delivery" && deal.amoLeadId) {
    const customFields = await buildLeadCustomFields(deal);
    if (customFields.length) await amo.updateLead(deal.amoLeadId, { customFields });
  }
  if (photos?.length && deal.amoLeadId) {
    await attachPhotosToLead(deal.amoLeadId, photos).catch(() => {});
  }
  if (deal.stage !== "Успех" && deal.stage !== "Провал") {
    await taskFlow.onDealStage(deal, who);
  }
  broadcast("queue.updated", {});
}

export async function enqueueCompanyChain(
  deal: Deal,
  common: { dealNumber: number; client: string; status: "pending" }
): Promise<void> {
  if (deal.kind !== "company" || ["Дано обещание", "Ждет товар", "Товар в пути", "Товар в магазине", "Провал"].includes(deal.stage)) return;
  const company = deal.companyName?.trim() || deal.clientName;
  const due = Math.max(0, deal.total - deal.paid);
  const meta = {
    source: "deal",
    invoiceNo: deal.invoiceNo,
    invoiceDate: deal.invoiceDate,
    invoiceEnteredAt: deal.invoiceEnteredAt,
    invoiceStatus: deal.invoiceStatus ?? "draft",
    consultant: deal.consultant,
    companyName: deal.companyName,
    buyerName: deal.clientName,
    dealTotal: deal.total,
    dealPaid: deal.paid,
  };

  if (deal.invoiceStatus !== "paid") {
    // Счёт ещё не оплачен: либо Эдвин его выставляет, либо уже ждёт оплату.
    const awaiting = deal.invoiceStatus === "awaiting_payment" || Boolean(deal.invoiceNo);
    await financeQueue.addQueue({
      ...common,
      client: company,
      kind: awaiting ? "invoice_check" : "invoice",
      amount: due,
      destination: deal.invoiceNo || company,
      metadata: meta,
    });
    return;
  }

  // Счёт уже оплачен при создании — сразу вся цепочка Миши.
  await financeQueue.enqueueMishaChain(deal, "Касса (авто)");
}

function phoneDigits(value: string | undefined | null): string {
  return (value ?? "").replace(/\D/g, "").slice(-10);
}

/**
 * Сколько костюмов в чеке — столько САР (созвон 04.09). Костюм — это проданный
 * костюм: пиджак и брюки одной вариации, размеры могут расходиться (решение
 * владельца 07.09). Считать по группе МойСклад нельзя: пиджак, брюки и жилет
 * лежат в одной ветке «1. Костюмы», и тройка давала бы три САР вместо одной.
 * Подарки и возвраты не в счёт.
 */
async function countSuitsInDeal(deal: Deal, suitGroups: string[]): Promise<number> {
  const lines = deal.items.filter((item) => !item.isReturn && item.qty > 0 && item.productId);
  if (lines.length === 0) return 0;
  const parts = await catalog.suitPartsByMsIds(lines.map((i) => i.productId));
  if (parts.size > 0) {
    const { suits } = countSuitsInLines(
      lines.map((item) => ({
        qty: item.qty,
        part: parts.get(item.productId)?.part ?? null,
        variation: parts.get(item.productId)?.variation ?? null,
      }))
    );
    return suits;
  }
  // Каталог ещё не синкнут с характеристиками — считаем по старой ветке, чтобы
  // САР не пропала совсем.
  const categories = await catalog.productCategoriesByMsIds(lines.map((i) => i.productId));
  return lines.reduce((sum, item) => {
    const category = categories.get(item.productId);
    return isSuitCategory(category, suitGroups) ? sum + item.qty : sum;
  }, 0);
}

/**
 * Сарафан (правки владельца 10.08.2026, пп.3, 7; количество — созвон 04.09).
 * Источник «Сарафан» + телефон друга + этап «Успех», дальше по количеству:
 * костюмы в чеке — столько же САР; костюмов нет, но чек не ниже порога
 * (настройка saryMinCheck, сумма до вычета бонуса) — одна САР.
 * Сколько бонусов консультант применил в чеке, столько записей «учтено в чеке»
 * (in_check) без задачи; остальные — задача колл-менеджеру перевести 1000 ₽.
 * Телефон друга не нашёлся в базе — САР всё равно проходит, но с меткой
 * «не найдено», чтобы колл-менеджер проверил номер перед переводом.
 * Вызывать и при создании в «Успех», и при смене этапа на «Успех».
 */
export async function enqueueSary(deal: Deal, who: string): Promise<void> {
  const phone = deal.saryPhone?.trim();
  if (!phone || deal.stage !== "Успех") return;
  if (phoneDigits(phone) === phoneDigits(deal.clientPhone)) return; // самореферал

  const settings = await getAppSettings();
  const suits = await countSuitsInDeal(deal, settings.sarySuitGroups);
  // Порог по сумме чека: сравниваем с чеком до вычета бонуса САР, иначе
  // сам бонус −1000 ₽ выбивал бы чек 20 500 ₽ из программы.
  const checkAmount = (deal.total ?? 0) + (deal.saryBonus ?? 0);
  const target = suits > 0 ? suits : checkAmount >= settings.saryMinCheck ? 1 : 0;
  if (target === 0) return;

  // Заявку могли провести повторно (правка чека, смена этапа) — добираем недостающие.
  const already = await financeQueue.countSaryForDeal(deal.number);
  if (already >= target) return;

  // Бонусов в чеке столько, сколько раз консультант нажал «использовать»:
  // сумма бонуса кратна 1000 ₽ и не может превышать число САР.
  const bonusCount = Math.min(Math.round((deal.saryBonus ?? 0) / SARY_BONUS), target);
  const friend = deal.saryClient?.trim() || undefined;
  const phoneFound = Boolean(friend);

  for (let seq = already + 1; seq <= target; seq += 1) {
    const inCheck = seq <= bonusCount;
    const ofTarget = target > 1 ? ` (${seq} из ${target})` : "";
    await financeQueue.createSary({
      client: friend || "Друг клиента",
      phone,
      amount: SARY_BONUS,
      reason: inCheck
        ? `Сарафан учтён в продаже #${deal.number}${ofTarget}`
        : `Перевести ${SARY_BONUS} ₽ · заявка #${deal.number}${ofTarget}`,
      refDealNumber: deal.number,
      seq,
      phoneFound,
      status: inCheck ? "in_check" : "pending",
    });
    if (inCheck) continue;

    await taskService.createTask(
      {
        kind: "sary_send",
        dealNumber: deal.number,
        store: deal.store,
        assigneeRole: "crm",
        title: `${friend || phone}${phoneFound ? "" : " · не найдено"}${ofTarget}`,
        idempotencyKey: `sary-send:${deal.id}:${seq}`,
        metadata: {
          phone,
          client: friend,
          phoneFound,
          amount: SARY_BONUS,
          buyer: deal.clientName,
          dealKindLabel: "Сарафан",
        },
      },
      who
    );
  }
}

async function enqueueManualChecks(deal: Deal, who: string): Promise<void> {
  if (deal.kind !== "refund" && deal.kind !== "exchange") return;
  const unresolved = deal.items.filter((item) => item.isReturn && !item.barcode?.trim());
  if (unresolved.length === 0) return;
  await taskService.createTask({
    kind: "manual_check",
    dealNumber: deal.number,
    store: deal.store,
    assigneeRole: "consultant",
    title: taskTitle("manual_check", deal.number, `${unresolved.length} поз. без штрихкода`),
    idempotencyKey: `manual-check:${deal.id}`,
    metadata: { positions: unresolved.map((item) => item.name) },
  }, who);
}

async function enqueueOperationalTasks(deal: Deal, who: string): Promise<void> {
  // Задачи по этапу заявки («Ждет товар» → перемещение, «Товар в магазине» →
  // отложка, доставка → СДЭК) ставит движок формулы по реестру TASK_FLOW.
  if (deal.stage !== "Успех" && deal.stage !== "Провал") {
    await taskFlow.onDealStage(deal, who);
  }

  const withoutBarcode = deal.items.filter(
    (item) =>
      !item.barcode?.trim() &&
      item.productId !== "cert" &&
      item.productId !== "rent"
  );
  if (withoutBarcode.length > 0 && deal.kind !== "refund" && deal.kind !== "exchange") {
    await taskService.createTask({
      kind: "barcode",
      dealNumber: deal.number,
      store: deal.store,
      assigneeRole: "consultant",
      title: taskTitle("barcode", deal.number, `${withoutBarcode.length} поз.`),
      idempotencyKey: `barcode:${deal.id}`,
      metadata: { positions: withoutBarcode.map((item) => item.name), route: deal.store },
    }, who);
  }
}

const CERT_ISSUE_STAGES = new Set(["Сертификат оплачен", "Сертификат продан", "Успех"]);

export async function issueCertificateIfNeeded(deal: Deal): Promise<void> {
  if (deal.kind !== "cert_plastic" && deal.kind !== "cert_digital") return;
  if (!CERT_ISSUE_STAGES.has(deal.stage)) return;
  let number = deal.certificateNumber?.trim();
  // Номинал берём из строки сертификата, отдельно от бюджета заказа.
  const certLine = deal.items.find((i) => i.productId === "cert" || /^Сертификат\s*№/i.test(i.name));
  const nominal = certLine?.price ?? 0;
  if (!Number.isFinite(nominal) || nominal <= 0) throw new Error("Не указан номинал сертификата");

  const buildCertificate = (certificateNumber: string) => ({
    number: certificateNumber,
    nominal,
    balance: nominal,
    status: "active" as const,
    type: deal.kind === "cert_digital" ? "digital" as const : "plastic" as const,
    guestName: deal.guestName,
    buyerDealNumber: deal.number,
    issuedAt: (deal.receivedAt || deal.createdAt || new Date().toISOString()).slice(0, 10),
    validUntil: (deal.validUntil || "").slice(0, 10) || addYearFromToday(),
  });
  if (deal.kind === "cert_digital") {
    if(deal.paid < deal.total || deal.total <= 0)throw new Error("Сертификат не оплачен полностью");
    if(!localMode() && !deal.amoLeadId)throw new Error("Для выпуска требуется сохранённая сделка amoCRM");
    const { ensureCertificate }=await import("./certificateRegistry.js");
    const cert=await ensureCertificate(deal.amoLeadId ? `amo:32417154:${deal.amoLeadId}` : `local:${deal.id}`,{...buildCertificate(number??""),validFrom:deal.receivedAt?.slice(0,10)},number);
    if(cert.nominal!==nominal)throw new Error("Номинал отличается от выпущенного сертификата; нужна сверка");
    if(cert.buyerDealNumber && cert.buyerDealNumber!==deal.number)throw new Error("Сертификат уже связан с другой заявкой кассы");
    number=cert.number;deal.certificateNumber=number;
    deal.items=deal.items.map(item=>item===certLine?{...item,name:`Сертификат №${number}`}:item);
  } else {
    if (!number) throw new Error("Не указан номер пластикового сертификата");
    const { ensureCertificate }=await import("./certificateRegistry.js");
    const cert=await ensureCertificate(deal.amoLeadId?`amo:32417154:${deal.amoLeadId}`:`local:${deal.id}`,buildCertificate(number),number);
    if(cert.nominal!==nominal)throw new Error("Номинал отличается от выпущенного сертификата; нужна сверка");
    number=cert.number;
  }
  if(!localMode() && deal.amoLeadId && number){
    await amo.updateLead(deal.amoLeadId,{customFields:[{field_id:3135463,values:[{value:number}]},{field_id:AMO_CERTIFICATE_NOMINAL_FIELD_ID,values:[{value:nominal}]}]});
    const fresh=await amo.getLead(deal.amoLeadId);
    if(fresh?.custom_fields_values?.find(f=>f.field_id===3135463)?.values?.[0]?.value!==number)throw new Error("Запись номера в CRM не подтверждена");
    if(Number(fresh?.custom_fields_values?.find(f=>f.field_id===AMO_CERTIFICATE_NOMINAL_FIELD_ID)?.values?.[0]?.value)!==nominal)throw new Error("Запись номинала в CRM не подтверждена");
  }
  broadcast("certificate.updated", { number });
}

async function redeemCertificatesFromPayments(deal: Deal): Promise<void> {
  const used = await certs.redeemDealPayments(deal);
  const updated = new Map(used.map(cert => [cert.number, cert]));
  for (const certificate of updated.values()) {
    broadcast("certificate.updated", { number: certificate.number });
    if (certificate.balance === 0 && certificate.buyerDealNumber) {
      const source = await deals.getByNumber(certificate.buyerDealNumber);
      if (source && source.stage !== "Успех" && !source.moneyCancellation) {
        await deals.updateStage(String(source.number), "Успех", "Касса: сертификат использован");
      }
    }
  }
}

function addYearFromToday(): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

/** Проставляет «Был возврат» / «Был обмен» на исходной сделке amo (только API-поле). */
export async function markOriginalReturnFlags(
  linkedNumber: number,
  kind: "refund" | "exchange"
): Promise<void> {
  const local = await deals.getByNumber(linkedNumber);
  const exact=local??(localMode()?await deals.getByAmoLeadId(linkedNumber):null);
  if(localMode() && !exact?.amoLeadId)throw new Error("Не подтверждена связь исходной продажи");
  const leadId = exact?.amoLeadId ?? linkedNumber;
  invalidateLeadFieldCache();
  const fieldName =
    kind === "refund" ? AMO_LEAD_FIELDS.wasRefund : AMO_LEAD_FIELDS.wasExchange;
  const fieldId = await getFieldIdByName(fieldName);
  if (!fieldId) return;
  await amo.updateLead(leadId, {
    customFields: [{ field_id: fieldId, values: [{ value: true }] }],
  });
}

/**
 * Сделка и её этап важнее кастом-полей: если amoCRM отбивает значение поля
 * (чужой справочник, новое поле), повторяем запрос без полей — иначе Успех
 * не уезжает в CRM из-за одного некорректного значения.
 */
async function createLeadResilient(input: amo.CreateLeadInput): Promise<amo.AmoLead> {
  try {
    return await amo.createLead(input);
  } catch (err) {
    if (localMode() || !input.customFields?.length || !(err instanceof HttpError) || err.status !== 400) throw err;
    console.warn(`[amo] createLead без кастом-полей после отказа: ${(err as Error).message}`);
    return amo.createLead({ ...input, customFields: [] });
  }
}

async function updateLeadResilient(
  leadId: number,
  patch: { statusId?: number; price?: number; customFields?: Array<{ field_id: number; values: Array<{ value: unknown }> }> }
): Promise<void> {
  try {
    await amo.updateLead(leadId, patch);
  } catch (err) {
    if (!patch.customFields?.length) throw err;
    // Do not turn a rejected field update into a falsely successful sync.
    throw err;
  }
}

export async function ensureAmoLead(deal: Deal): Promise<number | null> {
  try {
    let contactId: number | undefined;
    if (deal.clientPhone) {
      const matches=await amo.findContactsByPhone(deal.clientPhone);
      if(localMode() && matches.length>1)throw new Error("Нужно сверить контакты CRM");
      const existing = matches[0];
      const contact = existing ?? (await withIdempotency(`amo:${deal.id}:contact`, "amo", () => amo.createContact(deal.clientName, deal.clientPhone, deal.email))).result;
      contactId = contact.id;
    } else if (!deal.contactDeclined && deal.clientName && deal.clientName !== "—") {
      const contact = (await withIdempotency(`amo:${deal.id}:contact`, "amo", () => amo.createContact(deal.clientName))).result;
      contactId = contact.id;
    }

    // Компания (kind=company): найти/создать сущность и привязать к сделке.
    const companyId = (await (localMode()?ensureLeadCompany(deal):ensureLeadCompany(deal).catch(() => null))) ?? undefined;

    const boundLead = deal.amoLeadId ? await amo.getLead(deal.amoLeadId) : null;
    if (deal.amoLeadId && !boundLead) throw new Error("Связанная сделка amoCRM недоступна");
    const pipelineId = boundLead?.pipeline_id ?? targetPipeline(deal);
    const statusId = (await getStatusId(pipelineId, deal.stage)) ?? undefined;
    if(localMode() && !statusId)throw new Error("Не найден этап CRM");
    const customFields = await buildLeadCustomFields(deal);
    const customer = deal.clientName || (deal.contactDeclined ? "Без контактных данных" : "Клиент");
    const leadName = `${customer} · #${deal.number}`;

    // Жалобы / возвраты / обмены — всегда новая сделка.
    if (pipelineId === AMO_PIPELINE_COMPLAINTS) {
      if (deal.amoLeadId) {
        await updateLeadResilient(deal.amoLeadId, {statusId, price:Math.abs(deal.total), customFields});
        return deal.amoLeadId;
      }
      const lead = (await withIdempotency(`amo:${deal.id}:lead`, "amo", () => createLeadResilient({
        name: leadName,
        price: Math.abs(deal.total),
        pipelineId,
        statusId,
        contactId,
        companyId,
        customFields,
      }))).result;
      await writeKassaLink(lead.id, deal.number).catch((err: Error) => {
        console.warn(`[amo] ссылка на кассу, сделка #${lead.id}: ${err.message}`);
      });
      return lead.id;
    }

    return await deals.bindAmoLead(deal, contactId, async claimed => {
      // Сохранённая привязка своей заявки имеет приоритет; чужую не присваиваем.
      if (deal.amoLeadId && !claimed.has(deal.amoLeadId)) {
        await updateLeadResilient(deal.amoLeadId, { statusId, price: deal.total, customFields });
        return deal.amoLeadId;
      }
      if (contactId && deal.clientPhone) {
        const certStatusIds = (await Promise.all([
          getStatusId(pipelineId, "Сертификат оплачен"),
          getStatusId(pipelineId, "Сертификат продан"),
        ])).filter((id): id is number => Boolean(id));
        const linked = await amo.getLeadsByIds(await amo.listLeadIdsByContact(contactId));
        const open = amo.pickOpenSalesLead(linked, pipelineId, {
          excludeStatusIds: certStatusIds, closedOrJunkIds: CLOSED_OR_JUNK_STATUS_IDS,
          claimedLeadIds: claimed, requireUnique:localMode(),
      });
      if (open) {
        await updateLeadResilient(open.id, { statusId, price: deal.total, customFields });
        if (companyId) await amo.linkCompanyToLead(open.id, companyId);
        await withIdempotency("amo-bind:"+deal.id+":"+open.id,"amo",async()=>{
          await amo.addLeadNote(open.id, `Касса #${deal.number} · ${deal.kind} · ${deal.stage}`);
          return {noted:true};
        });
        await writeKassaLink(open.id, deal.number);
        return open.id;
      }
    }

    const lead = (await withIdempotency(`amo:${deal.id}:lead`, "amo", () => createLeadResilient({
      name: leadName,
      price: deal.total,
      pipelineId,
      statusId,
      contactId,
      companyId,
      customFields,
    }))).result;
    await writeKassaLink(lead.id, deal.number).catch((err: Error) => {
      console.warn(`[amo] ссылка на кассу, сделка #${lead.id}: ${err.message}`);
    });
    return lead.id;
    });
  } catch (err) {
    if(localMode()) throw err;
    // amo недоступен — не блокируем продажу (локально сохраним, синхронизируем позже),
    // но причину пишем в лог: молчаливый null раньше маскировал отказы синка.
    console.error(
      `[ensureAmoLead] заявка #${deal.number}: ${(err as Error).message}`
    );
    return null;
  }
}

/**
 * Примечание в сделке amoCRM по сарафану: кто направил, телефон, что стало
 * с бонусом 1000 ₽ (списан в чеке или уходит переводом). Пишется один раз —
 * отметка `saryNotedAt` в заявке защищает от дублей при повторных сохранениях.
 */
export async function noteSaryInAmo(deal: Deal, who: string, fromWorker=false): Promise<void> {
  if(localMode() && !fromWorker) return;
  const phone = deal.saryPhone?.trim();
  const bonus = deal.saryBonus ?? 0;
  if (!phone && bonus <= 0) return;
  if (deal.saryNotedAt || !deal.amoLeadId) return;

  const friend = deal.saryClient?.trim();
  const lines = [
    `Касса #${deal.number}: источник «Сарафан»`,
    friend && phone ? `Направил: ${friend} · ${phone}` : friend || phone ? `Направил: ${friend || phone}` : null,
    bonus > 0
      ? `Бонус ${bonus} ₽ списан из чека — к оплате ${deal.total} ₽ вместо ${deal.subtotal ?? deal.total} ₽`
      : `Бонус ${SARY_BONUS} ₽ — задача колл-менеджеру на перевод`,
    `Провёл: ${who} · ${new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" })}`,
  ].filter(Boolean) as string[];

  if (fromWorker) {
    const lead=deal.amoLeadId;
    await withIdempotency("local-sary:"+deal.number,"amo",async()=>{
      await amo.addLeadNote(lead,lines.join("\n")); return {noted:true};
    });
    await pg`update deals set data=jsonb_set(data,'{saryNotedAt}',to_jsonb(now())) where number=${deal.number}`;
    return;
  }
  await amo.addLeadNote(deal.amoLeadId, lines.join("\n"));
  deal.saryNotedAt = new Date().toISOString();
  await deals.persist(deal);
}

/**
 * Ручной перезалив заявки в amoCRM (POST /admin/resync/deal/:number) — для тех
 * заявок, что застряли локально, пока синк падал.
 */
export async function resyncToAmo(number: number, who: string): Promise<Deal | null> {
  const deal = await deals.getByNumber(number);
  if (!deal) return null;
  // Уже привязанную сделку не ищем заново: её этап (Успех/Провал) закрыт,
  // поиск открытых лидов создал бы дубль.
  const amoLeadId = deal.amoLeadId ?? (await ensureAmoLead(deal));
  if (!amoLeadId) {
    return deals.markSync(deal, "failed", "amoCRM: сделка не создана — см. логи api");
  }
  deal.amoLeadId = amoLeadId;
  const boundLead = deal.amoLeadId ? await amo.getLead(deal.amoLeadId) : null;
    if (deal.amoLeadId && !boundLead) throw new Error("Связанная сделка amoCRM недоступна");
    const pipelineId = boundLead?.pipeline_id ?? targetPipeline(deal);
  const statusId = (await getStatusId(pipelineId, deal.stage)) ?? undefined;
  const customFields = await buildLeadCustomFields(deal);
  await updateLeadResilient(amoLeadId, { statusId, price: Math.abs(deal.total), customFields });
  await writeKassaLink(amoLeadId, deal.number).catch((err: Error) => {
    console.warn(`[amo] ссылка на кассу, сделка #${amoLeadId}: ${err.message}`);
  });
  await noteSaryInAmo(deal, who).catch(() => {});
  return deals.markSync(deal, "synced");
}

export async function attachPhotosToLead(amoLeadId: number, photos: PhotoInput[]): Promise<void> {
  for (const p of photos) {
    const hash = createHash("sha256").update(p.contentBase64).digest("hex");
    await withIdempotency(`amo-photo:${amoLeadId}:${hash}`, "amo", async () => {
      await amo.attachPhotoToLead(amoLeadId, p.filename, p.contentBase64);
      return {attached:true};
    });
  }
}

async function resolveMsParty(deal: Deal): Promise<{
  org: { meta: ms.MsMeta };
  agent: { meta: ms.MsMeta };
  warehouse: { meta: ms.MsMeta };
}> {
  const org = await getMsRef("organization", "default");
  if (!org) throw new Error("МойСклад: не резолвлена организация (запусти bootstrap)");

  const agentRef = await getMsRef("counterparty", "retail");
  let agent = agentRef;
  if (deal.clientPhone) {
    const found = await ms.findCounterpartyByNameAndPhone(deal.clientName, deal.clientPhone);
    agent = found ?? (await withIdempotency(`ms:${deal.id}:counterparty`, "ms", () => ms.createCounterparty(deal.clientName, deal.clientPhone))).result;
  }
  if (!agent) throw new Error("МойСклад: не резолвлен контрагент");

  const warehouse = await getWarehouseForStore(deal.store);
  if (!warehouse) throw new Error(`МойСклад: не найден склад для шоурума «${deal.store}»`);

  return { org, agent, warehouse };
}

async function buildMsPositions(
  items: { productId: string; qty: number; price: number }[]
): Promise<{ positions: ms.SalePosition[]; stockDeltas: { productMsId: string; qty: number }[] }> {
  const positions: ms.SalePosition[] = [];
  const stockDeltas: { productMsId: string; qty: number }[] = [];
  const serviceIds = items.some(item => isSaleAccessory(item.productId)) ? await catalog.accessoryServiceIds() : {};
  for (const item of items) {
    if (isSaleAccessory(item.productId)) {
      const id = serviceIds[item.productId];
      if (!id || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error("Не настроен обмен аксессуара " + item.productId);
      positions.push({ assortmentHref: getEnv().MOYSKLAD_API_BASE!.replace(/\/$/, "") + "/entity/service/" + id,
        assortmentType: "service", quantity: item.qty, price: item.price });
      continue;
    }
    const a = await resolveAssortment(item.productId);
    if (!a) throw new Error(`Товар ${item.productId} отсутствует в каталоге МойСклад. Проведение остановлено.`);
    positions.push({
      assortmentHref: a.href,
      assortmentType: a.type,
      quantity: item.qty,
      price: item.price,
    });
    const productMsId = extractIdFromHref(a.href);
    if (productMsId) stockDeltas.push({ productMsId, qty: item.qty });
  }
  return { positions, stockDeltas };
}

async function fulfillMoysklad(deal: Deal, photos: PhotoInput[], who: string): Promise<void> {
  const { org, agent, warehouse } = await resolveMsParty(deal);

  const { positions,stockDeltas } = await buildMsPositions(dealItemsToPositions(deal));
  if(!deal.msDemandId) {
    const warehouseId=extractIdFromHref(warehouse.meta.href);
    const transit=await catalog.transitQuantities(stockDeltas.map(line=>line.productMsId));
    const needed=new Map<string,number>();
    for(const item of stockDeltas) needed.set(item.productMsId,(needed.get(item.productMsId)??0)+item.qty);
    for(const [id,qty] of needed) {
      if(!(transit.get(id+":"+warehouseId)??0)) continue;
      const report=await catalog.getProductStockByWarehouses(id);
      const available=report.warehouses.find(line=>line.warehouseMsId===warehouseId)?.available??0;
      if(qty>available) throw new Error("Часть товара уже в пути. Проверьте доступное количество на складе отправителя");
    }
  }
  const fees = [["Ателье", deal.atelierAmount ?? 0], ["Доставка", deal.deliveryAmount ?? 0]] as const;
  let feeBudget = Math.min(Math.max(0, toKopecks(deal.total)), toKopecks((deal.atelierAmount ?? 0) + (deal.deliveryAmount ?? 0)));
  for (const [name, amount] of fees) {
    const net = Math.min(feeBudget, toKopecks(amount));
    feeBudget -= net;
    if (net <= 0) continue;
    const service = await ms.findServiceByName(name);
    if (!service) throw new Error(`В МойСклад отсутствует услуга «${name}». Добавьте её в справочник услуг перед проведением заявки с этой доплатой.`);
    positions.push({assortmentHref:service.meta.href,assortmentType:"service",quantity:1,price:net});
  }
  if (positions.reduce((sum, row) => sum + row.price * row.quantity, 0) !== toKopecks(deal.total)) throw new Error("Сумма позиций МойСклад не совпадает с суммой чека. Проверьте скидки и услуги.");

  const order = deal.msOrderId ? await ms.getDocument("customerorder", deal.msOrderId) : (await withIdempotency(`ms:${deal.id}:order`, "ms", () => ms.createCustomerOrder({
    organization: org.meta,
    agent: agent.meta,
    store: warehouse.meta,
    name: `Касса #${deal.number}`,
    description: `Продажа из кассы MANSBAND, шоурум ${deal.store}`,
    positions,
  }))).result;
  deal.msOrderId = order.id;
  await deals.persist(deal);

  const demand = deal.msDemandId ? await ms.getDocument("demand", deal.msDemandId) : (await withIdempotency(`ms:${deal.id}:demand`, "ms", () => ms.createDemand({
    organization: org.meta,
    agent: agent.meta,
    store: warehouse.meta,
    orderMeta: order.meta,
    positions,
    description: `Отгрузка по заказу #${deal.number}`,
  }))).result;
  deal.msDemandId = demand.id;
  await deals.persist(deal);

  // Остатки обновляет синхронизация МойСклад; повтор проведения не списывает кэш повторно.
  await processPayments(deal, org.meta, agent.meta, order.meta, who);
  await processCashOuts(deal, org.meta, agent.meta, who);

  for (const target of ["shipment", "order", "return"] as const) {
    const group = photos.filter((p) => p.target === target);
    if (group.length === 0) continue;
    const entityType = target === "order" ? "customerorder" : "demand";
    const entityId = target === "order" ? order.id : demand.id;
    await attachPhotos(entityType, entityId, group);
  }
}

/** Возврат → salesreturn; обмен → salesreturn + отгрузка (demand). Исходную сделку не трогаем. */
async function fulfillReturnOrExchange(deal: Deal, photos: PhotoInput[], who: string): Promise<void> {
  const { org, agent, warehouse } = await resolveMsParty(deal);

  const toPos = (items: Deal["items"]) =>
    items.map((i) => ({ productId: i.productId, qty: i.qty, price: toKopecks(cartLineTotal(i) / i.qty) }));

  const ret = await buildMsPositions(toPos(returnLineItems(deal)));
  let returnId: string | undefined;

  if (ret.positions.length > 0) {
    const doc = deal.msOrderId ? await ms.getDocument("salesreturn", deal.msOrderId) : (await withIdempotency(`ms:${deal.id}:return`, "ms", () => ms.createSalesReturn({
      organization: org.meta,
      agent: agent.meta,
      store: warehouse.meta,
      positions: ret.positions,
      description: `${deal.kind === "exchange" ? "Обмен" : "Возврат"} касса #${deal.number}` +
        (deal.linkedDealNumber ? ` ← заявка #${deal.linkedDealNumber}` : ""),
    }))).result;
    returnId = doc.id;
    deal.msOrderId = doc.id; // зеркало: id возврата МС (отдельного поля нет)
    await deals.persist(deal);
  }

  if (deal.kind === "exchange") {
    const sale = await buildMsPositions(toPos(saleLineItems(deal)));
    if (sale.positions.length > 0) {
      const demand = deal.msDemandId ? await ms.getDocument("demand", deal.msDemandId) : (await withIdempotency(`ms:${deal.id}:exchange-demand`, "ms", () => ms.createDemand({
        organization: org.meta,
        agent: agent.meta,
        store: warehouse.meta,
        positions: sale.positions,
        description: `Обмен · отгрузка касса #${deal.number}`,
      }))).result;
      deal.msDemandId = demand.id;
      await deals.persist(deal);
      await processPayments(deal, org.meta, agent.meta, demand.meta, who);
    }
  }

  // Возврат наличкой / картой консультанта — в расход кассы (и для чистого возврата, и для обмена).
  await processCashOuts(deal, org.meta, agent.meta, who);

  for (const p of photos) {
    const target = p.target ?? "return";
    if (target === "return" && returnId) {
      await attachPhotos("salesreturn", returnId, [p]);
    } else if ((target === "shipment" || target === "order") && deal.msDemandId) {
      await attachPhotos("demand", deal.msDemandId, [p]);
    } else if (deal.amoLeadId) {
      await attachPhotosToLead(deal.amoLeadId, [p]);
    }
  }
}

// Локальный декремент остатков по складу продажи. Минус сохраняем и показываем:
// это сигнал расхождения для консультанта, а не значение, которое можно скрыть.
// Если строки ещё нет (товар не синкнулся) — UPDATE ничего не тронет,
// ближайшая сверка с МойСклад подтянет корректное значение.
async function decrementLocalStock(
  warehouseHref: string,
  items: { productMsId: string; qty: number }[]
): Promise<void> {
  const warehouseMsId = extractIdFromHref(warehouseHref);
  if (!warehouseMsId || items.length === 0) return;
  for (const it of items) {
    if (it.qty <= 0) continue;
    await db
      .update(stock)
      .set({ quantity: sql`${stock.quantity} - ${it.qty}`, updatedAt: new Date() })
      .where(and(eq(stock.productMsId, it.productMsId), eq(stock.warehouseMsId, warehouseMsId)));
  }
}

async function incrementLocalStock(
  warehouseHref: string,
  items: { productMsId: string; qty: number }[]
): Promise<void> {
  const warehouseMsId = extractIdFromHref(warehouseHref);
  if (!warehouseMsId || items.length === 0) return;
  for (const it of items) {
    if (it.qty <= 0) continue;
    await db
      .update(stock)
      .set({ quantity: sql`${stock.quantity} + ${it.qty}`, updatedAt: new Date() })
      .where(and(eq(stock.productMsId, it.productMsId), eq(stock.warehouseMsId, warehouseMsId)));
  }
}

async function processPayments(
  deal: Deal,
  org: ms.MsMeta,
  agent: ms.MsMeta,
  linkMeta: ms.MsMeta | undefined,
  who: string
): Promise<void> {
  const account = await getMsRef("account", "default");
  for (const p of deal.payments) {
    const kind = paymentKind(p.methodId);
    const sum = toKopecks(p.amount);
    if (sum <= 0) continue;

    const [recorded] = await db.select().from(ledger).where(eq(ledger.idempotencyKey, `${deal.number}:${p.id}`)).limit(1);
    if (recorded) {
      if (recorded.amount !== sum || recorded.methodId !== p.methodId) throw new Error("Проведённый платёж нельзя менять. Оформите корректировку.");
      if (kind !== "certificate" && !recorded.msPaymentId) throw new Error("Прежний платёж без документа МойСклад требует сверки");
      if (kind !== "certificate" && recorded.msPaymentId && linkMeta) await ms.ensurePaymentOperation(kind === "cash" ? "cashin" : "paymentin", recorded.msPaymentId, linkMeta);
      continue;
    }
    let msPaymentId: string | undefined;
    try {
      if (kind === "cash") {
        const doc = (await withIdempotency(`ms:${deal.id}:payment:${p.id}`, "ms", () => ms.createCashIn({
          organization: org,
          agent,
          sum,
          orderMeta: linkMeta,
          description: `Касса #${deal.number} (${paymentMethodLabel(p.methodId)})`,
        }))).result;
        msPaymentId = doc.id;
      } else if (kind === "certificate") {
        // оплата сертификатом гасится в ledger/сертификатах, не как денежный платёж МС
      } else {
        const doc = (await withIdempotency(`ms:${deal.id}:payment:${p.id}`, "ms", () => {
          const method = PAYMENT_METHODS.find(m => m.id === p.methodId && (m.kind === "account" || m.kind === "card"));
          if (!method) throw new HttpError(422, "Неизвестный способ безналичной оплаты. Платёж не отправлен в МойСклад.", null);
          return ms.createPaymentIn({
            organization: org,
            agent,
            sum,
            methodLabel: method.label,
            organizationAccount: account?.meta,
            orderMeta: linkMeta,
            description: `Касса #${deal.number} (${method.label})`,
          });
        })).result;
        msPaymentId = doc.id;
      }
    } catch (error) {
      throw error;
    }

    await recordLedger(deal.number, p, kind, msPaymentId, who);
  }
}

/**
 * Списание налички магазина в МойСклад (cashout) + ledger:
 * - сдача «Выдано клиенту» → сумма (сдача − чаевые);
 * - чаевые «Забрал наличкой» (tips без tipsDestination) → сумма чаевых.
 * «Получить от Mansband» не трогает кассу — перевод через Эдвина.
 */
async function processCashOuts(
  deal: Deal,
  org: ms.MsMeta | undefined,
  agent: ms.MsMeta | undefined,
  who: string
): Promise<void> {
  const change = Math.max(0, (deal.paid ?? 0) - Math.max(0, deal.total ?? 0));
  const tips = deal.tips ?? 0;
  const toClient = Math.max(0, change - tips);

  // Раскладка выплат по способам (правки 05.08, п.5). Старые заявки без
  // массивов читаются как одна строка по прежним changeMethodId / tipsMethodId.
  const changeRows = payoutRows(
    deal.changePayouts,
    deal.changeStatus === "issued" ? toClient : 0,
    deal.changeMethodId
  );
  const tipsRows = payoutRows(
    deal.tipsPayouts,
    tips > 0 && !deal.tipsDestination ? tips : 0,
    deal.tipsMethodId
  );
  // Возврат клиенту: часть могли отдать из кассы, часть переводит Эдвин.
  const refundRows = payoutRows(
    deal.returnPayouts,
    deal.returnStatus === "issued" ? refundClientAmount(deal) : 0,
    undefined
  );

  let cashOutRub = 0;
  const parts: string[] = [];
  for (const row of changeRows) {
    if (paymentKind(row.methodId) !== "cash") continue;
    cashOutRub += row.amount;
    parts.push(`сдача клиенту ${row.amount}₽`);
  }
  for (const row of tipsRows) {
    if (paymentKind(row.methodId) !== "cash") continue;
    cashOutRub += row.amount;
    parts.push(`чаевые наличкой ${row.amount}₽`);
  }
  for (const row of refundRows) {
    if (paymentKind(row.methodId) !== "cash") continue;
    cashOutRub += row.amount;
    parts.push(`возврат клиенту ${row.amount}₽`);
  }
  await recordNonCashPayouts(deal, who, {
    change: changeRows.filter((row) => paymentKind(row.methodId) !== "cash"),
    tips: tipsRows.filter((row) => paymentKind(row.methodId) !== "cash"),
    refund: refundRows.filter((row) => paymentKind(row.methodId) !== "cash"),
  });
  if (cashOutRub <= 0) return;

  const target = toKopecks(cashOutRub);
  const previous = await db.select().from(ledger).where(and(eq(ledger.dealNumber, deal.number), eq(ledger.kind, "cash_out")));
  if (!localMode() && previous.some(row => !row.msPaymentId)) throw new Error("У прежней выплаты нет документа МойСклад. Сначала нужна сверка.");
  const recorded = previous.reduce((sum, row) => sum - row.amount, 0);
  if (recorded > target) throw new Error("Нельзя уменьшить уже проведённую выплату без корректировки");
  const sum = target - recorded;
  if (sum === 0) return;
  let msPaymentId: string | undefined;
  if(!localMode()) {
    if(!org || !agent)throw new Error("Не определена организация");
    const doc = (await withIdempotency(`ms:${deal.id}:cashout:${target}`, "ms", () => ms.createCashOut({
      organization: org,
      agent,
      sum,
      description: `Касса #${deal.number}: ${parts.join(", ")}`,
    }))).result;
    msPaymentId = doc.id;
  }

  await db
    .insert(ledger)
    .values({
      dealNumber: deal.number,
      methodId: "cash_out",
      kind: "cash_out",
      amount: -sum, // минус = уход из кассы
      msPaymentId: msPaymentId ?? null,
      idempotencyKey: `${deal.number}:cash_out:${cashOutRub}`,
      createdBy: who,
    })
    .onConflictDoNothing();
}

/**
 * Строки выплаты, которые фактически уходят из кассы магазина. Строка
 * «Переведёт Mansband» здесь не участвует — она попадает в очередь Эдвина.
 * Старые заявки без массива читаются как одна строка.
 */
function payoutRows(
  rows: Payout[] | undefined,
  legacyAmount: number,
  legacyMethodId: string | undefined
): Payout[] {
  if (rows && rows.length > 0) return selfPayouts(rows);
  if (legacyAmount <= 0) return [];
  return [{ methodId: legacyMethodId ?? "cash", amount: legacyAmount }];
}

/**
 * Сдача или чаевые, которые консультант выдал переводом, а не из ящика:
 * в кассу МС это не попадает, но в ledger должно быть видно для сверки.
 */
async function recordNonCashPayouts(
  deal: Deal,
  who: string,
  payout: { change: Payout[]; tips: Payout[]; refund: Payout[] }
): Promise<void> {
  const rows = [
    ...payout.change.map((row) => ({ kind: "change_out", ...row })),
    ...payout.tips.map((row) => ({ kind: "tips_out", ...row })),
    ...payout.refund.map((row) => ({ kind: "refund_out", ...row })),
  ].filter((r) => r.amount > 0);
  for (const [index,row] of rows.entries()) {
    await db
      .insert(ledger)
      .values({
        dealNumber: deal.number,
        methodId: row.methodId,
        kind: row.kind,
        amount: -toKopecks(row.amount),
        idempotencyKey: localMode() ? `payout:${deal.number}:${row.kind}:${index}` : `${deal.number}:${row.kind}:${row.methodId}:${row.amount}`,
        createdBy: who,
      })
      .onConflictDoNothing();
  }
}

async function recordLedger(
  dealNumber: number,
  payment: Payment,
  kind: string,
  msPaymentId: string | undefined,
  who: string
): Promise<void> {
  await db
    .insert(ledger)
    .values({
      dealNumber,
      methodId: payment.methodId,
      kind,
      amount: toKopecks(payment.amount),
      msPaymentId: msPaymentId ?? null,
      idempotencyKey: `${dealNumber}:${payment.id}`,
      createdBy: who,
    })
    .onConflictDoNothing();
}

// Полный writeback: пишет ВСЕ значимые поля заявки в сделку amoCRM (не только
// статус оплаты/ссылки МойСклад) — см. Фазу B плана «MANSBAND касса фиксы».
async function writeback(amoLeadId: number, deal: Deal): Promise<void> {
  try {
    const customFields = await buildLeadCustomFields(deal);
    if (customFields.length) await amo.updateLead(amoLeadId, { customFields });
    await writeKassaLink(amoLeadId, deal.number);
  } catch (error) {
    throw error;
  }
}

/** Финансовый переход и доплата используют тот же возобновляемый процесс, что создание. */
export async function synchronizeFinancialDeal(deal: Deal, who: string, photos?: PhotoInput[]): Promise<Deal> {
  if(localMode()) return deal;
  if (deal.amoEditOutbox) throw Object.assign(new Error("Дождитесь синхронизации предыдущей правки"),{statusCode:409});
  deal.financialSyncRequired = true;
  await deals.persist(deal);
  const fulfill = ["sale", "company", "delivery", "exchange", "refund"].includes(deal.kind)
    && (deal.stage === "Успех" || (deal.kind === "company" && deal.stage === "Товар выдан" && deal.issued === true))
    && (deal.total <= 0 || deal.paid >= deal.total) && (deal.kind !== "company" || deal.issued === true);
  try {
    const saved = await processSale(deal, { fulfill, who, photos });
    saved.financialSyncRequired = false;
    return await deals.markSync(saved, "synced");
  } catch (error) {
    await deals.markSync((await deals.getByNumber(deal.number)) ?? deal, "failed", (error as Error).message);
    throw error;
  }
}


/** Каждая подтверждённая часть возврата имеет собственный документ МС и ключ повтора. */
export async function synchronizeCancellationPayouts(item: import("@kassa/shared").QueueItem):Promise<void>{
  if(localMode())return;
  if(item.metadata?.source!=="money_cancellation" || !item.payouts?.length)return;
  const deal=await deals.getByNumber(item.dealNumber);
  if(!deal?.moneyCancellation || deal.moneyCancellation.queueId!==item.id)throw new Error("Не найдена подтверждённая отмена");
  const {org,agent}=await resolveMsParty(deal);
  const account=await getMsRef("account","default");
  for(const payout of item.payouts){
    const key=`cancellation:${payout.id}`;
    const [entry]=await db.select().from(ledger).where(eq(ledger.idempotencyKey,key));
    if(!entry)throw new Error("Не найдена запись возврата в журнале");
    if(entry.msPaymentId)continue;
    const input={organization:org.meta,agent:agent.meta,sum:toKopecks(payout.amount),description:`Касса #${deal.number}: возврат при отмене, часть ${payout.id}. ${paymentMethodLabel(payout.methodId)}. ${deal.moneyCancellation.reason}`};
    const doc=(await withIdempotency(`ms:${key}`,"ms",()=>paymentKind(payout.methodId)==="cash"?ms.createCashOut(input):ms.createPaymentOut({...input,organizationAccount:paymentKind(payout.methodId)==="account"?account?.meta:undefined}))).result;
    await db.update(ledger).set({msPaymentId:doc.id}).where(eq(ledger.id,entry.id));
  }
}
