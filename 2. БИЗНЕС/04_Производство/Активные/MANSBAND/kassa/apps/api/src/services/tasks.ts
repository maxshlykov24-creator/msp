import { isSaleAccessory } from "@kassa/shared";
import { withOperationLock, withIdempotency } from "../lib/idempotency.js";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { dealItemState, deals as dealsTable, msRefs, tasks } from "../db/schema.js";
import type { Task } from "@kassa/shared";
import {
  holdPaymentError,
  CDEK_LOCATION,
  findWarehouseId,
  isCentralWarehouse,
  itemLocationFromMsName,
  storeForAcceptQueue,
  taskTitle,
  isObsoleteStageTask,
} from "@kassa/shared";
import { atomic } from "../db/index.js";
import { localMode } from "../env.js";
import { postTransfer } from "./localOperations.js";
import * as ms from "../clients/ms.js";
import { getMsRef } from "./bootstrap.js";
import { lookupBarcode, refreshReceiptStock, productCodesByMsIds, productNamesByMsIds, resolveAssortment } from "./catalog.js";
import * as deals from "./deals.js";
import * as taskFlow from "./taskFlow.js";

const MOVEMENT_DEAL_KIND_LABEL: Record<string, string> = {
  deferred: "Отложка",
  promise: "Обещание",
  sale: "Продажа",
  company: "Продажа компании",
  rental: "Аренда",
  delivery: "Доставка",
  cert_plastic: "Сертификат",
  cert_digital: "Сертификат",
  defect: "Дефект",
  refund: "Возврат",
  exchange: "Обмен",
};

function toTask(row: typeof tasks.$inferSelect): Task {
  return {
    id: row.id,
    kind: row.kind as Task["kind"],
    dealNumber: row.dealNumber ?? undefined,
    dealItemId: row.dealItemId ?? undefined,
    store: row.store ?? undefined,
    assigneeRole: row.assigneeRole as Task["assigneeRole"],
    status: row.status as Task["status"],
    title: row.title,
    idempotencyKey: row.idempotencyKey ?? undefined,
    metadata: localMode() && row.kind==="movement_accept" ? {...(row.metadata as object),local:true}
      : (row.metadata as Record<string, unknown> | null) ?? undefined,
    createdBy: row.createdBy,
    completedBy: row.completedBy ?? undefined,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString(),
  };
}

export async function getTask(id: string): Promise<Task | null> {
  const [row] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
  return row ? toTask(row) : null;
}

function isReadableProductName(name: string | undefined | null): boolean {
  const s = (name ?? "").trim();
  if (!s) return false;
  // msId / uuid не показываем как название.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return false;
  return true;
}

/** Подставляет полные названия позиций из каталога, если в metadata только productId. */
async function enrichTaskPositionNames(list: Task[]): Promise<Task[]> {
  const ids: string[] = [];
  for (const task of list) {
    const raw = task.metadata?.positions;
    if (!Array.isArray(raw)) continue;
    for (const row of raw) {
      if (!row || typeof row !== "object") continue;
      const p = row as { productId?: string; name?: string };
      if (p.productId && !isReadableProductName(p.name)) ids.push(p.productId);
    }
  }
  if (ids.length === 0) return list;
  const names = await productNamesByMsIds(ids);
  if (names.size === 0) return list;
  return list.map((task) => {
    const raw = task.metadata?.positions;
    if (!Array.isArray(raw)) return task;
    let changed = false;
    const positions = raw.map((row) => {
      if (!row || typeof row !== "object") return row;
      const p = row as { productId?: string; name?: string; quantity?: number };
      if (!p.productId || isReadableProductName(p.name)) return row;
      const name = names.get(p.productId);
      if (!name) return row;
      changed = true;
      return { ...p, name };
    });
    if (!changed) return task;
    return { ...task, metadata: { ...task.metadata, positions } };
  });
}

export async function boardTasks(): Promise<import("@kassa/shared").BoardTask[]> {
  const rows = await db.select({
    dealNumber: tasks.dealNumber, kind: tasks.kind, status: tasks.status, assigneeRole: tasks.assigneeRole,
    store: tasks.store, completedAt: sql<string>`to_char(${tasks.completedAt} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    metadata: sql<Record<string,unknown>>`jsonb_build_object('reservedUntil', ${tasks.metadata}->'reservedUntil',
      'assigneeName', ${tasks.metadata}->'assigneeName', 'assigneeUserId', ${tasks.metadata}->'assigneeUserId')`,
  }).from(tasks).where(ne(tasks.kind, "sary_send"));
  return rows.map(row => ({ ...row, dealNumber: row.dealNumber ?? undefined, store: row.store ?? undefined,
    kind: row.kind as Task["kind"], status: row.status as Task["status"], assigneeRole: row.assigneeRole as Task["assigneeRole"] }));

}

export async function listTasks(filters: {
  role?: string;
  status?: string;
  store?: string;
  dealNumber?: number;
}): Promise<Task[]> {
  const clauses = [];
  if (filters.role) clauses.push(eq(tasks.assigneeRole, filters.role));
  if (filters.status) clauses.push(eq(tasks.status, filters.status));
  if (filters.store) clauses.push(eq(tasks.store, filters.store));
  if (filters.dealNumber != null) clauses.push(eq(tasks.dealNumber, filters.dealNumber));
  // Сары ведутся только в разделе «Сары», не в общем списке задач.
  clauses.push(ne(tasks.kind, "sary_send"));
  const rows = await db
    .select()
    .from(tasks)
    .where(clauses.length ? and(...clauses) : undefined)
    .orderBy(desc(tasks.createdAt));
  const withNames = await enrichTaskPositionNames(rows.map(toTask));
  return enrichDealInfoOnTasks(withNames);
}

interface DealQueueInfo {
  kind: string;
  label: string;
  stage: string;
  store: string;
  positions: Array<{ productId: string; quantity: number; name: string; barcode?: string }>;
}

function positionsFromDealData(data: unknown): DealQueueInfo["positions"] {
  if (!data || typeof data !== "object" || !("items" in data)) return [];
  const items = (data as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const out: DealQueueInfo["positions"] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as { productId?: unknown; name?: unknown; qty?: unknown; barcode?: unknown };
    const productId = typeof row.productId === "string" ? row.productId : "";
    if (!productId || productId === "rent" || isSaleAccessory(productId)) continue;
    const quantity = Number(row.qty);
    out.push({
      productId,
      quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
      name: typeof row.name === "string" ? row.name : "",
      ...(typeof row.barcode === "string" && row.barcode ? { barcode: row.barcode } : {}),
    });
  }
  return out;
}

/** Вид, этап, товар и маршрут — чтобы очередь показывала то же, что карточка заявки. */
async function enrichDealInfoOnTasks(list: Task[]): Promise<Task[]> {
  const numbers = [...new Set(list.map((t) => t.dealNumber).filter((n): n is number => n != null))];
  const info = new Map<number, DealQueueInfo>();
  const locations = new Map<number, string[]>();
  if (numbers.length > 0) {
    const rows = await db
      .select({
        number: dealsTable.number,
        stage: dealsTable.stage,
        data: dealsTable.data,
      })
      .from(dealsTable)
      .where(inArray(dealsTable.number, numbers));
    for (const row of rows) {
      const data = row.data;
      const kind =
        data && typeof data === "object" && "kind" in data
          ? String((data as { kind?: string }).kind ?? "")
          : "";
      const store =
        data && typeof data === "object" && "store" in data
          ? String((data as { store?: string }).store ?? "")
          : "";
      info.set(row.number, {
        kind,
        label: MOVEMENT_DEAL_KIND_LABEL[kind] || kind,
        stage: row.stage,
        store,
        positions: positionsFromDealData(data),
      });
    }
    const locRows = await db
      .select({
        dealNumber: dealItemState.dealNumber,
        location: dealItemState.location,
      })
      .from(dealItemState)
      .where(inArray(dealItemState.dealNumber, numbers));
    for (const row of locRows) {
      const location = row.location?.trim() ?? "";
      if (!location || /^сдэк/i.test(location)) continue;
      const listForDeal = locations.get(row.dealNumber) ?? [];
      listForDeal.push(location);
      locations.set(row.dealNumber, listForDeal);
    }
  }

  return list.map((task) => {
    const found = task.dealNumber != null ? info.get(task.dealNumber) : undefined;
    const meta: Record<string, unknown> = { ...(task.metadata ?? {}) };
    if (found) {
      if (typeof meta.dealKind !== "string" || !meta.dealKind) meta.dealKind = found.kind;
      if (typeof meta.dealKindLabel !== "string" || !meta.dealKindLabel) meta.dealKindLabel = found.label;
      meta.dealStage = found.stage;
    }
    if (task.kind === "assemble_cdek") {
      const savedPositions = meta.positions;
      if ((!Array.isArray(savedPositions) || savedPositions.length === 0) && found && found.positions.length > 0) {
        meta.positions = found.positions;
      }
      const locs = [...new Set(locations.get(task.dealNumber ?? -1) ?? [])];
      const savedFrom = typeof meta.from === "string" ? meta.from.trim() : "";
      meta.from = locs.join(", ") || savedFrom || found?.store || task.store || "";
      meta.to = CDEK_LOCATION;
    }
    return { ...task, metadata: meta };
  });
}

export async function createTask(
  input: Omit<Task, "id" | "status" | "createdAt" | "createdBy">,
  createdBy: string
): Promise<Task> {
  if (input.idempotencyKey) {
    const [existing] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.idempotencyKey, input.idempotencyKey))
      .limit(1);
    if (existing) return toTask(existing);
  }
  const [row] = await db.insert(tasks).values({
    kind: input.kind,
    dealNumber: input.dealNumber,
    dealItemId: input.dealItemId,
    store: input.store,
    assigneeRole: input.assigneeRole,
    title: input.title,
    idempotencyKey: input.idempotencyKey,
    metadata: input.metadata,
    createdBy,
  }).onConflictDoNothing().returning();
  if (!row && input.idempotencyKey) {
    const [existing] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.idempotencyKey, input.idempotencyKey))
      .limit(1);
    if (existing) return toTask(existing);
  }
  if (!row) throw new Error("Не удалось создать задачу");
  return toTask(row);
}

/**
 * Завершение задачи. Перемещение идёт в два шага (решение Миши 31.07.2026):
 * отправитель отмечает «Отправлено» → товар «В пути» и появляется задача приёмки
 * у принимающего магазина; приёмка создаёт документ перемещения в МойСклад.
 *
 * После закрытия задачи движок формулы (`services/taskFlow.ts`) сам двигает этап
 * заявки и заводит следующую задачу цепочки.
 */
export type ReceiptInput = {operationId:string; version:number; quantities:Record<string,number>};
async function taskOperation<T>(id:string,fn:()=>Promise<T>) {
  const [row]=await db.select().from(tasks).where(eq(tasks.id,id)).limit(1);
  const source=(row?.metadata as MovementMeta | undefined)?.sourceTaskId;
  return withOperationLock("task-operation:"+(row?.kind==="movement_accept" && source ? source : id),fn);
}

export async function completeTask(id: string, by: string, receipt?: ReceiptInput): Promise<Task | null> {
  return taskOperation(id, () => localMode()?atomic(()=>completeTaskLocked(id,by,receipt)):completeTaskLocked(id,by,receipt));
}
async function completeTaskLocked(id:string,by:string,receipt?:ReceiptInput): Promise<Task | null> {
  const [current] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
  if (!current) return null;
  if (current.status === "done") return toTask(current);
  if (current.status !== "pending") throw new Error("Задача отменена и не может быть выполнена");
  if (current.dealNumber != null) {
    const deal = await deals.getByNumber(current.dealNumber);
    if(deal?.moneyCancellation && !["movement_accept","unreserve"].includes(current.kind))throw Object.assign(new Error("Заявка отменена. Денежный возврат и приём вещей выполняются отдельно"),{statusCode:409});
    if (deal && isObsoleteStageTask(deal, toTask(current))) {
      throw new Error("Задача устарела: этап заявки изменился. Обновите список задач");
    }
    if (deal && (current.kind === "reserve" || current.kind === "unreserve")) {
      if (current.kind === "reserve" || !deal.moneyCancellation) await deals.requireDealStore(deal);
      if (current.store && current.store !== deal.store) {
        throw Object.assign(new Error("Магазин задачи отличается от магазина заявки. Уточните место хранения."), {statusCode:409});
      }
    }
  }

  if (current.kind === "reserve" && current.dealNumber != null) {
    const deal = await deals.getByNumber(current.dealNumber);
    const error = deal ? holdPaymentError(deal.paid) : "Заявка не найдена";
    if (error) throw new Error(error);
  }

  if (current.kind === "sary_send") {
    throw new Error("Сары закрываются в разделе «Сары» — с реальным скрином перевода");
  }

  if (current.kind === "movement_accept") {
    const accepted = await acceptMovement(current, by, receipt);
    if (accepted.status === "done") await taskFlow.onTaskCompleted(accepted, by).catch(e => {if(localMode())throw e;});
    return accepted;
  }

  // Перемещение без выбранных позиций ещё не оформлено — закрывать нечего.
  const meta = (current.metadata as MovementMeta | null) ?? {};
  if (current.kind === "movement" && meta.needsSetup) {
    throw new Error("Сначала оформите перемещение в карточке заявки: откуда, куда и позиции");
  }

  // Сначала задача приёмки и «в пути» — иначе при ошибке отправка уже done, а принять некому.
  if (current.kind === "movement") {
    const expected = movementPositions(meta.positions);
    if (!expected.length || expected.some(p => (meta.scans?.[p.productId] ?? 0) !== p.quantity)) {
      throw new Error("Для отправки отсканируйте каждую единицу в обновлённой кассе");
    }
    await openAcceptance(current, by);
  }

  const [row] = await db
    .update(tasks)
    .set({ status: "done", completedBy: by, completedAt: new Date() })
    .where(eq(tasks.id, id))
    .returning();
  if (!row) return null;

  const task = toTask(row);
  await taskFlow.onTaskCompleted(task, by).catch(e=>{if(localMode())throw e;});
  return task;
}

/**
 * Снимает «выполнено» и возвращает задачу в очередь.
 * Приёмку с уже созданным документом МойСклад не откатываем.
 * Если отправка ещё не принята, задача приёмки снимается.
 */
export async function reopenTask(id: string, by: string): Promise<Task | null> {
  return taskOperation(id, () => reopenTaskLocked(id,by));
}
async function reopenTaskLocked(id:string,by:string): Promise<Task | null> {
  const [current] = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
  if (!current) return null;
  if (current.status !== "done") {
    throw new Error("Отменить можно только выполненную задачу");
  }

  if (current.dealNumber != null) {
    const deal = await deals.getByNumber(current.dealNumber);
    if (deal && isObsoleteStageTask(deal, toTask(current))) throw new Error("Этап заявки изменился — эта задача больше не актуальна");
  }

  const meta = (current.metadata as MovementMeta | null) ?? {};
  if (current.kind === "movement_accept" && (meta.msMovementId || meta.localMovementId)) {
    throw new Error("Приёмка уже проведена в МойСклад — отменить выполнение нельзя");
  }

  if (current.kind === "movement") {
    const [accept] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.idempotencyKey, `${current.id}:accept`))
      .limit(1);
    if (accept?.status === "done" || (accept?.metadata as MovementMeta)?.receiptVersion || (accept?.metadata as MovementMeta)?.activeReceipt) {
      throw new Error("Товар уже приняли — отменить отправку нельзя");
    }
    if (accept && accept.status === "pending") {
      await db
        .update(tasks)
        .set({ status: "cancelled", completedBy: by, completedAt: new Date() })
        .where(eq(tasks.id, accept.id));
      const from = typeof meta.from === "string" ? meta.from.trim() : "";
      if (current.dealNumber && from) {
        for (const position of movementPositions(meta.positions)) {
          if (!position.productId || position.productId.startsWith("name:")) continue;
          await setItemState(current.dealNumber, position.productId, "in_store", from, {
            reopenedFrom: current.id,
          });
        }
      }
    }
  }

  const [row] = await db
    .update(tasks)
    .set({
      status: "pending",
      completedBy: null,
      completedAt: null,
      metadata: {
        ...meta,
        scans: {}, scanEvents: {}, reopenedBy: by,
        reopenedAt: new Date().toISOString(),
      },
    })
    .where(eq(tasks.id, id))
    .returning();
  return row ? toTask(row) : null;
}

type TaskRow = typeof tasks.$inferSelect;

interface MovementMeta {
  positions?: Array<{ productId: string; quantity: number; name?: string } | string>;
  fromStoreMsId?: string;
  toStoreMsId?: string;
  from?: string;
  to?: string;
  productName?: string;
  sourceTaskId?: string;
  scans?: Record<string,number>;
  scanEvents?: Record<string,string>;
  received?: Record<string,number>;
  receiptVersion?: number;
  receipts?: Record<string,string>;
  activeReceipt?: ReceiptInput;
  /** Задача-напоминание из движка: перемещение ещё не оформлено (нет позиций и складов). */
  needsSetup?: boolean;
  [key: string]: unknown;
}

type MovementPosition = {
  productId: string;
  quantity: number;
  name?: string;
  barcode?: string;
  code?: string;
  article?: string;
};

/**
 * Заголовок задачи перемещения. По заявке — единый канон «Сделать перемещение
 * (№N)» (созвон 04.09): позиции и клиент видны второй строкой карточки.
 * Свободное перемещение без заявки называем по товарам — номера у него нет.
 */
function movementTitle(
  kind: "movement" | "movement_accept",
  dealNumber: number | null | undefined,
  positions: Array<{ name?: string }>
): string {
  if (dealNumber) return taskTitle(kind, dealNumber);
  const names = positions
    .map((p) => (typeof p.name === "string" ? p.name.trim() : ""))
    .filter(Boolean);
  return names.length > 0 ? names.join(" · ") : taskTitle(kind);
}

/** Нормализуем позиции перемещения (отсекаем битый metadata со строками-именами). */
function movementPositions(raw: MovementMeta["positions"]): MovementPosition[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: MovementPosition[] = [];
  for (const row of raw) {
    if (typeof row === "string") {
      const name = row.trim();
      if (name) out.push({ productId: `name:${name}`, quantity: 1, name });
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const productId = "productId" in row ? String(row.productId ?? "") : "";
    const quantity = "quantity" in row ? Number(row.quantity) : 0;
    const name =
      "name" in row && row.name != null && String(row.name).trim()
        ? String(row.name).trim()
        : undefined;
    if (!productId || !(quantity > 0)) continue;
    out.push(name ? { productId, quantity, name } : { productId, quantity });
  }
  const grouped = new Map<string, MovementPosition>();
  for (const pos of out) {
    const prior = grouped.get(pos.productId);
    if (prior) prior.quantity += pos.quantity;
    else grouped.set(pos.productId, pos);
  }
  return [...grouped.values()];
}

export async function scanMovement(id:string, raw:string, event:string) {
  return taskOperation(id, async () => {
    const [row] = await db.select().from(tasks).where(eq(tasks.id,id));
    if (!row || row.status !== "pending" || !["movement","movement_accept"].includes(row.kind)) throw new Error("Перемещение уже изменилось. Обновите задачу");
    const meta = (row.metadata ?? {}) as MovementMeta;
    if (meta.activeReceipt) throw new Error("Сначала завершите сверку текущей приёмки");
    const events = meta.scanEvents ?? {};
    if (events[event]) return {scans:meta.scans ?? {}, productId:events[event]};
    const hits = await lookupBarcode(raw);
    if (hits.length !== 1) throw new Error(hits.length ? "Штрихкод относится к нескольким товарам. Проверьте этикетку в МойСклад" : "Штрихкод отсутствует в каталоге. Проверьте этикетку");
    const pos = movementPositions(meta.positions).find(p=>p.productId === hits[0]!.id);
    if (!pos) throw new Error("Этот товар или размер отсутствует в задании");
    const count = meta.scans?.[pos.productId] ?? 0;
    const receiving = row.kind === "movement_accept";
    if (receiving && (meta.received?.[pos.productId] ?? 0) >= pos.quantity) throw new Error("Вся позиция уже принята");
    if (!receiving && count >= pos.quantity) throw new Error("Плановое количество уже отсканировано");
    const scans = {...meta.scans,[pos.productId]:receiving ? 1 : count+1};
    await db.update(tasks).set({metadata:{...meta,scans,scanEvents:{...events,[event]:pos.productId}}}).where(eq(tasks.id,id));
    return {scans,productId:pos.productId};
  });
}

/** Товар уехал: ставим позицию «в пути» и заводим задачу приёмки принимающей стороне. */
async function openAcceptance(row: TaskRow, by: string): Promise<void> {
  const meta = (row.metadata as MovementMeta | null) ?? {};
  const refs = await db.select().from(msRefs).where(eq(msRefs.kind, "store"));
  const refList = refs.map((r) => ({ id: r.msId, name: r.name }));

  const toStoreMsId =
    meta.toStoreMsId || (meta.to ? findWarehouseId(refList, String(meta.to)) : undefined);
  const fromStoreMsId =
    meta.fromStoreMsId || (meta.from ? findWarehouseId(refList, String(meta.from)) : undefined);
  const positions = movementPositions(meta.positions);

  if (!toStoreMsId || positions.length === 0) {
    throw new Error(
      "Нельзя отметить «Отправлено»: в задаче нет склада назначения или позиций. Откройте заявку и оформите перемещение заново."
    );
  }

  const targetName = refs.find((r) => r.msId === toStoreMsId)?.name ?? String(meta.to ?? "");
  const sourceName =
    (fromStoreMsId ? refs.find((r) => r.msId === fromStoreMsId)?.name : undefined) ??
    String(meta.from ?? "");
  const acceptRole: Task["assigneeRole"] = isCentralWarehouse(targetName)
    ? "logist"
    : "consultant";
  // Очередь принимающего отдела (Новокузнецкая → Пятницкая и т.п.).
  const acceptStore = storeForAcceptQueue(targetName) || targetName || row.store || "";
  const acceptMeta: MovementMeta = {
    ...meta,
    positions, scans:{}, scanEvents:{}, received:{}, receiptVersion:0,
    fromStoreMsId: fromStoreMsId ?? meta.fromStoreMsId,
    toStoreMsId,
    from: sourceName || meta.from,
    to: targetName || meta.to,
    sourceTaskId: row.id,
    sentBy: by,
    sentByRole: row.assigneeRole,
    acceptStore,
  };

  const productTitle = movementTitle("movement_accept", row.dealNumber, positions);

  const idempotencyKey = `${row.id}:accept`;
  await db
    .insert(tasks)
    .values({
      kind: "movement_accept",
      dealNumber: row.dealNumber,
      dealItemId: row.dealItemId,
      store: acceptStore,
      assigneeRole: acceptRole,
      title: productTitle,
      idempotencyKey,
      metadata: acceptMeta,
      createdBy: by,
    })
    .onConflictDoNothing();

  const [acceptTask] = await db
    .select()
    .from(tasks)
    .where(eq(tasks.idempotencyKey, idempotencyKey))
    .limit(1);
  if (!acceptTask) {
    throw new Error("Не удалось создать задачу приёмки для принимающего отдела");
  }
  if (acceptTask.status === "cancelled") {
    await db.update(tasks).set({status:"pending",metadata:acceptMeta,completedBy:null,completedAt:null})
      .where(and(eq(tasks.id,acceptTask.id),eq(tasks.status,"cancelled")));
  }

  // Позиции заявки → «В пути» (по всем productId из задачи, не только dealItemId).
  if (row.dealNumber) {
    const itemIds = new Set<string>();
    if (row.dealItemId) itemIds.add(row.dealItemId);
    for (const p of positions) {
      if (p.productId && !p.productId.startsWith("name:")) itemIds.add(p.productId);
    }
    for (const itemId of itemIds) {
      await setItemState(row.dealNumber, itemId, "in_transit", "В пути", acceptMeta);
    }
  }
}

/** Приёмка: документ перемещения в МойСклад создаётся здесь, а не при постановке задачи. */
async function acceptMovement(row: TaskRow, by: string, input?:ReceiptInput): Promise<Task> {
  const meta = (row.metadata as MovementMeta | null) ?? {};
  const movePositions = movementPositions(meta.positions).filter(
    (p) => p.productId && !p.productId.startsWith("name:")
  );
  if (!meta.fromStoreMsId || !meta.toStoreMsId || movePositions.length === 0) {
    throw new Error("В задаче приёмки нет данных о перемещении");
  }

  const refs = await db.select().from(msRefs).where(eq(msRefs.kind, "store"));
  const source = refs.find((r) => r.msId === meta.fromStoreMsId)?.payload as ms.MsRow | undefined;
  const target = refs.find((r) => r.msId === meta.toStoreMsId)?.payload as ms.MsRow | undefined;
  const org = await getMsRef("organization", "default");
  if (!source || !target || (!localMode() && !org)) throw new Error("Не найдены склады или организация");

  if (input && meta.receipts?.[input.operationId]) return toTask(row);
  if (meta.activeReceipt && input && meta.activeReceipt.operationId!==input.operationId) throw new Error("Предыдущая приёмка уже отправлена. Обновите задачу для сверки");
  const batch = meta.activeReceipt ?? input;
  if (!batch) throw new Error("Откройте приёмку в обновлённой кассе и подтвердите фактическое количество");
  if (batch.version !== (meta.receiptVersion ?? 0)) throw new Error("Другая приёмка уже проведена. Обновите задачу");
  const quantities = Object.entries(batch.quantities);
  if (!quantities.length || quantities.some(([id,n]) => !movePositions.some(p=>p.productId===id)
    || !Number.isSafeInteger(n) || n<=0)) throw new Error("Укажите фактически принятые позиции");
  const received = {...meta.received};
  const positions: ms.SalePosition[] = [];
  for (const item of movePositions) {
    const qty = batch.quantities[item.productId] ?? 0;
    if (!qty) continue;
    if (!meta.scans?.[item.productId] || qty > item.quantity - (received[item.productId] ?? 0)) throw new Error("Проверьте скан позиции и фактическое количество");
    received[item.productId] = (received[item.productId] ?? 0)+qty;
    if(localMode())continue;
    const assortment = await resolveAssortment(item.productId);
    if (!assortment) throw new Error(`Товар ${item.productId} не найден в каталоге`);
    positions.push({
      assortmentHref: assortment.href,
      assortmentType: assortment.type,
      quantity: qty,
      price: 0,
    });
  }
  if (!meta.activeReceipt) await db.update(tasks).set({metadata:{...meta,activeReceipt:batch}}).where(eq(tasks.id,row.id));
  const code = "kassa-move-"+row.id+"-"+batch.version;
  const previous = localMode() ? await postTransfer(code,meta.fromStoreMsId,meta.toStoreMsId,batch.quantities,by,row.dealNumber??undefined) : await ms.moveByExternalCode(code);
  const movement = previous ?? (await withIdempotency(code,"ms",()=>ms.createMove({
    externalCode:code,
    organization: org!.meta,
    sourceStore: source.meta,
    targetStore: target.meta,
    positions,
    description: `Касса MANSBAND · принял ${by}${row.dealNumber ? ` · заявка #${row.dealNumber}` : ""}`,
  }))).result;
  await refreshReceiptStock(Object.keys(batch.quantities),[meta.fromStoreMsId,meta.toStoreMsId]);
  const done = movePositions.every(p=>received[p.productId] === p.quantity);
  const receiptMeta:MovementMeta = {...meta,received,scans:{},scanEvents:{},receiptVersion:batch.version+1,
    receipts:{...meta.receipts,[batch.operationId]:movement.id}, ...(localMode()?{localMovementId:movement.id,local:true}:{msMovementId:movement.id})};
  delete receiptMeta.activeReceipt;
  if (!done) receiptMeta.discrepancy = {responsible:meta.sentBy, at:new Date().toISOString()};
  else delete receiptMeta.discrepancy;
  return db.transaction(async (tx) => {
    const [updated] = await tx.update(tasks).set({
      status: done ? "done" : "pending",
      completedBy: done ? by : null,
      completedAt: done ? new Date() : null,
      metadata: receiptMeta,
    }).where(eq(tasks.id, row.id)).returning();

    if (row.dealNumber) {
      const location = itemLocationFromMsName(target.name);
      for (const item of movePositions) {
        if (batch.quantities[item.productId] && received[item.productId] === item.quantity) {
          await setItemState(row.dealNumber, item.productId, "in_store", location, receiptMeta, tx);
        }
      }
    }
    return toTask(updated ?? row);
  });
}

export async function closeMovementLoss(id:string,lossId:string,by:string) {
  return taskOperation(id,()=>withOperationLock("movement-loss:"+lossId,async()=>{
    const [row]=await db.select().from(tasks).where(eq(tasks.id,id));
    const meta=(row?.metadata??{}) as MovementMeta;
    if(row?.kind==="movement_accept" && meta.lossId===lossId) return toTask(row);
    if(!row || row.kind!=="movement_accept" || row.status!=="pending" || !meta.discrepancy || meta.activeReceipt)
      throw new Error("Нет открытого расхождения для сверки");
    const [used]=await db.select({id:tasks.id}).from(tasks).where(sql`${tasks.metadata}->>'lossId'=${lossId}`).limit(1);
    if(used) throw new Error("Это списание уже учтено");
    if(localMode())return atomic(async()=>{
      if(lossId!==id)throw new Error("Обновите задачу и подтвердите локальное списание");
      if(!meta.fromStoreMsId)throw new Error("Не определён склад");
      const outstanding=Object.fromEntries(movementPositions(meta.positions).map(p=>[p.productId,p.quantity-(meta.received?.[p.productId]??0)] as const).filter(([,n])=>n>0));
      if(!Object.keys(outstanding).length) throw new Error("Нет недостачи");
      await postTransfer("loss:"+id,meta.fromStoreMsId,undefined,outstanding,by,row.dealNumber??undefined);
      const next:MovementMeta={...meta,lossId,lossConfirmedBy:by};delete next.discrepancy;
      const [done]=await db.update(tasks).set({status:"done",metadata:next,completedAt:new Date(),completedBy:by}).where(eq(tasks.id,id)).returning();
      return toTask(done!);
    });
    const {doc,positions}=await ms.readMovementLoss(lossId);
    const org=await getMsRef("organization","default");
    if(!doc.applicable || !org || doc.organization?.meta.href!==org.meta.href ||
      doc.store?.meta.href.split("/").pop()!==meta.fromStoreMsId ||
      Date.parse(doc.moment.replace(" ","T")+"+03:00")<row.createdAt.getTime()-1000)
      throw new Error("Проверьте проведение, дату, организацию и склад списания");
    const remaining=new Map(movementPositions(meta.positions).map(p=>[p.productId,p.quantity-(meta.received?.[p.productId]??0)]));
    for(const p of positions) {
      const product=p.assortment.meta.href.split("/").pop()!;
      if(!remaining.has(product) || !(p.quantity>0)) throw new Error("Состав списания не соответствует расхождению");
      remaining.set(product,remaining.get(product)!-p.quantity);
    }
    if([...remaining.values()].some(n=>n!==0))throw new Error("Количество списания не соответствует остатку расхождения");
    await refreshReceiptStock([...remaining.keys()],[meta.fromStoreMsId!]);
    const updatedMeta:MovementMeta={...meta,lossId,lossConfirmedBy:by};delete updatedMeta.discrepancy;
    const [done]=await db.update(tasks).set({status:"done",metadata:updatedMeta,completedAt:new Date(),completedBy:by}).where(eq(tasks.id,id)).returning();
    return toTask(done!);
  }));
}

async function setItemState(
  dealNumber: number,
  itemId: string,
  state: string,
  location: string,
  metadata: Record<string, unknown>,
  executor: Pick<typeof db, "insert"> = db
): Promise<void> {
  await executor
    .insert(dealItemState)
    .values({ dealNumber, itemId, state, location, metadata })
    .onConflictDoUpdate({
      target: [dealItemState.dealNumber, dealItemState.itemId],
      set: { state, location, metadata, updatedAt: new Date() },
    });
}

export async function createMovement(input: {
  idempotencyKey: string;
  fromStoreMsId: string;
  toStoreMsId: string;
  positions: Array<{ productId: string; quantity: number; name?: string }>;
  dealNumber?: number;
  dealItemId?: string;
  store?: string;
  assigneeRole: "consultant" | "logist" | "crm";
  title: string;
  metadata?: Record<string, unknown>;
}, createdBy: string): Promise<Task> {
  if (input.positions.some(p => isSaleAccessory(p.productId))) throw Object.assign(new Error("Аксессуары из быстрого выбора не перемещаются"), {statusCode: 400});
  const [replay] = await db.select().from(tasks).where(eq(tasks.idempotencyKey, input.idempotencyKey)).limit(1);
  if (replay && replay.status !== "pending") return toTask(replay);
  // С заявкой — любой вид. Без заявки — свободное перемещение из очереди задач.
  // На доске номер часто amo-id: локальной строки ещё нет, задачу логисту всё равно ставим.
  let dealKind: string | undefined;
  let dealKindLabel: string | undefined;
  if (input.dealNumber) {
    const byNumber = await deals.getByNumber(input.dealNumber);
    const deal = byNumber ?? (await deals.getByAmoLeadId(input.dealNumber));
    if (deal) {
      await deals.requireDealStore(deal);
      input.dealNumber = deal.number;
      dealKind = deal.kind;
      dealKindLabel = MOVEMENT_DEAL_KIND_LABEL[deal.kind] ?? deal.kind;
    } else {
      const [card] = await deals.searchAmo({ number: input.dealNumber });
      if (!card || card.store === "Не определён") {
        throw Object.assign(new Error("Уточните магазин заявки в amoCRM перед перемещением."), {statusCode:409});
      }
    }
  }

  const task = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`movement:${input.idempotencyKey}`}))`);
    const [existing] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.idempotencyKey, input.idempotencyKey))
      .limit(1);
    if (existing) return toTask(existing);

    const refs = await tx.select().from(msRefs).where(eq(msRefs.kind, "store"));
    const source = refs.find((r) => r.msId === input.fromStoreMsId);
    const target = refs.find((r) => r.msId === input.toStoreMsId);
    if (!source || !target || source.msId===target.msId) throw new Error("Проверьте склады отправления и назначения");

    // Перемещение с центрального склада ведёт логист, из магазина — консультант
    // магазина-источника (п.15). Ответственность всегда на источнике.
    const sourceName = source.name;
    const assigneeRole: Task["assigneeRole"] = isCentralWarehouse(sourceName)
      ? "logist"
      : "consultant";
    const sourceStore = storeForAcceptQueue(sourceName) || sourceName;
    // Позиции запоминаем в задаче: документ перемещения в МойСклад создаётся
    // только при приёмке, чтобы остаток не «прыгал» на склад-получатель заранее.
    for (const item of input.positions) {
      const assortment = await resolveAssortment(item.productId);
      if (!assortment) throw new Error(`Товар ${item.productId} не найден в каталоге`);
    }
    // Имена: из запроса → legacy metadata → каталог МойСклад.
    const legacyNames = Array.isArray(input.metadata?.positions)
      ? (input.metadata!.positions as unknown[]).filter((p): p is string => typeof p === "string")
      : [];
    const catalogNames = await productNamesByMsIds(input.positions.map((p) => p.productId));
    const catalogCodes = await productCodesByMsIds(input.positions.map((p) => p.productId));
    const positionsWithNames: MovementPosition[] = input.positions.map((p, i) => {
      const named = p as MovementPosition;
      const name =
        (isReadableProductName(named.name) ? named.name!.trim() : undefined) ||
        (legacyNames[i] && isReadableProductName(legacyNames[i]) ? legacyNames[i] : undefined) ||
        catalogNames.get(p.productId) ||
        undefined;
      const codes = catalogCodes.get(p.productId);
      const row: MovementPosition = {
        productId: p.productId,
        quantity: p.quantity,
      };
      if (name) row.name = name;
      if (codes?.barcode) row.barcode = codes.barcode;
      if (codes?.code) row.code = codes.code;
      if (codes?.article) row.article = codes.article;
      return row;
    });
    const title = movementTitle("movement", input.dealNumber, positionsWithNames);
    const authorRoleFromMeta =
      typeof input.metadata?.authorRole === "string" ? input.metadata.authorRole : undefined;
    const movementMeta = {
      createdByUserId: input.metadata?.createdByUserId,
      dueDate: input.metadata?.dueDate,
      assigneeName: input.metadata?.assigneeName,
      positions: positionsWithNames,
      fromStoreMsId: input.fromStoreMsId,
      toStoreMsId: input.toStoreMsId,
      // UI-имена из формы приоритетнее (понятнее консультанту), иначе — как в МС.
      from: (typeof input.metadata?.from === "string" && input.metadata.from) || sourceName,
      to: (typeof input.metadata?.to === "string" && input.metadata.to) || target.name,
      needsSetup: false,
      authorRole: authorRoleFromMeta || input.assigneeRole,
      ...(dealKind ? { dealKind, dealKindLabel } : {}),
    };

    // Движок мог заранее поставить задачу-напоминание «Оформить перемещение».
    // Дозаполняем её, а не плодим вторую задачу по той же заявке.
    if (input.dealNumber) {
      const [pending] = await tx
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.dealNumber, input.dealNumber),
            eq(tasks.kind, "movement"),
            eq(tasks.status, "pending")
          )
        )
        .limit(1);
      if (pending && (pending.metadata as MovementMeta | null)?.needsSetup) {
        const [filled] = await tx
          .update(tasks)
          .set({
            assigneeRole,
            title,
            store: sourceStore,
            dealItemId: input.dealItemId ?? pending.dealItemId,
            idempotencyKey: input.idempotencyKey,
            metadata: movementMeta,
          })
          .where(eq(tasks.id, pending.id))
          .returning();
        if (filled) return toTask(filled);
      }
    }

    const [row] = await tx.insert(tasks).values({
      kind: "movement",
      dealNumber: input.dealNumber,
      dealItemId: input.dealItemId,
      store: sourceStore,
      assigneeRole,
      title,
      idempotencyKey: input.idempotencyKey,
      metadata: movementMeta,
      createdBy,
    }).returning();
    if (!row) throw new Error("Не удалось создать задачу перемещения");

    if (input.dealNumber && input.dealItemId) {
      // В location всегда имя из справочника расположений, а не msId склада:
      // это же значение видно консультанту в поиске товара и в карточке заявки.
      const location = itemLocationFromMsName(sourceName);
      await tx.insert(dealItemState).values({
        dealNumber: input.dealNumber,
        itemId: input.dealItemId,
        state: "needs_move",
        location,
        metadata: movementMeta,
      }).onConflictDoUpdate({
        target: [dealItemState.dealNumber, dealItemState.itemId],
        set: {
          state: "needs_move",
          location,
          metadata: movementMeta,
          updatedAt: new Date(),
        },
      });
    }
    return toTask(row);
  });

  // Повтор уже отправленного перемещения не откатывает заявку назад.
  if (task.status !== "pending") return task;
  // При новом перемещении сохраняем вид и ставим «Ждет товар».
  if (input.dealNumber && dealKind) {
    const deal = await deals.getByNumber(input.dealNumber).catch(() => null);
    if (deal && deal.stage !== "Ждет товар") {
      await deals.updateStage(String(input.dealNumber), "Ждет товар", createdBy).catch(() => {});
    }
    // Товар ещё едет — откладывать рано; снимаем висящую «Сделать отложку».
    await db
      .update(tasks)
      .set({
        status: "cancelled",
        completedBy: createdBy,
        completedAt: new Date(),
      })
      .where(
        and(
          eq(tasks.dealNumber, input.dealNumber),
          eq(tasks.kind, "reserve"),
          eq(tasks.status, "pending")
        )
      )
      .catch(() => {});
  }

  return task;
}
