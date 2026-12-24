import { and, or, ilike, eq, inArray, asc, sql, type SQL } from "drizzle-orm";
import { db, sql as pg } from "../db/index.js";
import { products, stock, msRefs, productFolders } from "../db/schema.js";
import {
  CDEK_LOCATION,
  CDEK_WAREHOUSE_ID,
  catalogSearchTerms,
  matchesCatalogTerms,
  CODE_CYRILLIC, CODE_LATIN, CODE_SEPARATORS, SEARCH_PUNCTUATION, SEARCH_PUNCTUATION_ASCII,
  STORE_TO_WAREHOUSE,
  classifyHall,
  hallKeywordNeedsWordBoundary,
  hallNamedKeywords,
  hallSectionKeywords,
  hallSectionOf,
  normalizeHallSection,
  sortWarehousesByDisplayOrder,
  warehouseDisplayIndex,
  suitFamilyOf,
} from "@kassa/shared";
import type { HallSectionId } from "@kassa/shared";
import { localMode } from "../env.js";
import * as ms from "../clients/ms.js";
import { extractIdFromHref } from "./bootstrap.js";
import { completeAccessoryIds, isSaleAccessory } from "@kassa/shared";
import type { Deal, CatalogBrowseQuery, Product, SaleAccessory, SuitPart } from "@kassa/shared";
import { catalogSuitModels, type CatalogSuitModel } from "./suitSets.js";

/** Группа для UI: pathName МС или префикс имени до « (» (у вариантов pathName часто пустой). */
function displayCategory(category: string | null | undefined, name: string): string {
  const fromMs = category?.trim();
  if (fromMs) return fromMs;
  const cut = name.indexOf(" (");
  const inferred = (cut > 0 ? name.slice(0, cut) : name).trim();
  return inferred || "Без категории";
}

type ProductRow = Pick<typeof products.$inferSelect,"msId"|"name"|"article"|"code"|"category"|"price"|"barcode">;

/**
 * Позиции, лежащие в СДЭК. Склада «СДЭК» в МойСклад нет: это расположение
 * позиции в заявке кассы, поэтому количество собираем из `deal_item_state`
 * и количества позиции внутри `deals.data` (созвон 09.09 — видеть СДЭК строкой
 * в остатках товара).
 */
async function cdekQtyByProduct(productMsIds: string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (productMsIds.length === 0) return result;
  const rows = await db.execute(sql`
    select s.item_id as item_id,
           coalesce(sum(coalesce((i->>'qty')::numeric, 1)), 0) as qty
      from deal_item_state s
      join deals d on d.number = s.deal_number
      left join lateral jsonb_array_elements(d.data->'items') i
             on i->>'productId' = s.item_id
     where s.location ilike 'сдэк%'
       -- Закрытая заявка означает, что посылку уже забрали или вернули:
       -- в СДЭК такая позиция больше не лежит.
       and d.stage not in ('Успех', 'Провал')
       and s.item_id in (${sql.join(
         productMsIds.map((id) => sql`${id}`),
         sql`, `
       )})
     group by s.item_id
  `);
  const raw = (Array.isArray(rows) ? rows : ((rows as { rows?: unknown[] }).rows ?? [])) as Array<{
    item_id: string;
    qty: string | number;
  }>;
  for (const r of raw) {
    const qty = Number(r.qty) || 0;
    if (qty > 0) result.set(r.item_id, qty);
  }
  return result;
}

function cdekLine(qty: number): NonNullable<Product["warehouses"]>[number] {
  return {
    warehouseMsId: CDEK_WAREHOUSE_ID,
    name: CDEK_LOCATION,
    available: qty,
    reserve: 0,
    stock: qty,
  };
}

export async function transitQuantities(ids: string[]) {
  if (!ids.length) return new Map<string,number>();
  const rows=await pg<{product:string; warehouse:string; units:number}[]>`
    select planned.product, planned.warehouse, sum(greatest(0, planned.qty - planned.received))::int units from (
      select t.id, t.metadata->>'fromStoreMsId' warehouse, p->>'productId' product,
        sum((p->>'quantity')::numeric) qty, coalesce((t.metadata->'received'->>(p->>'productId'))::numeric,0) received
      from tasks t cross join lateral jsonb_array_elements(case when jsonb_typeof(t.metadata->'positions')='array'
        then t.metadata->'positions' else '[]'::jsonb end) p
      where t.kind='movement_accept' and t.status='pending' and p->>'productId' in ${pg(ids)}
      group by t.id, p->>'productId'
    ) planned group by planned.product,planned.warehouse`;
  return new Map(rows.map(r=>[r.product+":"+r.warehouse,Number(r.units)]));
}

export async function refreshReceiptStock(ids:string[], warehouses:string[]) {
  if(localMode())return;
  for(const id of ids) {
    const item=await resolveAssortment(id);
    if(!item) throw new Error("Позиция приёмки отсутствует в каталоге");
    const rows=await ms.getStockForProduct(id,item.type==="variant"?"variant":"product");
    const missing = new Set(warehouses);
    for(const row of rows) for(const entry of row.stockByStore??[]) {
      const warehouse=extractIdFromHref(entry.meta.href);
      if(!warehouse || !warehouses.includes(warehouse)) continue;
      missing.delete(warehouse);
      const quantity=String((entry.stock??0)-(entry.reserve??0));
      await db.insert(stock).values({productMsId:id,warehouseMsId:warehouse,warehouseName:entry.name,quantity})
        .onConflictDoUpdate({target:[stock.productMsId,stock.warehouseMsId],set:{quantity,updatedAt:new Date()}});
    }
    if (missing.size) {
      await db.update(stock).set({quantity: "0", updatedAt: new Date()})
        .where(and(eq(stock.productMsId, id), inArray(stock.warehouseMsId, [...missing])));
    }
  }
}

async function attachStock(rows: ProductRow[], storeName?: string): Promise<Product[]> {
  if (rows.length === 0) return [];
  const preferredWarehouse = storeName
    ? STORE_TO_WAREHOUSE[storeName as keyof typeof STORE_TO_WAREHOUSE] ?? undefined
    : undefined;

  const msIds = rows.map((r) => r.msId);
  const [stockRows,transit] = await Promise.all([db.select().from(stock).where(inArray(stock.productMsId, msIds)),transitQuantities(msIds)]);
  const warehousesByProduct = new Map<string, Product["warehouses"]>();
  const stockByProduct = new Map<string, number>();
  for (const s of stockRows) {
    const qty = (Number(s.quantity)||0)-(transit.get(s.productMsId+":"+s.warehouseMsId)??0);
    const line = {
      updatedAt: s.updatedAt.toISOString(), reserveUnknown: !localMode(),
      warehouseMsId: s.warehouseMsId,
      name: s.warehouseName || s.warehouseMsId,
      available: qty,
      reserve: 0,
      stock: qty,
    };
    const list = warehousesByProduct.get(s.productMsId) ?? [];
    list.push(line);
    warehousesByProduct.set(s.productMsId, list);
    if (!preferredWarehouse || s.warehouseName === preferredWarehouse) {
      stockByProduct.set(s.productMsId, (stockByProduct.get(s.productMsId) ?? 0) + qty);
    }
  }

  const cdek = await cdekQtyByProduct(msIds);

  return rows.map((r) => {
    const warehouses = sortWarehousesByDisplayOrder(warehousesByProduct.get(r.msId) ?? []);
    const cdekQty = cdek.get(r.msId) ?? 0;
    if (cdekQty > 0) warehouses.push(cdekLine(cdekQty));
    return {
      id: r.msId,
      name: r.name,
      sku: r.article ?? r.code ?? "",
      category: displayCategory(r.category, r.name),
      price: r.price / 100,
      store: storeName ?? "",
      stock: stockByProduct.get(r.msId) ?? 0,
      barcode: r.barcode ?? undefined,
      warehouses,
    };
  });
}

/** The cash register owns the catalogue. External references are used only by the exporter. */
export async function accessoryCatalogRows() {
  const [setting] = await pg<{ value: unknown }[]>`select value from app_settings where key = 'sale_accessories'`;
  const rows = setting?.value;
  if (!Array.isArray(rows) || !completeAccessoryIds(rows.map(row => row?.id)) ||
      rows.some(row => !row || typeof row.label !== "string" || !row.label.trim() ||
        !Number.isSafeInteger(row.priceRub) || row.priceRub <= 0)) {
    throw Object.assign(new Error("Проверьте справочник аксессуаров кассы"), {statusCode: 503});
  }
  return rows.map((row): {id: string; label: string; priceRub: number} =>
    ({ id: row.id, label: row.label, priceRub: row.priceRub }));
}

export async function saleAccessories(): Promise<SaleAccessory[]> {
  return (await accessoryCatalogRows()).map(({id, label, priceRub}) => ({
    label, product: {id, name: label, category: "Аксессуары", price: priceRub},
  }));
}

export async function checkAccessoryPrices(deal: Pick<Deal, "items" | "kind">, previous: Deal["items"] = []) {
  const added = deal.items.filter(item => isSaleAccessory(item.productId) && !item.isReturn && deal.kind !== "refund"
    && !previous.some(old => old.productId === item.productId && old.name === item.name && old.price === item.price));
  if (!added.length) return;
  const current = await accessoryCatalogRows();
  for (const item of added) {
    const row = current.find(row => row.id === item.productId);
    if (row?.priceRub !== item.price || row.label !== item.name)
      throw Object.assign(new Error("Изменился прайс аксессуаров. Уберите позицию и добавьте её заново."), {statusCode:409});
  }
}

export async function accessoryServiceIds(): Promise<Record<string, string>> {
  const [setting] = await pg`select value from app_settings where key = 'sale_accessory_ms_services'`;
  return setting?.value ?? {};
}

export async function pocketSquare(store?: string) {
  const rows = await db.select().from(products).where(and(eq(products.name,"Платок"),eq(products.msType,"product"))).limit(2);
  if (rows.length !== 1) throw Object.assign(new Error("Проверьте карточку «Платок» в каталоге"), {statusCode:409});
  return (await attachStock(rows,store))[0];
}

export async function lookupBarcode(code: string, store?: string): Promise<Product[]> {
  const clean = code.trim();
  if (!clean || clean.length > 200) return [];
  const matches = await db.select().from(products).where(or(
    eq(products.barcode, clean), sql`${products.barcodes} @> array[${clean}]::text[]`
  )).limit(2);
  return attachStock(matches, store);
}

// Поиск по каталогу: вариация первой, затем имя / артикул / код / штрихкод.
// Несколько слов через пробел — AND по токенам (пример: «GO109SL12 черный»).
// «Доступно» и разбивка по складам из локального кэша stock — без N запросов в МойСклад.
// Live-детализация одного товара — getProductStockByWarehouses.

function normalizedText(value: SQL) {
  return sql`translate(lower(${value}), ${SEARCH_PUNCTUATION}, ${SEARCH_PUNCTUATION_ASCII})`;
}

function foldedCode(value: SQL) {
  return sql`translate(${normalizedText(value)}, ${CODE_CYRILLIC}, ${CODE_LATIN})`;
}

function compactCode(value: SQL) {
  return sql`translate(${value}, ${CODE_SEPARATORS}, '')`;
}

// Оба маршрута ищут каждое слово в одной модификации. strpos воспринимает знаки
// буквально. Уплотнять можно только каждый артикул отдельно, а не текст названия.
function catalogTextQuery(query: string) {
  const terms = catalogSearchTerms(query);
  if (!terms.length) return { condition: undefined, rank: sql`0` };
  if (terms.some(t => t.invalid)) return { condition: sql`false`, rank: sql`0::integer` };
  const p = products;
  const text = normalizedText(sql`concat_ws(' ', ${p.name}, ${p.category}, ${p.color}, ${p.pattern}, ${p.fit},
    ${p.size}, ${p.height}, concat_ws('/', ${p.size}, ${p.height}), ${p.variation}, ${p.article}, ${p.code}, ${p.barcode})`);
  const codes = foldedCode(sql`concat_ws(chr(31), ${p.variation}, ${p.article}, ${p.code}, ${p.barcode})`);
  const variation = foldedCode(sql`trim(${p.variation})`);
  const condition = and(...terms.map(t => t.phrase ? sql`${text} ~ ${t.phrase}` : or(
    sql`strpos(${text}, ${t.text}) > 0`,
    t.color ? sql`strpos(${text}, ${t.color}) > 0` : undefined,
    t.code ? sql`strpos(${codes}, ${t.code}) > 0` : undefined,
    t.compact ? sql`strpos(${compactCode(codes)}, ${t.compact}) > 0` : undefined,
  )));

  const scores = terms.map(t => sql`CASE
    WHEN ${p.barcode} = ${t.text} THEN 0
    WHEN ${variation} = ${t.code ?? t.text} THEN 1
    ${t.compact ? sql`WHEN ${compactCode(variation)} = ${t.compact} THEN 2` : sql``}
    WHEN lower(${p.article}) = ${t.text} OR lower(${p.code}) = ${t.text} THEN 3
    WHEN ${or(sql`strpos(${variation}, ${t.code ?? t.text}) > 0`,
      t.compact ? sql`strpos(${compactCode(variation)}, ${t.compact}) > 0` : undefined)} THEN 4
    ELSE 5 END`);
  // Числа внутри артикула остаются доступны, точные размер и рост идут первыми при уточнении.
  const dimensions = terms.filter(t => /^(?:\d{1,3}|\d?x{0,3}[sml])$/.test(t.text));
  const dimensionHits = terms.length > 1 && dimensions.length
    ? sql.join(dimensions.map(t => sql`CASE WHEN lower(${p.size}) = ${t.text} OR ${p.height} = ${t.text} THEN 1 ELSE 0 END`), sql` + `)
    : sql`0`;
  return { condition, rank: sql`least(${sql.join(scores, sql`, `)}) * ${dimensions.length + 1} - (${dimensionHits})` };
}

/**
 * Карточка вида («Брюки от смокинга») не продаётся: складская позиция —
 * модификация. Прячем товар, у которого модификации уже есть, и костюмный
 * вид без характеристик. Штучный товар без модификаций (аксессуар, сертификат)
 * остаётся.
 */
function notBareParentSql() {
  return sql`NOT (
    ${products.msType} = 'product'
    AND (
      ${products.name} IN (
        SELECT DISTINCT parent.name
        FROM products parent
        JOIN products child
          ON split_part(child.name, ' (', 1) = split_part(parent.name, ' (', 1)
         AND starts_with(child.name, parent.name || ' (')
        WHERE parent.ms_type = 'product' AND child.ms_type = 'variant'
      )
      OR (
        ${products.category} ILIKE '1. Костюмы%'
        AND coalesce(${products.suitPart}, '') <> ''
        AND ${products.name} NOT LIKE '% (%'
      )
    )
  )`;
}

export async function searchCatalog(
  q: string,
  limit: number,
  storeName?: string,
  category?: string,
  browse?: boolean,
  offset = 0
): Promise<Product[]> {
  if (browse && !q.trim() && !category?.trim()) {
    // Обзор по разделам: больше позиций, чтобы UI собрал модели без модификаций.
    return browseCatalogByGroups(storeName, Math.min(Math.max(limit, 80), 120));
  }

  const search = catalogTextQuery(q);
  const cat = category?.trim();
  // Фильтр группы: либо pathName МС, либо префикс имени (для вариантов без категории).
  const categoryCondition = cat
    ? or(
        ilike(products.category, `${cat}%`),
        and(
          sql`coalesce(trim(${products.category}), '') = ''`,
          or(eq(sql`split_part(${products.name}, ' (', 1)`, cat), ilike(products.name, `${cat} (%`))
        )
      )
    : undefined;
  const rows = await db
    .select()
    .from(products)
    .where(and(
      inArray(products.msType, ["product", "variant"]),
      notBareParentSql(),
      search.condition,
      categoryCondition
    ))
    .orderBy(...(search.condition ? [search.rank] : []), asc(products.name), asc(products.msId))
    .limit(limit)
    .offset(offset);

  return attachStock(rows, storeName);
}

/**
 * Обзор без поиска: только 5 разделов зала (1–5).
 * Берём до perModel вариаций на модель, чтобы список не залипал на одном «Брюки».
 */
export async function browseCatalogByGroups(storeName?: string, perGroup = 80): Promise<Product[]> {
  const perModel = 4;
  const result = await db.execute(sql`
    WITH hall AS (
      SELECT
        p.*,
        CASE
          WHEN p.category LIKE '1. Костюмы%' THEN '1. Костюмы'
          WHEN p.category LIKE '3. Верхняя одежда%' THEN '3. Верхняя одежда'
          WHEN p.category LIKE '2. Одежда%' THEN '2. Одежда'
          WHEN p.category LIKE '4. Обувь%' THEN '4. Обувь'
          WHEN p.category LIKE '5. Аксессуары%' THEN '5. Аксессуары'
          ELSE NULL
        END AS hall_grp,
        nullif(trim(split_part(p.name, ' (', 1)), '') AS model
      FROM products p
      WHERE p.ms_type IN ('product', 'variant')
        AND coalesce(trim(p.category), '') <> ''
    ),
    numbered AS (
      SELECT
        hall.*,
        row_number() OVER (
          PARTITION BY hall_grp, model
          ORDER BY CASE WHEN ms_type = 'product' THEN 0 ELSE 1 END, name
        ) AS rn_model,
        row_number() OVER (
          PARTITION BY hall_grp
          ORDER BY CASE WHEN ms_type = 'product' THEN 0 ELSE 1 END, model, name
        ) AS rn_hall
      FROM hall
      WHERE hall_grp IS NOT NULL AND model IS NOT NULL
    )
    SELECT
      id, ms_id, name, article, code, barcode, category, price,
      ms_meta_href, ms_type, updated_at, hall_grp AS grp
    FROM numbered
    WHERE rn_model <= ${perModel} AND rn_hall <= ${Math.max(perGroup, 120)}
    ORDER BY hall_grp, model, name
    LIMIT ${Math.max(perGroup, 120) * 5}
  `);

  const rawRows = (Array.isArray(result)
    ? result
    : ((result as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;

  const rows = rawRows.map((row) => ({
    id: String(row.id),
    msId: String(row.ms_id),
    name: String(row.name),
    article: (row.article as string | null) ?? null,
    code: (row.code as string | null) ?? null,
    barcode: (row.barcode as string | null) ?? null,
    barcodes: [],
    // Полный path МС сохраняем — верхний раздел для UI режется на клиенте.
    category: (row.category as string | null) ?? null,
    price: Number(row.price) || 0,
    msMetaHref: String(row.ms_meta_href),
    msType: String(row.ms_type),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)) : new Date(),
  })) as ProductRow[];

  return attachStock(rows, storeName);
}

export type WarehouseStockLine = NonNullable<Product["warehouses"]>[number];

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

/**
 * Остатки по складам для позиции.
 * Сначала локальный кэш (быстро, для мобилки), затем живой отчёт МойСклад (до 8с).
 * `cacheOnly` — только кэш, для списков без N live-запросов в МС.
 */
export async function getProductStockByWarehouses(
  productMsId: string,
  opts?: { cacheOnly?: boolean }
): Promise<{
  productId: string;
  name: string;
  warehouses: WarehouseStockLine[];
  source: "cache" | "live" | "mixed";
  preliminary?: boolean;
}> {
  const productRows = await db.select().from(products).where(eq(products.msId, productMsId)).limit(1);
  const product = productRows[0];
  const productName = product?.name ?? productMsId;
  const assortmentType = (product?.msType as "product" | "variant" | undefined) ?? "product";

  const knownStores = await db.select().from(msRefs).where(eq(msRefs.kind, "store"));
  const byId = new Map<string, WarehouseStockLine>();
  for (const s of knownStores) {
    byId.set(s.msId, {
      unknown: !localMode(),
      warehouseMsId: s.msId,
      name: s.name,
      available: 0,
      reserve: 0,
      stock: 0,
    });
  }

  // Локальный кэш (доступно ≈ quantity после синка)
  const localRows = await db.select().from(stock).where(eq(stock.productMsId, productMsId));
  let fromCache = false;
  for (const s of localRows) {
    fromCache = true;
    const qty = Number(s.quantity) || 0;
    byId.set(s.warehouseMsId, {
      updatedAt: s.updatedAt.toISOString(), reserveUnknown: !localMode(),
      warehouseMsId: s.warehouseMsId,
      name: s.warehouseName || byId.get(s.warehouseMsId)?.name || s.warehouseMsId,
      available: qty,
      reserve: byId.get(s.warehouseMsId)?.reserve ?? 0,
      stock: qty,
    });
  }

  let fromLive = false;
  if (!localMode() && !opts?.cacheOnly) {
    const report = await withTimeout(
      ms.getStockForProduct(productMsId, assortmentType === "variant" ? "variant" : "product").catch(
        (error) => {
          if (ms.isMoySkladAuthError(error)) throw error;
          return [] as ms.MsStockRow[];
        }
      ),
      8_000,
      [] as ms.MsStockRow[]
    );

    for (const row of report) {
      for (const byStore of row.stockByStore ?? []) {
        const whId = extractIdFromHref(byStore.meta.href);
        if (!whId) continue;
        fromLive = true;
        const stockQty = byStore.stock ?? 0;
        const reserve = byStore.reserve ?? 0;
        byId.set(whId, {
          updatedAt: new Date().toISOString(),
          warehouseMsId: whId,
          name: byStore.name || byId.get(whId)?.name || whId,
          stock: stockQty,
          reserve,
          available: stockQty - reserve,
        });
      }
    }
  }

  const transit=await transitQuantities([productMsId]);
  for(const line of byId.values()) {
    const traveling=transit.get(productMsId+":"+line.warehouseMsId)??0;
    line.available-=traveling;
  }
  const warehouses = sortWarehousesByDisplayOrder([...byId.values()]);
  // СДЭК — не склад МойСклад. Строка всегда видна, даже при нуле:
  // «В пути» это свои перемещения, СДЭК — доставка клиенту по открытым заявкам.
  const cdekQty = (await cdekQtyByProduct([productMsId])).get(productMsId) ?? 0;
  warehouses.push(cdekLine(cdekQty));
  warehouses.sort((a, b) => warehouseDisplayIndex(a.name) - warehouseDisplayIndex(b.name));
  const source: "cache" | "live" | "mixed" =
    fromLive && fromCache ? "mixed" : fromLive ? "live" : "cache";

  return { productId: productMsId, name: productName, warehouses, source, ...(localMode()?{preliminary:true}:{}) };
}

export async function resolveAssortment(productMsId: string): Promise<{ href: string; type: string } | null> {
  const rows = await db.select().from(products).where(eq(products.msId, productMsId)).limit(1);
  const r = rows[0];
  if (!r) return null;
  return { href: r.msMetaHref, type: r.msType };
}

/** Имена товаров по msId — для карточек задач (позиции перемещения). */
export async function productNamesByMsIds(msIds: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(msIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ msId: products.msId, name: products.name })
    .from(products)
    .where(inArray(products.msId, unique));
  return new Map(rows.map((r) => [r.msId, r.name]));
}

/** Группа МойСклад по msId — по ней считаются костюмы в чеке для САР. */
export async function productCategoriesByMsIds(msIds: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(msIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ msId: products.msId, category: products.category })
    .from(products)
    .where(inArray(products.msId, unique));
  return new Map(rows.map((r) => [r.msId, r.category ?? ""]));
}

/**
 * Часть костюма и вариация по msId — по ним костюм в чеке считается как костюм,
 * а не как три позиции. Позиции без части костюма в карту не попадают.
 */
export async function suitPartsByMsIds(
  msIds: string[]
): Promise<Map<string, { part: SuitPart; variation: string }>> {
  const unique = [...new Set(msIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ msId: products.msId, part: products.suitPart, variation: products.variation })
    .from(products)
    .where(inArray(products.msId, unique));
  const map = new Map<string, { part: SuitPart; variation: string }>();
  for (const r of rows) {
    if (!r.part || !r.variation) continue;
    map.set(r.msId, { part: r.part as SuitPart, variation: r.variation });
  }
  return map;
}

/** Данные части костюма по msId — вход для подбора цены костюма (suitPricing.ts). */
export interface SuitPricingInfo {
  msId: string;
  name: string;
  category: string | null;
  variation: string;
  part: SuitPart;
  size: string;
  height: string;
  color: string;
  pattern: string;
  fit: string;
  line: "smoking" | "regular";
  priceRub: number;
}

export async function suitPricingInfoByMsIds(msIds: string[]): Promise<Map<string, SuitPricingInfo>> {
  const unique = [...new Set(msIds.map((id) => id.trim()).filter(Boolean))];
  const map = new Map<string, SuitPricingInfo>();
  if (unique.length === 0) return map;
  const rows = await db
    .select({
      msId: products.msId,
      name: products.name,
      category: products.category,
      variation: products.variation,
      part: products.suitPart,
      size: products.size,
      height: products.height,
      color: products.color,
      pattern: products.pattern,
      fit: products.fit,
      line: products.suitLine,
      price: products.price,
    })
    .from(products)
    .where(inArray(products.msId, unique));
  for (const r of rows) {
    if (!r.part || !r.variation) continue;
    map.set(r.msId, {
      msId: r.msId,
      name: r.name,
      category: r.category,
      variation: r.variation,
      part: r.part as SuitPart,
      size: (r.size ?? "").trim(),
      height: (r.height ?? "").trim(),
      color: (r.color ?? "").trim(),
      pattern: (r.pattern ?? "").trim(),
      fit: (r.fit ?? "").trim(),
      line: (r.line as "smoking" | "regular") ?? "regular",
      priceRub: r.price / 100,
    });
  }
  return map;
}

/** Штрихкод / код / артикул по msId — для скана при отправке и приёмке. */
export async function productCodesByMsIds(
  msIds: string[]
): Promise<Map<string, { barcode?: string; code?: string; article?: string }>> {
  const unique = [...new Set(msIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({
      msId: products.msId,
      barcode: products.barcode,
      code: products.code,
      article: products.article,
    })
    .from(products)
    .where(inArray(products.msId, unique));
  return new Map(
    rows.map((r) => [
      r.msId,
      {
        barcode: r.barcode ?? undefined,
        code: r.code ?? undefined,
        article: r.article ?? undefined,
      },
    ])
  );
}

export async function listCatalogReferences(): Promise<{
  categories: string[];
  groups: Array<{ name: string; path: string }>;
  /** Дерево групп из МойСклад: эталон иерархии, двухуровневый выбор в поиске. */
  folders: Array<{ id: string; name: string; path: string; parentPath: string | null; level: number }>;
  warehouses: Array<{ id: string; name: string }>;
}> {
  const rows = await db
    .selectDistinct({ category: products.category })
    .from(products)
    .where(inArray(products.msType, ["product", "variant"]))
    .orderBy(asc(products.category));
  const fromMs = rows
    .map((r) => r.category?.trim())
    .filter((v): v is string => Boolean(v));
  // Префиксы имён для вариантов без pathName — чтобы фильтр «группы» работал в зале.
  const inferred = await db.execute(sql`
    SELECT DISTINCT nullif(trim(split_part(name, ' (', 1)), '') AS grp
    FROM products
    WHERE ms_type IN ('product', 'variant')
      AND coalesce(trim(category), '') = ''
      AND nullif(trim(split_part(name, ' (', 1)), '') IS NOT NULL
    ORDER BY 1
    LIMIT 80
  `);
  const inferredRows = (Array.isArray(inferred)
    ? inferred
    : ((inferred as { rows?: unknown[] }).rows ?? [])) as Array<{ grp: string | null }>;
  const fromNames = inferredRows
    .map((r) => r.grp?.trim())
    .filter((v): v is string => Boolean(v));
  const categories = [...new Set([...fromMs, ...fromNames])].sort((a, b) => a.localeCompare(b, "ru"));
  const groups = new Map<string, { name: string; path: string }>();
  for (const path of categories) {
    const parts = path.split(/[\\/]/).map((v) => v.trim()).filter(Boolean);
    parts.forEach((name, i) => {
      const groupPath = parts.slice(0, i + 1).join("/");
      groups.set(groupPath, { name, path: groupPath });
    });
  }
  const folderRows = await db
    .select()
    .from(productFolders)
    .where(eq(productFolders.archived, false))
    .orderBy(asc(productFolders.path));
  const folders = folderRows.map((f) => {
    const cut = f.path.lastIndexOf("/");
    return {
      id: f.msId,
      name: f.name,
      path: f.path,
      parentPath: cut > 0 ? f.path.slice(0, cut) : null,
      level: f.level,
    };
  });
  const warehouseRows = await db
    .select({ id: msRefs.msId, name: msRefs.name })
    .from(msRefs)
    .where(eq(msRefs.kind, "store"))
    .orderBy(asc(msRefs.name));
  return { categories, groups: [...groups.values()], folders, warehouses: warehouseRows };
}

/**
 * Сверка прайса после синка из МойСклад (созвон 04.09, п.7): сколько позиций
 * приехало, у скольких нет цены и когда последнее обновление. Редактирования цен
 * в кассе нет — это только контроль, что новый прайс доехал.
 */
export async function priceAudit(): Promise<{
  total: number;
  withoutPrice: number;
  updatedLast24h: number;
  lastUpdatedAt: string | null;
  samples: Array<{ name: string; article: string | null; category: string | null }>;
}> {
  const [totals] = await db
    .select({
      total: sql<number>`count(*)::int`,
      withoutPrice: sql<number>`count(*) FILTER (WHERE coalesce(price, 0) = 0)::int`,
      updatedLast24h: sql<number>`count(*) FILTER (WHERE updated_at > now() - interval '24 hours')::int`,
      lastUpdatedAt: sql<string | null>`max(updated_at)`,
    })
    .from(products);
  const samples = await db
    .select({ name: products.name, article: products.article, category: products.category })
    .from(products)
    .where(sql`coalesce(${products.price}, 0) = 0`)
    .orderBy(asc(products.name))
    .limit(20);
  return {
    total: totals?.total ?? 0,
    withoutPrice: totals?.withoutPrice ?? 0,
    updatedLast24h: totals?.updatedLast24h ?? 0,
    lastUpdatedAt: totals?.lastUpdatedAt ? new Date(totals.lastUpdatedAt).toISOString() : null,
    samples,
  };
}

export interface CatalogBrowseResult {
  items: Product[];
  itemsTotal: number;
  suits: CatalogSuitModel[];
  groupCounts: Record<string, number>;
  sectionCounts: Record<string, number>;
  page: number;
  pageSize: number;
}

/** Карточка без вариации в МойСклад — родитель или обрубок вроде «(42)». В зале не показываем. */
function hasVariationSql() {
  return sql`coalesce(trim(${products.variation}), '') <> ''`;
}

function nameMatchesKeywords(keywords: string[]) {
  const parts = keywords.filter(Boolean).map((k) =>
    hallKeywordNeedsWordBoundary(k)
      ? sql`${products.name} ~* ${`(^|[^А-Яа-яЁёA-Za-z0-9])${k}([^А-Яа-яЁёA-Za-z0-9]|$)`}`
      : sql`${products.name} ILIKE ${`%${k}%`}`
  );
  if (parts.length === 0) return sql`false`;
  return sql`(${sql.join(parts, sql` OR `)})`;
}

/** Как isSuitPieceForHall: пиджак и жилет всегда, брюки костюма тоже.
 *  coalesce: у штучных позиций suit_part пустой, и `NOT (NULL IN …)` в SQL
 *  отбрасывает строку целиком — зал остаётся пустым. */
function suitPieceSql() {
  return sql`(
    coalesce(${products.suitPart}, '') IN ('jacket', 'vest')
    OR (
      coalesce(${products.suitPart}, '') = 'trousers'
      AND ${products.name} NOT ILIKE ${"%палаццо%"}
      AND ${products.name} NOT ILIKE ${"%слакс%"}
      AND ${products.name} NOT ILIKE ${"%чинос%"}
      AND ${products.name} NOT ILIKE ${"%джинс%"}
      AND NOT (
        ${products.category} ILIKE ${"%одежд%"}
        AND ${products.category} NOT ILIKE ${"%костюм%"}
        AND ${products.category} NOT ILIKE ${"%верхн%"}
      )
    )
  )`;
}

function hallFolderSql(section: HallSectionId) {
  if (section === "clothes") {
    return sql`(
      ${products.category} ILIKE ${"2. Одежда%"}
      OR (
        ${products.category} ILIKE ${"%одежда%"}
        AND ${products.category} NOT ILIKE ${"%верхн%"}
        AND ${products.category} NOT ILIKE ${"%костюм%"}
      )
    )`;
  }
  if (section === "outerwear") return sql`${products.category} ILIKE ${"%верхн%"}`;
  if (section === "shoes") return sql`${products.category} ILIKE ${"%обув%"}`;
  if (section === "accessories") return sql`${products.category} ILIKE ${"%аксессуар%"}`;
  return sql`false`;
}

async function hallSectionCounts(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {
    suits: 0,
    clothes: 0,
    outerwear: 0,
    shoes: 0,
    accessories: 0,
  };
  const rows = await db
    .select({
      name: products.name,
      category: products.category,
      suitPart: products.suitPart,
      variation: products.variation,
    })
    .from(products)
    .where(inArray(products.msType, ["product", "variant"]));
  for (const row of rows) {
    if (!row.variation?.trim()) continue;
    const hall = classifyHall({
      name: row.name,
      category: row.category,
      suitPart: (row.suitPart as SuitPart | null) ?? null,
    });
    if (!hall || hall.section === "suits") continue;
    counts[hall.section] = (counts[hall.section] ?? 0) + 1;
  }
  // Костюмы в зале — модели (пиджак + вариация), не отдельные части.
  const suitRows = await db.execute(sql`
    SELECT count(*)::int AS n FROM (
      SELECT DISTINCT
        lower(trim(coalesce(${products.variation}, ''))),
        lower(trim(coalesce(${products.fit}, ''))),
        lower(trim(coalesce(${products.height}, ''))),
        lower(trim(coalesce(${products.suitLine}, '')))
      FROM ${products}
      WHERE ${products.msType} IN ('product', 'variant')
        AND ${products.suitPart} = 'jacket'
        AND coalesce(trim(${products.variation}), '') <> ''
    ) t
  `);
  const suitRaw = (Array.isArray(suitRows)
    ? suitRows
    : ((suitRows as { rows?: Array<{ n: number }> }).rows ?? [])) as Array<{ n: number }>;
  counts.suits = Number(suitRaw[0]?.n) || 0;
  return counts;
}

/** Штучные брюки: слаксы/палаццо или «Брюки» из одежды. Не парные брюки костюма. */
function standaloneTrousersSql() {
  return sql`(
    ${nameMatchesKeywords(["палаццо", "слакс", "чинос", "джинс"])}
    OR (
      ${nameMatchesKeywords(["брюк"])}
      AND ${hallFolderSql("clothes")}
    )
  )`;
}

function hallSectionSql(section: HallSectionId, groupId?: string) {
  const def = hallSectionOf(section);
  const group = groupId ? def.groups.find((g) => g.id === groupId) : undefined;
  if (section === "clothes" && group?.id === "trousers") {
    return standaloneTrousersSql();
  }
  if (group && group.nameIncludes.length > 0) {
    return nameMatchesKeywords(group.nameIncludes);
  }
  const allNamed = hallNamedKeywords();
  if (group?.id === "other") {
    return sql`(
      ${hallFolderSql(section)}
      AND NOT ${nameMatchesKeywords(allNamed)}
    )`;
  }
  const ownKeys = hallSectionKeywords(section).filter((k) => k !== "брюк");
  const otherKeys = hallNamedKeywords(section);
  const clothesTrousers =
    section === "clothes" ? sql`OR ${standaloneTrousersSql()}` : sql``;
  return sql`(
    ${nameMatchesKeywords(ownKeys)}
    ${clothesTrousers}
    OR (
      ${hallFolderSql(section)}
      AND NOT ${nameMatchesKeywords(otherKeys)}
    )
  )`;
}

async function hallGroupCounts(section: HallSectionId): Promise<Record<string, number>> {
  const rows = await db
    .select({
      name: products.name,
      category: products.category,
      suitPart: products.suitPart,
    })
    .from(products)
    .where(sql`
      ${products.msType} IN ('product', 'variant')
      AND NOT ${suitPieceSql()}
      AND ${products.name} NOT ILIKE ${"%сертификат%"}
      AND ${hasVariationSql()}
      AND ${hallSectionSql(section)}
    `);
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const hall = classifyHall({
      name: row.name,
      category: row.category,
      suitPart: (row.suitPart as SuitPart | null) ?? null,
    });
    if (!hall || hall.section !== section) continue;
    counts[hall.group] = (counts[hall.group] ?? 0) + 1;
  }
  return counts;
}

/**
 * В разделах зала костюмные части показаны внутри модели. Общий поиск
 * также возвращает совпавшие позиции, как подбор товара в заявке.
 */
export async function browseCatalogPaged(query: CatalogBrowseQuery): Promise<CatalogBrowseResult> {
  const hall = normalizeHallSection(query.section);
  const hallGroup = query.subCategory?.trim() || "";
  const isSuitSection = hall === "suits";
  const search = catalogTextQuery(query.q ?? "");
  const allSectionsSearch = !hall && query.kind === "all" && Boolean(search.condition);
  const wantSuits =
    query.kind !== "items" && (isSuitSection || (!hall && (query.kind === "suits" || Boolean(query.q?.trim()))));
  const emptyOverview = !hall && !query.q?.trim() && query.kind === "all";
  const store = query.store?.trim() ?? "";
  const warehouseName = query.warehouse?.trim() ||
    (Object.hasOwn(STORE_TO_WAREHOUSE, store) ? STORE_TO_WAREHOUSE[store as keyof typeof STORE_TO_WAREHOUSE] : store);

  // Название комплекта строится в кассе. Остальные слова есть в исходных
  // позициях. Сначала отбираем вариации, потом грузим все их части и остатки.
  const suitAnchor = wantSuits && catalogSearchTerms(query.q ?? "")
    .filter(t => !matchesCatalogTerms([t], ["костюм двойка тройка смокинг пиджак брюки жилет"]))
    .sort((a, b) => b.text.length - a.text.length)[0];
  const candidateVariations = suitAnchor ? inArray(products.variation, db
    .selectDistinct({ variation: products.variation }).from(products)
    .where(and(sql`${products.suitPart} IS NOT NULL`, catalogTextQuery(suitAnchor.text).condition))) : undefined;
  const suits: CatalogSuitModel[] = !wantSuits
    ? []
    : (
        await catalogSuitModels({
          q: query.q,
          warehouse: warehouseName || undefined,
          candidateVariations,
        })
      ).models.filter((m) => {
          if (query.suitFamily && suitFamilyOf(m) !== query.suitFamily) return false;
          if (query.variation && m.variation !== query.variation) return false;
          if (query.size && !m.sizes.some(s => s.size === query.size)) return false;
          if (query.height && (m.height ?? "") !== query.height) return false;
          if (query.color && (m.color ?? "") !== query.color) return false;
          if (query.pattern && (m.pattern ?? "") !== query.pattern) return false;
          if (query.fit && (m.fit ?? "") !== query.fit) return false;
          if (query.priceMin != null && (m.priceRub ?? -Infinity) < query.priceMin) return false;
          if (query.priceMax != null && (m.priceRub ?? Infinity) > query.priceMax) return false;
          if (query.stockFilter === "positive") {
            return m.sizes.some((s) => s.whole + s.tolerant > 0);
          }
          if (query.stockFilter === "zero") {
            return m.sizes.every((s) => s.whole + s.tolerant === 0);
          }
          if (query.stockFilter === "negative") {
            return m.sizes.some((s) =>
              Object.values(s.parts).some((qty) => qty < 0)
            );
          }
          return true;
        });

  if (emptyOverview) {
    return {
      items: [],
      itemsTotal: 0,
      suits: [],
      groupCounts: {},
      sectionCounts: await hallSectionCounts(),
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  if (query.kind === "suits" || isSuitSection) {
    return {
      items: [],
      itemsTotal: 0,
      suits,
      groupCounts: {},
      sectionCounts: {},
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  const conditions = [
    sql`${products.msType} IN ('product', 'variant')`,
    sql`${products.name} NOT ILIKE ${"%сертификат%"}`,
    allSectionsSearch ? notBareParentSql() : sql`NOT ${suitPieceSql()}`,
  ];
  if (!search.condition) conditions.push(hasVariationSql());
  if (hall) {
    conditions.push(hallSectionSql(hall, hallGroup || undefined));
  }
  if (search.condition) conditions.push(search.condition);
  if (query.color) conditions.push(sql`${products.color} = ${query.color}`);
  if (query.pattern) conditions.push(sql`${products.pattern} = ${query.pattern}`);
  if (query.size) conditions.push(sql`${products.size} = ${query.size}`);
  if (query.variation) conditions.push(sql`${products.variation} = ${query.variation}`);
  if (query.height) conditions.push(sql`${products.height} = ${query.height}`);
  if (query.fit) conditions.push(sql`${products.fit} = ${query.fit}`);
  if (query.priceMin != null) conditions.push(sql`${products.price} >= ${Math.round(query.priceMin * 100)}`);
  if (query.priceMax != null) conditions.push(sql`${products.price} <= ${Math.round(query.priceMax * 100)}`);

  const totalsWarehouseFilter = warehouseName
    ? sql`WHERE ${stock.warehouseName} = ${warehouseName}`
    : sql``;

  const stockCondition =
    query.stockFilter === "positive"
      ? sql`total_qty > 0`
      : query.stockFilter === "zero"
      ? sql`total_qty = 0`
      : query.stockFilter === "negative"
      ? sql`total_qty < 0`
      : sql`true`;

  const pageSize = hall ? Math.max(query.pageSize, 1500) : query.pageSize;
  const offset = (query.page - 1) * pageSize;
  const whereSql = sql.join(conditions, sql` AND `);

  // Остаток — отдельным LEFT JOIN на агрегат по stock, а не N запросов на клиенте.
  const result = await db.execute(sql`
    WITH totals AS (
      SELECT ${stock.productMsId} AS product_ms_id, sum(${stock.quantity}) AS total_qty
      FROM ${stock}
      ${totalsWarehouseFilter}
      GROUP BY ${stock.productMsId}
    ),
    base AS (
      SELECT ${products}.*, coalesce(totals.total_qty, 0) AS total_qty,
             ${search.rank} AS variation_rank
      FROM ${products}
      LEFT JOIN totals ON totals.product_ms_id = ${products.msId}
      WHERE ${whereSql}
    )
    SELECT *, count(*) OVER() AS full_count
    FROM base
    WHERE ${stockCondition}
    ORDER BY variation_rank, ${allSectionsSearch ? sql`` : sql`category NULLS LAST,`} name, ms_id
    LIMIT ${pageSize} OFFSET ${offset}
  `);

  const rawRows = (Array.isArray(result)
    ? result
    : ((result as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;

  const itemsTotal = rawRows.length > 0 ? Number(rawRows[0]!.full_count) || 0 : 0;
  const rows = rawRows.map((row) => ({
    id: String(row.id),
    msId: String(row.ms_id),
    name: String(row.name),
    article: (row.article as string | null) ?? null,
    code: (row.code as string | null) ?? null,
    barcode: (row.barcode as string | null) ?? null,
    barcodes: [],
    category: (row.category as string | null) ?? null,
    price: Number(row.price) || 0,
    msMetaHref: String(row.ms_meta_href),
    msType: String(row.ms_type),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)) : new Date(),
  })) as ProductRow[];

  const items = await attachStock(rows, query.store);
  return {
    items,
    itemsTotal,
    suits,
    groupCounts: hall ? await hallGroupCounts(hall) : {},
    sectionCounts: {},
    page: query.page,
    pageSize,
  };
}

export { extractIdFromHref };
