import { isSaleAccessory, cartLineTotal, catalogSearchTerms, matchesCatalogTerms } from "@kassa/shared";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRightLeft,
  Search,
  Plus,
  Minus,
  Trash2,
  ScanLine,
  X,
  Loader2,
  ChevronDown,
  ChevronRight,
  Unlink,
  Link2,
  Gift,
} from "lucide-react";
import type { CartItem, Product } from "../data/types";
import { SaleAccessories } from "./SaleAccessories";
import { CatalogPhoto } from "./CatalogPhoto";
import { PRODUCTS } from "../data/mock";
import { STORE_TO_WAREHOUSE, SUIT_PART_LABEL } from "@kassa/shared";
import type { SuitPart } from "@kassa/shared";
import { money } from "../lib/format";
import { api, USE_MOCK } from "../api/client";
import { useStore } from "../store";
import { BarcodeScannerModal } from "./BarcodeScanner";
import { Modal } from "./ui";
import { MovementModal } from "./MovementModal";
import { useReveal } from "../lib/reveal";

const SEARCH_PAGE_SIZE = 30;

function matchesSavedProduct(terms: ReturnType<typeof catalogSearchTerms>, name: string, sku: string, barcode?: string) {
  const modifiers = name.match(/\(([^()]*)\)\s*$/)?.[1]?.split(",").map(s => s.trim()) ?? [];
  return matchesCatalogTerms(terms, [name], [sku, barcode, ...modifiers]);
}

function itemKey(it: CartItem): string {
  return it.lineId ?? it.productId;
}

export function lineTotal(it: CartItem): number {
  return cartLineTotal(it);
}

export function cartTotal(items: CartItem[]): number {
  return items.reduce((s, it) => s + lineTotal(it), 0);
}

/** Сумма скидки по конкретной позиции в ₽ (для отображения). */
export function lineDiscount(it: CartItem): number {
  if (it.noPrice) return 0;
  return Math.max(0, it.price * it.qty - lineTotal(it));
}

function DiscountInput({
  unit,
  value,
  widthClass,
  onChange,
}: {
  unit: "%" | "₽";
  value: number | undefined;
  widthClass: string;
  onChange: (value: number | undefined) => void;
}) {
  return (
    <label className={`relative inline-flex items-center ${widthClass}`}>
      <input
        className="input py-1.5 text-[13px] w-full pr-7"
        placeholder="скидка"
        inputMode="decimal"
        value={value ?? ""}
        onChange={(e) => onChange(Number(e.target.value.replace(",", ".")) || undefined)}
      />
      <span className="pointer-events-none absolute right-2.5 text-[12px] font-semibold text-mute">{unit}</span>
    </label>
  );
}

/** Полная сумма позиций без скидок (до %). */
export function cartGross(items: CartItem[]): number {
  return items.reduce((s, it) => {
    if (it.noPrice) return s;
    return s + it.price * it.qty;
  }, 0);
}

/** Сумма всех скидок по позициям (₽). */
export function cartItemsDiscount(items: CartItem[]): number {
  return items.reduce((s, it) => s + lineDiscount(it), 0);
}

interface WarehouseStockLine {
  unknown?: boolean; updatedAt?: string; reserveUnknown?: boolean;
  warehouseMsId: string;
  name: string;
  available: number;
  reserve: number;
  stock: number;
}

interface ProductStockResponse {
  preliminary?: boolean;
  source?: "cache" | "mixed" | "live";
  productId: string;
  name: string;
  warehouses: WarehouseStockLine[];
}

function fmtQty(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(2).replace(/\.?0+$/, "");
}

interface SuitCartWarning {
  productId: string;
  variation: string;
  title: string;
  soldPart: SuitPart;
  size: string | null;
  missing: SuitPart[];
  pairs: Array<{ part: SuitPart; qty: number }>;
}

/**
 * Продажа части костюма без пары оставляет полупарк. Предупреждаем до чека:
 * показываем, какая парная часть есть на складе, чтобы консультант предложил
 * клиенту костюм целиком, а не разбивал модель.
 */
function SuitBreakWarning({ items, store }: { items: CartItem[]; store: string }) {
  const [warnings, setWarnings] = useState<SuitCartWarning[]>([]);

  const payload = useMemo(
    () =>
      items
        .filter((it) => !it.isReturn && it.qty > 0 && it.productId && !isSaleAccessory(it.productId))
        .map((it) => ({ productId: it.productId, qty: it.qty })),
    [items]
  );

  useEffect(() => {
    if (USE_MOCK || payload.length === 0) {
      setWarnings([]);
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      api
        .post<{ warnings: SuitCartWarning[]; suits: number }>("/suits/cart-check", {
          store,
          items: payload,
        })
        .then((res) => {
          if (alive) setWarnings(res.warnings ?? []);
        })
        .catch(() => {
          if (alive) setWarnings([]);
        });
    }, 400);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [payload, store]);

  if (warnings.length === 0) return null;

  return (
    <div className="mt-2 rounded-lg border border-amber-400/30 bg-amber-400/5 px-3 py-2.5 space-y-1.5">
      <div className="text-[13px] font-semibold text-amber-200">
        Костюм разбивается: останется полупарк
      </div>
      {warnings.map((w) => (
        <div key={w.productId} className="text-[12px] text-amber-100/90">
          {SUIT_PART_LABEL[w.soldPart]}
          {w.size ? ` ${w.size}` : ""} · {w.title} ({w.variation}) уходит без{" "}
          {w.missing.map((part) => SUIT_PART_LABEL[part]).join(" и ")}. На складе есть{" "}
          {w.pairs.map((pair) => `${SUIT_PART_LABEL[pair.part]} ${pair.qty} шт.`).join(", ")} —
          предложи костюм целиком.
        </div>
      ))}
    </div>
  );
}

interface SuitPriceGroupPart {
  productId: string;
  part: SuitPart;
  size: string;
  height?: string;
  qty: number;
  unitMsPriceRub: number;
  distributedUnitPriceRub: number;
}

const SUIT_PART_ORDER: SuitPart[] = ["jacket", "trousers", "vest"];

/**
 * Строка костюма в чеке — тот же формат, что у модификации МойСклад:
 * «Смокинг тройка (50, S23/33S3, черный, 6, slim fit, однотонный)».
 * Скобки берём у пиджака. Если размер другой части разошёлся, она дописывается
 * внутрь скобок: «…, жилет 46».
 */
function suitCheckTitle(jacketName: string | undefined, metaTitle: string | undefined): string {
  const kind = (metaTitle ?? "Костюм").split(" ").slice(0, 2).join(" ");
  const raw = jacketName ?? "";
  const open = raw.lastIndexOf("(");
  const close = raw.lastIndexOf(")");
  if (open >= 0 && close > open) return `${kind} ${raw.slice(open, close + 1)}`;
  return kind;
}

function suitOddSizes(parts: SuitPriceGroupPart[]): string | null {
  const rows = [...parts].sort((a, b) => SUIT_PART_ORDER.indexOf(a.part) - SUIT_PART_ORDER.indexOf(b.part));
  const base = rows.find((r) => r.part === "jacket") ?? rows[0];
  if (!base) return null;
  const odd = rows.filter(
    (r) => r !== base && ((r.size ?? "").trim() !== (base.size ?? "").trim() || (r.height ?? "").trim() !== (base.height ?? "").trim())
  );
  if (odd.length === 0) return null;
  return odd
    .map((r) => {
      const size = (r.size ?? "").trim();
      const height = (r.height ?? "").trim();
      const heightDiffers = height !== (base.height ?? "").trim();
      const bits = [size, heightDiffers ? height : ""].filter(Boolean).join(", ");
      return `${SUIT_PART_LABEL[r.part]} ${bits}`.trim();
    })
    .join(", ");
}

interface SuitPriceGroupApi {
  groupId: string;
  variation: string;
  title: string;
  hasVest: boolean;
  qty: number;
  matrixUnitPriceRub: number | null;
  matchedRuleLabel: string | null;
  parts: SuitPriceGroupPart[];
}

/**
 * Склейка частей костюма в одну строку чека по цене матрицы (созвон 09.09):
 * при скане пиджака + брюк (+ жилета) одной вариации сервер `/suits/price-group`
 * подбирает цену из матрицы и разносит её по частям. Разделённые вручную
 * позиции (`suitSplit`) автосклейка не трогает, пока их не собрали обратно.
 * Возвращает снимок групп по `groupId` — используется и для применения цены,
 * и для рендера (название, часть каждой позиции, признак «не сматчилось»).
 */
function useSuitGrouping(items: CartItem[], onChange: (items: CartItem[]) => void, enabled: boolean) {
  const [meta, setMeta] = useState<Record<string, SuitPriceGroupApi>>({});

  const payload = useMemo(
    () =>
      items
        .filter((it) => !it.isReturn && it.qty > 0 && it.productId && !isSaleAccessory(it.productId) && !it.suitSplit)
        .map((it) => ({ productId: it.productId, qty: it.qty })),
    [items]
  );

  useEffect(() => {
    if (!enabled || USE_MOCK || payload.length === 0) return;
    let alive = true;
    const t = setTimeout(() => {
      api
        .post<{ groups: SuitPriceGroupApi[]; unmatchedProductIds: string[] }>("/suits/price-group", {
          items: payload,
        })
        .then((res) => {
          if (!alive) return;
          const groups = res.groups ?? [];
          const nextMeta: Record<string, SuitPriceGroupApi> = {};
          for (const g of groups) nextMeta[g.groupId] = g;
          setMeta(nextMeta);

          const claims = groups.flatMap((g) =>
            g.parts.map((p) => ({
              groupId: g.groupId,
              productId: p.productId,
              qtyLeft: p.qty,
              size: p.size,
              matched: g.matrixUnitPriceRub != null,
              price: p.distributedUnitPriceRub,
            }))
          );
          let changed = false;
          const next: CartItem[] = [];
          for (const it of items) {
            if (it.suitSplit || it.isReturn) {
              next.push(it);
              continue;
            }
            const claim = claims.find((c) => c.productId === it.productId && c.qtyLeft > 0);
            if (!claim) {
              if (!it.suitGroupId && !it.suitPriceApplied) {
                next.push(it);
                continue;
              }
              changed = true;
              next.push({
                ...it,
                suitGroupId: undefined,
                suitSize: undefined,
                suitPriceApplied: undefined,
                price: it.suitOriginalPrice ?? it.price,
              });
              continue;
            }
            const use = Math.min(it.qty, claim.qtyLeft);
            claim.qtyLeft -= use;
            const nextPrice = claim.matched ? claim.price : it.suitOriginalPrice ?? it.price;
            const suited: CartItem = {
              ...it,
              qty: use,
              suitGroupId: claim.groupId,
              suitSize: claim.size,
              suitPriceApplied: claim.matched,
              suitOriginalPrice: it.suitOriginalPrice ?? it.price,
              price: nextPrice,
            };
            if (
              it.qty !== use ||
              it.suitSize !== suited.suitSize ||
              it.suitGroupId !== suited.suitGroupId ||
              it.suitPriceApplied !== suited.suitPriceApplied ||
              it.price !== suited.price
            ) {
              changed = true;
            }
            next.push(suited);
            if (it.qty > use) {
              changed = true;
              const restId = `${it.productId}#rest`;
              const prev = next.find((row) => row.lineId === restId);
              if (prev) prev.qty += it.qty - use;
              else {
                next.push({
                  ...it,
                  lineId: restId,
                  qty: it.qty - use,
                  suitGroupId: undefined,
                  suitSize: undefined,
                  suitPriceApplied: undefined,
                  price: it.suitOriginalPrice ?? it.price,
                });
              }
            }
          }
          if (changed) onChange(next);
        })
        .catch(() => {
          /* сеть недоступна — оставляем цены МойСклад, костюм не склеиваем */
        });
    }, 400);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // payload сравнивается по значению через JSON в зависимости эффекта ниже
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, JSON.stringify(payload)]);

  return meta;
}

export function ProductPicker({
  items,
  onChange,
  noPrice = false,
  /** Если задано — можно добавлять только позиции из этой сделки (возврат/обмен). */
  allowedFrom,
  readOnly = false,
  dealNumber,
  dealKind,
  showMovement = true,
  allowAccessories = false,
  ensureDeal,
  onMovementCreated,
  movementStore,
}: {
  items: CartItem[];
  onChange: (items: CartItem[]) => void;
  noPrice?: boolean;
  allowedFrom?: CartItem[];
  readOnly?: boolean;
  dealNumber?: number;
  dealKind?: string;
  showMovement?: boolean;
  allowAccessories?: boolean;
  /** Черновик ещё не в базе: по «Запустить» сначала сохранить заявку. */
  ensureDeal?: () => Promise<{ dealNumber: number; store: string } | null>;
  onMovementCreated?: (summary: string) => void;
  /** Склад заявки. Если не передан, берётся выбранный в шапке. */
  movementStore?: string;
}) {
  const { activeStore } = useStore();
  const revealApi = useReveal();
  const rootRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const watchRef = useRef<{ productId: string; at: number; seenGroup?: string; needs: boolean } | null>(null);
  const suitGroupMeta = useSuitGrouping(items, onChange, !readOnly && dealKind !== "rental");
  const [expandedSuits, setExpandedSuits] = useState<Record<string, boolean>>({});
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<Product[]>([]);
  const [loading, setLoading] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const searchVersion = useRef(0);
  const searchController = useRef<AbortController>();
  const searchCache = useRef(new Map<string, {at: number; rows: Product[]}>());
  const knownStock = useRef(new Map<string, ProductStockResponse>());
  const stockVersion = useRef(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState("");

  const allowedMap = useMemo(() => {
    if (!allowedFrom) return null;
    const map = new Map<string, { maxQty: number; template: CartItem }>();
    for (const it of allowedFrom) {
      if (it.isReturn || it.price < 0) continue;
      const prev = map.get(it.productId);
      if (prev) {
        prev.maxQty += it.qty;
      } else {
        map.set(it.productId, {
          maxQty: it.qty,
          template: {
            ...it,
            price: Math.abs(it.price),
            isReturn: undefined,
            qty: 1,
          },
        });
      }
    }
    return map;
  }, [allowedFrom]);

  const allowedList = useMemo(() => {
    if (!allowedMap) return [] as CartItem[];
    return [...allowedMap.values()].map((v) => v.template);
  }, [allowedMap]);

  // productId → доступно на текущем шоуруме (из поиска при добавлении; уточняется в модалке)
  const [availableById, setAvailableById] = useState<Record<string, number>>({});
  const [stockModal, setStockModal] = useState<{
    productId: string;
    name: string;
    loading: boolean;
    data: ProductStockResponse | null;
    error: string | null;
  } | null>(null);

  const warehouseName =
    (STORE_TO_WAREHOUSE as Record<string, string | null>)[activeStore] ?? activeStore;

  function flash(msg: string) {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4000);
  }

  function maxQtyFor(productId: string): number | null {
    if (!allowedMap) return null;
    return allowedMap.get(productId)?.maxQty ?? 0;
  }

  function remainingQty(productId: string): number | null {
    const max = maxQtyFor(productId);
    if (max == null) return null;
    const used = items.reduce((s, i) => (i.productId === productId ? s + i.qty : s), 0);
    return Math.max(0, max - used);
  }

  async function fetchHits(offset: number, version: number) {
    const key = JSON.stringify([activeStore, q.trim(), offset]);
    const cached = searchCache.current.get(key);
    try {
      const rows = cached && Date.now() - cached.at < 5000 ? cached.rows : await api.getQuery<Product[]>("/catalog/search", {
        q: q.trim(), store: activeStore, limit: SEARCH_PAGE_SIZE + 1, offset,
      }, searchController.current?.signal);
      if (!cached || rows !== cached.rows) {
        searchCache.current.set(key, { at: Date.now(), rows });
        if (searchCache.current.size > 32) searchCache.current.delete(searchCache.current.keys().next().value!);
      }
      if (version !== searchVersion.current) return;
      const page = rows.slice(0, SEARCH_PAGE_SIZE);
      setFound(prev => offset ? [...prev, ...page] : page);
      setHasMore(rows.length > SEARCH_PAGE_SIZE);
      setSearchError("");
    } catch (error) {
      if (version !== searchVersion.current) return;
      setSearchError(error instanceof Error ? error.message : "Не удалось загрузить товары");
    } finally {
      if (version === searchVersion.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }

  // Поиск: при allowedFrom — только позиции исходной сделки; иначе каталог.
  useEffect(() => {
    const version = ++searchVersion.current;
    searchController.current = new AbortController();
    setHasMore(false);
    setLoadingMore(false);
    setSearchError("");
    const terms = catalogSearchTerms(q);
    if (allowedMap) {
      setLoading(false);
      const list = allowedList
        .filter(it => matchesSavedProduct(terms, it.name, it.productId, it.barcode))
        .map(
          (it): Product => ({
            id: it.productId,
            name: it.name,
            sku: it.productId,
            category: "Из сделки",
            price: it.price,
            store: activeStore,
            stock: remainingQty(it.productId) ?? it.qty,
          })
        );
      setFound(list);
      return;
    }
    if (!q.trim()) {
      setFound([]);
      setLoading(false);
      return;
    }
    if (USE_MOCK) {
      setLoading(false);
      setFound(PRODUCTS.filter(p => matchesSavedProduct(terms, p.name, p.sku, p.barcode)));
      return;
    }
    setFound([]);
    setLoading(true);
    const timer = window.setTimeout(() => void fetchHits(0, version), 300);
    return () => {
      ++searchVersion.current;
      searchController.current?.abort();
      window.clearTimeout(timer);
    };
  }, [q, activeStore, allowedMap, allowedList, allowedMap ? items : null]);

  function armReveal(productId: string) {
    watchRef.current = { productId, at: Date.now(), needs: true };
  }

  function addProduct(p: Product) {
    if (p.warehouses?.length) knownStock.current.set(p.id, {productId:p.id, name:p.name, warehouses:p.warehouses, source:"cache"});
    if (allowedMap) {
      const entry = allowedMap.get(p.id);
      if (!entry) {
        flash("Этой позиции не было в исходной продаже — добавить нельзя");
        return;
      }
      const used = items.reduce((s, i) => (i.productId === p.id ? s + i.qty : s), 0);
      if (used >= entry.maxQty) {
        flash(`В исходной сделке было только ${entry.maxQty} шт.`);
        return;
      }
      setAvailableById((prev) => ({ ...prev, [p.id]: entry.maxQty }));
      armReveal(p.id);
      if (used > 0) {
        const target = items.find((i) => i.productId === p.id && i.lineId) ?? items.find((i) => i.productId === p.id);
        onChange(items.map((i) => (target && itemKey(i) === itemKey(target) ? { ...i, qty: i.qty + 1 } : i)));
      } else {
        onChange([
          ...items,
          {
            ...entry.template,
            qty: 1,
            price: noPrice ? 0 : entry.template.price,
            noPrice: noPrice || entry.template.noPrice,
          },
        ]);
      }
      setQ("");
      setFound([]);
      setOpen(false);
      return;
    }

    setAvailableById((prev) => ({ ...prev, [p.id]: p.stock }));
    armReveal(p.id);
    const existing = items.find((i) => i.productId === p.id && i.lineId) ?? items.find((i) => i.productId === p.id);
    if (existing) {
      onChange(items.map((i) => (itemKey(i) === itemKey(existing) ? { ...i, qty: i.qty + 1 } : i)));
    } else {
      onChange([
        ...items,
        {
          productId: p.id,
          name: p.name,
          price: noPrice ? 0 : p.price,
          qty: 1,
          category: p.category,
          noPrice,
          barcode: p.barcode,
          itemStatus: "waiting",
        },
      ]);
    }
    setQ("");
    setFound([]);
    setOpen(false);
  }

  function update(id: string, patch: Partial<CartItem>) {
    if (patch.qty != null && allowedMap) {
      const max = allowedMap.get(id)?.maxQty;
      if (max != null && patch.qty > max) {
        flash(`В исходной сделке было только ${max} шт.`);
        patch = { ...patch, qty: max };
      }
    }
    onChange(items.map((i) => (itemKey(i) === id ? { ...i, ...patch } : i)));
  }

  /** Обновить скидку/подарок сразу по всем частям костюма в группе. */
  function updateGroup(groupId: string, patch: Partial<CartItem>) {
    onChange(items.map((i) => (i.suitGroupId === groupId ? { ...i, ...patch } : i)));
  }

  /** «Разделить на части»: цены частей возвращаются к прайсу МойСклад, автосклейка не трогает. */
  function splitSuit(groupId: string) {
    onChange(
      items.map((i) =>
        i.suitGroupId === groupId
          ? { ...i, suitSplit: true, suitPriceApplied: false, price: i.suitOriginalPrice ?? i.price }
          : i
      )
    );
  }

  /** «Собрать костюм»: возвращает части в автосклейку, цена матрицы подтянется следующим тиком. */
  function mergeSuit(groupId: string) {
    onChange(items.map((i) => (i.suitGroupId === groupId ? { ...i, suitSplit: false } : i)));
  }

  function toggleSuitExpanded(groupId: string) {
    setExpandedSuits((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  }

  // Строки чека: собранные (не разделённые) части одного костюма сворачиваются
  // в одну карточку, всё остальное — обычные строки, как раньше.
  const displayRows = useMemo(() => {
    const rows: Array<{ kind: "single"; item: CartItem } | { kind: "suit"; groupId: string; items: CartItem[] }> = [];
    const seenGroups = new Set<string>();
    for (const it of items) {
      if (it.suitGroupId && !it.suitSplit) {
        if (seenGroups.has(it.suitGroupId)) continue;
        seenGroups.add(it.suitGroupId);
        const groupItems = items.filter((x) => x.suitGroupId === it.suitGroupId && !x.suitSplit);
        rows.push({ kind: "suit", groupId: it.suitGroupId, items: groupItems });
      } else {
        rows.push({ kind: "single", item: it });
      }
    }
    return rows;
  }, [items]);

  async function openStockModal(it: CartItem) {
    const version = ++stockVersion.current;
    const known = knownStock.current.get(it.productId);
    setStockModal({ productId: it.productId, name: it.name, loading: true, data: known ?? null, error: null });
    if (USE_MOCK) {
      const p = PRODUCTS.find((x) => x.id === it.productId);
      setStockModal({
        productId: it.productId,
        name: it.name,
        loading: false,
        error: null,
        data: {
          productId: it.productId,
          name: it.name,
          warehouses: [
            {
              warehouseMsId: "pyat",
              name: "На Новокузнецкой",
              available: Math.max(0, (p?.stock ?? 0) - 1),
              reserve: 1,
              stock: p?.stock ?? 0,
            },
            {
              warehouseMsId: "bauman",
              name: "На Бауманской",
              available: p?.stock ?? 0,
              reserve: 0,
              stock: p?.stock ?? 0,
            },
          ],
        },
      });
      return;
    }
    try {
      const url = "/catalog/" + encodeURIComponent(it.productId) + "/stock";
      if (!known) void api.get<ProductStockResponse>(url + "?cache=1").then(data => {
        if (version === stockVersion.current && data.warehouses.length) setStockModal(prev => prev?.loading ? {...prev, data} : prev);
      }).catch(() => {});
      const data = await api.get<ProductStockResponse>(url);
      if (version !== stockVersion.current) return;
      knownStock.current.set(it.productId, data);
      const list = Array.isArray(data?.warehouses) ? data.warehouses : [];
      const wh =
        list.find((w) => w.name === warehouseName) ??
        list.find((w) => w.name.includes(activeStore.replace(/^На /, "")));
      if (wh && !wh.unknown) setAvailableById((prev) => ({ ...prev, [it.productId]: wh.available }));
      setStockModal({
        productId: it.productId,
        name: it.name,
        loading: false,
        data: { ...data, warehouses: list, productId: data?.productId ?? it.productId, name: data?.name ?? it.name },
        error: list.length === 0 ? "Нет данных по складам" : null,
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Не удалось загрузить остатки";
      if (version === stockVersion.current) setStockModal(prev => prev && {...prev, loading:false, error:msg});
    }
  }

  async function handleScanned(code: string) {
    setScannerOpen(false);
    try {
      if (allowedMap) {
        const qNorm = code.trim().toLowerCase();
        const match = allowedList.find(
          (it) =>
            it.barcode?.trim().toLowerCase() === qNorm ||
            it.productId.toLowerCase() === qNorm
        );
        if (!match) {
          flash("Штрихкод не из исходной продажи — добавить нельзя");
          return;
        }
        addProduct({
          id: match.productId,
          name: match.name,
          sku: match.productId,
          category: "Из сделки",
          price: match.price,
          store: activeStore,
          stock: remainingQty(match.productId) ?? match.qty,
        });
        return;
      }
      const list = USE_MOCK
        ? PRODUCTS.filter((p) => p.sku === code)
        : await api.get<Product[]>(
            `/catalog/barcode?code=${encodeURIComponent(code)}&store=${encodeURIComponent(activeStore)}`
          );
      if (list.length === 1) {
        addProduct(list[0]);
        flash(`Добавлено: ${list[0].name}`);
      } else if (list.length > 1) {
        flash("Один штрихкод у нескольких карточек. Сверьте этикетку с карточкой товара.");
      } else {
        flash(`Товар со штрихкодом «${code}» не найден в каталоге`);
      }
    } catch {
      flash("Не удалось выполнить поиск по штрихкоду");
    }
  }

  useLayoutEffect(() => {
    const watch = watchRef.current;
    if (!watch || !revealApi || readOnly) return;
    if (scannerOpen || moveOpen || stockModal) return;
    const searchingNext = (searchInputRef.current?.value ?? "").trim().length > 0;
    if (open && watch.needs && searchingNext) return;
    if (!watch.needs && searchingNext) {
      watchRef.current = null;
      return;
    }
    const root = rootRef.current;
    if (!root) return;
    if (!items.some((it) => it.productId === watch.productId && !it.isReturn)) {
      watchRef.current = null;
      return;
    }
    const item = items.find((it) => it.productId === watch.productId && !it.isReturn);
    const group = item?.suitGroupId;
    const active = document.activeElement;
    const focusLeft = active instanceof HTMLElement && active !== document.body && !root.contains(active);
    const userMoved = revealApi.userScrolledAt() > watch.at;
    const grouped = Boolean(group && group !== watch.seenGroup && !watch.needs);
    if (grouped && (userMoved || focusLeft || Date.now() - watch.at > 8000)) {
      watchRef.current = null;
      return;
    }
    if (!watch.needs && !grouped) {
      if (group) watch.seenGroup = group;
      return;
    }
    const rows = root.querySelectorAll<HTMLElement>("[data-reveal-product]");
    let row: HTMLElement | null = null;
    for (let i = 0; i < rows.length; i++) {
      const el = rows[i];
      if (el && (el.getAttribute("data-reveal-product") ?? "").split(" ").includes(watch.productId)) {
        row = el;
        break;
      }
    }
    if (!row) return;
    revealApi.reveal({
      keep: row,
      companion: root.querySelector<HTMLElement>('[data-reveal-companion="search"]'),
      companionInput: searchInputRef.current,
    });
    watch.needs = false;
    watch.seenGroup = group;
  }, [items, open, scannerOpen, moveOpen, stockModal, revealApi, readOnly, suitGroupMeta]);

  useLayoutEffect(() => {
    if (!open || readOnly || !revealApi || scannerOpen || moveOpen || stockModal) return;
    const pop = popoverRef.current;
    const input = searchInputRef.current;
    if (!pop || !input) return;
    revealApi.reveal({
      keep: input,
      show: pop,
      showPeek: 288,
      ignorePopover: true,
      fitShow: true,
      priority: "list",
    });
  }, [open, q, found.length, loading, loadingMore, revealApi, readOnly, scannerOpen, moveOpen, stockModal]);

  return (
    <div ref={rootRef} data-reveal-block className="space-y-3">
      {scannerOpen && (
        <BarcodeScannerModal onDetected={handleScanned} onClose={() => setScannerOpen(false)} />
      )}
      {notice && (
        <div className="rounded-lg border border-gold/30 bg-gold/10 text-gold-soft text-[13px] px-3 py-2">
          {notice}
        </div>
      )}
      {!readOnly && <div className="relative" data-reveal-companion="search">
        <div className="flex gap-2">
          <div className="relative min-w-0 flex-1">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-mute" />
            <input
              ref={searchInputRef}
              className="input pl-9"
              placeholder={
                allowedMap
                    ? "Поиск только среди позиций исходной сделки…"
                    : "Часть вариации, артикул, цвет, размер или штрихкод…"
              }
              value={q}
              onFocus={() => setOpen(true)}
              onChange={(e) => {
                setQ(e.target.value);
                setOpen(true);
              }}
            />
          </div>
          <button
            className="inline-flex items-center gap-1.5 rounded-lg bg-ink-700 hover:bg-ink-600 text-white font-semibold px-3"
            title="Сканировать штрихкод камерой"
            type="button"
            onClick={() => setScannerOpen(true)}
          >
            <ScanLine size={18} />
          </button>
        </div>
        {open && (allowedMap || q) && (
          <div ref={popoverRef} className="absolute z-20 mt-1 w-full card p-1 max-h-64 overflow-y-auto" data-reveal-popover>
            <div className="flex justify-end px-2 pt-1">
              <button onClick={() => setOpen(false)} className="text-mute hover:text-white">
                <X size={14} />
              </button>
            </div>
            {loading && (
              <div className="px-3 py-3 text-mute text-sm flex items-center gap-2">
                <Loader2 size={14} className="animate-spin" /> Поиск…
              </div>
            )}
            {searchError && <div role="alert" className="px-3 py-2 text-sm text-red-400">{searchError}</div>}
            {!loading && !searchError && found.length === 0 && (
              <div className="px-3 py-3 text-mute text-sm">
                {allowedMap ? "В исходной сделке нет подходящих позиций" : "Ничего не найдено"}
              </div>
            )}
            {!loading &&
              found.map((p) => (
                <div key={p.id} className="flex items-center gap-2 rounded-lg px-3 hover:bg-ink-800">
                  <CatalogPhoto name={p.name} />
                  <button type="button" onClick={() => addProduct(p)}
                    className="grid flex-1 min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 text-left py-2 md:flex">
                    <div className="col-span-2 min-w-0 flex-1">
                      <div className="text-[14px] text-white break-words whitespace-normal leading-snug">{p.name}</div>
                      <div className="text-[12px] text-mute">
                        {allowedMap
                          ? `из сделки · ещё можно ${fmtQty(remainingQty(p.id) ?? 0)} шт`
                          : [p.sku, `по учёту ${fmtQty(p.stock)}`].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    {!noPrice && <div className="whitespace-nowrap text-gold-soft font-semibold">{money(p.price)}</div>}
                    <Plus size={16} className="col-start-2 shrink-0 text-gold" />
                  </button>
                </div>
              ))}
            {hasMore && (
              <button type="button" className="w-full py-2 text-sm text-gold-soft disabled:opacity-50"
                disabled={loadingMore} onClick={() => {
                  setLoadingMore(true);
                  void fetchHits(found.length, searchVersion.current);
                }}>
                {loadingMore ? "Загрузка…" : "Показать ещё"}
              </button>
            )}
          </div>
        )}
      </div>}

      {allowAccessories && !noPrice && !readOnly && !allowedMap && (
        <SaleAccessories items={items} onChange={onChange} />
      )}

      {items.length > 0 && (
        <>
          <div className="rounded-lg border border-ink-700 divide-y divide-ink-700 overflow-hidden">
            {displayRows.map((row) => {
              if (row.kind === "suit") {
                const { groupId, items: groupItems } = row;
                const meta = suitGroupMeta[groupId];
                const expanded = !!expandedSuits[groupId];
                const groupTotal = groupItems.reduce((s, it) => s + lineTotal(it), 0);
                const groupQty = groupItems[0]?.qty ?? 1;
                const partOf = (productId: string): SuitPart | undefined =>
                  meta?.parts.find((p) => p.productId === productId)?.part;
                const jacketItem = groupItems.find((it) => partOf(it.productId) === "jacket") ?? groupItems[0];
                const suitTitleText = suitCheckTitle(jacketItem?.name, meta?.title);
                const oddSizes = meta ? suitOddSizes(meta.parts) : null;
                const first = groupItems[0];
                const groupDiscountPct = first?.discountPct;
                const groupDiscountRub = first?.discountRub;
                const groupIsGift = !!first?.isGift;
                return (
                  <div key={groupId} data-reveal-product={groupItems.map((part) => part.productId).join(" ")} className="px-3 py-2.5 bg-ink-900/50">
                    <div className="product-cart-row">
                      <CatalogPhoto name={jacketItem.name} />
                      <button
                        type="button"
                        onClick={() => toggleSuitExpanded(groupId)}
                        className="product-cart-name flex-1 text-left min-w-0 rounded-lg hover:bg-ink-800/60 -mx-1 px-1 py-0.5 transition flex items-start gap-1.5"
                      >
                        {expanded ? (
                          <ChevronDown size={15} className="mt-0.5 text-mute shrink-0" />
                        ) : (
                          <ChevronRight size={15} className="mt-0.5 text-mute shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="text-[14px] text-white break-words whitespace-normal leading-snug">
                            {oddSizes && suitTitleText.endsWith(")") ? (
                              <>
                                {suitTitleText.slice(0, -1)}
                                <span className="text-amber-200">, {oddSizes}</span>)
                              </>
                            ) : (
                              suitTitleText
                            )}
                          </div>
                          {((meta != null && meta.matrixUnitPriceRub == null) || groupIsGift) && (
                            <div className="text-[12px] text-mute flex flex-wrap gap-x-2 mt-0.5">
                              {meta != null && meta.matrixUnitPriceRub == null && (
                                <span className="text-amber-300/90">
                                  цена костюма не определена — цены частей из каталога
                                </span>
                              )}
                              {groupIsGift && <span>подарок (−100%)</span>}
                            </div>
                          )}
                        </div>
                      </button>
                      <div className="product-cart-controls">
                        <button
                          type="button"
                          onClick={() => splitSuit(groupId)}
                          title="Разделить на части — дальше продаются по отдельным ценам каталога"
                          className="inline-flex items-center gap-1 rounded-lg border border-ink-700 px-2 py-1 text-[12px] text-mute hover:text-white hover:border-gold/40 shrink-0 mt-0.5"
                        >
                          <Unlink size={13} /> Разделить
                        </button>
                        <span className="w-8 text-center text-white text-sm shrink-0 mt-1">×{groupQty}</span>
                        <div className="product-cart-price text-right font-semibold text-white shrink-0 mt-0.5">
                          {money(groupTotal)}
                        </div>
                      </div>
                    </div>
                    {expanded && (
                      <div className="mt-2 ml-5 space-y-1 border-l border-ink-700 pl-3">
                        {groupItems.map((it) => {
                          const partMeta = meta?.parts.find((p) => p.productId === it.productId);
                          const jacketMeta = meta?.parts.find((p) => p.part === "jacket");
                          const odd = Boolean(
                            partMeta &&
                              jacketMeta &&
                              partMeta.part !== "jacket" &&
                              ((partMeta.size ?? "").trim() !== (jacketMeta.size ?? "").trim() ||
                                (partMeta.height ?? "").trim() !== (jacketMeta.height ?? "").trim())
                          );
                          return (
                            <div key={it.productId} className="text-[12px] text-mute flex justify-between gap-2">
                              <CatalogPhoto name={it.name} />
                              <span className={`min-w-0 flex-1 break-words ${odd ? "text-amber-200" : ""}`}>{it.name}</span>
                              <span className="shrink-0 text-white">{money(it.price)}</span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {!readOnly && (
                      <div className="flex flex-wrap gap-2 mt-2 items-center">
                        <DiscountInput
                          unit="%"
                          widthClass="w-24"
                          value={groupDiscountPct}
                          onChange={(discountPct) => updateGroup(groupId, { discountPct, isGift: false })}
                        />
                        <DiscountInput
                          unit="₽"
                          widthClass="w-28"
                          value={groupDiscountRub}
                          onChange={(discountRub) => updateGroup(groupId, { discountRub, isGift: false })}
                        />
                        <button
                          onClick={() => updateGroup(groupId, { isGift: !groupIsGift })}
                          className={`chip ${groupIsGift ? "bg-gold/20 text-gold-soft" : "bg-ink-700 text-mute"}`}
                        >
                          <Gift size={13} /> Подарок
                        </button>
                      </div>
                    )}
                  </div>
                );
              }

              const it = row.item;
              const accessory = isSaleAccessory(it.productId);
              const avail = accessory ? undefined : availableById[it.productId];
              return (
                <div key={itemKey(it)} data-reveal-product={it.productId} className="px-3 py-2.5 bg-ink-900/50">
                  <div className="product-cart-row">
                    <CatalogPhoto name={it.name} />
                    <button
                      type="button"
                      disabled={accessory}
                      onClick={() => openStockModal(it)}
                      className="product-cart-name flex-1 text-left min-w-0 rounded-lg hover:bg-ink-800/60 -mx-1 px-1 py-0.5 transition"
                      title={accessory ? undefined : "Остатки по складам"}
                    >
                      <div className="text-[14px] text-white break-words whitespace-normal leading-snug">{it.name}</div>
                      {(avail !== undefined || it.isGift || (it.suitGroupId && it.suitSplit)) && (
                        <div className="text-[12px] text-mute flex flex-wrap gap-x-2 mt-0.5">
                          {avail !== undefined && (
                            <span
                              className={
                                avail <= 0
                                  ? "text-amber-300/90"
                                  : avail < it.qty
                                    ? "text-amber-200"
                                    : "text-emerald-300/90"
                              }
                            >
                              по учёту {fmtQty(avail)}
                            </span>
                          )}
                          {it.isGift && <span>подарок (−100%)</span>}
                          {it.suitGroupId && it.suitSplit && (
                            <span className="text-mute-soft">часть разделённого костюма</span>
                          )}
                        </div>
                      )}
                    </button>
                    <div className="product-cart-controls">
                      {!readOnly && it.suitGroupId && it.suitSplit && (
                        <button
                          type="button"
                          onClick={() => mergeSuit(it.suitGroupId!)}
                          title="Собрать костюм обратно — цена матрицы подтянется автоматически"
                          className="inline-flex items-center gap-1 rounded-lg border border-ink-700 px-2 py-1 text-[12px] text-mute hover:text-white hover:border-gold/40 shrink-0 mt-0.5"
                        >
                          <Link2 size={13} /> Собрать костюм
                        </button>
                      )}
                      {!readOnly && (
                        <div className="flex items-center gap-1 bg-ink-800 rounded-lg p-1 shrink-0 mt-0.5">
                          <button
                            onClick={() => {
                              if (it.qty <= 1) {
                                onChange(items.filter((x) => itemKey(x) !== itemKey(it)));
                                return;
                              }
                              update(itemKey(it), { qty: it.qty - 1 });
                            }}
                            type="button"
                            aria-label="Уменьшить количество"
                            className="product-cart-step text-mute hover:text-white"
                          >
                            <Minus size={14} />
                          </button>
                          <span className="w-6 text-center text-white text-sm">{it.qty}</span>
                          <button
                            onClick={() => {
                              const max = maxQtyFor(it.productId);
                              const next = it.qty + 1;
                              if (max != null && next > max) {
                                flash(`В исходной сделке было только ${max} шт.`);
                                return;
                              }
                              update(itemKey(it), { qty: next });
                            }}
                            type="button"
                            aria-label="Увеличить количество"
                            className="product-cart-step text-mute hover:text-white"
                          >
                            <Plus size={14} />
                          </button>
                        </div>
                      )}
                      {readOnly && (
                        <span className="w-8 text-center text-white text-sm shrink-0 mt-1">×{it.qty}</span>
                      )}
                      <div className="product-cart-price text-right font-semibold text-white shrink-0 mt-0.5">
                        {it.noPrice ? "—" : money(lineTotal(it))}
                      </div>
                      {!readOnly && (
                        <button
                          onClick={() => onChange(items.filter((x) => itemKey(x) !== itemKey(it)))}
                          type="button"
                          aria-label="Удалить товар"
                          className="product-cart-step text-mute hover:text-white shrink-0"
                        >
                          <Trash2 size={15} />
                        </button>
                      )}
                    </div>
                  </div>
                  {!readOnly && !it.noPrice && (
                    <div className="flex flex-wrap gap-2 mt-2 items-center">
                      <DiscountInput
                        unit="%"
                        widthClass="w-24"
                        value={it.discountPct}
                        onChange={(discountPct) => update(itemKey(it), { discountPct, isGift: false })}
                      />
                      <DiscountInput
                        unit="₽"
                        widthClass="w-28"
                        value={it.discountRub}
                        onChange={(discountRub) => update(itemKey(it), { discountRub, isGift: false })}
                      />
                      <button
                        onClick={() => update(itemKey(it), { isGift: !it.isGift })}
                        className={`chip ${it.isGift ? "bg-gold/20 text-gold-soft" : "bg-ink-700 text-mute"}`}
                      >
                        <Gift size={13} /> Подарок
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            {(() => {
              const itemsDisc = cartItemsDiscount(items);
              if (itemsDisc <= 0) return null;
              const gross = cartGross(items);
              const after = Math.max(0, gross - itemsDisc);
              return (
                <div className="px-3 py-2.5 bg-amber-400/5 border-t border-ink-700 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <div className="text-[13px] text-amber-200 font-medium">
                    Скидка по позициям: −{money(itemsDisc)}
                  </div>
                  <div className="text-[12px] text-mute whitespace-nowrap">
                    {money(gross)} → {money(after)}
                  </div>
                </div>
              );
            })()}
          </div>
          <SuitBreakWarning items={items} store={activeStore} />
          {showMovement && items.some(item => !isSaleAccessory(item.productId)) && (
            <div className="flex justify-end mt-2">
              <button
                type="button"
                onClick={() => setMoveOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-ink-700 bg-ink-900 px-3 py-2 text-[13px] font-medium text-gold-soft hover:border-gold/40 hover:text-white"
              >
                <ArrowRightLeft size={15} /> Перемещение
              </button>
            </div>
          )}
        </>
      )}

      <MovementModal
        open={moveOpen}
        onClose={() => setMoveOpen(false)}
        dealNumber={dealNumber}
        store={movementStore || activeStore}
        items={items.filter(item => !isSaleAccessory(item.productId))}
        dealKind={dealKind}
        ensureDeal={ensureDeal}
        onCreated={onMovementCreated}
      />

      <Modal
        open={!!stockModal}
        onClose={() => { stockVersion.current++; setStockModal(null); }}
        title={stockModal ? `Остатки · ${stockModal.name}` : "Остатки"}
        wide
      >
        {stockModal?.data && (stockModal.loading || stockModal.data.source === "cache") && <div className="text-xs text-mute">По данным кассы{stockModal.loading ? " · уточняем" : ""}</div>}
        {stockModal?.loading && !stockModal.data && (
          <div className="flex items-center gap-2 text-mute text-sm py-6 justify-center">
            <Loader2 size={16} className="animate-spin" /> Загружаем остатки кассы…
          </div>
        )}
        {stockModal?.error && (
          <div className="text-amber-300/90 text-sm py-4 text-center">{stockModal.error}</div>
        )}
        {stockModal?.data && (
          <div className="overflow-x-hidden">
            <table className="w-full text-sm table-fixed">
              <thead>
                <tr className="text-left text-mute border-b border-ink-700">
                  <th className="pb-2 pr-2 font-medium">Склад</th>
                  <th className="pb-2 px-1 font-medium text-right w-[22%]">Доступно</th>
                  <th className="pb-2 px-1 font-medium text-right w-[18%]">Резерв</th>
                  <th className="pb-2 pl-1 font-medium text-right w-[18%]">Остаток</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-800">
                {stockModal.data.warehouses.map((w) => {
                  const isCurrent = w.name === warehouseName;
                  return (
                    <tr
                      key={w.warehouseMsId}
                      className={isCurrent ? "bg-gold/10" : undefined}
                    >
                      <td className="py-2.5 pr-2 text-white break-words whitespace-normal">
                        {w.name}
                        {w.updatedAt && <time className="block text-mute text-[11px]" dateTime={w.updatedAt}>{new Date(w.updatedAt).toLocaleString("ru-RU", { timeZone:"Europe/Moscow", day:"numeric", month:"numeric", hour:"2-digit", minute:"2-digit" })}</time>}
                        {isCurrent && (
                          <span className="ml-1.5 text-[11px] text-gold-soft whitespace-nowrap">текущий</span>
                        )}
                      </td>
                      <td className="py-2.5 px-1 text-right font-semibold text-emerald-300/90">
                        {w.unknown ? "—" : fmtQty(w.available)}
                      </td>
                      <td className="py-2.5 px-1 text-right text-mute-soft">{w.unknown || w.reserveUnknown ? "—" : fmtQty(w.reserve)}</td>
                      <td className="py-2.5 pl-1 text-right text-white">{w.unknown ? "—" : fmtQty(w.stock)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="hint-only mt-3 text-[12px] text-mute">
              {stockModal.data.preliminary
                ? "До инвентаризации остатки предварительные. Нулевой или отрицательный остаток не мешает провести операцию."
                : "Доступно = остаток − резерв."} «СДЭК» означает доставку клиенту, «В пути» — перемещение между складами.
            </p>
          </div>
        )}
      </Modal>
    </div>
  );
}
