import { readFileSync } from "node:fs";
import path from "node:path";
import { REPORT_PIPELINES, WON, kassaNumberFromLink } from "../reports/crm-analytics-calc.mjs";

const communication = new Set([
  "incoming_chat_message", "outgoing_chat_message",
  "incoming_sms", "outgoing_sms", "incoming_email", "outgoing_email",
  "sms_in", "sms_out", "mail_in", "mail_out",
]);
const phone = (value) => String(value ?? "").replace(/\D/g, "").replace(/^8(?=\d{10}$)/, "7").replace(/^(?=\d{10}$)/, "7");
const contactPhones = (contact) => (contact.custom_fields_values ?? [])
  .filter(field => field.field_code === "PHONE")
  .flatMap(field => field.values.map(value => phone(value.value)));
const before = (row, close) => Number.isFinite(row.created_at) && row.created_at <= close;

async function cashSales() {
  const postgres = (await import("postgres")).default;
  const db = postgres(process.env.DATABASE_URL, { max: 1 });
  try {
    return await db`
      select d.number, d.amo_lead_id, d.created_at, d.data,
        (select result->>'id' from idempotency_keys where key='amo:'||(d.data->>'id')||':lead') as created_lead,
        exists(select 1 from tasks t where t.deal_number=d.number and t.kind in ('movement','movement_accept')
          and (t.status<>'cancelled' or t.metadata->>'msMovementId' is not null)) as movement
      from deals d where d.stage='Успех' and d.amo_lead_id is not null
    `;
  } finally { await db.end({ timeout: 1 }); }
}

function loadCallFacts() {
  try {
    const dir = process.env.CRM_ANALYTICS_DIR || "/root/.config/mansband";
    return JSON.parse(readFileSync(path.join(dir,"telphin-touch.json"),"utf8"));
  } catch { return null; }
}

export async function collectTouch(deals, { amo, pages, testKassaNumbers, testLeadIds, readCash = cashSales, callFacts = loadCallFacts() }) {
  const coverage = { candidates: 0, direct: 0, workflow: 0, prior: 0, unknown: 0, checkedAt: new Date().toISOString() };
  const incomplete = {};
  const byPhone = new Map();
  for (const fact of callFacts?.facts ?? []) {
    const rows = byPhone.get(fact.phone) ?? [];
    rows.push(fact);
    byPhone.set(fact.phone, rows);
  }
  function unknown(reason) {
    incomplete[reason] = (incomplete[reason] ?? 0) + 1;
    return "unknown";
  }
  // Only a cash sale can be a first-contact purchase. CRM-only closed sales
  // have no proof of direct checkout; open and lost applications are ineligible.
  const byId = new Map(deals.map(deal => [deal.id, deal]));
  for (const deal of deals) deal.touch = "yes";
  const candidates = new Map();
  for (const row of await readCash()) {
    const id = Number(row.amo_lead_id);
    const deal = byId.get(id);
    const sale = row.data;
    if (!deal || deal.test || !REPORT_PIPELINES.includes(deal.pipelineId) || deal.result !== "Успех" ||
      sale.funnel !== "offline" || sale.kind !== "sale" || !(sale.total > 0) || sale.isTest ||
      sale.moneyCancellation || String(sale.id).startsWith("amo-") || testKassaNumbers.has(row.number)) continue;
    if (row.movement || sale.linkedDealNumber || deal.history.some(event => event.stage !== "Успех") ||
      (sale.history ?? []).some(event => /^Этап изменён:|перемещени/i.test(event.action ?? ""))) {
      coverage.workflow++;
      continue;
    }
    if (!candidates.has(id)) candidates.set(id, []);
    candidates.get(id).push(row);
  }
  coverage.candidates = candidates.size;

  async function complete(path, key, query, belongs = () => true) {
    const found = await pages(path, key, query, 80);
    if (!found.complete || found.rows.some(row => !belongs(row))) {
      const error = new Error("Incomplete CRM history");
      error.resource = path.replace(/\/\d+(?=\/|$)/g,"/:id") +
        (query["filter[entity]"] ? ` (${query["filter[entity]"]})` : "");
      throw error;
    }
    return found.rows;
  }
  async function entityEvents(entity, id) {
    const belongs = row => row.entity_type === entity && Number(row.entity_id) === id;
    // amo also returns related lead/talk events for a contact. Only use its own
    // events here. Talks and linked deals are checked against their own IDs.
    const rows = await complete("/events", "events", { "filter[entity]": entity, "filter[entity_id]": id },
      row => belongs(row) || (entity === "contact" && ["lead","talk"].includes(row.entity_type)));
    return rows.filter(belongs);
  }
  function entityNotes(entity, id) {
    return complete(`/${entity}s/${id}/notes`, "notes", {}, row => !row.entity_id || Number(row.entity_id) === id);
  }
  async function check(deal, row) {
    const id = deal.id;
    const live = await amo(`/leads/${id}`, { with: "contacts" });
    if (live?.id !== id || live.is_deleted || live.status_id !== WON || !live.closed_at ||
       live.closed_at * 1000 !== deal.closed) return unknown("sale_changed");
    const close = live.closed_at;
    let unverifiedCall = false;
    const communicationBeforeSale = records => records.some(row => {
      if (!before(row,close)) return false;
      const type = row.type ?? row.note_type;
      if (["call_in","call_out","incoming_call","outgoing_call"].includes(type)) unverifiedCall = true;
      return communication.has(type);
    });
    const events = await entityEvents("lead", id);
    if (live.created_at !== close || events.some(e => e.type === "lead_status_changed" && before(e, close))) return "workflow";
    const leadAdded = events.some(e => e.type === "lead_added" && e.created_at === live.created_at);
    const elapsed = live.created_at * 1000 - new Date(row.created_at).getTime();
    const legacyTitle = new RegExp(`(?:^|\\s)#${row.number}$`).test(live.name ?? "");
    const legacy = deal.kassaNumber === row.number && legacyTitle && elapsed >= -1000 && elapsed <= 120000;
    const cashCreated = leadAdded && (Number(row.created_lead) === id || legacy);
    // amo records a lead created directly in WON as lead_added, with no stage transition.
    // Feed the same evidence to the historical outcome in the Sources tab.
    if (cashCreated) {
      deal.history = [{ stage: "Успех", at: live.created_at * 1000, pipelineId: live.pipeline_id }];
      deal.historyComplete = true;
    }
    if (communicationBeforeSale(events) || communicationBeforeSale(await entityNotes("lead", id))) return "prior";
    const number = phone(row.data.clientPhone);
    if (!/^\d{11,15}$/.test(number)) return unknown("missing_phone");
    const attached = live._embedded?.contacts ?? [];
    const primary = attached.find(contact => contact.is_main) ?? (attached.length === 1 ? attached[0] : null);
    const query = /^7\d{10}$/.test(number) ? number.slice(1) : number;
    const found = await complete("/contacts", "contacts", { query, with: "leads" });
    const exact = found.filter(contact => contactPhones(contact).includes(number));
    if (!primary || !exact.some(contact => contact.id === primary.id)) return unknown("contact_identity");
    const priorCalls = (byPhone.get(number) ?? []).filter(f => f.at < close * 1000);
    const identified = f => f.link?.kind === "leads" && f.link.id === id ||
      (f.contacts ?? []).length === 1 && f.contacts[0] === primary.id;
    if (priorCalls.some(identified) || exact.length === 1 &&
        priorCalls.some(f => !f.contacts?.length && !f.link)) return "prior";
    const priorLeads = new Set();
    for (const contact of exact.filter(c => c.id === primary.id)) {
      const cid = Number(contact.id);
      const contactEvents = await entityEvents("contact", cid);
      if (communicationBeforeSale(contactEvents) || communicationBeforeSale(await entityNotes("contact", cid))) return "prior";
      const talks = await complete("/talks", "talks", { "filter[contact_id]": cid }, row => Number(row.contact_id) === cid);
      if (talks.some(talk => before(talk, close))) return "prior";
      const links = await complete(`/contacts/${cid}/links`, "links", {});
      for (const link of links) if (link.to_entity_type === "leads") priorLeads.add(Number(link.to_entity_id));
      for (const lead of contact._embedded?.leads ?? []) priorLeads.add(Number(lead.id));
      for (const event of contactEvents.filter(e => before(e, close) && ["entity_linked","entity_unlinked"].includes(e.type))) {
        for (const value of [...(event.value_before ?? []), ...(event.value_after ?? [])]) {
          if (value.entity?.type === "lead") priorLeads.add(Number(value.entity.id));
        }
      }
    }
    if (priorCalls.some(f => f.link?.kind === "leads" && priorLeads.has(f.link.id))) return "prior";
    let incomplete = false;
    for (const leadId of priorLeads) {
      if (!leadId || leadId === id || testLeadIds.has(leadId)) continue;
      const prior = await amo(`/leads/${leadId}`).catch(error => {
        if (error.status === 404) return null;
        throw error;
      });
      if (prior?.id === leadId && prior.created_at > close) continue;
      // Earlier real sale is a prior store interaction as well.
      if (prior?.status_id === WON && prior.closed_at && prior.closed_at <= close) return "prior";
      if (communicationBeforeSale(await entityEvents("lead", leadId))) return "prior";
      if (prior?.id === leadId) {
        if (communicationBeforeSale(await entityNotes("lead", leadId))) return "prior";
      } else {
        incomplete = true;
      }
    }
    if (incomplete) return unknown("old_lead_unavailable");
    if (unverifiedCall) return unknown("crm_call_unconfirmed");
    if (exact.length !== 1 || priorCalls.length) return unknown("shared_phone");
    if (!callFacts || callFacts.through < close*1000 || !exact[0].created_at ||
        callFacts.from > Math.min(exact[0].created_at, live.created_at)*1000) return unknown("call_coverage");
    return cashCreated ? "direct" : unknown("cash_creation");
  }

  for (const [id, rows] of candidates) {
    const deal = byId.get(id);
    let result = "unknown";
    try {
      result = rows.length === 1 ? await check(deal, rows[0]) : unknown("multiple_cash_sales");
    } catch (error) {
      unknown(error.resource ?? `api_${error.status ?? error.name}`);
    }
    coverage[result]++;
    deal.touch = result === "direct" ? "no" : result === "unknown" ? "unknown" : "yes";
  }
  return { ...coverage, incomplete };
}
