import { slaMidnight } from "../reports/crm-analytics-calc.mjs";

const hour = 3600000;
const results = new Set(["bridged", "answered", "not answered", "busy", "failed", "rejected"]);

export function externalPhone(value) {
  const s = String(value ?? "").trim();
  if (!/^[+\d\s().-]+$/.test(s)) return "";
  const n = s.replace(/\D/g, "");
  if (n.length === 10 || /^[78]\d{10}$/.test(n)) return "7" + n.slice(-10);
  return /^\d{11,15}$/.test(n) ? n : "";
}

function utc(value) {
  if (!value) return null;
  const ms = Date.parse(value.trim().replace(" ", "T") + "Z");
  if (!Number.isFinite(ms)) throw Error("Некорректная дата Телфин");
  return ms;
}

export function providerCall(raw) {
  const inbound = raw.flow === "in";
  const at = utc(raw.init_time_gmt);
  if (!raw.call_uuid || !at || !["in","out"].includes(raw.flow) || !results.has(raw.result))
    throw Error("Неполная или неизвестная запись Телфин");
  const end = utc(raw.hangup_time_gmt);
  const bridge = utc(raw.bridged_time_gmt);
  if (end && end < at || bridge && (bridge < at || end && bridge > end))
    throw Error("Несогласованные отметки времени Телфин");
  const phone = externalPhone(inbound ? raw.from_username : raw.to_username);
  const external = inbound ? Boolean(raw.did_number || phone) : Boolean(phone);
  return { id: String(raw.call_uuid).toLowerCase(), at, end, connectedAt: bridge,
    inbound, phone, result: raw.result, external, extension: raw.extension_id,
    // Only the private reconciliation cache needs the PBX address for inspecting exclusions.
    pbxPeer: external ? null : String(inbound ? raw.from_username ?? "" : raw.to_username ?? ""),
    peerDomain: external ? null : String(inbound ? raw.from_domain ?? "" : raw.to_domain ?? "") };
}

export function crmNote(kind, note) {
  const p = note.params ?? {};
  if (!/телфин|telphin/i.test(p.source ?? "") || !["call_in","call_out"].includes(note.note_type)) return null;
  const inbound = note.note_type === "call_in";
  // The note owner can change with the contact. It does not establish who took the call.
  const owner = Number(p.call_responsible);
  return { kind, noteId: Number(note.id), entity: Number(note.entity_id), at: Number(note.created_at)*1000,
    uniq: String(p.uniq ?? "").toLowerCase(), inbound, phone: externalPhone(p.phone),
    owner: owner > 0 && owner !== 9490530 ? owner : null };
}

function add(index, key, item) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(item);
}

// CRM can describe the same call on both the deal and the contact.
export function relateCalls(calls, notes, testLeadIds, reconciliation = []) {
  const byId = new Map(), byPhone = new Map(), groups = new Map();
  const matched = new Map(), claimed = new Set(), pending = [];
  for (const c of calls) {
    byId.set(c.id,c);
    if (c.phone) add(byPhone, c.inbound + ":" + c.phone, c);
  }
  for (const n of notes) add(groups, n.inbound + ":" + (n.uniq || n.kind + ":" + n.noteId), n);
  const pendingByCall = new Map();
  function attach(c,g,method) {
    for (const note of g) reconciliation.push({kind:note.kind,noteId:note.noteId,at:note.at,uuid:c.id,method});
    const owners = new Set(g.map(n=>n.owner).filter(Boolean));
    const ids = kind => [...new Set(g.filter(n=>n.kind===kind).map(n=>n.entity))];
    const contacts = ids("contacts"), leads = ids("leads");
    const link = leads.length===1 ? {kind:"leads",id:leads[0]} :
      contacts.length===1 ? {kind:"contacts",id:contacts[0]} : null;
    matched.set(c.id,{owner:owners.size===1 ? [...owners][0] : null, contacts, link,
      test:leads.some(id=>testLeadIds.has(id)), attributionConflict: owners.size>1 || contacts.length>1});
    claimed.add(c.id);
  }
  const exact = new Map();
  for (const g of groups.values()) {
    const n=g[0], id=n.uniq.replace(/^\d+-(?=[0-9a-f]{32}$)/,"");
    const c=byId.get(id);
    if(c && c.inbound===n.inbound) add(exact,c.id,g);
    else pending.push(g);
  }
  for(const [id,gs] of exact) attach(byId.get(id),gs.flat(),"provider_id");
  for(const g of pending) {
    const candidates=new Set();
    for(const n of g) for(const c of byPhone.get(n.inbound+":"+n.phone) ?? []) {
      if (Math.abs(c.at-n.at)<=3000 || c.end && Math.abs(c.end-n.at)<=3000) candidates.add(c.id);
    }
    if(candidates.size===1) {
      const id=[...candidates][0];
      if(!claimed.has(id)) { add(pendingByCall,id,g); continue; }
    }
    const reason = candidates.size>1 ? "multiple_calls" : candidates.size===1 ? "already_linked" : "no_call";
    for(const n of g) reconciliation.push({kind:n.kind,noteId:n.noteId,at:n.at,method:reason});
  }
  for(const [id,gs] of pendingByCall) {
    if(gs.length===1) attach(byId.get(id),gs[0],"phone_time");
    else for(const g of gs) for(const n of g) reconciliation.push({kind:n.kind,noteId:n.noteId,at:n.at,method:"multiple_notes"});
  }
  return matched;
}

export function makeProviderSnapshot(calls, matches, from, through) {
  const open=new Map(), rows=[], audit=[], facts=[];
  let inbound=0, outgoing=0;
  for(const c of [...calls].sort((a,b)=>a.at-b.at || a.id.localeCompare(b.id))) {
    if(c.at>through) continue;
    const m=matches.get(c.id);
    const excluded=!c.external ? "internal_or_service" : m?.test ? "test" : !c.end || c.end>through ? "in_progress" : null;
    audit.push({id:c.id, at:c.at, direction:c.inbound?"in":"out", result:c.result,
      decision:excluded || "included", crm:!!m});
    if(excluded) continue;
    if(c.at>=from) { if(c.inbound) inbound++; else outgoing++; }
    if(c.phone) facts.push({at:c.at,phone:c.phone,contacts:m?.contacts ?? [],link:m?.link ?? null});
    const reached=c.result==="bridged";
    if(c.inbound && !reached) {
      const row={id:c.id,at:c.at,settledAt:c.end,due:slaMidnight(c.at,1)+23*hour,owner:m?.owner ?? null,
        link:m?.link ?? null,ambiguous:!c.phone || !!m?.attributionConflict,history:[]};
      if(c.at>=from) rows.push(row);
      if(c.phone) add(open,c.phone,{row,contacts:m?.contacts ?? []});
      continue;
    }
    if(!c.phone) continue;
    const prior=(open.get(c.phone) ?? []).filter(({row})=>row.at<c.at);
    let candidates=prior.filter(({row})=>row.settledAt<=c.at);
    if(!candidates.length) {
      if(!c.inbound) for(const {row} of prior) row.reviewAt ??= row.settledAt;
      continue;
    }
    const timely=candidates.filter(({row})=>c.at<=row.due);
    if(timely.length) candidates=timely;
    if(!timely.length && !c.inbound) {
      candidates=candidates.filter(({row})=>!row.reached && !row.history.some(e=>e.kind==="late" && e.reached));
      if(!candidates.length) continue;
    }
    const contacts=new Set([...candidates.flatMap(s=>s.contacts),...(m?.contacts ?? [])]);
    if(contacts.size>1) {
      const contact=m?.contacts.length===1 ? m.contacts[0] : null;
      const resolved=candidates.filter(s=>contact && s.contacts.length===1 && s.contacts[0]===contact);
      if(!resolved.length) {
        if(!c.inbound) for(const {row} of candidates) row.reviewAt ??= c.at;
        continue;
      }
      candidates=resolved;
    }
    const target=c.inbound || !timely.length ? candidates.at(-1) :
      candidates.find(({row})=>!row.attempt) ?? candidates.find(({row})=>!row.reached) ?? candidates.at(-1);
    const {row}=target;
    // When PBX omitted bridge time, hangup is the latest provable connection time.
    const connectedAt=reached ? c.connectedAt ?? c.end : null;
    const event={id:c.id,at:c.at,connectedAt,endedAt:c.end,actor:m?.owner ?? null,reached,
      kind:c.inbound ? "incoming" : c.at<=row.due ? "attempt" : "late"};
    row.history.push(event);
    if(event.kind==="attempt") {
      row.attempt ??= event;
      if(reached && connectedAt<=row.due) row.reached ??= event;
      if(reached && !c.connectedAt && connectedAt>row.due) row.reviewAt ??= c.end;
    }
  }
  return {snapshot:{version:2,scope:"Телфин",from,through,inbound,outgoing,rows},audit,facts};
}
