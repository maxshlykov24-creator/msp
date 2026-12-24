import { and, eq, gt, isNotNull, sql, type SQL } from "drizzle-orm";
import { localMode } from "../env.js";
import { db } from "../db/index.js";
import { products, stock } from "../db/schema.js";
import {
  computeCompleteness,
  findSuitFrontConflicts,
  STORE_TO_WAREHOUSE,
  suitPriceOf,
  effectiveSuitPriceRules,
  suitModelKey,
} from "@kassa/shared";
import type { SuitCompleteness, SuitLine, SuitModel, SuitPart, SuitStockLine } from "@kassa/shared";
import { getAppSettings } from "./settings.js";

/**
 * Комплектность костюмов: загрузка остатков костюмных изделий и расчёт.
 * Сам расчёт лежит в `@kassa/shared` (computeCompleteness) — он чистый, поэтому
 * проверяется на живой выгрузке МойСклада без поднятия базы.
 */

async function loadStockLines(): Promise<SuitStockLine[]> {
  const rows = await db
    .select({
      msId: products.msId,
      variation: products.variation,
      size: products.size,
      height: products.height,
      color: products.color,
      pattern: products.pattern,
      fit: products.fit,
      part: products.suitPart,
      line: products.suitLine,
      warehouse: stock.warehouseName,
      qty: stock.quantity,
    })
    .from(products)
    .leftJoin(stock, sql`${stock.productMsId} = ${products.msId}`)
    .where(
      and(isNotNull(products.suitPart), isNotNull(products.variation), localMode()?undefined:gt(stock.quantity, "0"))
    );

  return rows
    .map((r) => ({
      msId: r.msId,
      variation: (r.variation ?? "").trim(),
      size: (r.size ?? "").trim(),
      height: (r.height ?? "").trim(),
      color: r.color,
      pattern: r.pattern,
      fit: (r.fit ?? "").trim(),
      part: r.part as SuitPart,
      line: (r.line as SuitLine) ?? "regular",
      warehouse: r.warehouse??"",
      qty: Math.max(0, Math.floor(Number(r.qty) || 0)),
    }))
    .filter((r) => r.variation && (localMode() || r.qty > 0));
}

/**
 * Все костюмные позиции каталога, включая те, у которых остатка нет ни на
 * одном складе (блок 3 плана «Костюм в кассе, цены прайса, поиск», созвон
 * 09.09): LEFT JOIN вместо inner — товар без строки в `stock` попадает в
 * список одной строкой с `qty: 0`, а не выпадает из модели совсем.
 */
type CatalogSuitLine = SuitStockLine & { syncDay: string };

async function loadCatalogSuitLines(candidateVariations?: SQL): Promise<CatalogSuitLine[]> {
  const rows = await db
    .select({
      msId: products.msId,
      syncDay: sql<string>`to_char(${products.updatedAt} at time zone 'Europe/Moscow', 'YYYY-MM-DD')`,
      name: products.name,
      article: products.article,
      code: products.code,
      barcode: products.barcode,
      category: products.category,
      variation: products.variation,
      size: products.size,
      height: products.height,
      color: products.color,
      pattern: products.pattern,
      fit: products.fit,
      part: products.suitPart,
      line: products.suitLine,
      warehouse: stock.warehouseName,
      qty: stock.quantity,
    })
    .from(products)
    .leftJoin(stock, sql`${stock.productMsId} = ${products.msId}`)
    .where(and(isNotNull(products.suitPart), isNotNull(products.variation), candidateVariations));

  return rows
    .map((r) => ({
      msId: r.msId,
      syncDay: r.syncDay,
      name: r.name ?? "",
      article: r.article,
      code: r.code,
      barcode: r.barcode,
      category: r.category,
      variation: (r.variation ?? "").trim(),
      size: (r.size ?? "").trim(),
      height: (r.height ?? "").trim(),
      color: r.color,
      pattern: r.pattern,
      fit: (r.fit ?? "").trim(),
      part: r.part as SuitPart,
      line: (r.line as SuitLine) ?? "regular",
      warehouse: r.warehouse ?? "",
      qty: Math.max(0, Math.floor(Number(r.qty) || 0)),
    }))
    .filter((r) => r.variation);
}

export interface CatalogSuitModel extends SuitModel {
  /** Цена костюма из матрицы кассы; null — правило не нашлось (см. suitPricing.ts). */
  priceRub: number | null;
}

export async function listSuitFrontConflicts() {
  const jackets = await db.select({
    msId: products.msId, name: products.name, size: products.size,
    variation: products.variation, fit: products.fit, height: products.height, line: products.suitLine,
  }).from(products).where(and(eq(products.suitPart, "jacket"), isNotNull(products.variation)));
  return findSuitFrontConflicts(jackets.map(j => ({
    ...j, size: (j.size ?? "").trim(), variation: (j.variation ?? "").trim(),
    fit: (j.fit ?? "").trim(), height: (j.height ?? "").trim(), line: (j.line as SuitLine) ?? "regular",
  })));
}

/**
 * Модели костюмов для поиска по каталогу: показывает модель, даже если
 * остатка нет ни на одном складе (в отличие от экрана «Костюмы», который
 * решает задачу комплектности реального остатка). Цена — из матрицы кассы.
 */
export async function catalogSuitModels(query: {
  q?: string;
  warehouse?: string;
  candidateVariations?: SQL;
  limit?: number;
}): Promise<{ models: CatalogSuitModel[]; total: number }> {
  const settings = await getAppSettings();
  const lines = await loadCatalogSuitLines(query.candidateVariations);

  // Имя и группа пиджака по ключу модели — нужны только для сопоставления с
  // матрицей цен (suitPriceOf смотрит на реальное наименование МС, а не на
  // заголовок модели, который «Костюм тройка чёрный slim» и т.п.).
  const jacketByKey = new Map<string, CatalogSuitLine>();
  for (const line of lines) {
    if (line.part !== "jacket") continue;
    const key = suitModelKey(line);
    // В зеркале остаются архивные модификации прежнего вида. Для цены берём
    // вид из последней дневной сверки этой модели, включая нулевые остатки.
    const prior = jacketByKey.get(key);
    if (!prior || line.syncDay > prior.syncDay) jacketByKey.set(key, line);
  }

  const { models } = computeCompleteness(lines, {
    tolerance: settings.suitSizeTolerance,
    warehouse: query.warehouse,
    q: query.q,
    keepZeroSizes: true,
  });

  const rules = effectiveSuitPriceRules(settings.suitPriceOverrides);
  const priced: CatalogSuitModel[] = models.map((m) => {
    const pieces = m.composition.includes("vest") ? 3 : 2;
    const jacket = jacketByKey.get(m.modelId);
    const matched = suitPriceOf(
      {
        jacketName: jacket?.name ?? m.title,
        category: jacket?.category ?? "",
        pieces,
        line: m.line,
        height: m.height ?? "",
      },
      rules
    );
    return { ...m, priceRub: matched ? matched.priceRub : null };
  });

  const limited = query.limit && query.limit > 0 ? priced.slice(0, query.limit) : priced;
  return { models: limited, total: priced.length };
}

export interface CompletenessQuery {
  /** Название склада МойСклад; для консультанта подставляется его магазин. */
  warehouse?: string;
  /** Магазин кассы — переводится в склад по STORE_TO_WAREHOUSE. */
  store?: string;
  /** Поиск по вариации, цвету, названию. */
  q?: string;
  limit?: number;
}

export async function suitCompleteness(query: CompletenessQuery): Promise<SuitCompleteness> {
  const settings = await getAppSettings();
  const warehouse =
    query.warehouse?.trim() ||
    (query.store ? STORE_TO_WAREHOUSE[query.store as keyof typeof STORE_TO_WAREHOUSE] : undefined) ||
    undefined;
  const lines = await loadStockLines();
  return computeCompleteness(lines, {
    keepZeroSizes:localMode(),
    tolerance: settings.suitSizeTolerance,
    warehouse,
    q: query.q,
    limit: query.limit,
  });
}

/**
 * Полупарки одной строкой на выгрузку колл-менеджеру: что лежит без пары, в
 * каком размере и чего к нему не хватает.
 */
export async function halfSetList(query: CompletenessQuery): Promise<
  Array<{
    variation: string;
    title: string;
    size: string;
    part: SuitPart;
    qty: number;
    missing: SuitPart[];
    nearestSizes: string[];
  }>
> {
  const { models } = await suitCompleteness({ ...query, limit: undefined });
  const rows: Array<{
    variation: string;
    title: string;
    size: string;
    part: SuitPart;
    qty: number;
    missing: SuitPart[];
    nearestSizes: string[];
  }> = [];
  for (const model of models) {
    for (const size of model.sizes) {
      for (const orphan of size.orphans) {
        rows.push({
          variation: model.variation,
          title: model.title,
          size: size.size,
          part: orphan.part,
          qty: orphan.qty,
          missing: orphan.missing,
          nearestSizes: orphan.nearestSizes,
        });
      }
    }
  }
  return rows;
}
