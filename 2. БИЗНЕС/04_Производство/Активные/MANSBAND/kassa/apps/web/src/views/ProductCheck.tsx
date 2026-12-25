import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { CatalogPhoto } from "../components/CatalogPhoto";
import {
  Boxes,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Filter,
  Printer,
  ScanLine,
  Search,
  X,
} from "lucide-react";
import {
  HALL_SECTIONS,
  ITEM_LOCATIONS,
  classifyHall,
  hallGroupsOf,
  hallSectionLabel,
  isVirtualWarehouse,
  normalizeHallSection,
  productKindName,
  SUIT_FAMILIES,
  SUIT_FAMILY_LABEL,
  suitFamilyOf,
} from "@kassa/shared";
import type { HallSectionId, Product, SuitFamily, SuitModel, WarehouseStockLine } from "../data/types";
import { api, apiBlob, USE_MOCK } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { useStore } from "../store";
import { money } from "../lib/format";
import { BarcodeScannerModal } from "../components/BarcodeScanner";
import { SuitModelRow } from "../components/SuitModelRow";
import { Hint } from "../lib/hints";
import { Select, opts } from "../components/ui";
import { groupLocations } from "../lib/selectGroups";
import { BreaksTab, StockTab } from "./Suits";

type LocSlot = { label: string; match: (name: string) => boolean };

const MAIN_WAREHOUSES: { id: string; label: string; match: (name: string) => boolean }[] = [
  {
    id: "novo",
    label: "Новокузнецкая",
    match: (n) => /новокузнецк/i.test(n) && !/полупарк/i.test(n),
  },
  {
    id: "bauman",
    label: "Бауманская",
    match: (n) => /бауманск/i.test(n) && !/полупарк/i.test(n),
  },
  {
    id: "central",
    label: "Центральный",
    match: (n) => /^центральн/i.test(n.trim()) || /центральный склад/i.test(n),
  },
];

const EXPANDED_COLUMNS: { id: string; slots: LocSlot[] }[] = [
  {
    id: "novo",
    slots: [
      { label: "Новокузнецкая", match: (n) => /новокузнецк/i.test(n) && !/полупарк/i.test(n) },
      { label: "Полупарки на Новокузнецкой", match: (n) => /полупарк/i.test(n) && /новокузнецк/i.test(n) },
      { label: "Ателье", match: (n) => /ателье/i.test(n) },
    ],
  },
  {
    id: "bauman",
    slots: [
      { label: "Бауманская", match: (n) => /бауманск/i.test(n) && !/полупарк/i.test(n) },
      { label: "Полупарки на Бауманской", match: (n) => /полупарк/i.test(n) && /бауманск/i.test(n) },
    ],
  },
  {
    id: "central",
    slots: [
      { label: "Центральный", match: (n) => /^центральн/i.test(n.trim()) || /центральный склад/i.test(n) },
      { label: "В пути", match: (n) => /в пути/i.test(n) },
      // СДЭК — не склад МойСклад, а положение позиции в заявке. Стоит последним,
      // чтобы консультант видел, сколько штук уехало (созвон 09.09).
      { label: "СДЭК", match: (n) => /^сдэк/i.test(n.trim()) },
    ],
  },
];

interface ParsedProduct {
  product: Product;
  section: HallSectionId | null;
  groupId: string;
  /** Подпись вида для дерева и чипов. */
  subSection: string;
  baseName: string;
  color: string;
  size: string;
  variation: string;
  modsLabel: string;
  pattern: string;
}

const PAGE_SIZE = 60;

/** Костюм из /catalog/browse: модель обычного экрана «Костюмы» плюс цена матрицы кассы. */
interface CatalogSuitModel extends SuitModel {
  priceRub: number | null;
}

interface CatalogBrowseResponse {
  items: Product[];
  itemsTotal: number;
  suits: CatalogSuitModel[];
  groupCounts?: Record<string, number>;
  sectionCounts?: Record<string, number>;
  page: number;
  pageSize: number;
}

type StockFilter = "any" | "positive" | "zero" | "negative";
type SuitViewTab = "completeness" | "breaks" | "stock";

function fmtQty(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(2).replace(/\.?0+$/, "");
}

function qtyClass(n: number): string {
  if (n < 0) return "text-amber-300 font-semibold";
  if (n > 0) return "text-emerald-300 font-semibold";
  return "text-mute";
}

function qtyAt(warehouses: WarehouseStockLine[], match: (name: string) => boolean): number {
  const row = warehouses.find((w) => match(w.name));
  return row?.available ?? 0;
}

function slotMatched(name: string): boolean {
  return EXPANDED_COLUMNS.some((col) => col.slots.some((s) => s.match(name)));
}

function leftoverWarehouses(warehouses: WarehouseStockLine[]): WarehouseStockLine[] {
  return warehouses
    .filter((w) => !slotMatched(w.name))
    .sort((a, b) => {
      const ai = ITEM_LOCATIONS.findIndex((loc) => loc.toLowerCase() === a.name.trim().toLowerCase());
      const bi = ITEM_LOCATIONS.findIndex((loc) => loc.toLowerCase() === b.name.trim().toLowerCase());
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a.name.localeCompare(b.name, "ru");
    });
}

function otherWarehouses(warehouses: WarehouseStockLine[]): WarehouseStockLine[] {
  return warehouses.filter((w) => !MAIN_WAREHOUSES.some((m) => m.match(w.name)));
}

/** Порядок цветов зала. Незнакомый цвет уходит в конец. */
const COLOR_ORDER = [
  "черный",
  "серый",
  "синий",
  "голубой",
  "коричневый",
  "бежевый",
  "терракотовый",
  "зеленый",
  "оливковый",
  "хаки",
  "бордовый",
  "красный",
  "розовый",
  "желтый",
  "фиолетовый",
  "бургун",
  "белый",
  "айвори",
] as const;

function foldColor(value: string): string {
  return value.toLowerCase().replace(/ё/g, "е").trim();
}

function colorRank(value: string): number {
  const text = foldColor(value);
  if (!text) return COLOR_ORDER.length + 1;
  const aliases: Array<[string, number]> = [
    ["айвори", COLOR_ORDER.indexOf("айвори")],
    ["ivory", COLOR_ORDER.indexOf("айвори")],
    ["слоновая кость", COLOR_ORDER.indexOf("айвори")],
    ["бургун", COLOR_ORDER.indexOf("бургун")],
    ["розово-сиренев", COLOR_ORDER.indexOf("розовый")],
    ["розовый-сиренев", COLOR_ORDER.indexOf("розовый")],
    ["сиренев", COLOR_ORDER.indexOf("розовый")],
    ["розов", COLOR_ORDER.indexOf("розовый")],
    ["фиолет", COLOR_ORDER.indexOf("фиолетовый")],
    ["желт", COLOR_ORDER.indexOf("желтый")],
    ["красн", COLOR_ORDER.indexOf("красный")],
    ["бордов", COLOR_ORDER.indexOf("бордовый")],
    ["бордо", COLOR_ORDER.indexOf("бордовый")],
    ["хаки", COLOR_ORDER.indexOf("хаки")],
    ["оливков", COLOR_ORDER.indexOf("оливковый")],
    ["зелен", COLOR_ORDER.indexOf("зеленый")],
    ["терракот", COLOR_ORDER.indexOf("терракотовый")],
    ["беж", COLOR_ORDER.indexOf("бежевый")],
    ["коричнев", COLOR_ORDER.indexOf("коричневый")],
    ["голуб", COLOR_ORDER.indexOf("голубой")],
    ["син", COLOR_ORDER.indexOf("синий")],
    ["сер", COLOR_ORDER.indexOf("серый")],
    ["черн", COLOR_ORDER.indexOf("черный")],
    ["бел", COLOR_ORDER.indexOf("белый")],
  ];
  const hit = aliases.find(([needle]) => text.includes(needle));
  return hit ? hit[1] : COLOR_ORDER.length;
}

function isColorToken(value: string): boolean {
  return colorRank(value) < COLOR_ORDER.length;
}

function isVariationCode(value: string): boolean {
  return /\d/.test(value);
}

function compareSize(a: string, b: string): number {
  const nums = (value: string) => (value.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => Number(n.replace(",", ".")));
  const letters = ["xxs", "xs", "s", "m", "l", "xl", "xxl", "xxxl", "2xl", "3xl", "4xl"];
  const key = (value: string): number[] => {
    const parsed = nums(value);
    if (parsed.length) return parsed;
    const idx = letters.indexOf(foldColor(value));
    return idx === -1 ? [1_000_000] : [100_000 + idx];
  };
  const left = key(a);
  const right = key(b);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff;
  }
  return a.localeCompare(b, "ru", { numeric: true });
}

function comparePositions(a: ParsedProduct, b: ParsedProduct): number {
  const byVariation = a.variation.localeCompare(b.variation, "ru", { numeric: true });
  if (byVariation) return byVariation;
  const bySize = compareSize(a.size, b.size);
  if (bySize) return bySize;
  const byColor = colorRank(a.color) - colorRank(b.color);
  if (byColor) return byColor;
  return a.color.localeCompare(b.color, "ru");
}

function isSizeToken(value: string): boolean {
  const s = value.trim();
  if (!s) return false;
  if (/^\d{2,3}(?:\/\d{2,3})?[A-Za-zА-Яа-я]?$/i.test(s)) return true;
  if (/^(?:XXS|XS|S|M|L|XL|XXL|XXXL|2XL|3XL|4XL)$/i.test(s)) return true;
  if (/^\d{2,3}\s*-\s*\d{2,3}$/.test(s)) return true;
  return false;
}

function parseProduct(product: Product): ParsedProduct {
  const hall = classifyHall({ name: product.name, category: product.category });
  const group = hall?.section === "suits" ? "Позиции" : hall
    ? hallSectionOfGroup(hall.section, hall.group) : "Прочие товары";
  const m = product.name.match(/^(.*?)\s*\((.*)\)\s*$/);
  const baseName = productKindName(product.name) || product.name.trim() || "Без названия";
  if (!m) {
    return {
      product,
      section: hall?.section ?? null,
      groupId: hall?.group ?? "other",
      subSection: group,
      baseName,
      color: "",
      size: "",
      variation: "",
      pattern: "",
      modsLabel: "",
    };
  }
  const mods = m[2]!
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const size = mods.find(isSizeToken) ?? "";
  const rest = mods.filter((part) => part !== size);
  const colorIdx = rest.findIndex(isColorToken);
  const color = colorIdx >= 0 ? rest[colorIdx]! : "";
  const leftovers = rest.filter((_, i) => i !== colorIdx);
  const codeIdx = leftovers.findIndex(isVariationCode);
  const variation = (codeIdx >= 0 ? leftovers[codeIdx] : leftovers[0]) ?? "";
  const pattern = leftovers.filter((part) => part !== variation).join(", ");
  return {
    product,
    section: hall?.section ?? null,
    groupId: hall?.group ?? "other",
    subSection: group,
    baseName,
    color,
    size,
    variation,
    pattern,
    modsLabel: mods.join(", "),
  };
}

function hallSectionOfGroup(section: HallSectionId, groupId: string): string {
  return hallGroupsOf(section).find((g) => g.id === groupId)?.label ?? "Прочее";
}

function itemSection(row: ParsedProduct, section: HallSectionId | ""): string {
  return section || !row.section ? row.subSection : `${hallSectionLabel(row.section)} · ${row.subSection}`;
}

function stockSum(product: Product): number {
  // Виртуальные строки (СДЭК) в остаток не входят: товар уже уехал к клиенту.
  return (product.warehouses ?? [])
    .filter((w) => !isVirtualWarehouse(w.warehouseMsId))
    .reduce((s, w) => s + (w.available || 0), 0);
}

export function ProductCheck({ initialSection = "" }: { initialSection?: string }) {
  const { activeStore } = useStore();
  const { user } = useAuth();
  const [q, setQ] = useState("");
  const [section, setSection] = useState<HallSectionId | "">(normalizeHallSection(initialSection) ?? "");
  const [color, setColor] = useState("");
  const [size, setSize] = useState("");
  const [variation, setVariation] = useState("");
  const [height, setHeight] = useState("");
  const [subCategory, setSubCategory] = useState("");
  const [stockFilter, setStockFilter] = useState<StockFilter>("any");
  const [warehouseFilter, setWarehouseFilter] = useState("");
  const [priceMin, setPriceMin] = useState("");
  const [priceMax, setPriceMax] = useState("");
  const [suitFamily, setSuitFamily] = useState<"" | SuitFamily>("");
  const [frontFilter, setFrontFilter] = useState("");
  const [suitTab, setSuitTab] = useState<SuitViewTab>("completeness");
  const [suitStatsOpen, setSuitStatsOpen] = useState(false);
  const [openSuit, setOpenSuit] = useState<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const isSuitSection = section === "suits";
  const [products, setProducts] = useState<Product[]>([]);
  const [itemsTotal, setItemsTotal] = useState(0);
  const [suits, setSuits] = useState<CatalogSuitModel[]>([]);
  const [page, setPage] = useState(1);
  const [groupCounts, setGroupCounts] = useState<Record<string, number>>({});
  const [sectionCounts, setSectionCounts] = useState<Record<string, number>>({});
  const [warehouseOptions, setWarehouseOptions] = useState<Array<{ id: string; name: string }>>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const searchVersion = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [openSections, setOpenSections] = useState<Set<string>>(new Set());
  const [openBases, setOpenBases] = useState<Set<string>>(new Set());
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [printingId, setPrintingId] = useState<string | null>(null);
  const [printError, setPrintError] = useState<string | null>(null);

  /** Печать бирки (П6): PDF из печатных форм МойСклад открывается для печати. */
  async function printLabel(product: Product) {
    setPrintingId(product.id);
    setPrintError(null);
    try {
      const blob = await apiBlob("POST", `/catalog/${encodeURIComponent(product.id)}/label`, {
        count: 1,
      });
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank", "noopener");
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      setPrintError(e instanceof Error ? e.message : "Не удалось получить бирку");
    } finally {
      setPrintingId(null);
    }
  }

  useEffect(() => {
    if (USE_MOCK) return;
    api
      .get<{ warehouses?: Array<{ id: string; name: string }> }>("/catalog/references")
      .then((refs) => setWarehouseOptions(refs.warehouses ?? []))
      .catch(() => setWarehouseOptions([]));
  }, []);

  async function fetchPage(pageNum: number, replace: boolean) {
    const version = searchVersion.current;
    if (replace) {
      setLoading(true);
      setError(null);
      setExpandedId(null);
    } else {
      setLoadingMore(true);
    }
    try {
      const res = await api.getQuery<CatalogBrowseResponse>("/catalog/browse", {
        q: q.trim() || undefined,
        section: section || undefined,
        subCategory: section === "suits" ? undefined : subCategory || undefined,
        store: activeStore,
        warehouse: warehouseFilter || undefined,
        stockFilter,
        color: color || undefined,
        size: size || undefined,
        variation: variation || undefined,
        height: height || undefined,
        priceMin: priceMin.trim() ? Number(priceMin) : undefined,
        priceMax: priceMax.trim() ? Number(priceMax) : undefined,
        kind: section === "suits" ? "suits" : "all",
        page: pageNum,
        pageSize: section && section !== "suits" ? 2000 : PAGE_SIZE,
      });
      if (version !== searchVersion.current) return;
      setProducts((prev) => (replace ? res.items : [...prev, ...res.items]));
      setItemsTotal(res.itemsTotal);
      setSuits(res.suits);
      setGroupCounts(res.groupCounts ?? {});
      setSectionCounts(res.sectionCounts ?? {});
      setPage(pageNum);
      if (replace) {
        // При текстовом поиске открываем группы, где есть совпадения.
        if (q.trim() && (res.items.length || res.suits.length)) {
          const rows = res.items.map(parseProduct);
          const keys = rows.map((row) => itemSection(row, section));
          for (const model of res.suits) keys.push(suitFamilyOf(model));
          setOpenSections(new Set(keys));
          const bases = new Set(rows.map((row) => `${itemSection(row, section)}::${row.baseName}`));
          setOpenBases(bases.size === 1 ? bases : new Set());
        } else if (subCategory && section && section !== "suits") {
          const label = hallGroupsOf(section).find((g) => g.id === subCategory)?.label;
          setOpenSections(label ? new Set([label]) : new Set());
          setOpenBases(new Set());
        } else {
          setOpenSections(new Set());
          setOpenBases(new Set());
        }
      }
    } catch (e) {
      if (version !== searchVersion.current) return;
      setError(e instanceof Error ? e.message : "Не удалось загрузить каталог");
      if (replace) {
        setProducts([]);
        setItemsTotal(0);
        setSuits([]);
        setGroupCounts({});
        setSectionCounts({});
      }
    } finally {
      if (version === searchVersion.current) {
        if (replace) setLoading(false);
        else setLoadingMore(false);
      }
    }
  }

  useEffect(() => {
    if (USE_MOCK) {
      setError("Включён mock-режим — реальные остатки недоступны. Перезапустите без VITE_USE_MOCK.");
      setProducts([]);
      setSuits([]);
      return;
    }
    setLoading(true);
    setLoadingMore(false);
    const timer = window.setTimeout(() => {
      void fetchPage(1, true);
    }, 250);
    return () => {
      ++searchVersion.current;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    q,
    section,
    subCategory,
    color,
    size,
    variation,
    height,
    stockFilter,
    warehouseFilter,
    priceMin,
    priceMax,
    activeStore,
  ]);

  const parsed = useMemo(
    () =>
      products.map(parseProduct).filter((row) => {
        if (section && section !== "suits" && row.section !== section) return false;
        if (subCategory && row.groupId !== subCategory) return false;
        return true;
      }),
    [products, section, subCategory]
  );

  const subSectionOptions = useMemo(() => {
    if (!section || section === "suits") return [];
    return hallGroupsOf(section).filter(
      (g) => g.id !== "other" || (groupCounts[g.id] ?? 0) > 0 || subCategory === "other"
    );
  }, [section, groupCounts, subCategory]);

  /** Опции фильтров — лучшее приближение по уже загруженной странице (сервер фильтрует сам). */
  const filterOptions = useMemo(() => {
    const colors = new Set<string>();
    const sizes = new Set<string>();
    const variations = new Set<string>();
    const heights = new Set<string>();
    for (const row of parsed) {
      if (section && row.section !== section) continue;
      if (row.color) colors.add(row.color);
      if (row.size) sizes.add(row.size);
      if (row.variation) variations.add(row.variation);
    }
    for (const m of suits) {
      if (m.height) heights.add(m.height);
      if (m.color) colors.add(m.color);
      if (m.variation) variations.add(m.variation);
      for (const row of m.sizes) if (row.size) sizes.add(row.size);
    }
    const sortRu = (a: string, b: string) => a.localeCompare(b, "ru", { numeric: true });
    return {
      colors: [...colors].sort((a, b) => colorRank(a) - colorRank(b) || sortRu(a, b)),
      sizes: [...sizes].sort(compareSize),
      variations: [...variations].sort(sortRu),
      heights: [...heights].sort(sortRu),
    };
  }, [parsed, section, suits]);

  const filteredSuits = useMemo(() => !frontFilter ? suits : suits.filter(
    model => (model.jacketFront ?? "unknown") === frontFilter
  ), [suits, frontFilter]);
  const suitsByFamily = useMemo(() => {
    const map: Record<SuitFamily, CatalogSuitModel[]> = { double: [], triple: [], smoking: [] };
    for (const model of filteredSuits) map[suitFamilyOf(model)].push(model);
    return map;
  }, [filteredSuits]);

  const visibleSuits = suitFamily ? suitsByFamily[suitFamily] : filteredSuits;

  const tree = useMemo(() => {
    type BaseGroup = { baseName: string; rows: ParsedProduct[] };
    type SectionGroup = { section: string; bases: BaseGroup[]; variantCount: number; stock: number };
    const byGroup = new Map<string, Map<string, ParsedProduct[]>>();
    for (const row of parsed) {
      const groupKey = itemSection(row, section);
      const secMap = byGroup.get(groupKey) ?? new Map<string, ParsedProduct[]>();
      secMap.set(row.baseName, [...(secMap.get(row.baseName) ?? []), row]);
      byGroup.set(groupKey, secMap);
    }
    const groupOrder = section && section !== "suits" ? hallGroupsOf(section).map((g) => g.label) : [];
    const sectionOrder = HALL_SECTIONS.map((s) => s.label);
    const sections = [...byGroup.entries()]
      .map(([sec, basesMap]): SectionGroup => {
        const bases = [...basesMap.entries()]
          .map(([baseName, rows]) => ({
            baseName,
            rows: rows.sort(comparePositions),
          }))
          .sort((a, b) => a.baseName.localeCompare(b.baseName, "ru"));
        return {
          section: sec,
          bases,
          variantCount: bases.reduce((n, b) => n + b.rows.length, 0),
          stock: bases.reduce(
            (n, b) => n + b.rows.reduce((s, r) => s + stockSum(r.product), 0),
            0
          ),
        };
      })
      .sort((a, b) => {
        if (section) {
          const ai = groupOrder.indexOf(a.section);
          const bi = groupOrder.indexOf(b.section);
          return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a.section.localeCompare(b.section, "ru");
        }
        const aSec = a.section.split(" · ")[0] ?? "";
        const bSec = b.section.split(" · ")[0] ?? "";
        const ai = sectionOrder.indexOf(aSec);
        const bi = sectionOrder.indexOf(bSec);
        return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a.section.localeCompare(b.section, "ru");
      });
    return sections;
  }, [parsed, section]);

  const extraActive = Boolean(
    color || size || variation || height || warehouseFilter || priceMin || priceMax || stockFilter !== "any" ||
    (suitTab === "completeness" && frontFilter)
  );

  function resetExtraFilters() {
    setColor("");
    setSize("");
    setVariation("");
    setHeight("");
    setWarehouseFilter("");
    setPriceMin("");
    setPriceMax("");
    setStockFilter("any");
    setFrontFilter("");
  }

  function selectHallSection(next: HallSectionId | "") {
    setSection(next);
    setSubCategory("");
    setSuitFamily("");
    setSuitTab("completeness");
    setSuitStatsOpen(false);
    setOpenSuit(null);
    resetExtraFilters();
    setOpenSections(new Set());
    setOpenBases(new Set());
  }

  function toggleSection(name: string) {
    setOpenSections((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function toggleBase(sectionName: string, baseName: string) {
    const key = `${sectionName}::${baseName}`;
    setOpenBases((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const showOverview = !section && !q.trim();
  const showSuits = !isSuitSection && !showOverview && visibleSuits.length > 0 && Boolean(q.trim());
  const showItemsTree = !isSuitSection && !showOverview;
  const showSuitFamilies = isSuitSection && suitTab === "completeness";
  const hasMore = products.length < itemsTotal;

  return (
    <div className="max-w-6xl mx-auto">
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <Boxes className="text-gold" size={22} />
        <h1 className="text-2xl font-extrabold text-white">Поиск товара</h1>
        {(user?.role === "admin" || user?.role === "logist") && (
          <a href="#photo-review" className="ml-auto rounded-lg border border-ink-700 px-3 py-1.5 text-sm text-gold-soft hover:border-gold">
            Проверка фото
          </a>
        )}
      </div>
      <p className="text-xs text-mute mb-3">До инвентаризации остатки предварительные. Нулевой остаток не мешает продаже.</p>
      {isSuitSection ? (
        <Hint>
          <p>
            Костюм состоит из пиджака и брюк одной вариации. Размеры могут отличаться.
            С жилетом получается тройка. Смокинги учитываются отдельно.
          </p>
          <p>
            Зелёная цифра — сколько цельных. Раскройте модель, затем размер: первый клик — цельные
            на Новокузнецкой, Бауманской и Центральном. Второй клик — все положения, включая
            полупарки и «в пути».
          </p>
        </Hint>
      ) : (
        <Hint>
          <p>
            Товары в зале сгруппированы по виду вещи. Брюки в «Одежде» — только штучные
            (слаксы, палаццо, чинос). Парные брюки костюма сюда не попадают. Сорочки из папки
            «1. Костюмы» идут в Рубашки. Сертификаты скрыты.
          </p>
          <p>
            Нажмите на вариацию, чтобы увидеть остатки по складам. Строка «СДЭК» показывает товары в доставке клиенту.
          </p>
        </Hint>
      )}

      <div className={`flex gap-1.5 flex-wrap ${section ? "mb-2" : "mb-3"}`}>
        <button
          type="button"
          onClick={() => selectHallSection("")}
          className={`px-3 py-1.5 rounded-lg text-[13px] font-medium ${
            !section
              ? "bg-gold/15 text-gold-soft border border-gold/40"
              : "text-mute hover:bg-ink-800 border border-transparent"
          }`}
        >
          Все разделы
        </button>
        {HALL_SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => selectHallSection(s.id)}
            className={`px-3 py-1.5 rounded-lg text-[13px] font-medium ${
              section === s.id
                ? "bg-gold/15 text-gold-soft border border-gold/40"
                : "text-mute hover:bg-ink-800 border border-transparent"
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {section && !isSuitSection && (
        <div className="flex gap-1.5 mb-3 flex-wrap">
          <button
            type="button"
            onClick={() => {
              setSubCategory("");
              setOpenSections(new Set());
              setOpenBases(new Set());
            }}
            className={`px-3 py-1.5 rounded-lg text-[13px] font-medium ${
              !subCategory
                ? "bg-white/10 text-white border border-white/25"
                : "text-mute hover:bg-ink-800 border border-transparent"
            }`}
          >
            Все виды
          </button>
          {subSectionOptions.map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => {
                setSubCategory(g.id);
                setOpenSections(new Set([g.label]));
                setOpenBases(new Set());
              }}
              className={`px-3 py-1.5 rounded-lg text-[13px] font-medium ${
                subCategory === g.id
                  ? "bg-white/10 text-white border border-white/25"
                  : "text-mute hover:bg-ink-800 border border-transparent"
              }`}
            >
              {g.label}
              <span className="ml-1.5 text-[11px] text-mute">{groupCounts[g.id] ?? 0}</span>
            </button>
          ))}
        </div>
      )}

      {isSuitSection && suitTab === "completeness" && (
        <div className="flex gap-1.5 mb-3 flex-wrap">
          <button
            type="button"
            onClick={() => {
              setSuitFamily("");
              setOpenSections(new Set());
              setOpenSuit(null);
            }}
            className={`px-3 py-1.5 rounded-lg text-[13px] font-medium ${
              !suitFamily
                ? "bg-white/10 text-white border border-white/25"
                : "text-mute hover:bg-ink-800 border border-transparent"
            }`}
          >
            Все виды
          </button>
          {SUIT_FAMILIES.map((fam) => (
            <button
              key={fam}
              type="button"
              onClick={() => {
                setSuitFamily(fam);
                setSuitTab("completeness");
                setOpenSections(new Set([fam]));
                setOpenSuit(null);
              }}
              className={`px-3 py-1.5 rounded-lg text-[13px] font-medium ${
                suitFamily === fam
                  ? "bg-white/10 text-white border border-white/25"
                  : "text-mute hover:bg-ink-800 border border-transparent"
              }`}
            >
              {SUIT_FAMILY_LABEL[fam]}
              <span className="ml-1.5 text-[11px] text-mute">{suitsByFamily[fam].length}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flex gap-2 mb-3 flex-wrap">
        <div className="relative flex-1 min-w-0 w-full sm:min-w-[220px]">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-mute" />
          <input
            className="input pl-9"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Часть вариации, артикул, цвет, размер или штрихкод…"
            autoComplete="off"
            aria-busy={loading}
          />
          {loading && <span className="kassa-load" aria-hidden />}
        </div>
        <button
          type="button"
          onClick={() => setScannerOpen(true)}
          className="inline-flex items-center justify-center gap-2 rounded-lg border border-ink-700 bg-ink-900 px-3 py-2 text-sm text-mute-soft hover:border-gold/40 hover:text-white"
          aria-label="Сканировать штрихкод"
        >
          <ScanLine size={17} className="text-gold" />
          <span className="hidden sm:inline">Сканер</span>
        </button>
      </div>

      {isSuitSection && (
        <div className="flex gap-2 mb-3 flex-wrap">
          {(
            [
              { id: "completeness", label: "Комплектность" },
              { id: "breaks", label: "Разбитые костюмы" },
              { id: "stock", label: "Статистика склада" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSuitTab(tab.id)}
              className={`chip px-3 py-1.5 text-[13px] font-semibold transition ${
                suitTab === tab.id ? "bg-gold text-ink-950" : "bg-ink-800 text-mute hover:text-white"
              }`}
            >
              {tab.label}
            </button>
          ))}
          {(user?.role === "admin" || user?.role === "logist") && (
            <a href="#suit-front-review" className="chip px-3 py-1.5 text-[13px] font-semibold bg-ink-800 text-mute-soft hover:text-white">
              Проверка типа борта
            </a>
          )}
        </div>
      )}

      <div className="card filter-bar mb-4 p-0 overflow-hidden">
        <button
          type="button"
          onClick={() => setFiltersOpen((v) => !v)}
          className="w-full flex items-center gap-2 px-3 py-2.5 text-left hover:bg-ink-800/40"
        >
          <Filter size={15} className="text-mute" />
          <span className="text-[13px] font-medium text-white flex-1">
            Фильтры{showSuitFamilies && frontFilter ? ` · ${frontFilter === "unknown" ? "Тип не определён" : frontFilter}` : extraActive ? " · активны" : ""}
          </span>
          {extraActive && (
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                resetExtraFilters();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.stopPropagation();
                  resetExtraFilters();
                }
              }}
              className="inline-flex items-center gap-1 text-[12px] text-mute hover:text-white px-2"
            >
              <X size={13} /> Сбросить
            </span>
          )}
          {filtersOpen ? <ChevronUp size={16} className="text-mute" /> : <ChevronDown size={16} className="text-mute" />}
        </button>
        {filtersOpen && (
          <div className="filter-fields px-4 pb-4 border-t border-ink-800 pt-3">
            <div className="min-w-[150px] flex-1">
              <div className="field-label">Остаток</div>
              <Select
                size="sm"
                value={stockFilter}
                onChange={(next) => setStockFilter(next as StockFilter)}
                options={opts(
                  ["any", "Любой"],
                  ["positive", "Положительный"],
                  ["zero", "Нулевой"],
                  ["negative", "Отрицательный"]
                )}
              />
            </div>
            <div className="min-w-[150px] flex-1">
              <div className="field-label">Склад</div>
              <Select
                size="sm"
                value={warehouseFilter}
                onChange={setWarehouseFilter}
                groups={groupLocations(
                  warehouseOptions.map((w) => w.name),
                  { value: "", label: "Все склады" }
                )}
              />
            </div>
            <div className="min-w-[140px] flex-1">
              <div className="field-label">Вариация</div>
              <Select
                size="sm"
                value={variation}
                onChange={setVariation}
                options={opts(["", "Все вариации"], ...filterOptions.variations)}
              />
            </div>
            <div className="min-w-[140px] flex-1">
              <div className="field-label">Цвет</div>
              <Select
                size="sm"
                value={color}
                onChange={setColor}
                options={opts(["", "Все цвета"], ...filterOptions.colors)}
              />
            </div>
            <div className="min-w-[120px] flex-1">
              <div className="field-label">Размер</div>
              <Select
                size="sm"
                value={size}
                onChange={setSize}
                options={opts(["", "Все размеры"], ...filterOptions.sizes)}
              />
            </div>
            <div className="min-w-[110px] flex-1">
              <div className="field-label">Ростовка</div>
              <Select
                size="sm"
                value={height}
                onChange={setHeight}
                options={opts(["", "Любая"], ...filterOptions.heights)}
              />
            </div>
            {showSuitFamilies && (
              <div className="min-w-[140px] flex-1">
                <div className="field-label">Тип борта</div>
                <Select size="sm" ariaLabel="Тип борта" value={frontFilter} onChange={setFrontFilter}
                  options={opts(["", "Все типы"], "Однобортный", "Двубортный", ["unknown", "Не определён"])} />
              </div>
            )}
            <div className="min-w-[100px]">
              <div className="field-label">Цена от, ₽</div>
              <input
                type="number"
                min={0}
                className="input py-2 text-sm"
                value={priceMin}
                onChange={(e) => setPriceMin(e.target.value)}
                placeholder="0"
              />
            </div>
            <div className="min-w-[100px]">
              <div className="field-label">Цена до, ₽</div>
              <input
                type="number"
                min={0}
                className="input py-2 text-sm"
                value={priceMax}
                onChange={(e) => setPriceMax(e.target.value)}
                placeholder="без ограничения"
              />
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="mb-4 rounded-lg border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-sm text-amber-100">
          {error}
        </div>
      )}

      {showOverview && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 mb-4">
          {HALL_SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => selectHallSection(s.id)}
              className="card p-4 text-left hover:bg-ink-800/50 transition"
            >
              <div className="text-white font-semibold">{s.label}</div>
              <div className="text-sm text-mute mt-1">
                {loading ? "…" : `${sectionCounts[s.id] ?? 0} позиций`}
              </div>
            </button>
          ))}
        </div>
      )}

      {isSuitSection && suitTab === "breaks" && <BreaksTab />}
      {isSuitSection && suitTab === "stock" && <StockTab />}

      {showSuitFamilies && (
        <div className="space-y-3 mb-4">
          <button
            type="button"
            aria-expanded={suitStatsOpen}
            aria-controls="suit-stock-summary"
            onClick={() => setSuitStatsOpen(open => !open)}
            className="flex w-full items-center justify-between gap-2 rounded-lg border border-ink-700 px-3 py-2 text-sm text-mute-soft md:hidden"
          >
            Показатели комплектности
            {suitStatsOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>
          <div id="suit-stock-summary" className={`${suitStatsOpen ? "grid" : "hidden"} grid-cols-2 gap-2 md:grid md:gap-3 lg:grid-cols-4`}>
            <div className="card px-4 py-3">
              <div className="text-[11px] uppercase tracking-wider text-mute">Цельных</div>
              <div className="text-xl font-bold text-emerald-300">
                {visibleSuits.reduce((n, m) => n + m.whole, 0)}
              </div>
            </div>
            <div className="card px-4 py-3">
              <div className="text-[11px] uppercase tracking-wider text-mute">В допуске</div>
              <div className="text-xl font-bold text-amber-300">
                {visibleSuits.reduce((n, m) => n + m.tolerant, 0)}
              </div>
            </div>
            <div className="card px-4 py-3">
              <div className="text-[11px] uppercase tracking-wider text-mute">Без пары</div>
              <div className="text-xl font-bold text-red-300">
                {visibleSuits.reduce((n, m) => n + m.orphans, 0)}
              </div>
            </div>
            <div className="card px-4 py-3">
              <div className="text-[11px] uppercase tracking-wider text-mute">Моделей</div>
              <div className="text-xl font-bold text-white">{visibleSuits.length}</div>
            </div>
          </div>

          {SUIT_FAMILIES.filter((fam) => !suitFamily || suitFamily === fam).map((fam) => {
            const list = suitsByFamily[fam];
            const showJacketFront = list.some((model) => model.jacketFront);
            const familyOpen = Boolean(suitFamily) || openSections.has(fam);
            return (
              <section key={fam} className="card p-0 overflow-hidden">
                <button
                  type="button"
                  className="w-full px-4 py-3 flex items-center gap-2 text-left hover:bg-ink-800/50"
                  onClick={() => toggleSection(fam)}
                >
                  {familyOpen ? <ChevronDown size={17} /> : <ChevronRight size={17} />}
                  <span className="text-white font-semibold flex-1">{SUIT_FAMILY_LABEL[fam]}</span>
                  <span className="chip bg-ink-700 text-mute">{list.length}</span>
                </button>
                {familyOpen && (
                  <div className="border-t border-ink-700 p-3 space-y-2 bg-ink-950/20">
                    {list.map((model) => (
                      <SuitModelRow
                        key={model.modelId}
                        model={model}
                        showJacketFront={showJacketFront}
                        open={openSuit === model.modelId}
                        onToggle={() => setOpenSuit(openSuit === model.modelId ? null : model.modelId)}
                        warehouse={warehouseFilter}
                      />
                    ))}
                    {list.length === 0 && (
                      <div className="text-sm text-mute px-1 py-2">В этом виде моделей нет.</div>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {showItemsTree && (
        <div className="space-y-3">
          {tree.map((sec) => {
            const sectionOpen = openSections.has(sec.section);
            return (
              <section key={sec.section} className="card p-0 overflow-hidden">
                <button
                  type="button"
                  className="w-full px-4 py-3 flex items-center gap-2 text-left hover:bg-ink-800/50"
                  onClick={() => toggleSection(sec.section)}
                >
                  {sectionOpen ? <ChevronDown size={17} /> : <ChevronRight size={17} />}
                  <span className="text-white font-semibold flex-1">{sec.section}</span>
                  <span className={`text-[13px] tabular-nums ${qtyClass(sec.stock)}`}>{fmtQty(sec.stock)}</span>
                  <span className="chip bg-ink-700 text-mute">
                    {sec.bases.length} мод. · {sec.variantCount}
                  </span>
                </button>

                {sectionOpen && (
                  <div className="border-t border-ink-700 divide-y divide-ink-800">
                    {sec.bases.map((base) => {
                      const baseKey = `${sec.section}::${base.baseName}`;
                      const baseOpen = openBases.has(baseKey);
                      const totalStock = base.rows.reduce((n, r) => n + stockSum(r.product), 0);
                      return (
                        <div key={baseKey}>
                          <div className="flex items-center gap-2 px-4 hover:bg-ink-800/40">
                            <CatalogPhoto name={base.rows[0].product.name}
                              groupNames={base.rows.map((row) => row.product.name)} />
                            <button
                              type="button"
                              className="min-w-0 flex-1 py-2.5 flex items-center gap-2 text-left"
                              onClick={() => toggleBase(sec.section, base.baseName)}
                            >
                              {baseOpen ? (
                                <ChevronDown size={15} className="text-mute" />
                              ) : (
                                <ChevronRight size={15} className="text-mute" />
                              )}
                              <span className="text-white font-medium flex-1 leading-snug">{base.baseName}</span>
                              <span className={`text-[12px] tabular-nums ${qtyClass(totalStock)}`}>
                                {fmtQty(totalStock)}
                              </span>
                              <span className="chip bg-ink-800 text-mute">{base.rows.length}</span>
                            </button>
                          </div>

                          {baseOpen && (
                            <div className="overflow-x-auto border-t border-ink-800 bg-ink-950/30">
                              <table className="w-full text-sm min-w-[720px]">
                                <thead className="text-[11px] uppercase tracking-wider text-mute border-b border-ink-800">
                                  <tr>
                                    <th className="text-left px-4 py-2 font-medium">Вариация</th>
                                    {MAIN_WAREHOUSES.map((w) => (
                                      <th
                                        key={w.id}
                                        className="text-right px-3 py-2 font-medium whitespace-nowrap w-[110px]"
                                      >
                                        {w.label}
                                      </th>
                                    ))}
                                    <th className="text-right px-4 py-2 font-medium whitespace-nowrap w-[90px]">
                                      Цена
                                    </th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-ink-800">
                                  {base.rows.map((row) => {
                                    const product = row.product;
                                    const warehouses = product.warehouses ?? [];
                                    const expanded = expandedId === product.id;
                                    const others = otherWarehouses(warehouses);
                                    const leftovers = expanded ? leftoverWarehouses(warehouses) : [];
                                    const colorBit = [row.color, row.pattern].filter(Boolean).join(", ");
                                    const modBits = [row.variation, row.size, colorBit].filter(Boolean);
                                    const skuShown =
                                      product.sku && foldColor(product.sku) !== foldColor(row.variation)
                                        ? product.sku
                                        : "";
                                    return (
                                      <Fragment key={product.id}>
                                        <tr
                                          className="hover:bg-ink-800/40 cursor-pointer"
                                          onClick={() => setExpandedId(expanded ? null : product.id)}
                                        >
                                          <td className="px-4 py-3 align-top">
                                            <div className="flex items-center gap-2">
                                              <CatalogPhoto name={product.name} />
                                              <div className="min-w-0">
                                                <div className="text-white font-medium leading-snug">
                                                  {modBits.length ? modBits.join(" · ") : row.modsLabel || "—"}
                                                </div>
                                                <div className="text-[12px] text-mute mt-0.5">
                                                  {[skuShown, product.barcode].filter(Boolean).join(" · ") || "—"}
                                                  {others.length > 0 && (
                                                    <span className="text-gold-soft">
                                                      {" "}
                                                      · ещё {others.length} склад
                                                      {others.length === 1 ? "" : others.length < 5 ? "а" : "ов"}
                                                    </span>
                                                  )}
                                                </div>
                                              </div>
                                            </div>
                                          </td>
                                          {MAIN_WAREHOUSES.map((w) => {
                                            const n = qtyAt(warehouses, w.match);
                                            return (
                                              <td
                                                key={w.id}
                                                className={`px-3 py-3 text-right tabular-nums align-top ${qtyClass(n)}`}
                                              >
                                                {fmtQty(n)}
                                              </td>
                                            );
                                          })}
                                          <td className="px-4 py-3 text-right text-gold-soft font-semibold whitespace-nowrap align-top">
                                            {money(product.price)}
                                          </td>
                                        </tr>
                                        {expanded && (
                                          <tr className="bg-ink-900/60">
                                            <td colSpan={5} className="px-4 py-3">
                                              <div className="flex items-center gap-3 mb-2">
                                                <div className="field-label mb-0 flex-1">Все склады / положения</div>
                                                <button
                                                  type="button"
                                                  disabled={printingId === product.id}
                                                  onClick={(e) => {
                                                    e.stopPropagation();
                                                    void printLabel(product);
                                                  }}
                                                  className="inline-flex items-center gap-1.5 rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 text-[13px] text-mute-soft hover:border-gold/40 hover:text-white disabled:opacity-50"
                                                >
                                                  {printingId === product.id ? (
                                                    <span className="kassa-spin" aria-hidden />
                                                  ) : (
                                                    <Printer size={14} className="text-gold" />
                                                  )}
                                                  Печать бирки
                                                </button>
                                              </div>
                                              {printError && expandedId === product.id && (
                                                <div className="mb-2 text-[12px] text-red-300">{printError}</div>
                                              )}
                                              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
                                                {EXPANDED_COLUMNS.map((col) => (
                                                  <div key={col.id} className="space-y-1.5">
                                                    {col.slots.map((slot) => {
                                                      const n = qtyAt(warehouses, slot.match);
                                                      return (
                                                        <div
                                                          key={slot.label}
                                                          className="flex justify-between gap-3 rounded-md border border-ink-700 px-2.5 py-1.5 text-[13px]"
                                                        >
                                                          <span className="text-mute-soft truncate">
                                                            {slot.label}
                                                          </span>
                                                          <span
                                                            className={`tabular-nums shrink-0 ${qtyClass(n)}`}
                                                          >
                                                            {fmtQty(n)}
                                                          </span>
                                                        </div>
                                                      );
                                                    })}
                                                  </div>
                                                ))}
                                              </div>
                                              {leftovers.length > 0 && (
                                                <div className="mt-3 grid sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                                                  {leftovers.map((w) => (
                                                    <div
                                                      key={w.warehouseMsId}
                                                      className="flex justify-between gap-3 rounded-md border border-ink-700 px-2.5 py-1.5 text-[13px]"
                                                    >
                                                      <span className="text-mute-soft truncate">{w.name}</span>
                                                      <span
                                                        className={`tabular-nums shrink-0 ${qtyClass(w.available)}`}
                                                      >
                                                        {fmtQty(w.available)}
                                                      </span>
                                                    </div>
                                                  ))}
                                                </div>
                                              )}
                                            </td>
                                          </tr>
                                        )}
                                      </Fragment>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
          {!loading && tree.length === 0 && !showSuits && !showSuitFamilies && !error && (
            <div className="card py-10 text-center text-mute">Товары не найдены</div>
          )}
        </div>
      )}

      {showItemsTree && itemsTotal > 0 && (
        <div className="flex items-center justify-between gap-3 mt-4 text-[13px] text-mute">
          <span>
            Показано {products.length} из {itemsTotal}
          </span>
          {hasMore && (
            <button
              type="button"
              onClick={() => void fetchPage(page + 1, false)}
              disabled={loading || loadingMore}
              className="inline-flex items-center gap-2 rounded-lg border border-ink-700 bg-ink-900 px-3 py-1.5 text-[13px] text-mute-soft hover:border-gold/40 hover:text-white disabled:opacity-50"
            >
              {loadingMore && <span className="kassa-spin" aria-hidden />}
              Показать ещё
            </button>
          )}
        </div>
      )}

      {showSuits && (
        <details key={q.trim()} open={!tree.length || undefined} className="space-y-2 mt-4">
          <summary className="cursor-pointer rounded-lg border border-ink-700 px-3 py-2.5 text-sm font-semibold text-white">
            {tree.length ? "Костюмы по поиску" : "Костюмы"}
            <span className="chip ml-2 bg-ink-700 text-mute">{visibleSuits.length}</span>
          </summary>
          {SUIT_FAMILIES.filter((fam) => suitsByFamily[fam].length > 0).map((fam) => {
            const showJacketFront = suitsByFamily[fam].some((model) => model.jacketFront);
            return (
              <section key={fam} className="card p-0 overflow-hidden">
                <button
                  type="button"
                  className="w-full px-4 py-3 flex items-center gap-2 text-left hover:bg-ink-800/50"
                  onClick={() => toggleSection(fam)}
                >
                  {openSections.has(fam) ? <ChevronDown size={17} /> : <ChevronRight size={17} />}
                  <span className="text-white font-semibold flex-1">{SUIT_FAMILY_LABEL[fam]}</span>
                  <span className="chip bg-ink-700 text-mute">{suitsByFamily[fam].length}</span>
                </button>
                {openSections.has(fam) && (
                  <div className="border-t border-ink-700 p-3 space-y-2 bg-ink-950/20">
                    {suitsByFamily[fam].map((model) => (
                      <SuitModelRow
                        key={model.modelId}
                        model={model}
                        showJacketFront={showJacketFront}
                        open={openSuit === model.modelId}
                        onToggle={() => setOpenSuit(openSuit === model.modelId ? null : model.modelId)}
                        warehouse={warehouseFilter}
                      />
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </details>
      )}

      {scannerOpen && (
        <BarcodeScannerModal
          onDetected={(code) => {
            setQ(code);
            setScannerOpen(false);
          }}
          onClose={() => setScannerOpen(false)}
        />
      )}
    </div>
  );
}
