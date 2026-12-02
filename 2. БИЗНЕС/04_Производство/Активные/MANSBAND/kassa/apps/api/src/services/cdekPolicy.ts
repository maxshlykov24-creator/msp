import type { AmoLead } from "../clients/amo.js";

export const field = { number: 3134117, oldTrack: 3133923, status: 3419511, invoice: 3419513,
  barcode: 3419515, date: 3134111, carrier: 3134115, store: 3158921 };
export const pipelines: Record<number, { shipped: number; ready: number; refused: number }> = {
  9601214: { shipped: 76655110, ready: 76655114, refused: 76828890 },
  11482377: { shipped: 89900837, ready: 89900841, refused: 89900845 },
};
export const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const validNumber = (n: string) => /^\d{5,20}$/.test(n);
export function value(lead: AmoLead, id: number): string {
  const values = lead.custom_fields_values?.find(f => f.field_id === id)?.values;
  if (!values?.length) return "";
  return values.length === 1 ? String(values[0]?.value ?? "").trim() : "#ambiguous";
}

export function eligible(lead: AmoLead): boolean {
  const carrier = value(lead, field.carrier);
  const kind=value(lead,3831526);
  if(/аренд|сертификат|возврат|обмен|брак|химчист|перешив|не слив/i.test(kind))return false;
  return !!pipelines[lead.pipeline_id] && (!carrier || carrier.toUpperCase() === "СДЭК")
    && !(lead._embedded?.tags ?? []).some(t => ["MB_MIGRATION_IN_PROGRESS","ТЕСТ НЕ ОТПРАВЛЯТЬ"].includes(t.name.toUpperCase()))
    && !(lead as AmoLead & { is_deleted?: boolean; isTest?: boolean }).is_deleted
    && !(lead as AmoLead & { isTest?: boolean }).isTest;
}

export interface Status {
  code: string; name: string; date_time: string; deleted?: boolean; reason_code?: string;
  reason_name?: string; reason?: string;
}
interface Item { ware_key?: string; name?: string; amount?: number; delivery_amount?: number }
interface Order {
  uuid: string; cdek_number: string; is_return?: boolean; is_reverse?: boolean; is_client_return?: boolean;
  delivery_mode?: string | number; planned_delivery_date?: string; delivery_date?: string;
  delivery_detail?: { date?: string }; statuses?: Status[]; packages?: { items?: Item[] }[]; delivery_point?: string;
}
export interface Related { type: string; uuid: string; cdek_number?: string; url?: string }
export interface ResponseOrder { entity?: Order; related_entities?: Related[]; requests?: {errors?: {code: string}[]}[] }
export type Outcome = "waiting" | "transit" | "pickup" | "success" | "refused" | "review";
export interface Parcel {
  uuid: string; status: string; outcome: Outcome; partial:boolean; date?: number; fact?: string; firstMovement?: number;
  missing: { item: string; quantity: number }[]; returns: Related[]; time: number;
}
function dateValue(value?: string) {
  const day = value?.slice(0,10);
  if (!day || !/^\d{4}-\d\d-\d\d$/.test(day)) return;
  const stamp = Date.parse(day + "T12:00:00+03:00");
  return Number.isFinite(stamp) ? stamp / 1000 : undefined;
}
function physicalTransit(code: string) {
  return /^(RECEIVED_AT_SHIPMENT_WAREHOUSE|ACCEPTED_(AT|IN)_|SENT_(FROM|TO)_|TAKEN_BY_|READY_FOR_SHIPMENT_|GIVEN_TO_COURIER|ON_ROUTE)/.test(code);
}
export function interpret(data: ResponseOrder, number: string): Parcel {
  const e = data.entity;
  if (!e || String(e.cdek_number) !== number || !uuidPattern.test(e.uuid)) throw new Error("order_not_matched");
  if (e.is_return || e.is_reverse || e.is_client_return) throw new Error("reverse_order_entered");
  const history = (e.statuses ?? []).filter(s => !s.deleted && Number.isFinite(Date.parse(s.date_time)))
    .sort((a,b) => Date.parse(b.date_time) - Date.parse(a.date_time));
  const last = history[0];
  if (!last || !last.name) throw new Error("missing_live_status");
  const items = (e.packages ?? []).flatMap(p => p.items ?? []);
  const known = items.length > 0 && items.every(i => Number.isInteger(i.amount) && (i.amount ?? 0) > 0 &&
    Number.isInteger(i.delivery_amount) && (i.delivery_amount ?? -1) >= 0 && i.delivery_amount! <= i.amount!);
  const handed = items.some(i => Number.isInteger(i.delivery_amount) && (i.delivery_amount ?? 0) > 0);
  const missing = known ? items.filter(i => i.amount! > i.delivery_amount!).map(i => ({
    item: [i.name,i.ware_key].filter(Boolean).join(" · ") || "Позиция без артикула", quantity: i.amount! - i.delivery_amount!,
  })) : [];
  const returns = (data.related_entities ?? []).filter(r => r.type === "return_order" && uuidPattern.test(r.uuid));
  const delivered = history.find(s => s.code === "DELIVERED" || s.code === "POSTOMAT_RECEIVED");
  const terminalFailure = last.code === "NOT_DELIVERED";
  // Official API v2, appendix 2. A damaged or lost parcel has a different reason.
  const refusalCodes = ["11","12","13","14","15","16","17","18","19","21","22","23","27","34"];
  const confirmedFailure = terminalFailure && refusalCodes.includes(String(last.reason_code));
  // A return of the unpurchased remainder and delivery of a reverse waybill never fail the sale.
  let outcome: Outcome = "waiting";
  if (delivered && (handed || (!known && (delivered.code === "POSTOMAT_RECEIVED" || !delivered.reason_code || String(delivered.reason_code) === "20")))) outcome = "success";
  else if (!handed && (confirmedFailure || last.code === "POSTOMAT_SEIZED")) outcome = "refused";
  else if (terminalFailure || delivered || returns.length) outcome = "review";
  else if (last.code === "ACCEPTED_AT_PICK_UP_POINT" || last.code === "POSTOMAT_POSTED") outcome = "pickup";
  else if (physicalTransit(last.code) && !history.some(s=>s.code === "ACCEPTED_AT_PICK_UP_POINT")) outcome = "transit";
  const fact = outcome === "success" ? e.delivery_detail?.date || e.delivery_date || delivered?.date_time : undefined;
  const firstMovement = history.filter(s => physicalTransit(s.code)).at(-1)?.date_time;
  return { uuid:e.uuid, status:last.name, outcome, missing, returns, partial:outcome==="success" && (missing.length>0 || String(delivered?.reason_code)==="20" || returns.length>0), time:Date.parse(last.date_time), fact,
    date:outcome === "refused" ? undefined : dateValue(fact || e.planned_delivery_date),
    firstMovement:firstMovement ? Date.parse(firstMovement) : undefined };
}

export function targetStage(lead: AmoLead, parcel: Parcel, protectedStage: boolean) {
  const p = pipelines[lead.pipeline_id];
  if (!p || protectedStage || [142,143].includes(lead.status_id)) return;
  if (parcel.outcome === "success") return 142;
  if (parcel.outcome === "refused") return p.refused;
  if (parcel.outcome === "pickup" && lead.status_id !== p.refused) return p.ready;
}

