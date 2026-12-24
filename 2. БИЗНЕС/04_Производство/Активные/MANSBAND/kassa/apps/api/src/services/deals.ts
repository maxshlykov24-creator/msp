import { checkedSurchargeItems, checkSurchargeTotal } from "./suitPricing.js";
import { checkCheckoutStore } from "./dayStore.js";
import { desc, eq, sql } from "drizzle-orm";
import { atomic, db, sql as pg } from "../db/index.js";
import { deals as dealsTable, amoMeta, users, tasks, auditLog } from "../db/schema.js";
import * as amo from "../clients/amo.js";
import {
  dealEditVersion,
  boardFields,
  visibleLocalDeals,
  AMO_LEAD_FIELDS,
  DEFECT_STICKER_REASONS,
  holdPaymentError,
  defaultHoldUntil,
  AMO_PIPELINE_COMPLAINTS,
  AMO_PIPELINE_SALES,
  AMO_SYSTEM_STATUS_IDS,
  cartLineTotal,
  countSuitsInLines,
  RENTAL_OVERDUE_STAGE,
  RENTAL_SERVICE_PRICE,
  STAGE_ALIASES,
  moscowTodayYmd,
  rentalEndPassed,
  rentalEndYmd,
  nextKassaNumber,
  isTestDeal,
  paymentKindOf,
} from "@kassa/shared";
import type { BoardDeal, Deal, DealKind, FunnelType, Store } from "@kassa/shared";
import { getFieldIdByName } from "./bootstrap.js";
import { broadcast } from "../ws/hub.js";
import { withOperationLock } from "../lib/idempotency.js";
import { localMode, getEnv } from "../env.js";
import { prepareAmoEdit } from "./amoEditQueue.js";
import { KNOWN_TYPED_PIPELINE_IDS, knownTypedPipelineIds, readTypedLead, typedExecutionKind } from "./amoRouting.js";
import { mergeInboundAmoStage } from "./amoStatusPolicy.js";
import { suitPartsByMsIds } from "./catalog.js";
import { redeemDealPayments } from "./certificates.js";
import * as financeQueue from "./queue.js";
import { readAmoEditableFields, buildEditedLeadFields, buildLeadCustomFields, scheduleKassaLinkBackfill } from "./amoMapping.js";

// Системные закрытые статусы amo (общие id для воронок).
const CLOSED_OR_JUNK_STATUS_IDS = new Set([
  142, // Успех
  143, // Провал
]);

// В кассе не тянем/не показываем эти этапы продаж (как считает мама: 107 без них).
const HIDDEN_SALES_STAGE_NAMES = new Set([
  "новая заявка",
  "взято в работу",
  "взята в работу",
  "неразобранное",
]);

/** Успех/Провал в списке кассы — с 1 июня 2026 (МСК). */
const CLOSED_SINCE_UNIX = Math.floor(new Date("2026-06-01T00:00:00+03:00").getTime() / 1000);

// ── Локальное зеркало заявок (то, что знает касса) ──────────────────

/** В кассе у не слива нет этапа «Провал». Старые записи с этим этапом показываем как «Не слив». */
function presentDeal<T extends BoardDeal>(deal: T): T {
  if (deal.kind === "no_sliv" && deal.stage === "Провал") return { ...deal, stage: "Не слив" };
  if (deal.moneyCancellation || deal.kind !== "rental" || deal.rentalReturnedAt || ["returned","closed"].includes(deal.rentalStatus ?? "")) return deal;
  const today = moscowTodayYmd();
  if (deal.stage === "Аренда оплачена" && rentalEndPassed(deal.rentalTo, today)) {
    return { ...deal, stage: RENTAL_OVERDUE_STAGE };
  }
  const end = rentalEndYmd(deal.rentalTo);
  if (deal.stage === RENTAL_OVERDUE_STAGE && end && end >= today) {
    return { ...deal, stage: "Аренда оплачена" };
  }
  return deal;
}

export async function linkedReturns(source: Deal): Promise<Deal[]> {
  const refs = [String(source.number)];
  if (source.amoLeadId) refs.push(String(source.amoLeadId));
  const rows = await pg`select data from deals where data->>'kind' in ('refund','exchange')
    and stage = 'Успех' and data->>'linkedDealNumber' in ${pg(refs)}`;
  return rows.map(row => row.data as Deal);
}

export async function listLocal(): Promise<Deal[]> {
  const rows = await db.select().from(dealsTable).orderBy(desc(dealsTable.number)).limit(500);
  return rows.map((r) => presentDeal(r.data as Deal));
}

/** Номера и amo-id тестовых заявок. Админ видит их, остальные роли нет. */
export async function testDealKeys(): Promise<{ numbers: Set<number>; amoIds: Set<number> }> {
  const numbers = new Set<number>();
  const amoIds = new Set<number>();
  for (const row of await pg`select number,amo_id from removed_test_deals`) {
    numbers.add(row.number);
    if(row.amo_id) amoIds.add(Number(row.amo_id));
  }
  const candidates = await pg<Pick<Deal, "number" | "amoLeadId" | "isTest" | "clientName">[]>`
    select number, amo_lead_id as "amoLeadId", data->'isTest' as "isTest", data->>'clientName' as "clientName"
    from deals where data->>'isTest' = 'true' or lower(data->>'clientName') similar to '%(тест|test)%'`;
  for (const deal of candidates) {
    if (!isTestDeal(deal)) continue;
    numbers.add(deal.number);
    if (deal.amoLeadId) amoIds.add(deal.amoLeadId);
  }
  return { numbers, amoIds };
}

export async function getByNumber(n: number): Promise<Deal | null> {
  const rows = await db.select().from(dealsTable).where(eq(dealsTable.number, n)).limit(1);
  const deal = rows[0]?.data as Deal | undefined;
  return deal ? presentDeal(deal) : null;
}

export async function getByAmoLeadId(amoLeadId: number): Promise<Deal | null> {
  const rows = await db
    .select()
    .from(dealsTable)
    .where(eq(dealsTable.amoLeadId, amoLeadId))
    // Реальная кассовая заявка важнее импортированного зеркала amo.
    .orderBy(sql`case when ${dealsTable.data}->>'id' like 'amo-%' then 1 else 0 end`, desc(dealsTable.number))
    .limit(1);
  const deal = rows[0]?.data as Deal | undefined;
  return deal ? presentDeal(deal) : null;
}

/** Merge descriptive CRM fields without replacing payments, history or item state. */
export async function refreshFieldsFromAmo(deal: Deal, lead: amo.AmoLead): Promise<Deal> {
  if (deal.crmState==="pending" || deal.crmState==="review" || deal.amoEditOutbox || deal.syncStatus === "pending") return deal;
  const fields = await readAmoEditableFields(lead);
  if (Object.entries(fields).every(([key,value]) => (deal as unknown as Record<string,unknown>)[key] === value)) return deal;
  const rows = await pg<{data:Deal}[]>`update deals set data = data || ${JSON.stringify(fields)}::jsonb, updated_at = now()
    where number = ${deal.number} and not (data ? 'moneyCancellation')
    and coalesce(data->>'crmState','') not in ('pending','review') returning data`;
  return rows[0]?.data ?? deal;
}

/** Сериализуем выбор CRM-сделки одного контакта и сразу закрепляем владельца. */
export async function bindAmoLead(
  deal: Deal,
  contactId: number | undefined,
  choose: (claimed: Set<number>) => Promise<number | null>
): Promise<number | null> {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`kassa-amo:${contactId ?? deal.id}`}, 0))`);
    const rows = await tx.select({ number: dealsTable.number, leadId: dealsTable.amoLeadId, data: dealsTable.data })
      .from(dealsTable).where(sql`${dealsTable.amoLeadId} is not null`);
    const claimed = new Set(rows.filter(row => row.number !== deal.number &&
      (row.data as Deal).id !== `amo-${row.leadId}`).map(row => row.leadId!));
    for (const removed of await tx.execute(sql`select amo_id from removed_test_deals where amo_id is not null union select amo_id from removed_test_crm`)) claimed.add(Number(removed.amo_id));
    const leadId = await choose(claimed);
    if (leadId) await tx.update(dealsTable).set({
      amoLeadId: leadId,
      data: sql`jsonb_set(${dealsTable.data}, '{amoLeadId}', to_jsonb(${leadId}::bigint), true)`,
      updatedAt: new Date(),
    }).where(eq(dealsTable.number, deal.number));
    return leadId;
  });
}

/** Имя этапа по id статуса amo (для вебхука). */
export async function stageNameByStatusId(
  statusId: number,
  pipelineId?: number
): Promise<string> {
  const statuses = await statusRows();
  if (pipelineId != null) return stageNameFor(statusId, pipelineId, statuses);
  return statuses.find((s) => s.amoId === statusId)?.name ?? "—";
}

/**
 * Доска устарела после этапа из amo. Прошлый список остаётся на экране,
 * выгрузка идёт в фоне. Обнулять кэш нельзя: следующий /deals тогда ждёт
 * холодные 25–30с, телефон обрывает запрос, и человека выкидывает на вход.
 * Повторный вебхук во время уже идущей выгрузки вторую не ставит.
 */
export function invalidateAmoOpenCache(): void {
  if (amoOpenCache) amoOpenCache.at = 0;
  if (!amoOpenInflight) refreshAmoOpen().catch(() => {});
}

/** Этапы воронки доставки: заявка в кассе становится доставкой. */
const AMO_DELIVERY_STAGES = new Set([
  "Передан на сборку",
  "Собран",
  "Вызван курьер",
  "Отправлен",
  "Доставлен",
  "Не выкуплен",
]);

/**
 * Этапы, по которым колл-менеджер просит отложить товар (созвон 04.09,
 * примечание №1: без кнопок в amo, проброс по этапу). Цепочка перемещения и
 * резерва живёт только у отложки и обещания, поэтому обычная продажа-зеркало
 * на этих этапах становится отложкой.
 */
const AMO_DEFERRED_STAGES = new Set(["Ждет товар", "Товар в магазине"]);

/** Вид заявки по этапу из amoCRM. Возвращает текущий вид, если менять нечего. */
export function kindForAmoStage(stage: string, currentKind: DealKind): DealKind {
  if (currentKind === "company") return currentKind;
  if (AMO_DELIVERY_STAGES.has(stage) && currentKind !== "delivery") return "delivery";
  if (
    AMO_DEFERRED_STAGES.has(stage) &&
    currentKind === "defect"
  ) {
    return "deferred";
  }
  return currentKind;
}

/**
 * Зеркало сделки из amo, если в кассе ещё нет записи по amoLeadId.
 * Номер берётся из последовательности кассы, а не из id сделки amo.
 */
export async function ensureLocalFromAmoLead(lead: amo.AmoLead, stage: string): Promise<Deal> {
  return createAmoStatusMirror(lead, stage);
}

/** Входящий этап amo создаёт заявку с обычным номером кассы. Повтор возвращает ту же строку. */
export async function createAmoStatusMirror(lead: amo.AmoLead, stage: string): Promise<Deal> {
  if (!lead?.id) throw new Error("amo lead без id");
  const existing = await getByAmoLeadId(lead.id);
  if (existing) return existing;
  const occupied = await getByNumber(lead.id);
  if (occupied) {
    throw new Error("Номер заявки совпал с ID другой сделки amoCRM. Автоматическое объединение запрещено.");
  }

  const statuses = await statusRows();
  const storeFieldId = await getFieldIdByName(AMO_LEAD_FIELDS.storeAddress).catch(() => null);
  const contacts = await contactsForLeads([lead]);
  const mapped = await mapLeadToDeal(lead, statuses, storeFieldId, contacts);
  const typed = readTypedLead(lead);
  const kind = typed ? typedExecutionKind(typed, stage, mapped.kind) : kindForAmoStage(stage, mapped.kind);
  const { number: _amoNumber, ...draft } = mapped;
  const reserved = await reserveServerDeal({
    ...draft,
    id: `amo-${lead.id}`,
    amoLeadId: lead.id,
    stage,
    kind,
    ...(typed ? { funnel: typed.funnel } : {}),
    history: [{
      at: new Date().toISOString(),
      who: "amoCRM",
      action: `Зеркало из amoCRM · этап «${stage}»`,
    }],
  }, `amo-mirror:${lead.id}`, { rejectNumber: lead.id });
  if (reserved.duplicate) {
    if (reserved.deal.id.startsWith("amo-") && reserved.deal.syncStatus === "pending") {
      return persist({ ...reserved.deal, syncStatus: "synced", syncError: undefined });
    }
    return reserved.deal;
  }
  return persist({ ...reserved.deal, syncStatus: "synced", syncError: undefined });
}

/**
 * Этап из amo записывается в уже существующую заявку.
 * Позиции, оплаты, документы МойСклад и история не заменяются карточкой amo.
 * Неуспешная прошлая запись в amo и незавершённая правка остаются как есть.
 */
export async function applyInboundAmoStage(
  deal: Deal,
  lead: amo.AmoLead,
  stage: string,
  kind: DealKind
): Promise<{ deal: Deal; changed: boolean }> {
  const fields = await readAmoEditableFields(lead);
  const merged = mergeInboundAmoStage(deal, fields, stage, kind);
  if (deal.id === `amo-${lead.id}` && !deal.moneyCancellation && !deal.amoEditOutbox && deal.syncStatus !== "failed") {
    const store = storeFromLead(lead, await getFieldIdByName(AMO_LEAD_FIELDS.storeAddress));
    if (store !== deal.store) {
      merged.deal = { ...merged.deal, store, storeAddress: store === "Не определён" ? undefined : store };
      merged.changed = true;
    }
  }
  if (!merged.changed) return merged;
  if(localMode())return atomic(async()=>{
    const [row]=await pg`select data from deals where number=${deal.number} for update`;
    const fresh=row?.data as Deal|undefined;
    if(!fresh || fresh.crmState==="pending" || fresh.crmState==="review" ||
        JSON.stringify(fresh.history)!==JSON.stringify(deal.history) || fresh.localPostedAt!==deal.localPostedAt)
      return {deal:fresh??deal,changed:false};
    return {deal:await persist(merged.deal),changed:true};
  });
  return { deal: await persist(merged.deal), changed: true };
}

// Резолв по ссылке с фронта: это может быть number (строкой) или Deal.id (строка).
export async function resolve(ref: string): Promise<Deal | null> {
  const asNum = Number(ref);
  if (Number.isInteger(asNum) && String(asNum) === ref) {
    const byNum = await getByNumber(asNum);
    if (byNum) return byNum;
  }
  const [row] = await pg<{ data: Deal }[]>`select data from deals where data->>'id' = ${ref} order by number desc limit 1`;
  return row ? presentDeal(row.data) : null;
}

/** postgres.js не принимает undefined в jsonb — вычищаем перед записью. */
function dealForDb(deal: Deal): Deal {
  return JSON.parse(JSON.stringify(deal)) as Deal;
}

/** «Аренда оплачена» с вышедшим сроком → «Аренда просрочена». В amoCRM этап не пишем: такого статуса там нет. */
export async function markRentalOverdue(deal: Deal): Promise<Deal> {
  if (deal.moneyCancellation || deal.kind !== "rental" || deal.rentalReturnedAt || ["returned","closed"].includes(deal.rentalStatus ?? "") || deal.stage !== "Аренда оплачена" || !rentalEndPassed(deal.rentalTo)) return deal;
  const updated: Deal = {
    ...deal,
    stage: RENTAL_OVERDUE_STAGE,
    history: [
      ...(deal.history ?? []),
      {
        at: new Date().toISOString(),
        who: "Касса (авто)",
        action: "Этап изменён: Аренда оплачена → Аренда просрочена · Срок аренды вышел",
      },
    ],
  };
  await persist(updated);
  broadcast("deal.stage_changed", { number: deal.number, stage: updated.stage });
  return updated;
}

export async function persist(deal: Deal, acceptCertificatePayments = false): Promise<Deal> {
  const data = dealForDb(deal);
  async function save(executor: Pick<typeof db, "insert">) {
    const saved = await executor
      .insert(dealsTable)
      .values({
        number: data.number,
        amoLeadId: data.amoLeadId ?? null,
        msOrderId: data.msOrderId ?? null,
        msDemandId: data.msDemandId ?? null,
        data: data as object,
        stage: data.stage,
        paymentStatus: data.paymentStatus ?? null,
        idempotencyKey: data.idempotencyKey ?? data.id,
        syncStatus: data.syncStatus ?? "pending",
        syncError: data.syncError ?? null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: dealsTable.number,
        set: {
          amoLeadId: data.amoLeadId ?? null,
          msOrderId: data.msOrderId ?? null,
          msDemandId: data.msDemandId ?? null,
          data: data as object,
          stage: data.stage,
          paymentStatus: data.paymentStatus ?? null,
          syncStatus: data.syncStatus ?? "pending",
          syncError: data.syncError ?? null,
          updatedAt: new Date(),
        },
        setWhere: sql`not (${dealsTable.data} ? 'moneyCancellation')`,
      }).returning({number:dealsTable.number});
    if (!saved.length) throw Object.assign(new Error("По заявке подтверждена денежная отмена. Дальнейшая продажа или изменение оплаты запрещены"),{statusCode:409});
  }
  if (acceptCertificatePayments && !data.isTest && data.payments.some(payment => paymentKindOf(payment.methodId) === "certificate")) {
    await db.transaction(async tx => {
      await save(tx);
      await redeemDealPayments(data, tx);
    });
  } else {
    await save(db);
  }
  return data;
}

/** Резервирует серверный номер и ключ до внешних API. Повтор возвращает исходный результат. */
export async function reserveServerDeal(
  requested: Omit<Deal, "number" | "createdAt"> & { createdAt?: string },
  idempotencyKey: string,
  options?: { checkoutUserId?: string; checkoutDay?: string; rejectNumber?: number; saveJob?: { actorId: string; who: string; role: string; photos: unknown[]; fulfill: boolean } }
): Promise<{ deal: Deal; duplicate: boolean }> {
  // Группировка читает каталог отдельным запросом до блокировки нумератора.
  // Сохранённый чек при повторе возвращаем с первоначальными ценами.
  if (options?.checkoutUserId && (requested.items.length >= 2 || requested.suitSurcharge != null)) {
    const [prior] = await db.select({ data: dealsTable.data }).from(dealsTable)
      .where(eq(dealsTable.idempotencyKey, idempotencyKey)).limit(1);
    if (prior) return { deal: prior.data as Deal, duplicate: true };
    const items = await checkedSurchargeItems(requested.kind, requested.items, requested.suitSurcharge);
    requested = { ...requested, items };
    checkSurchargeTotal(requested);
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(77194201)`);
    const existing = await tx
      .select()
      .from(dealsTable)
      .where(eq(dealsTable.idempotencyKey, idempotencyKey))
      .limit(1);
    if (existing[0]) return { deal: existing[0].data as Deal, duplicate: true };

    if (options?.checkoutDay && options.checkoutDay !== moscowTodayYmd()) throw Object.assign(new Error("Начался новый день. Подтвердите магазин перед сохранением."), {statusCode:409});
    if (options?.checkoutUserId) {
      await checkCheckoutStore(tx, options.checkoutUserId, requested);
      requested.storeAddress = requested.store;
    }

    const removed = await tx.execute(sql`select 1 from removed_test_deals where operation_key = ${idempotencyKey}
      or amo_id = ${requested.amoLeadId ?? null} union all select 1 from removed_test_crm where amo_id=${requested.amoLeadId ?? null} limit 1`);
    if (removed.length) throw Object.assign(new Error("Тестовая заявка удалена"), {statusCode:410});
    const [seq] = await tx.execute(sql`select greatest(nextval('kassa_deal_number_seq'),
      coalesce((select max(number) from deals),0)::bigint+1) as number`);
    const number = Number(seq!.number);
    await tx.execute(sql`select setval('kassa_deal_number_seq', ${number}, true)`);
    if (options?.rejectNumber != null && number === options.rejectNumber) {
      throw new Error("Номер кассы совпал с id сделки amoCRM");
    }
    const deal: Deal = {
      ...requested,
      id: requested.id || idempotencyKey,
      idempotencyKey,
      number,
      createdAt: requested.createdAt ?? new Date().toISOString(),
      syncStatus: "pending",
    };
    await tx.insert(dealsTable).values({
      number,
      amoLeadId: deal.amoLeadId ?? null,
      msOrderId: deal.msOrderId ?? null,
      msDemandId: deal.msDemandId ?? null,
      data: deal as object,
      stage: deal.stage,
      paymentStatus: deal.paymentStatus ?? null,
      idempotencyKey,
      syncStatus: "pending",
    });
    const reason = DEFECT_STICKER_REASONS[deal.kind];
    if (reason && options?.checkoutUserId) {
      const [actor] = await tx.select({ id: users.id, name: users.name }).from(users)
        .where(eq(users.id, options.checkoutUserId));
      if (!actor) throw new Error("Сотрудник не найден");
      const title = `Отвесить костюм. На стикере указать номер заявки №${number} и причину: ${reason}.`;
      const [task] = await tx.insert(tasks).values({
        kind: "defect_sticker", title, dealNumber: number, store: deal.store,
        assigneeRole: "consultant", createdBy: "Касса (авто)",
        idempotencyKey: `defect_sticker:${deal.id}`,
        metadata: { assigneeUserId: actor.id, assigneeName: actor.name, dealKindLabel: reason },
      }).returning({ id: tasks.id });
      await tx.insert(auditLog).values({
        actorName: "Касса (авто)", actorRole: "system", source: "auto",
        action: `Создана задача «${title}»`, entityType: "task", entityId: task!.id,
        metadata: { kind: "defect_sticker", dealNumber: number, trigger: actor.name },
      });
    }
    if (options?.saveJob) {
      const job = options.saveJob;
      await tx.execute(sql`insert into deal_save_jobs(deal_number,actor_id,actor_name,actor_role,photos,fulfill)
        values (${number},${job.actorId},${job.who},${job.role},${JSON.stringify(job.photos)}::jsonb,${job.fulfill})`);
    }
    if (!deal.isTest) await redeemDealPayments(deal, tx);
    return { deal, duplicate: false };
  });
}

export async function markSync(
  deal: Deal,
  status: "pending" | "synced" | "failed",
  error?: string
): Promise<Deal> {
  const updated = { ...deal, syncStatus: status, syncError: error };
  return persist(updated);
}

export function assertEditVersion(deal: Deal, expected?: Record<string,string>) {
  if (expected === undefined) return;
  const current = dealEditVersion(deal);
  const changed = Object.keys(current).filter(key => expected?.[key] !== current[key]);
  if (changed.length) throw Object.assign(new Error("Заявка изменилась. Проверьте поля: " + changed.join(", ")), {statusCode:409});
}

export async function updateDealFields(
  ref: string,
  patch: Partial<Deal> & { reason?: string },
  who: string,
  expectedVersion?: Record<string,string>
): Promise<Deal | null> {
  const current = await resolve(ref);
  if (!current) return null;
  return withOperationLock(`amo-sync:${current.amoLeadId ?? current.id}`, () => updateDealFieldsLocked(ref, patch, who, expectedVersion));
}

async function updateDealFieldsLocked(
  ref: string,
  patch: Partial<Deal> & { reason?: string },
  who: string,
  expectedVersion?: Record<string,string>
): Promise<Deal | null> {
  const deal = await resolve(ref);
  if (!deal) return null;
  assertEditVersion(deal, expectedVersion);
  if(deal.moneyCancellation)throw Object.assign(new Error("По заявке подтверждена денежная отмена"),{statusCode:409});
  const { reason, ...fields } = patch;
  const nextStage = fields.stage ?? deal.stage;
  if ((deal.stage !== nextStage || fields.reservedUntil !== undefined && fields.reservedUntil !== deal.reservedUntil)
      && ["Ждет товар", "Товар в пути", "Товар в магазине", "Товар отложен"].includes(nextStage)) {
    await requireDealStore(deal);
  }
  // The first queue release accepts descriptive edits only. Financial and workflow
  // mutations must finish through their existing synchronous handlers.
  const descriptive = new Set(["consultant", "purpose", "channel", "comment", "referredBy", "callManager"]);
  const queueEdit = !localMode() && getEnv().AMOCRM_ASYNC_EDITS === "true" && Object.entries(fields).every(([key,value]) => descriptive.has(key) || JSON.stringify((deal as unknown as Record<string,unknown>)[key])===JSON.stringify(value)) &&
    !["Успех", "Сертификат оплачен", "Аренда оплачена"].includes(nextStage) && !deal.financialSyncRequired;
  if (!queueEdit && deal.amoEditOutbox) throw Object.assign(new Error("Дождитесь синхронизации предыдущей правки"), {statusCode:409});
  const updated: Deal = {
    ...deal,
    ...fields,
    stage: nextStage,
    completedAt: nextStage === "Успех" ? deal.completedAt ?? new Date().toISOString() : deal.completedAt,
    history: [
      ...(deal.history ?? []),
      {
        at: new Date().toISOString(),
        who,
        action:
          nextStage !== deal.stage
            ? `Этап изменён: ${deal.stage} → ${nextStage}${reason ? ` · Причина: ${reason}` : ""}`
            : `Заявка обновлена${reason ? ` · ${reason}` : ""}`,
      },
    ],
  };
  if(localMode())return saveLocalChange(updated,deal,who);
  if(updated.stage === "Сертификат оплачен" && deal.stage !== updated.stage && (updated.kind === "cert_digital" || updated.kind === "cert_plastic")) {
    const {issueCertificateIfNeeded}=await import("./sale.js");await issueCertificateIfNeeded(updated);
  }
  if (queueEdit) await prepareAmoEdit(updated, deal);
  await persist(updated, fields.payments !== undefined);
  const { cancelObsoleteStageTasks } = await import("./taskFlow.js");
  await cancelObsoleteStageTasks(updated, who);
  if (!queueEdit) await syncEditedDealToAmo(updated, nextStage !== deal.stage, deal);
  broadcast("deal.updated", { number: deal.number });
  return updated;
}

export async function updateStage(
  ref: string,
  stage: string,
  who: string,
  patch?: {
    meetingDate?: string;
    issued?: boolean;
    reason?: string;
    /** Не писать этап обратно в amo (входящий webhook). */
    skipAmoWriteback?: boolean;
    kind?: DealKind;
  }
): Promise<Deal | null> {
  const deal = await resolve(ref);
  if (!deal) return null;
  if(deal.moneyCancellation)throw Object.assign(new Error("По заявке подтверждена денежная отмена"),{statusCode:409});
  if (!patch?.skipAmoWriteback && deal.stage !== stage &&
      ["Ждет товар", "Товар в пути", "Товар в магазине", "Товар отложен"].includes(stage)) {
    await requireDealStore(deal);
  }
  if (stage === "Товар отложен") {
    const error = holdPaymentError(deal.paid);
    if (error) throw new Error(error);
  }
  const updated: Deal = {
    ...deal,
    stage,
    completedAt: stage === "Успех" ? deal.completedAt ?? new Date().toISOString() : deal.completedAt,
    kind: patch?.kind ?? deal.kind,
    reservedUntil: stage === "Товар отложен" && deal.stage !== stage ? defaultHoldUntil(deal.paid) : deal.reservedUntil,
    meetingDate: patch?.meetingDate ?? deal.meetingDate,
    issued: patch?.issued ?? deal.issued,
    history: [
      ...(deal.history ?? []),
      {
        at: new Date().toISOString(),
        who,
        action: `Этап изменён: ${deal.stage} → ${stage}${patch?.reason ? ` · Причина: ${patch.reason}` : ""}`,
      },
    ],
  };
  if(localMode() && !patch?.skipAmoWriteback)return saveLocalChange(updated,deal,who);
  if(updated.stage === "Сертификат оплачен" && deal.stage !== updated.stage && (updated.kind === "cert_digital" || updated.kind === "cert_plastic")) {
    const {issueCertificateIfNeeded}=await import("./sale.js");await issueCertificateIfNeeded(updated);
  }
  await persist(updated);
  const { cancelObsoleteStageTasks } = await import("./taskFlow.js");
  await cancelObsoleteStageTasks(updated, who);
  if (!patch?.skipAmoWriteback) await syncEditedDealToAmo(updated, true, deal);
  broadcast("deal.stage_changed", { number: deal.number, stage });
  return updated;
}

/** Локальная правка обязана обновить бюджет и поля CRM либо явно сообщить о сбое. */
async function syncEditedDealToAmo(deal: Deal, stageChanged: boolean, before?: Deal): Promise<void> {
  if (!deal.amoLeadId) return;
  try {
    const statusId = stageChanged ? await resolveStatusId(deal.amoLeadId, deal.stage) : undefined;
    if (stageChanged && !statusId) throw new Error("Этап не найден в amoCRM");
    const customFields = before ? await buildEditedLeadFields(deal, before) : await buildLeadCustomFields(deal);
    await amo.updateLead(deal.amoLeadId, { statusId: statusId ?? undefined, price: !before || before.total !== deal.total ? Math.abs(deal.total) : undefined, customFields });
    // Сбой именно редактирования можно снять успешным повтором без проведения продажи.
    if (deal.syncError?.startsWith("amo-edit:")) {
      Object.assign(deal, await markSync(deal, "synced"));
    }
  } catch (error) {
    await markSync(deal, "failed", `amo-edit:${(error as Error).message}`);
    throw new Error(`Заявка №${deal.number} сохранена в кассе, но не синхронизирована с amoCRM. Повторите сохранение.`);
  }
}

export type ConvertKindPatch = {
  kind: "sale" | "company" | "rental" | "delivery" | "deferred" | "promise";
  deliveryCity?: string;
  companyName?: string;
  managerName?: string;
  managerPhone?: string;
  atelierAmount?: number;
  deliveryAmount?: number;
  closingDocumentsRequired?: boolean;
  issued?: boolean;
  rentalFrom?: string;
  rentalTo?: string;
  issueDate?: string;
  returnDate?: string;
};

/**
 * Отложку или обещание проводят как продажу / компанию / аренду (п.1.1 правок 10.08).
 * Номер и общие данные сохраняются; для компании/аренды дописываются обязательные
 * поля как при создании. Аванс отложки остаётся предоплатой.
 */
export async function convertDealKind(
  ref: string,
  patch: ConvertKindPatch,
  who: string
): Promise<Deal | null> {
  const deal = await resolve(ref);
  if (!deal) return null;
  if(deal.moneyCancellation)throw Object.assign(new Error("По заявке подтверждена денежная отмена"),{statusCode:409});
  const nextKind = patch.kind;
  if (deal.kind === nextKind) return deal;

  // Обратно в отложку или обещание: номер и уже заполненные поля продажи остаются.
  if (nextKind === "deferred" || nextKind === "promise") {
    const updated: Deal = {
      ...deal,
      kind: nextKind,
      history: [
        ...(deal.history ?? []),
        {
          at: new Date().toISOString(),
          who,
          action: `Тип изменён: ${DEAL_KIND_TITLE[deal.kind] ?? deal.kind} → ${DEAL_KIND_TITLE[nextKind]}`,
        },
      ],
    };
    if(localMode())return saveLocalChange(updated,deal,who);
    await persist(updated);
    if (deal.amoLeadId) {
      await amo
        .addLeadNote(deal.amoLeadId, `Касса: тип заявки изменён на «${DEAL_KIND_TITLE[nextKind]}»`)
        .catch(() => {});
    }
    broadcast("deal.updated", { number: deal.number });
    return updated;
  }

  if (nextKind === "delivery") {
    if (!patch.deliveryCity?.trim()) throw new Error("Укажите город получателя");
    if (!deal.clientName?.trim() || !deal.clientPhone?.trim()) throw new Error("Укажите имя и телефон получателя в заявке");
  }
  if (nextKind === "sale" || nextKind === "company" || nextKind === "delivery") {
    if (!deal.items?.length) throw new Error("В заявке нет товаров — добавьте позиции перед сменой типа");
  }
  if (nextKind === "rental" && !deal.items?.length && !patch.rentalFrom) {
    throw new Error("Укажите комплект и сроки аренды");
  }

  let items = deal.items ?? [];
  if (nextKind === "rental" && !items.some((it) => it.productId === "rent")) {
    const suitParts = await suitPartsByMsIds(items.map((it) => it.productId));
    const { suits } = countSuitsInLines(items.filter((it) => !it.isReturn).map((it) => ({
      qty: it.qty,
      part: suitParts.get(it.productId)?.part ?? null,
      variation: suitParts.get(it.productId)?.variation ?? null,
    })));
    items = [
      { productId: "rent", name: "Аренда комплекта", price: RENTAL_SERVICE_PRICE, qty: Math.max(1, suits) },
      ...items.map((it) => ({ ...it, noPrice: true, price: it.noPrice ? it.price : 0 })),
    ];
  }
  const rentLine = items.find((it) => it.productId === "rent");
  const total = nextKind === "rental" && rentLine ? cartLineTotal(rentLine) : deal.total;

  const stage = convertedStage(deal.stage, nextKind);
  const atelierAmount = patch.atelierAmount ?? deal.atelierAmount;
  const updated: Deal = {
    ...deal,
    kind: nextKind,
    ...(nextKind === "rental" ? { suitSurcharge: undefined } : {}),
    funnel: nextKind === "delivery" ? "online" : deal.funnel,
    ...(nextKind === "delivery" ? { deliveryCity: patch.deliveryCity!.trim(), recipientName: deal.clientName, recipientPhone: deal.clientPhone } : {}),
    stage,
    items,
    total,
    // Авторство (созвон 20.08): отложка консультанта остаётся его продажей —
    // непустое поле не трогаем. Отложка колл-менеджера до продажи не принадлежит
    // никому — продавцом становится тот, кто провёл конвертацию.
    consultant: deal.consultant?.trim() ? deal.consultant : who,
    reservedUntil: deal.reservedUntil,
    deferredUntil: deal.deferredUntil,
    ...(nextKind === "company"
      ? {
          companyName: patch.companyName?.trim() || deal.companyName,
          managerName: patch.managerName?.trim() || deal.managerName,
          managerPhone: patch.managerPhone?.trim() || deal.managerPhone,
          atelierAmount: atelierAmount || undefined,
          deliveryAmount: patch.deliveryAmount ?? deal.deliveryAmount,
          closingDocumentsRequired: patch.closingDocumentsRequired ?? deal.closingDocumentsRequired ?? false,
          issued: patch.issued ?? deal.issued ?? false,
          // Как при создании компании — Эдвину сразу «Выставить счет».
          invoiceStatus: deal.invoiceStatus === "paid" ? "paid" : deal.invoiceNo ? "awaiting_payment" : "draft",
          documentsStatus: deal.documentsStatus ?? "pending",
          atelierStatus:
            (atelierAmount ?? 0) > 0 ? deal.atelierStatus ?? "pending" : undefined,
        }
      : {}),
    ...(nextKind === "rental"
      ? {
          rentalFrom: patch.rentalFrom || deal.rentalFrom,
          rentalTo: patch.rentalTo || deal.rentalTo,
          issueDate: patch.issueDate || deal.issueDate,
          returnDate: patch.returnDate || deal.returnDate,
          rentalStatus:
            deal.paid >= total && total > 0
              ? "paid"
              : deal.rentalStatus ?? "reserved",
          photoAttached: true,
        }
      : {}),
    history: [
      ...(deal.history ?? []),
      {
        at: new Date().toISOString(),
        who,
        action: `Тип изменён: ${DEAL_KIND_TITLE[deal.kind] ?? deal.kind} → ${DEAL_KIND_TITLE[nextKind]}`,
      },
    ],
  };

  if(localMode())return saveLocalChange(updated,deal,who);
  if(updated.stage === "Сертификат оплачен" && deal.stage !== updated.stage && (updated.kind === "cert_digital" || updated.kind === "cert_plastic")) {
    const {issueCertificateIfNeeded}=await import("./sale.js");await issueCertificateIfNeeded(updated);
  }
  await persist(updated);
  if (deal.amoLeadId && updated.stage !== deal.stage) {
    const statusId = await resolveStatusId(deal.amoLeadId, updated.stage);
    if (statusId) await amo.updateLead(deal.amoLeadId, { statusId }).catch(() => {});
    await amo
      .addLeadNote(deal.amoLeadId, `Касса: тип заявки изменён на «${DEAL_KIND_TITLE[nextKind]}»`)
      .catch(() => {});
  }
  broadcast("deal.updated", { number: deal.number });
  return updated;
}

/**
 * Товарные этапы есть во всех целевых воронках — сохраняем.
 * Компания без товарного этапа → «Товар отложен» (как при создании + счёт Эдвину).
 */
function convertedStage(stage: string, nextKind: "sale" | "company" | "rental" | "delivery"): string {
  if (nextKind === "delivery") return "Передан на сборку";
  const shared = ["Дано обещание", "Ждет товар", "Товар в пути", "Товар в магазине", "Товар отложен"];
  if (shared.includes(stage)) return stage;
  return {
    sale: "Хочет прийти",
    company: "Товар в магазине",
    rental: "Аренда оплачена",
  }[nextKind];
}

const DEAL_KIND_TITLE: Record<string, string> = {
  deferred: "Отложка",
  promise: "Обещание",
  sale: "Продажа",
  delivery: "Онлайн-продажа",
  company: "Продажа компании",
  rental: "Аренда",
};

/**
 * Конвейер продажи компании (п.9): Эдвин ставит счёт и оплату, Миша — документы
 * и оплату ателье. Этап воронки двигается автоматически по последнему событию.
 */
export async function updateCompanyStatus(
  ref: string,
  patch: {
    invoiceNo?: string;
    invoiceDate?: string;
    invoiceStatus?: Deal["invoiceStatus"];
    documentsStatus?: Deal["documentsStatus"];
    atelierStatus?: Deal["atelierStatus"];
  },
  who: string
): Promise<Deal | null> {
  const deal = await resolve(ref);
  if (!deal) return null;
  const merged: Deal = { ...deal, ...patch };
  // Дата внесения в кассу — автоматическая и неизменяемая (правки 10.08, п.8).
  if (patch.invoiceNo !== undefined && !merged.invoiceEnteredAt) {
    merged.invoiceEnteredAt = new Date().toISOString().slice(0, 10);
  }
  const nextStage =
    merged.documentsStatus === "handed"
      ? "Документы переданы"
      : merged.documentsStatus === "ready"
        ? "Документы готовы"
        : merged.invoiceStatus === "paid"
          ? "Оплачено"
          : merged.invoiceNo
            ? "Счет выставлен"
            : deal.stage;
  const actions = Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${String(value)}`);
  const updated: Deal = {
    ...merged,
    stage: deal.stage === "Успех" || deal.stage === "Провал" ? deal.stage : nextStage,
    history: [
      ...(deal.history ?? []),
      { at: new Date().toISOString(), who, action: `Продажа компании — ${actions.join(", ")}` },
    ],
  };
  if(localMode())return atomic(async()=>{
    const saved=await saveLocalChange(updated,deal,who);
    await advanceCompanyQueue(saved,patch,who);
    return saved;
  });
  await persist(updated);
  if (deal.amoLeadId && updated.stage !== deal.stage) {
    const statusId = await resolveStatusId(deal.amoLeadId, updated.stage);
    if (statusId) await amo.updateLead(deal.amoLeadId, { statusId }).catch(() => {});
  }
  await advanceCompanyQueue(updated, patch, who);
  broadcast("deal.updated", { number: deal.number });
  broadcast("queue.updated", {});
  return updated;
}

/**
 * Цепочка задач по продаже компании: закрываем текущий шаг и заводим ровно
 * следующий (правки владельца 10.08.2026, пп.8–9). Одна активная задача —
 * иначе Миша видит три штуки сразу и не понимает, что делать первым.
 */
async function advanceCompanyQueue(
  deal: Deal,
  patch: {
    invoiceNo?: string;
    invoiceStatus?: Deal["invoiceStatus"];
    documentsStatus?: Deal["documentsStatus"];
    atelierStatus?: Deal["atelierStatus"];
  },
  who: string
): Promise<void> {
  const company = deal.companyName?.trim() || deal.clientName;
  const due = Math.max(0, deal.total - deal.paid);
  const common = {
    dealNumber: deal.number,
    client: company,
    status: "pending" as const,
    metadata: {
      source: "deal",
      invoiceNo: deal.invoiceNo,
      invoiceDate: deal.invoiceDate,
      invoiceEnteredAt: deal.invoiceEnteredAt,
      consultant: deal.consultant,
      companyName: deal.companyName,
      buyerName: deal.clientName,
      dealTotal: deal.total,
      dealPaid: deal.paid,
    },
  };

  // «Счёт выставлен» → сразу «Проверить оплату» (созвон 10.08: не ждать следующий день —
  // оплату могут закрыть в тот же день).
  if (patch.invoiceNo !== undefined && deal.invoiceStatus !== "paid") {
    await financeQueue.closeQueueByDeal(deal.number, "invoice", who);
    await financeQueue.addQueue({
      ...common,
      kind: "invoice_check",
      amount: due,
      destination: deal.invoiceNo ?? company,
    });
  }

  // Счёт оплачен → Мише сразу все шаги цепочки (доступны по очереди в UI).
  if (patch.invoiceStatus === "paid") {
    await financeQueue.closeQueueByDeal(deal.number, "invoice", who);
    await financeQueue.closeQueueByDeal(deal.number, "invoice_check", who);
    await financeQueue.enqueueMishaChain(deal, who);
  }

  // Закрываем текущий шаг; следующие задачи уже созданы при оплате счёта.
  if (patch.documentsStatus === "ready") {
    await financeQueue.closeQueueByDeal(deal.number, "documents", who);
  }

  if (patch.documentsStatus === "handed") {
    await financeQueue.closeQueueByDeal(deal.number, "documents_hand", who);
  }

  if (patch.atelierStatus === "paid") {
    await financeQueue.closeQueueByDeal(deal.number, "atelier", who);
  }
}

/**
 * Откат статуса заявки при возврате задачи Эдвина/Миши из «закрыто».
 * Очередь уже переоткрыта — здесь только зеркало в карточке, без advanceCompanyQueue.
 */
export async function revertCompanyStep(
  dealNumber: number,
  kind: string,
  who: string
): Promise<Deal | null> {
  const deal = await getByNumber(dealNumber);
  if (!deal) return null;

  const patch: Partial<Deal> = {};
  if (kind === "documents") patch.documentsStatus = "pending";
  else if (kind === "documents_hand") patch.documentsStatus = "ready";
  else if (kind === "atelier") patch.atelierStatus = "pending";
  else if (kind === "invoice_check") patch.invoiceStatus = "awaiting_payment";
  else if (kind === "invoice" && deal.invoiceStatus !== "paid") patch.invoiceStatus = "draft";
  else return deal;

  const merged: Deal = { ...deal, ...patch };
  const nextStage =
    merged.documentsStatus === "handed"
      ? "Документы переданы"
      : merged.documentsStatus === "ready"
        ? "Документы готовы"
        : merged.invoiceStatus === "paid"
          ? "Оплачено"
          : merged.invoiceNo
            ? "Счет выставлен"
            : deal.stage;

  const updated: Deal = {
    ...merged,
    stage: deal.stage === "Успех" || deal.stage === "Провал" ? deal.stage : nextStage,
    history: [
      ...(deal.history ?? []),
      { at: new Date().toISOString(), who, action: `Вернули задачу «${kind}» в работу` },
    ],
  };
  if(localMode())return saveLocalChange(updated,deal,who);
  if(updated.stage === "Сертификат оплачен" && deal.stage !== updated.stage && (updated.kind === "cert_digital" || updated.kind === "cert_plastic")) {
    const {issueCertificateIfNeeded}=await import("./sale.js");await issueCertificateIfNeeded(updated);
  }
  await persist(updated);
  if (deal.amoLeadId && updated.stage !== deal.stage) {
    const statusId = await resolveStatusId(deal.amoLeadId, updated.stage);
    if (statusId) await amo.updateLead(deal.amoLeadId, { statusId }).catch(() => {});
  }
  broadcast("deal.updated", { number: deal.number });
  return updated;
}

/**
 * Выдача клиенту по продаже компании: товар и закрывающие документы отмечает
 * консультант из карточки заявки. Документы можно передать только после того,
 * как Миша отметил их готовыми; товар и документы часто забирают порознь.
 */
export async function handoverCompany(
  ref: string,
  patch: { issued?: boolean; documentsHanded?: boolean },
  who: string
): Promise<Deal | null> {
  const deal = await resolve(ref);
  if (!deal) return null;
  const documentsStatus = patch.documentsHanded ? "handed" : deal.documentsStatus;
  const actions: string[] = [];
  if (patch.issued) actions.push("товар выдан");
  if (patch.documentsHanded) actions.push("документы переданы");
  const updated: Deal = {
    ...deal,
    issued: patch.issued ?? deal.issued,
    documentsStatus,
    history: [
      ...(deal.history ?? []),
      { at: new Date().toISOString(), who, action: `Выдача клиенту — ${actions.join(", ")}` },
    ],
  };
  if(localMode())return saveLocalChange(updated,deal,who);
  await persist(updated);
  broadcast("deal.updated", { number: deal.number });
  return updated;
}

export async function addComment(ref: string, text: string, who: string): Promise<Deal | null> {
  const deal = await resolve(ref);
  if (!deal) return null;
  const updated: Deal = {
    ...deal,
    history: [...(deal.history ?? []), { at: new Date().toISOString(), who, action: `Комментарий: ${text}` }],
  };
  if(localMode())return saveLocalChange(updated,deal,who);
  if(updated.stage === "Сертификат оплачен" && deal.stage !== updated.stage && (updated.kind === "cert_digital" || updated.kind === "cert_plastic")) {
    const {issueCertificateIfNeeded}=await import("./sale.js");await issueCertificateIfNeeded(updated);
  }
  await persist(updated);
  if (deal.amoLeadId) await amo.addLeadNote(deal.amoLeadId, text).catch(() => {});
  broadcast("deal.updated", { number: deal.number });
  return updated;
}

function normalizeStageName(name: string): string {
  return name.toLowerCase().trim().replace(/ё/g, "е").replace(/\s+/g, " ");
}

export async function resolveStatusId(leadId: number, stageNameStr: string): Promise<number | null> {
  const lead = await amo.getLead(leadId);
  if (!lead) return null;
  const rows = await db.select().from(amoMeta).where(eq(amoMeta.kind, "status"));
  const sameP = rows.filter((r) => r.parentId === lead.pipeline_id);
  // Точное имя + алиасы (без includes — иначе легко попасть не в тот этап).
  for (const candidate of [stageNameStr, ...(STAGE_ALIASES[stageNameStr] ?? [])]) {
    const needle = normalizeStageName(candidate);
    const exact = sameP.find((r) => normalizeStageName(r.name) === needle);
    if (exact?.amoId) return exact.amoId;
  }
  return AMO_SYSTEM_STATUS_IDS[normalizeStageName(stageNameStr)] ?? null;
}

// ── Чтение из amoCRM (реальные заявки для экрана «Заявки») ───────────

type StatusRow = { amoId: number; name: string; parentId: number | null; payload: unknown };

async function statusRows(): Promise<StatusRow[]> {
  const rows = await db.select().from(amoMeta).where(eq(amoMeta.kind, "status"));
  return rows.map((r) => ({
    amoId: r.amoId,
    name: r.name,
    parentId: r.parentId,
    payload: r.payload,
  }));
}

function isJunkStatus(s: StatusRow): boolean {
  if (CLOSED_OR_JUNK_STATUS_IDS.has(s.amoId)) return true;
  const name = s.name.toLowerCase();
  if (name === "успех" || name === "провал" || name === "неразобранное") return true;
  const payload = s.payload as { type?: number } | null;
  if (payload && typeof payload === "object" && payload.type === 1) return true;
  return false;
}

function isClosedStatus(s: StatusRow): boolean {
  if (CLOSED_OR_JUNK_STATUS_IDS.has(s.amoId)) return true;
  const name = s.name.toLowerCase();
  return name === "успех" || name === "провал";
}

function stageNameFor(statusId: number, pipelineId: number, statuses: StatusRow[]): string {
  const same = statuses.filter((s) => s.parentId === pipelineId);
  return (
    same.find((s) => s.amoId === statusId)?.name ??
    statuses.find((s) => s.amoId === statusId)?.name ??
    "—"
  );
}

export function storeFromLead(lead: amo.AmoLead, storeFieldId: number | null): Deal["store"] {
  const values = lead.custom_fields_values?.filter(f => f.field_id === storeFieldId).flatMap(f => f.values ?? []);
  if (!storeFieldId || values?.length !== 1) return "Не определён";
  const { enum_id, value } = values[0]!;
  if (enum_id === 4893873) return "Не определён";
  if (enum_id === 4765787) return "На Пятницкой";
  if (enum_id === 4765789) return "На Бауманской";
  const name = String(value ?? "").trim().toLowerCase();
  if (/^онлайн([- ]магазин)?$/.test(name)) return "Онлайн-магазин";
  if (enum_id != null) return "Не определён";
  if (/^(на )?(пятницкой|пятницкая|новокузнецкой|новокузнецкая)$/.test(name)) return "На Пятницкой";
  if (/^(на )?(бауманской|бауманская)$/.test(name)) return "На Бауманской";
  return "Не определён";
}

function funnelFromStore(store: Deal["store"]): FunnelType {
  return store === "Онлайн-магазин" ? "online" : "offline";
}

async function saveLocalChange(updated:Deal,before:Deal,who:string) {
  const {postLocal}=await import("./sale.js");
  const saved=await postLocal(updated,who,[],before);
  broadcast("deal.updated",{number:saved.number});
  return saved;
}
export async function requireDealStore(deal: Deal): Promise<void> {
  const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });
  if (!deal.store || deal.store === "Не определён") {
    throw conflict("Уточните магазин в amoCRM и обновите заявку.");
  }
  if (!deal.amoLeadId) return;
  if (localMode() && deal.storeAddress===deal.store && !deal.id.startsWith("amo-")) return;
  const lead = await amo.getLead(deal.amoLeadId);
  const field = await getFieldIdByName(AMO_LEAD_FIELDS.storeAddress);
  if (!lead || lead.id !== Number(deal.amoLeadId) || storeFromLead(lead, field) !== deal.store) {
    throw conflict("Проверьте магазин в кассе и amoCRM. Для этой заявки нужен один подтверждённый магазин.");
  }
}

/**
 * Тип (онлайн/оффлайн) — по магазину.
 * Вид: жалобы/возвраты/обмены → defect; иначе sale.
 */
function funnelAndKind(pipelineId: number, store: Deal["store"]): { funnel: FunnelType; kind: DealKind } {
  if (pipelineId === AMO_PIPELINE_COMPLAINTS) {
    return { funnel: funnelFromStore(store), kind: "defect" };
  }
  if (pipelineId === KNOWN_TYPED_PIPELINE_IDS.rental) return { funnel: "offline", kind: "rental" };
  if (pipelineId === KNOWN_TYPED_PIPELINE_IDS.company) return { funnel: "offline", kind: "company" };
  if (pipelineId === KNOWN_TYPED_PIPELINE_IDS.online) return { funnel: "online", kind: "sale" };
  if (pipelineId === KNOWN_TYPED_PIPELINE_IDS.offline) return { funnel: "offline", kind: "sale" };
  return { funnel: funnelFromStore(store), kind: "sale" };
}

/**
 * Имя клиента для доски: контакт amo, не название сделки.
 * Fallback: «Имя · #номер» (как пишет касса в lead.name) → «Имя».
 */
function clientFromLead(
  lead: amo.AmoLead,
  contactsById: Map<number, amo.AmoContact>
): { clientName: string; clientPhone: string } {
  const contactId = amo.mainContactId(lead);
  const contact = contactId != null ? contactsById.get(contactId) : undefined;
  if (contact?.name?.trim()) {
    return {
      clientName: contact.name.trim(),
      clientPhone: amo.phoneFromContact(contact),
    };
  }
  const fromLeadTitle = lead.name.match(/^(.*?)\s*·\s*#\d+\s*$/);
  return {
    clientName: (fromLeadTitle?.[1] ?? lead.name).trim() || lead.name,
    clientPhone: "",
  };
}

/**
 * Телефон контакта живёт в памяти процесса. Первый проход забирает все id,
 * дальше в amo уходят только новые. Сбой сети кэш не затирает: те же id
 * повторятся на следующем проходе. Пустой ответ amo запоминаем, чтобы не
 * дёргать несуществующий контакт каждые 35 секунд.
 */
const contactCache = new Map<number, amo.AmoContact>();

async function contactsForLeads(leads: amo.AmoLead[]): Promise<Map<number, amo.AmoContact>> {
  const ids = [
    ...new Set(
      leads.map((l) => amo.mainContactId(l)).filter((id): id is number => id != null)
    ),
  ];
  const missing = ids.filter((id) => !contactCache.has(id));
  if (missing.length > 0) {
    const loaded = await amo.getContactsByIds(missing).catch(() => null);
    if (loaded) {
      const got = new Set<number>();
      for (const contact of loaded) {
        contactCache.set(contact.id, contact);
        got.add(contact.id);
      }
      for (const id of missing) {
        if (!got.has(id)) contactCache.set(id, { id, name: "" });
      }
    }
  }
  const out = new Map<number, amo.AmoContact>();
  for (const id of ids) {
    const contact = contactCache.get(id);
    if (contact) out.set(id, contact);
  }
  return out;
}

async function mapLeadToDeal(
  lead: amo.AmoLead,
  statuses: StatusRow[],
  storeFieldId: number | null,
  contactsById: Map<number, amo.AmoContact> = new Map()
): Promise<Deal> {
  const crmFields = await readAmoEditableFields(lead);
  const store = storeFromLead(lead, storeFieldId);
  const { funnel, kind } = readTypedLead(lead) ?? funnelAndKind(lead.pipeline_id, store);
  const createdAt = lead.created_at
    ? new Date(lead.created_at * 1000).toISOString()
    : new Date().toISOString();
  const { clientName, clientPhone } = clientFromLead(lead, contactsById);
  return {
    id: `amo-${lead.id}`,
    number: lead.id,
    createdAt,
    funnel,
    kind,
    consultant: "",
    clientName,
    clientPhone,
    store,
    storeAddress: store === "Не определён" ? undefined : store,
    items: [],
    payments: [],
    stage: stageNameFor(lead.status_id, lead.pipeline_id, statuses),
    total: lead.price ?? 0,
    paid: 0,
    amoLeadId: lead.id,
    ...crmFields,
  };
}

function openStatusIds(pipelineId: number, statuses: StatusRow[], hideEarlySales = false): number[] {
  return statuses
    .filter((s) => {
      if (s.parentId !== pipelineId || isJunkStatus(s)) return false;
      if (hideEarlySales && HIDDEN_SALES_STAGE_NAMES.has(s.name.toLowerCase())) return false;
      return true;
    })
    .map((s) => s.amoId);
}

function closedStatusIds(pipelineId: number, statuses: StatusRow[]): number[] {
  const ids = statuses.filter((s) => s.parentId === pipelineId && isClosedStatus(s)).map((s) => s.amoId);
  // Fallback на системные 142/143, если в meta ещё нет строк воронки.
  if (ids.length === 0) return [142, 143];
  return [...new Set(ids)];
}

/**
 * Живая доска: только открытые продажи и жалобы.
 * Кэш 45с + один in-flight: иначе параллельные обновления с телефонов
 * бьют amo и сайт выглядит мёртвым.
 *
 * При устаревшем кэше отдаём последний список сразу, выгрузку гоняем в фоне.
 * Пустой список только на холодном старте, когда кэша ещё не было.
 * Закрытые с 1 июня лежат отдельно и в этот проход не входят.
 */
let amoOpenCache: { at: number; deals: Deal[] } | null = null;
let amoOpenInflight: Promise<Deal[]> | null = null;
const AMO_OPEN_CACHE_MS = 45_000;

let amoClosedCache: { at: number; deals: Deal[] } | null = null;
let amoClosedInflight: Promise<Deal[]> | null = null;

function refreshAmoOpen(): Promise<Deal[]> {
  if (amoOpenInflight) return amoOpenInflight;
  amoOpenInflight = (async () => {
    try {
      const deals = await fetchAmoOpen();
      if (deals.length === 0 && amoOpenCache && amoOpenCache.deals.length > 0) {
        amoOpenCache = { at: Date.now(), deals: amoOpenCache.deals };
        return amoOpenCache.deals;
      }
      const first = !amoOpenCache;
      amoOpenCache = { at: Date.now(), deals };
      if (first) broadcast("deal.updated", { source: "amo-open" });
      return deals;
    } finally {
      amoOpenInflight = null;
    }
  })();
  return amoOpenInflight;
}

function refreshAmoClosed(): Promise<Deal[]> {
  if (amoClosedInflight) return amoClosedInflight;
  amoClosedInflight = (async () => {
    try {
      const deals = await fetchAmoClosed();
      if (deals.length === 0 && amoClosedCache && amoClosedCache.deals.length > 0) {
        return amoClosedCache.deals;
      }
      amoClosedCache = { at: Date.now(), deals };
      return deals;
    } finally {
      amoClosedInflight = null;
    }
  })();
  return amoClosedInflight;
}

export async function listAmoOpen(): Promise<Deal[]> {
  const now = Date.now();
  if (amoOpenCache && now - amoOpenCache.at < AMO_OPEN_CACHE_MS) {
    return amoOpenCache.deals;
  }
  const refreshing = refreshAmoOpen();
  if (amoOpenCache) return amoOpenCache.deals;
  return refreshing;
}

/** Успех и Провал с 1 июня. Не ждём выгрузку: на входе отдаём то, что уже есть. */
export function listAmoClosedSnapshot(): Deal[] {
  return amoClosedCache?.deals ?? [];
}

/**
 * Доска для экрана заявок: открытые (можно подождать только холодный старт)
 * плюс закрытые из отдельного снимка. Закрытая сделка перекрывает открытую
 * копию, если этап уже сменился, а горячий кэш ещё старый.
 */
export function boardSnapshotDetail(number: number): Deal | null {
  const find = (rows?: Deal[]) => rows?.find(d => d.number === number || d.amoLeadId === number);
  return find(amoClosedCache?.deals) ?? find(amoOpenCache?.deals) ?? null;
}

export async function compactBoard(admin: boolean): Promise<BoardDeal[]> {
  const columns = boardFields.flatMap(k => ["'" + k + "'", "data->'" + k + "'"]).join(", ");
  const rows = await pg<{data: BoardDeal}[]>`select jsonb_strip_nulls(jsonb_build_object(${pg.unsafe(columns)})) as data from deals`;
  const local = visibleLocalDeals(rows.map(row => presentDeal(row.data)));
  const localIds = new Set(local.map(d => d.amoLeadId));
  const blocked = admin ? null : await testDealKeys();
  const removed = await removedAmoIds();
  const remote = new Map<number, BoardDeal>();
  for (const d of [...(amoOpenCache?.deals ?? []), ...listAmoClosedSnapshot()]) {
    if (d.amoLeadId && !localIds.has(d.amoLeadId) && !removed.has(d.amoLeadId)) {
      remote.set(d.amoLeadId, Object.fromEntries(boardFields.map(k => [k, d[k]])) as BoardDeal);
    }
  }
  return [...local, ...remote.values()].filter(d => !blocked || (!isTestDeal(d) &&
    !blocked.numbers.has(d.number) && !blocked.amoIds.has(d.number) && !blocked.amoIds.has(d.amoLeadId ?? 0)));
}

export async function listAmoBoardDeals(): Promise<Deal[]> {
  const open = await listAmoOpen();
  const byId = new Map<number, Deal>();
  for (const deal of open) {
    if (deal.amoLeadId) byId.set(deal.amoLeadId, deal);
  }
  for (const deal of listAmoClosedSnapshot()) {
    if (deal.amoLeadId) byId.set(deal.amoLeadId, deal);
  }
  const removed = await removedAmoIds();
  return [...byId.values()].filter(row=>!removed.has(row.amoLeadId!));
}

/** Прогрев открытых в фоне (старт + таймер 35с). */
export function prewarmAmoOpen(): void {
  refreshAmoOpen().catch((error: unknown) => {
    console.warn(`[amo] чтение открытых сделок не удалось: ${(error as Error).message}`);
  });
}

/** Прогрев закрытых. После удачного прохода кассы забирают снимок одним списком. */
export function prewarmAmoClosed(): void {
  refreshAmoClosed()
    .then(() => {
      broadcast("deal.updated", { source: "amo-closed" });
    })
    .catch((error: unknown) => {
      console.warn(`[amo] чтение закрытых сделок не удалось: ${(error as Error).message}`);
    });
}

export async function removedAmoIds(): Promise<Set<number>> {
  const rows = await pg`select amo_id from removed_test_deals where amo_id is not null union select amo_id from removed_test_crm`;
  return new Set(rows.map(row => Number(row.amo_id)));
}

async function mapLeads(leads: amo.AmoLead[], statuses: StatusRow[]): Promise<Deal[]> {
  const storeFieldId = await getFieldIdByName(AMO_LEAD_FIELDS.storeAddress).catch(() => null);
  const byId = new Map<number, amo.AmoLead>();
  for (const lead of leads) byId.set(lead.id, lead);
  const removed = await removedAmoIds();
  const unique = [...byId.values()].filter(lead => !removed.has(lead.id));
  const contactsById = await contactsForLeads(unique);
  return Promise.all(unique.map((lead) => mapLeadToDeal(lead, statuses, storeFieldId, contactsById)));
}

function boardPipelineIds(): number[] {
  return [...new Set([AMO_PIPELINE_SALES, AMO_PIPELINE_COMPLAINTS, ...knownTypedPipelineIds()])];
}

async function fetchAmoOpen(): Promise<Deal[]> {
  const statuses = await statusRows();
  // A failed pipeline read must not replace the complete board with a partial
  // snapshot, otherwise moved orders disappear from the cashier's screen.
  const groups = await Promise.all(boardPipelineIds().map(async pipeline => {
    const ids = openStatusIds(pipeline, statuses, pipeline === AMO_PIPELINE_SALES);
    if (!ids.length) {
      if (pipeline === AMO_PIPELINE_SALES || pipeline === AMO_PIPELINE_COMPLAINTS) {
        throw new Error(`Нет этапов в справочнике воронки ${pipeline}`);
      }
      return [];
    }
    return amo.listOpenLeadsInPipeline(pipeline, ids);
  }));
  const removed = await removedAmoIds();
  const leads = groups.flat().filter(lead => !removed.has(lead.id));
  scheduleKassaLinkBackfill(leads);
  return mapLeads(leads, statuses);
}

async function fetchAmoClosed(): Promise<Deal[]> {
  const statuses = await statusRows();
  const groups = await Promise.all(boardPipelineIds().map(pipeline => {
    const ids = closedStatusIds(pipeline, statuses);
    if (!ids.length && pipeline !== AMO_PIPELINE_SALES && pipeline !== AMO_PIPELINE_COMPLAINTS) {
      return Promise.resolve([]);
    }
    return amo.listLeadsInPipelineStatuses(pipeline, ids, {
      createdFrom: CLOSED_SINCE_UNIX,
    });
  }));
  return mapLeads(groups.flat(), statuses);
}

/** Совместимость со старыми вызовами: открытые плюс уже известные закрытые. */
export async function listAmo(_params?: amo.ListLeadsParams): Promise<Deal[]> {
  return listAmoBoardDeals();
}

function phoneTail(value: string | undefined | null): string {
  const digits = (value ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

/** Успешные заявки всех видов с этим телефоном, включая те, что не попали в последние 500 на доске. */
export async function searchLocalSuccessByPhone(tail: string): Promise<Deal[]> {
  const rows = await pg<{ data: Deal }[]>`
    select data from deals
    where (stage = 'Успех' or data->>'stage' = 'Успех')
      and right(regexp_replace(coalesce(data->>'clientPhone', ''), '\\D', '', 'g'), 10) = ${tail}
    order by created_at desc, number desc
  `;
  return rows.map((row) => presentDeal(row.data));
}

export async function searchAmo(args: { phone?: string; name?: string; number?: number }): Promise<Deal[]> {
  const statuses = await statusRows();
  const storeFieldId = await getFieldIdByName(AMO_LEAD_FIELDS.storeAddress).catch(() => null);
  if (args.number) {
    if ((await removedAmoIds()).has(args.number)) return [];
    const lead = await amo.getLead(args.number);
    if (!lead) return [];
    const contactsById = await contactsForLeads([lead]);
    return [await mapLeadToDeal(lead, statuses, storeFieldId, contactsById)];
  }
  const tail = phoneTail(args.phone);
  const query = tail || args.phone || args.name || "";
  const leads = query ? await amo.listLeads({ query, limit: 50 }) : [];
  if (tail) {
    const contacts = await amo.findContactsByPhone(tail);
    const linkedIds: number[] = [];
    for (const contact of contacts.slice(0, 5)) {
      const ids = await amo.listLeadIdsByContact(contact.id);
      linkedIds.push(...ids);
    }
    const known = new Set(leads.map((lead) => lead.id));
    const extraIds = [...new Set(linkedIds)].filter((id) => !known.has(id)).slice(0, 40);
    if (extraIds.length) {
      const extra = await amo.getLeadsByIds(extraIds);
      leads.push(...extra);
    }
  }
  const contactsById = await contactsForLeads(leads);
  const removed = await removedAmoIds();
  const fromAmo = await Promise.all(leads.filter(l => !removed.has(l.id)).map((l) => mapLeadToDeal(l, statuses, storeFieldId, contactsById)));
  if (!tail) return fromAmo;

  const local = await searchLocalSuccessByPhone(tail);
  const amoSuccess = fromAmo.filter((deal) => {
    if (deal.stage !== "Успех") return false;
    const dealTail = phoneTail(deal.clientPhone);
    return !dealTail || dealTail === tail;
  });
  const byNumber = new Map<number, Deal>();
  for (const deal of amoSuccess) byNumber.set(deal.number, deal);
  for (const deal of local) {
    if (deal.amoLeadId) byNumber.delete(deal.amoLeadId);
  }
  for (const deal of local) byNumber.set(deal.number, deal);
  return [...byNumber.values()].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}
