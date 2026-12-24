import { shortIdempotencyKey } from "./idempotency.js";
import type { CartItem, Certificate, Deal, DealKind } from "./types.js";
import { moscowTodayYmd } from "./constants.js";

export function canonicalCertificateNumber(raw: string): string {
  const value = raw.trim();
  const compact = value.toUpperCase().replace(/[\s-]/g, "");
  return /^MB\d{8}$/.test(compact) ? `MB-${compact.slice(2, 6)}-${compact.slice(6)}` : value;
}

export function certificateSpendingError(cert: Pick<Certificate, "status" | "balance" | "validFrom" | "validUntil">, today = moscowTodayYmd()): string | null {
  if (cert.status === "cancelled") return "Сертификат аннулирован";
  if (cert.status === "used" || cert.balance <= 0) return "Сертификат полностью использован";
  if (cert.status === "expired" || cert.validUntil < today) return "Срок действия сертификата истёк";
  if (cert.validFrom && cert.validFrom > today) return `Сертификат действует с ${cert.validFrom.split("-").reverse().join(".")}`;
  return null;
}

/** Та же скидка на единицу и округление до рубля, что применяются в форме товара. */
export function cartLineTotal(item: CartItem): number {
  if (item.noPrice || item.isGift) return 0;
  if (item.settledUnitPrice != null) return Math.round(item.settledUnitPrice * 100) * item.qty / 100;
  let unit = Math.abs(item.price);
  if (item.discountPct) unit *= 1 - item.discountPct / 100;
  if (item.discountRub) unit -= item.discountRub;
  return Math.max(0, Math.round(unit)) * item.qty;
}

export function acceptsSuitSurcharge(kind: string): boolean {
  return ["sale", "deferred", "promise", "company", "delivery", "cert_plastic", "cert_digital", "exchange"].includes(kind);
}

export function mixedSuitGroups(items: CartItem[]): Set<string> {
  const first = new Map<string, string>();
  const mixed = new Set<string>();
  for (const item of items) {
    const group = item.suitGroupId;
    const size = item.suitSize?.trim();
    if (!group || !size || item.suitSplit || item.isReturn || item.noPrice || item.qty <= 0) continue;
    if (first.has(group) && first.get(group) !== size) mixed.add(group);
    else first.set(group, size);
  }
  return mixed;
}

function signedItemsTotal(items: CartItem[]): number {
  return items.reduce((sum, item) => sum + cartLineTotal(item) * (item.isReturn || item.price < 0 ? -1 : 1), 0);
}

export function totalWithSuitSurcharge(deal: Pick<Deal, "kind" | "items" | "suitSurcharge" | "deliveryAmount" | "atelierAmount" | "saryBonus" | "checkDiscount">) {
  const goods = signedItemsTotal(deal.items);
  if (deal.kind === "exchange") return goods + (deal.suitSurcharge ?? 0);
  return Math.max(0, Math.max(0, goods - (deal.checkDiscount ?? 0)) + (deal.suitSurcharge ?? 0)
    + (deal.deliveryAmount ?? 0) + (deal.atelierAmount ?? 0) - (deal.saryBonus ?? 0));
}

/** При редактировании меняем сумму вслед за товарами, сохраняя скидку чека и услуги. */
export function recalculateDealTotals(existing: Deal, patch: Partial<Deal>): Pick<Deal, "total" | "paid"> {
  const fees = (deal: Partial<Deal>) => (deal.atelierAmount ?? 0) + (deal.deliveryAmount ?? 0) + (deal.suitSurcharge ?? 0);
  const merged = { ...existing, ...patch };
  const oldGoods = signedItemsTotal(existing.items);
  const adjustment = existing.items.length
    ? existing.total - oldGoods
    : fees(existing) - (existing.checkDiscount ?? 0) - (existing.saryBonus ?? 0);
  const changed = patch.items !== undefined || patch.atelierAmount !== undefined || patch.deliveryAmount !== undefined || patch.suitSurcharge !== undefined || patch.saryBonus !== undefined || patch.checkDiscount !== undefined;
  let total = changed
    ? signedItemsTotal(merged.items) + adjustment + fees(merged) - fees(existing) - (merged.saryBonus ?? 0) + (existing.saryBonus ?? 0) - (merged.checkDiscount ?? 0) + (existing.checkDiscount ?? 0)
    : existing.total;
  if (existing.suitSurcharge != null && changed) total = totalWithSuitSurcharge(merged);
  return {
    total: Math.round((existing.kind === "refund" || existing.kind === "exchange" ? total : Math.max(0, total)) * 100) / 100,
    paid: patch.payments ? Math.round(patch.payments.reduce((sum, payment) => sum + payment.amount, 0) * 100) / 100 : existing.paid,
  };
}

/** Распределение скидки чека по товарам в целых копейках; услуги не возвращаем как товар. */
export function settledItems(deal: Deal): CartItem[] {
  const items = deal.items.filter(i => i.qty > 0 && !i.isReturn && i.price >= 0);
  const surcharge = Math.round((deal.suitSurcharge ?? 0) * 100);
  if (deal.kind === "exchange" && !surcharge) return items;
  const gross = items.map(i => Math.round(cartLineTotal(i) * 100));
  const sum = gross.reduce((a, b) => a + b, 0);
  // Доплата относится к цене проданного костюма. В отгрузке и при возврате
  // распределяем её только по его частям, сохраняя итог до копейки.
  const mixed = mixedSuitGroups(items);
  const weights = items.map((item, index) => !item.suitSplit && mixed.has(item.suitGroupId ?? "") ? gross[index]! : 0);
  if (!weights.some(Boolean) && surcharge) {
    items.forEach((item, index) => { if (!item.suitSplit && mixed.has(item.suitGroupId ?? "")) weights[index] = item.qty; });
  }
  const weight = weights.reduce((sum, value) => sum + value, 0);
  const available = deal.kind === "exchange" ? sum + surcharge
    : Math.max(0, Math.round((deal.total - (deal.atelierAmount ?? 0) - (deal.deliveryAmount ?? 0)) * 100));
  const extra = Math.min(surcharge, available);
  const target = Math.min(sum, available - extra);
  let assigned = 0;
  let cumulative = 0;
  let mixedWeight = 0;
  return items.flatMap((item, index) => {
    cumulative += gross[index]!;
    mixedWeight += weights[index]!;
    const next = (sum ? Math.round(target * cumulative / sum) : 0)
      + (weight ? Math.round(extra * mixedWeight / weight) : 0);
    const cents = next - assigned;
    assigned = next;
    const unit = Math.floor(cents / item.qty);
    const remainder = cents - unit * item.qty;
    const line = (qty: number, price: number, suffix: string): CartItem => ({
      ...item, ...(item.isGift && price > 0 ? { isGift: false } : {}), qty, settledUnitPrice: price / 100,
      lineId: `${item.lineId ?? item.productId}:${index}:${suffix}`,
    });
    return [ ...(item.qty > remainder ? [line(item.qty - remainder, unit, "base")] : []),
      ...(remainder ? [line(remainder, unit + 1, "cent")] : []) ];
  });
}


export function isTestDeal(deal: Pick<Deal, "isTest" | "clientName">): boolean {
  return deal.isTest === true || /(^|[\s·_—-])(тест|test)(?=$|[\s·_—-])/i.test(deal.clientName ?? "");
}
export function dealAccountingDay(deal: Deal): string {
  const success = deal.completedAt ?? [...(deal.history ?? [])].reverse().find(h => /→ Успех/.test(h.action))?.at;
  const value = deal.stage === "Успех" ? success ?? deal.createdAt : deal.createdAt;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(date) : "";
}
export function isSalesVisit(deal: Deal): boolean {
  return !["refund", "exchange", "defect", "drycleaning", "resew", "wrong_size", "wrong_label"].includes(deal.kind);
}

/** Следующий человеческий номер кассы. Id сделки amo сюда не подставляется. */
export function nextKassaNumber(currentMax: number): number {
  if (!Number.isSafeInteger(currentMax) || currentMax < 0) throw new Error("Некорректный номер кассы");
  return currentMax + 1;
}

/** Зеркало, созданное входящим этапом amo. Настоящая заявка кассы имеет другой id. */
export function isAmoMirrorDeal(deal: Pick<Deal, "id">): boolean {
  return deal.id.startsWith("amo-");
}

/**
 * Зеркало ещё не проводили в кассе. Такие строки не входят в выручку,
 * визиты, конверсию и зарплату: бюджет amo не должен становиться кассой.
 */
export function isUnconductedAmoMirror(deal: Pick<Deal, "id" | "paid" | "payments" | "localPostedAt" | "msOrderId" | "msDemandId">): boolean {
  if (!isAmoMirrorDeal(deal)) return false;
  if ((deal.paid ?? 0) > 0) return false;
  if (deal.payments?.some(payment => payment.amount > 0)) return false;
  if (deal.localPostedAt || deal.msOrderId || deal.msDemandId) return false;
  return true;
}

/** Если по сделке amo уже есть проведённая заявка, зеркало в списке не показываем. */
export function visibleLocalDeals<T extends Pick<Deal, "id" | "amoLeadId">>(local: T[]): T[] {
  const conducted = new Set(
    local.filter(deal => deal.amoLeadId && !isAmoMirrorDeal(deal)).map(deal => deal.amoLeadId)
  );
  return local.filter(deal => !(isAmoMirrorDeal(deal) && deal.amoLeadId && conducted.has(deal.amoLeadId)));
}

export const boardFields = ["id", "number", "amoLeadId", "clientPhone", "clientName", "contactDeclined", "kind", "stage", "store", "consultant", "callManager", "funnel", "createdAt", "total", "paid", "actualUntil", "validUntil", "reservedUntil", "deferredUntil", "rentalTo", "rentalStatus", "rentalReturnedAt", "moneyCancellation", "isTest"] as const satisfies readonly (keyof Deal)[];
export type BoardDeal = Pick<Deal, Exclude<typeof boardFields[number], "moneyCancellation">> & { moneyCancellation?: Deal["moneyCancellation"] | true };
export const KIND_GROUPS: {
  id: string;
  label: string;
  kinds: DealKind[] | null;
  /** Только для вкладки «Отложка»: доп. этапы у kind=sale. */
  saleStages?: string[];
}[] = [
  { id: "all", label: "Все", kinds: null },
  { id: "sale", label: "Продажи", kinds: ["sale"] },
  {
    id: "deferred",
    label: "Отложка",
    kinds: ["deferred"],
    saleStages: ["Ждет товар", "Товар в пути", "Товар в магазине", "Товар отложен"],
  },
  { id: "promise", label: "Обещания", kinds: ["promise"] },
  { id: "rental", label: "Аренда", kinds: ["rental"] },
  { id: "cert", label: "Сертификаты", kinds: ["cert_plastic", "cert_digital"] },
  { id: "company", label: "Продажи компании", kinds: ["company"] },
  { id: "delivery", label: "Онлайн-продажи", kinds: ["delivery"] },
  { id: "defect_all", label: "Все дефекты", kinds: ["defect", "drycleaning", "resew", "wrong_size", "wrong_label"] },
  { id: "defect", label: "Браки", kinds: ["defect"] },
  { id: "drycleaning", label: "Химчистка", kinds: ["drycleaning"] },
  { id: "resew", label: "Перешив", kinds: ["resew"] },
  { id: "wrong_size", label: "Перепутан размер", kinds: ["wrong_size"] },
  { id: "wrong_label", label: "Некорректная бирка", kinds: ["wrong_label"] },
];

function matchesKindGroup(
  d: BoardDeal,
  group: (typeof KIND_GROUPS)[number]
): boolean {
  if (!group.kinds) return true;
  if (group.id === "promise") return d.stage === "Дано обещание" || (d.kind === "promise" && !["Ждет товар", "Товар в пути", "Товар в магазине", "Товар отложен"].includes(d.stage));
  if (group.id === "deferred") return ["sale", "company", "rental", "deferred", "promise"].includes(d.kind) && ["Ждет товар", "Товар в пути", "Товар в магазине", "Товар отложен"].includes(d.stage);
  if (group.kinds.includes(d.kind)) return true;
  // Продажи на этапах отложки — во вкладке «Отложка», но не компания/аренда.
  if (group.saleStages && d.kind === "sale" && group.saleStages.includes(d.stage)) {
    return true;
  }
  return false;
}


export interface BoardFilters {
  q?: string; group?: string; status?: string; store?: string; consultant?: string; stage?: string; from?: string; to?: string;
}
export function filterBoard(rows: BoardDeal[], filters: BoardFilters, overdue: Set<number>) {
  const {q = "", status = "all", store = "all", consultant = "all", stage = "all", from, to} = filters;
  const group = KIND_GROUPS.find(g => g.id === filters.group) ?? KIND_GROUPS[0]!;
  const query = q.toLowerCase().trim();
  return rows.filter(d => {
    if (!matchesKindGroup(d, group)) return false;
    if (status === "open" && ["Успех", "Провал", "Не слив"].includes(d.stage)) return false;
    if (status === "success" && d.stage !== "Успех" || status === "fail" && d.stage !== "Провал") return false;
    if (status === "overdue" && !overdue.has(d.number)) return false;
    if (store !== "all" && d.store !== store || consultant !== "all" && d.consultant !== consultant || stage !== "all" && d.stage !== stage) return false;
    const day = d.createdAt.slice(0, 10);
    if (from && day < from || to && day > to) return false;
    return !query || (d.clientName ?? "").toLowerCase().includes(query) || (d.clientPhone ?? "").includes(query) || String(d.number).includes(query);
  }).sort((a,b) => b.createdAt.localeCompare(a.createdAt) || b.number - a.number);
}

export interface BoardPage {
  rows: BoardDeal[];
  total: number;
  matched: number;
  overdue: number;
  stages: string[];
  more: boolean;
}

const editGroups = {
  "Этап": ["stage", "kind", "moneyCancellation"],
  "Товары": ["items", "checkDiscount", "suitSurcharge"],
  "Оплата": ["payments", "total", "paid", "tips", "saryBonus", "changePayouts", "returnPayouts", "returnStatus", "returnDestination"],
  "Клиент": ["clientName", "clientPhone", "contactDeclined", "channel", "purpose", "saryPhone", "saryClient"],
  "Сотрудник": ["consultant", "referredBy", "callManager"],
  "Даты": ["actualUntil", "reservedUntil", "meetingDate", "approxMeetingDate", "rentalFrom", "rentalTo", "issueDate", "returnDate"],
  "Компания": ["companyName", "managerName", "managerPhone", "atelierAmount", "deliveryAmount", "closingDocumentsRequired", "issued"],
  "Комментарий": ["comment"],
} satisfies Record<string, (keyof Deal)[]>;

export function dealEditVersion(deal: Deal): Record<string, string> {
  return Object.fromEntries(Object.entries(editGroups).map(([group, fields]) => {
    const value = JSON.stringify(fields.map(k => deal[k]), (_, v) => v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
    return [group, shortIdempotencyKey("v1", value)];
  }));
}
