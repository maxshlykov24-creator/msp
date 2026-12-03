import { slaMidnight } from "../reports/crm-analytics-calc.mjs";

function normalizedPhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 10) return "7" + digits;
  if (digits.length === 11 && /^[78]/.test(digits)) return "7" + digits.slice(1);
  return String(value ?? "").trim().startsWith("+") && digits.length >= 11 && digits.length <= 15 ? digits : "";
}

export function makeCallSnapshot(entries, { from, through, testLeadIds, serviceUsers = new Set([9490530]) }) {
  const indexed = new Map(), test = new Set();
  for (const {kind, note} of entries) {
    if (kind === "leads" && testLeadIds.has(note.entity_id) && note.params?.uniq) test.add(String(note.params.uniq));
  }
  let unknownStatus = 0, missingId = 0;
  for (const {kind, note} of entries) {
    const params = note.params ?? {};
    if (!/телфин|telphin/i.test(params.source ?? "") || !["call_in", "call_out"].includes(note.note_type)) continue;
    const at = Number(note.created_at) * 1000;
    if (!Number.isFinite(at) || at < from || at > through) continue;
    const providerId = String(params.uniq ?? "").trim();
    if (test.has(providerId) || (kind === "leads" && testLeadIds.has(note.entity_id))) continue;
    if (!providerId) missingId++;
    const inbound = note.note_type === "call_in";
    const status = Number(params.call_status);
    const missed = inbound && (status === 6 || status !== 4 && /пропущен/i.test(params.call_result ?? ""));
    if (inbound && !missed && status !== 4) unknownStatus++;
    const actor = Number(inbound ? params.call_responsible || note.responsible_user_id : params.call_responsible || note.created_by);
    const uid = actor > 0 && !serviceUsers.has(actor) ? actor : null;
    const id = (inbound ? "in:" : "out:") + (providerId || kind + ":" + note.id);
    const link = { kind, id: Number(note.entity_id) };
    const contact = kind === "contacts" ? link.id : null;
    const phone = normalizedPhone(params.phone);
    const existing = indexed.get(id);
    if (existing) {
      if (existing.phone !== phone || Math.abs(existing.at - at) > 60000 ||
          existing.missed !== missed || existing.reached !== (status === 4) ||
          (existing.actor != null && uid != null && existing.actor !== uid) ||
          (contact && existing.contact && existing.contact !== contact)) existing.ambiguous = true;
      if (kind === "leads") existing.link = link;
      existing.contact ??= contact;
      existing.actor ??= uid;
      existing.at = Math.min(existing.at, at);
      continue;
    }
    indexed.set(id, { id, at, inbound, missed, reached: status === 4, actor: uid,
      phone, link, contact, ambiguous: !phone || !providerId });
  }
  const events = [...indexed.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const inbound = events.filter(event => event.inbound);
  const byPhone = new Map(), rows = [];
  for (const event of events) {
    if (event.inbound && event.missed) {
      const row = { id: event.id, at: event.at, due: slaMidnight(event.at, 1) + 23 * 3600000,
        owner: event.ambiguous ? null : event.actor, link: event.link, ambiguous: event.ambiguous, history: [] };
      rows.push(row);
      if (event.phone) {
        const open = byPhone.get(event.phone) ?? [];
        open.push({ row, contact: event.contact });
        byPhone.set(event.phone, open);
      }
      continue;
    }
    const prior = (byPhone.get(event.phone) ?? []).filter(({row}) => row.at < event.at);
    const exactContact = prior.filter(item => item.contact != null && item.contact === event.contact);
    const contacts = new Set([...prior.map(item => item.contact), event.contact].filter(Boolean));
    const candidates = exactContact.length ? exactContact : contacts.size <= 1 ? prior : [];
    if (!candidates.length || event.ambiguous) {
      if (!event.inbound) for (const {row} of prior) row.ambiguous = true;
      continue;
    }
    const timely = candidates.filter(({row}) => !row.ambiguous && event.at <= row.due);
    const target = event.inbound ? candidates.at(-1) :
      timely.find(({row}) => !row.attempt) ?? timely.find(({row}) => !row.reached) ?? candidates.at(-1);
    const row = target.row;
    const detail = { id: event.id, at: event.at, actor: event.actor, reached: event.reached,
      kind: event.inbound ? "incoming" : event.at <= row.due ? "attempt" : "late" };
    row.history.push(detail);
    if (!event.inbound && event.at <= row.due && !row.ambiguous) {
      row.attempt ??= detail;
      if (event.reached) row.reached ??= detail;
    }
  }
  return { from, through, rows, unknownStatus, missingId, scope: "amoCRM",
    inbound: inbound.length, outgoing: events.length - inbound.length };
}

export async function collectCalls({pages, from, through, testLeadIds}) {
  const entries = [];
  for (const kind of ["contacts", "leads"]) {
    const response = await pages("/" + kind + "/notes", "notes", {
      "filter[note_type][]": ["call_in", "call_out"],
      "filter[updated_at][from]": Math.floor(from / 1000),
      "order[id]": "asc",
    });
    if (!response.complete) throw Error("Неполный журнал звонков amoCRM");
    entries.push(...response.rows.map(note => ({kind, note})));
  }
  return makeCallSnapshot(entries, {from, through, testLeadIds});
}
