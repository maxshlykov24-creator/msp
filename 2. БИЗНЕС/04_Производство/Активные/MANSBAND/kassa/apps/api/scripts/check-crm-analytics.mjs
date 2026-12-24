import assert from "node:assert/strict";
import {
  DICTIONARY, QUALITY_SOURCES, stageSla, reminderControl, holdControl, slaDate, SALES, OFFLINE, ONLINE, TEST_TAG, acceptance,
  catalogProblems, chain, checkboxDisagreements, cohort, dailyQueueHistory, digestOverdue,
  dealOutcome, funnel, general, processingTimes, qualifiedOutcome, isKassaWeekSuccess, kassaCases, kassaNumberFromLink, kassaStatus, liveStageNames, logisticsFunnel, medianHours, normalizeLead, outcomeAt, overdueStages, reopenGate, replyAudit, responseSummary, restrictDeals, slowReplyCutoff, wazzupReplies,
  overdueTasks, periodBounds, periodCovered, qualOutsideTarget, queueArchiveStart, queueAt, queueHistory, stageAt, zonedParts, zonedTimeToUtc,
} from "../reports/crm-analytics-calc.mjs";
import { collectTouch } from "./crm-analytics-touch.mjs";
import { makeProviderSnapshot, relateCalls, providerCall, crmNote } from "./crm-analytics-calls.mjs";
import { callbackMetrics } from "../reports/crm-analytics-calc.mjs";

const TZ = "Europe/Moscow";
{
  const date=Date.parse("2026-12-12T00:00:00+03:00");
  const due=date+10*3600000;
  const today="legacy-meeting_today";
  const ready={rule:today,date:"2026-12-12",state:"ready",due:due/1000};
  const control=(min, patch={})=>reminderControl({rule:today,date,now:due+min*60000,jobs:[ready],changed:due-5000,...patch});
  assert.ok(control(21).wait && control(30).wait);
  assert.match(control(31).reason,/задержано/);
  assert.match(control(1,{changed:due+1000}).reason,/изменились/);
  assert.match(control(1,{stale:true}).reason,/свежего/);
  assert.match(control(1,{enabled:[]}).reason,/выключен/);
  assert.ok(control(4,{jobs:[]}).wait);
  assert.match(control(5,{jobs:[]}).reason,/очереди/);
  assert.match(control(6,{jobs:[{...ready,state:"pending"}]}).reason,/не повторяй/);
  assert.match(control(0,{jobs:[{...ready,state:"uncertain"}]}).reason,/не повторяй/);
  assert.ok(control(120,{jobs:[{...ready,state:"delivered"}]}).wait);
  assert.ok(control(1500,{jobs:[]}).wait);
  assert.match(control(10,{jobs:[{...ready,date:"2026-12-05",state:"delivered"}]}).reason,/очереди/);
  assert.equal(control(-90,{jobs:[{...ready,reason:"Проверь чат"}]}).reason,"Проверь чат");
  const paid="legacy-paid_hold";
  const d3=due-3*86400000;
  assert.ok(control(0,{now:d3+4*60000,rule:paid,jobs:[{...ready,rule:paid,state:"delivered",due:d3/1000}]}).wait);
  assert.match(control(0,{now:d3+6*60000,rule:paid,jobs:[],changed:d3+1}).reason,/позже/);
  const cf=(field_id,value)=>({field_id,values:[{value}]});
  const card={custom_fields_values:[cf(3810737,"Бесплатная"),cf(3810739,date/1000),cf(3158921,"Не определен"),
    cf(3825941,"https://mansband-kassa.ru/#board/all/all/42")]};
  const link={number:42,until:"2026-12-12",store:"На Пятницкой"};
  assert.match(holdControl(card),/магазин/);
  card.custom_fields_values[2]=cf(3158921,"на Пятницкой");
  assert.match(holdControl(card),/кассе/);
  assert.match(holdControl(card,{...link,mirror:true}),/кассе/);
  assert.match(holdControl(card,{...link,store:"На Бауманской"}),/магазин/);
  assert.match(holdControl(card,{...link,until:"2026-12-13"}),/срок/);
  assert.equal(holdControl(card,link),"");
  card.custom_fields_values[0]=cf(3810737,"Платная");
  card.custom_fields_values[2]=cf(3158921,"Не определен");
  assert.equal(holdControl(card),"");
  assert.equal(slaDate({custom_fields_values:[cf(3382311,Date.parse("2001-10-01")/1000)]},3382311),null);
  assert.equal(slaDate({custom_fields_values:[cf(3382311,date/1000),cf(3382311,date/1000)]},3382311),null);
}
const users = new Map([[1, "Менеджер"]]);
const monday = zonedTimeToUtc(2026, 11, 16, 0, 0, 0, TZ);
assert.equal(monday, Date.parse("2026-11-15T21:00:00Z"));
const sundayEvening = Date.parse("2026-11-15T20:00:00Z");
assert.equal(zonedParts(sundayEvening, TZ).weekday, 0);
assert.equal(zonedParts(sundayEvening, TZ).hh, 23);

const week = periodBounds("week", monday + 3600_000, monday + 8 * 86400_000, TZ, 1);
assert.equal(week.from, monday);
assert.equal(week.to, monday + 7 * 86400_000);
const previous = periodBounds("week", sundayEvening, monday + 86400_000, TZ, 1);
assert.equal(previous.from, zonedTimeToUtc(2026, 11, 9, 0, 0, 0, TZ));

function field(id, value) {
  return { field_id: id, values: [{ value }] };
}
function raw(over = {}) {
  return {
    id: over.id ?? 10,
    pipeline_id: over.pipeline ?? SALES,
    status_id: over.status ?? 100,
    created_at: Math.floor((over.created ?? monday) / 1000),
    closed_at: over.closed == null ? null : Math.floor(over.closed / 1000),
    responsible_user_id: 1,
    custom_fields_values: over.fields ?? [],
    _embedded: { tags: over.tags ?? [] },
    name: over.name ?? "Клиент",
  };
}
function deal(over = {}, extras = {}) {
  return normalizeLead(raw(over), users, extras);
}

const bounds = { from: monday, to: monday + 7 * 86400_000, cut: monday + 7 * 86400_000 };
const won = deal({
  id: 1, status: 142, created: monday - 86400_000, closed: monday + 86400_000, fields: [],
}, { history: [{ stage: "Успех", at: monday + 86400_000 }], historyComplete: true, touch: "yes" });
assert.equal(won.test, false);
const groups = general([won], "results", bounds, {});
assert.equal(groups.all.length, 1);
assert.equal(groups.target.length, 1);
assert.equal(groups.qual.length, 1);
assert.equal(groups.success.length + groups.fail.length, groups.all.length);

const lost = deal({ id: 2, status: 143, created: monday, closed: monday + 2 * 86400_000, fields: [field(3134051, "Не подошла цена")] }, { historyComplete: true, touch: "yes" });
assert.equal(general([lost], "results", bounds, {}).target.length, 0);

const lateTaken = deal({
  id: 3, status: 100, created: monday + 86400_000, fields: [field(3434463, Math.floor((bounds.to + 86400_000) / 1000))],
}, { history: [{ stage: "Взято в работу", at: monday + 86400_000 }], historyComplete: true, touch: "yes" });
assert.equal(general([lateTaken], "sources", bounds, {}).target.length, 0);

const spam = deal({
  id: 4, status: 143, created: monday, closed: monday + 86400_000,
  fields: [field(3434465, Math.floor(monday / 1000)), field(3134051, "Спам")],
}, { history: [{ stage: "Провал", at: monday + 86400_000 }], historyComplete: true, touch: "yes" });
assert.equal(general([spam], "results", bounds, {}).qual.length, 0);

const qualOnly = deal({
  id: 5, status: 100, created: monday, fields: [field(3434465, Math.floor((monday + 1000) / 1000))],
}, { history: [{ stage: "Новая заявка", at: monday }], historyComplete: true, touch: "yes" });
const qualGroups = general([qualOnly], "sources", bounds, {});
assert.equal(qualGroups.target.length, 0);
assert.equal(qualGroups.qual.length, 1);
assert.equal(qualOutsideTarget(qualGroups, "sources", bounds).length, 1);

const open = deal({ id: 6, status: 100, created: monday + 1000 }, { history: [{ stage: "Новая заявка", at: monday + 1000 }], historyComplete: true, touch: "yes" });
const sourceGroups = general([open], "sources", bounds, {});
assert.equal(sourceGroups.all.length, 1);
assert.equal(sourceGroups.success.length, 0);
assert.equal(sourceGroups.unknown.length, 0);
assert.equal(outcomeAt(open, bounds.cut), "В работе");

const broken = deal({ id: 7, status: 142, created: monday, closed: bounds.to + 86400_000 }, { historyComplete: false, touch: "unknown" });
const brokenGroups = general([broken], "sources", bounds, {});
assert.equal(brokenGroups.success.length, 0);
assert.equal(brokenGroups.target.length, 0);
assert.equal(brokenGroups.unknown.length, 1);

{
  const min = 60000;
  const lost = { ...spam, id: 15, reason: "Другое", created: monday + 25000,
    takenAt: monday, qualAt: monday + 10 * min, closed: monday + 40 * min };
  const noQual = { ...lost, id: 16, qualAt: null, ownerId: 2 };
  const cohort = general([lost, noQual, spam, won, qualOnly], "results", bounds, { ready: true });
  assert.equal(cohort.qual.length, 3);
  assert.deepEqual(qualifiedOutcome(cohort, "fail"), [lost]);
  assert.deepEqual(qualifiedOutcome(cohort, "success"), [won]);
  assert.deepEqual(qualifiedOutcome(sourceGroups, "fail"), []);
  const reopened = { ...lost, result: "Успех", closed: bounds.cut + min };
  const historical = general([reopened, broken, qualOnly], "sources", bounds);
  assert.deepEqual(qualifiedOutcome(historical, "fail"), [reopened]);
  assert.deepEqual(qualifiedOutcome(historical, "success"), []);
  assert.equal(historical.qual.length, 2);

  const times = processingTimes([lost, noQual, won, spam, open, broken], bounds, 1);
  assert.equal(times.target.mean, 0);
  assert.equal(times.qualification.mean, 10 * min);
  assert.equal(times.result.mean, 30 * min);
  assert.equal(times.cycle.entries.length, 3);
  assert.equal(times.cycle.total, 3 * 86400000 + 40 * min - 25000);
  assert.equal(times.cycle.mean, times.cycle.total / 3);
  const gaps = processingTimes([noQual, { ...lost, takenAt: null },
    { ...lost, takenAt: lost.qualAt + min }, { ...lost, qualAt: bounds.cut },
    { ...lost, created: 0 }, { ...lost, closed: lost.created - 1 }], bounds, "all");
  assert.equal(gaps.cycle.entries.length, 4);
  assert.equal(gaps.target.entries.length, 2);
  assert.equal(gaps.qualification.mean, null);
  assert.equal(gaps.result.entries.length, 1);
}

const placeholder = deal({ id: 8, fields: [field(3382311, Math.floor(Date.parse("2001-01-01T00:00:00+03:00") / 1000))] }, { stage: "Встреча назначена" });
assert.equal(placeholder.stageDue, null);

const names = new Set(["Взято в работу", "Дано обещание", "Хочет прийти", "Товар в пути", "Ждет товар", "Товар в магазине", "Товар отложен", "Встреча назначена"]);
const both = chain("effect", "off", names);
assert.equal(both.filter((name) => name === "Товар в пути" || name === "Ждет товар").length, 2);
const missing = chain("effect", "off", new Set(["Взято в работу", "Дано обещание", "Хочет прийти", "Товар в магазине", "Товар отложен", "Встреча назначена"]));
assert.equal(missing.includes("Товар в пути"), false);
assert.equal(missing.includes("Ждет товар"), false);

const unknownTouch = cohort([deal({ id: 9, status: 142, closed: monday + 1000 }, { touch: "unknown", historyComplete: true })], "results", bounds, { touch: "yes" });
const unknownAll = cohort([deal({ id: 9, status: 142, closed: monday + 1000 }, { touch: "unknown", historyComplete: true })], "results", bounds, {});
assert.equal(unknownTouch.length, 0);
assert.equal(unknownAll.length, 1);
const purchaseAt = Math.floor(monday / 1000) + 60;
const touchDeals = [31, 32, 33, 34, 35, 36, 37, 38].map(id => ({
  id, pipelineId: SALES, result: "Успех", created: purchaseAt * 1000, closed: purchaseAt * 1000, history: [],
}));
const touchOptions = {
  callFacts:{from:0,through:purchaseAt*1000+1,facts:[{at:(purchaseAt-1)*1000,phone:"79100000032",contacts:[132]}]},
  testKassaNumbers: new Set(), testLeadIds: new Set(),
  readCash: async () => touchDeals.filter(({id}) => id !== 37).map(({id}) => ({
    number: id, amo_lead_id: id, created_lead: id, movement: id === 34,
    data: { id: String(id), total: 100, funnel: id === 38 ? "online" : "offline", kind: "sale",
      clientPhone: id === 36 ? "" : `+791000000${id}` },
  })),
  amo: async (route) => route === "/leads/91" ? { id: 91, created_at: 1, status_id: 143 } : {
    id: Number(route.split("/").at(-1)), status_id: 142, pipeline_id: SALES, created_at: purchaseAt, closed_at: purchaseAt,
    _embedded: { contacts: [{ id: Number(route.split("/").at(-1)) + 100 }] },
  },
  pages: async (route, key, query) => {
    const id = query["filter[entity_id]"];
    let rows = [];
    if (key === "events" && query["filter[entity]"] === "lead" && id !== 91) {
      rows = [{ entity_id: id, entity_type: "lead", type: "lead_added", created_at: purchaseAt }];
      if (id === 35) rows.push({ entity_id: id, entity_type: "lead", type: "outgoing_chat_message", created_at: purchaseAt + 5 });
    }
    if (route === "/contacts") rows = [{ id: Number(query.query.slice(-2)) + 100, created_at:purchaseAt-60,
      custom_fields_values: [{ field_code: "PHONE", values: [{ value: query.query }] }] }];
    if (route === "/contacts/132/links") rows = [{ to_entity_type: "leads", to_entity_id: 91 }];
    if (route === "/leads/91/notes") rows = [{ entity_id: 91, note_type: "call_in", created_at: purchaseAt - 3 * 365 * 86400 }];
    if (key === "events" && query["filter[entity]"] === "contact" && id === 133) {
      rows = [{ entity_type: "lead", entity_id: 91, type: "incoming_chat_message", created_at: purchaseAt - 60 }];
    }
    if (key === "talks" && query["filter[contact_id]"] === 133) rows = [{ contact_id: 133, created_at: purchaseAt - 2 * 365 * 86400 }];
    return { complete: true, rows };
  },
};
const touchResult = await collectTouch(touchDeals, touchOptions);
assert.deepEqual(touchDeals.map(row => row.touch), ["no","yes","yes","yes","no","unknown","yes","yes"]);
assert.equal(touchResult.direct, 2);
assert.equal(touchResult.prior, 2);
assert.equal(touchResult.workflow, 1);
assert.equal(dealOutcome(touchDeals[0], "sources", { cut: purchaseAt * 1000 + 1 }), "success");

const outsideCoverage = structuredClone(touchDeals);
await collectTouch(outsideCoverage,{...touchOptions,callFacts:{from:(purchaseAt+1)*1000,through:(purchaseAt+2)*1000,facts:[]}});
assert.equal(outsideCoverage[0].touch,"unknown");
assert.equal(outsideCoverage[1].touch,"unknown"); // Old CRM note alone cannot prove a phone interaction.
const afterSale = structuredClone(touchDeals);
await collectTouch(afterSale,{...touchOptions,callFacts:{from:0,through:(purchaseAt+10)*1000,
  facts:[{at:(purchaseAt+1)*1000,phone:"79100000031",contacts:[131]}]}});
assert.equal(afterSale[0].touch,"no");

const tagged = deal({ id: 11, tags: [{ name: TEST_TAG }] });
const named = deal({ id: 12, name: "тест клиента" });
assert.equal(tagged.test, true);
assert.equal(named.test, false);
assert.equal(cohort([tagged, named], "sources", bounds, {}).length, 1);

const conflict = deal({ id: 13, pipeline: OFFLINE, fields: [field(3134039, "Онлайн")] });
assert.equal(conflict.lane, "unknown");
assert.equal(conflict.laneConflict, true);
const offlineOnly = cohort([conflict], "sources", bounds, { lane: "off" });
assert.equal(offlineOnly.length, 0);

assert.equal(QUALITY_SOURCES.response.available, false);
assert.equal(QUALITY_SOURCES.calls, undefined);
assert.equal(DICTIONARY.some((row) => row.id === "calls"), false);
assert.equal(DICTIONARY.some((row) => row.id === "response" && row.empty.includes("не ноль")), true);

const now = zonedTimeToUtc(2026, 11, 20, 15, 0, 0, TZ);
const dueToday = zonedTimeToUtc(2026, 11, 20, 0, 0, 0, TZ);
const dueYesterday = zonedTimeToUtc(2026, 11, 19, 0, 0, 0, TZ);
const openStage = deal({
  id: 14, pipeline: SALES, status: 100, fields: [field(3382311, Math.floor(dueToday / 1000))],
}, { stage: "Встреча назначена", tasks: [{ id: 1, due: now - 1000, done: null, responsibleId: 1 }] });
const digest = digestOverdue([openStage], now);
assert.equal(digest.stages.length, 0);
const lateStage = deal({
  id: 15, pipeline: ONLINE, status: 100, fields: [field(3382311, Math.floor(dueYesterday / 1000))],
}, { stage: "Встреча назначена" });
assert.equal(digestOverdue([lateStage], now).stages.length, 1);

const closed = deal({ id: 16, status: 142, closed: monday + 3 * 86400_000 }, {
  historyComplete: true,
  tasks: [{ id: 9, due: monday, done: monday + 4 * 86400_000, responsibleId: 2, name: "Связаться" }],
});
assert.equal(overdueTasks(cohort([closed], "results", bounds, {})).length, 1);
const nightDone = zonedTimeToUtc(2026, 11, 16, 9, 30, 0, TZ);
const afterOpen = zonedTimeToUtc(2026, 11, 16, 10, 20, 0, TZ);
const nightDue = zonedTimeToUtc(2026, 11, 16, 4, 0, 0, TZ);
const closedNight = deal({ id: 160, status: 142, closed: monday + 86400_000 }, { historyComplete: true, tasks: [{ id: 90, due: nightDue, done: nightDone, name: "Ночная" }] });
const closedAfterOpen = deal({ id: 161, status: 142, closed: monday + 86400_000 }, { historyComplete: true, tasks: [{ id: 91, due: nightDue, done: afterOpen, name: "После открытия" }] });
const afterCloseDue = zonedTimeToUtc(2026, 11, 16, 23, 30, 0, TZ);
const beforeNextOpen = deal({ id: 162, status: 142, closed: monday + 2 * 86400_000 }, { historyComplete: true, tasks: [{ id: 92, due: afterCloseDue, done: zonedTimeToUtc(2026, 11, 17, 9, 0, 0, TZ), name: "До открытия" }] });
const afterNextOpen = deal({ id: 163, status: 142, closed: monday + 2 * 86400_000 }, { historyComplete: true, tasks: [{ id: 93, due: afterCloseDue, done: zonedTimeToUtc(2026, 11, 17, 10, 15, 0, TZ), name: "После следующего открытия" }] });
assert.equal(overdueTasks([closedNight]).length, 0);
assert.equal(overdueTasks([closedAfterOpen]).length, 1);
assert.equal(overdueTasks([beforeNextOpen]).length, 0);
assert.equal(overdueTasks([afterNextOpen]).length, 1);

const visited = deal({ id: 17, status: 142, closed: monday + 86400_000 }, {
  historyComplete: true, touch: "yes", lane: "off",
  history: [{ stage: "Успех", at: monday + 86400_000 }],
});
const report = funnel(cohort([visited], "results", bounds, {}), chain("effect", "off", names));
assert.equal(report.remainder.length, 1);
assert.equal(report.analysis.every((row) => row.visited.length === 0), true);

// A legacy sale can remain shipped across the interval without closing.
const logisticsSteps = ["Дано обещание", "Отправлен", "Доставлен"];
const logisticsPeriod = { from: monday, cut: monday + 10_000 };
const carried = { id: 501, pipelineId: SALES, lane: "unknown", created: monday - 20_000, closed: null, historyComplete: true,
  history: [{ stage: "Отправлен", at: monday - 1000 }, { stage: "Доставлен", at: logisticsPeriod.cut }] };
const repeatedShipment = { ...carried, id: 502, lane: "on", history: [
  { stage: "Дано обещание", at: monday - 3600_000 }, { stage: "Отправлен", at: monday + 1000 },
  { stage: "Отправлен", at: monday + 2000 }, { stage: "Доставлен", at: monday + 3000 },
] };
const leftAtStart = { ...carried, id: 503, history: [carried.history[0], { stage: "Успех", at: monday }] };
const shared = { ...carried, id: 504, history: [{ stage: "Дано обещание", at: monday - 1000 }] };
const incomplete = { ...carried, id: 505, historyComplete: false };
const shipments = logisticsFunnel([carried, repeatedShipment, leftAtStart, shared, incomplete, { ...carried, test: true }], "on", logisticsSteps, logisticsPeriod);
assert.deepEqual(shipments.analysis[1].visited.map(d => d.id), [501, 502]);
assert.deepEqual(shipments.analysis[1].hit.map(d => d.id), [502]);
assert.deepEqual(shipments.speed.ids, [502]);
assert.deepEqual(shipments.unassigned.map(d => d.id), [504]);

const pipelines = [{ id: SALES, _embedded: { statuses: [{ name: "Ждет товар" }, { name: "Счёт выставлен" }] } }, { id: 1, _embedded: { statuses: [{ name: "Товар в пути" }] } }];
assert.deepEqual([...liveStageNames(pipelines)], ["Ждет товар", "Счет выставлен"]);
const problems = catalogProblems([{ id: 3434463, name: "Другое" }]);
assert.equal(problems.includes("3434463: в каталоге «Другое», ожидалось «Дата Взято в работу»"), true);

const duplicate = deal({ id: 18, status: 143, closed: monday + 1000, fields: [field(3134051, "Сдвоенная заявка")] }, { historyComplete: true, touch: "yes" });
const duplicateGroups = general([duplicate, won], "results", bounds, {});
assert.equal(duplicateGroups.fail.length + duplicateGroups.success.length, duplicateGroups.all.length);
assert.equal(duplicate.duplicate, true);

const queue = queueAt([
  deal({ id: 19, created: monday }, { historyComplete: false }),
  deal({ id: 20, status: 142, created: monday - 86400_000, closed: monday + 100 }, { historyComplete: true }),
], monday + 500);
assert.deepEqual(queue.map((row) => row.id), [19]);

const outside = deal({ id: 21, status: 142, closed: bounds.to + 1000 }, { historyComplete: true });
assert.equal(general([outside], "results", bounds, {}).all.length, 0);

const flagged = deal({ id: 22, fields: [field(3796755, true)] });
const dated = deal({ id: 23, fields: [field(3796755, false), field(3434463, Math.floor(monday / 1000))] });
assert.equal(checkboxDisagreements([flagged, dated]).map((row) => row.id).join(","), "22,23");

const stageRows = overdueStages([deal({ id: 24, status: 142, closed: monday + 2 * 86400_000, fields: [field(3382311, Math.floor(monday / 1000))] }, {
  historyComplete: true,
  history: [{ stage: "Встреча назначена", at: monday }, { stage: "Успех", at: monday + 2 * 86400_000 }],
})], now);
assert.equal(stageRows.overdue.length, 1);
assert.equal(medianHours([], ["Дано обещание", "Доставлен"]).hours, null);
const noonReply = zonedTimeToUtc(2026, 11, 16, 12, 0, 0, TZ);
const replies = wazzupReplies([{ at: noonReply, dir: "in" }, { at: noonReply + 60_000, dir: "in" }, { at: noonReply + 5 * 60_000, dir: "out" }, { at: noonReply + 10 * 60_000, dir: "out" }, { at: noonReply + 11 * 60_000, dir: "in" }]);
assert.deepEqual(replies.minutes, [5]);
assert.equal(replies.series[0].from, noonReply);
assert.equal(replies.series[0].to, noonReply + 5 * 60_000);
assert.equal(replies.pending, 1);
assert.equal(replies.pendingFrom, noonReply + 11 * 60_000);
assert.equal(wazzupReplies([{ at: zonedTimeToUtc(2026, 11, 16, 22, 50, 0, TZ), dir: "in" }, { at: zonedTimeToUtc(2026, 11, 17, 10, 20, 0, TZ), dir: "out" }]).minutes[0], 30);
assert.equal(wazzupReplies([{ at: zonedTimeToUtc(2026, 11, 16, 23, 30, 0, TZ), dir: "in" }, { at: zonedTimeToUtc(2026, 11, 17, 10, 5, 0, TZ), dir: "out" }]).minutes[0], 5);
assert.equal(wazzupReplies([{ at: zonedTimeToUtc(2026, 11, 16, 9, 0, 0, TZ), dir: "in" }, { at: zonedTimeToUtc(2026, 11, 16, 10, 5, 0, TZ), dir: "out" }]).minutes[0], 5);
assert.equal(wazzupReplies([{ at: zonedTimeToUtc(2026, 11, 20, 22, 50, 0, TZ), dir: "in" }, { at: zonedTimeToUtc(2026, 11, 21, 10, 10, 0, TZ), dir: "out" }]).minutes[0], 20);
const marked = wazzupReplies([
  { at: noonReply, dir: "in", talk: 7 },
  { at: noonReply + 3 * 60_000, dir: "dismiss", talk: 7, reason: "no_reply" },
  { at: noonReply + 50 * 60_000, dir: "out", talk: 7 },
]);
assert.deepEqual(marked.minutes, [3]);
assert.equal(marked.pending, 0);
assert.equal(marked.series[0].close, "no_reply");
const closedTalk = wazzupReplies([
  { at: noonReply, dir: "in", talk: 8 },
  { at: noonReply + 4 * 60_000, dir: "dismiss", talk: 8, reason: "closed" },
]);
assert.deepEqual(closedTalk.minutes, [4]);
assert.equal(closedTalk.series[0].close, "closed");
assert.equal(closedTalk.pending, 0);
const otherTalk = wazzupReplies([
  { at: noonReply, dir: "in", talk: 1 },
  { at: noonReply + 2 * 60_000, dir: "dismiss", talk: 2, reason: "closed" },
  { at: noonReply + 9 * 60_000, dir: "out", talk: 1 },
]);
assert.deepEqual(otherTalk.minutes, [9]);
assert.equal(otherTalk.pending, 0);
const sameSecond = wazzupReplies([
  { at: noonReply, dir: "in", talk: 3 },
  { at: noonReply + 6 * 60_000, dir: "dismiss", talk: 3, reason: "no_reply" },
  { at: noonReply + 6 * 60_000, dir: "out", talk: 3 },
]);
assert.equal(sameSecond.series[0].close, "reply");
assert.equal(sameSecond.minutes[0], 6);
const stored = deal({}, {
  messages: [
    { at: noonReply, dir: "in", talk: 7 },
    { at: noonReply + 3 * 60_000, dir: "dismiss", talk: 7, reason: "closed" },
    { at: noonReply, dir: "note" },
  ],
});
assert.equal(stored.messages.length, 2);
assert.equal(stored.messages[1].dir, "dismiss");
assert.equal(stored.messages[1].reason, "closed");
assert.equal(stored.messages[1].talk, 7);
assert.deepEqual(wazzupReplies(stored.messages).minutes, [3]);
assert.equal(responseSummary([{ messages: [{ at: noonReply, dir: "in" }, { at: noonReply + 2 * 60_000, dir: "out" }] }, { messages: null }, { messages: [] }]).mean, 2);
assert.equal(responseSummary([{ messages: [{ at: noonReply, dir: "out" }] }]).mean, null);
assert.equal(slowReplyCutoff([5, 8, 12, 200]), 84.375);
assert.equal(slowReplyCutoff([90, 100, 110]), 150);
const audit = replyAudit([
  { id: 1, messages: [{ at: noonReply, dir: "in" }, { at: noonReply + 2 * 60_000, dir: "out" }] },
  { id: 2, messages: [{ at: noonReply, dir: "in" }, { at: noonReply + 90 * 60_000, dir: "out" }] },
  { id: 3, messages: [{ at: noonReply, dir: "in" }] },
], TZ);
assert.equal(audit.cutoff, 69);
assert.equal(audit.rows[0].mean, 90);
assert.deepEqual(audit.slow.map((deal) => deal.id), [2, 3]);
assert.deepEqual(audit.all.map((deal) => deal.id), [2, 1, 3]);
const mixed = replyAudit([
  { id: 11, messages: [{ at: noonReply, dir: "in" }, { at: noonReply + 2 * 60_000, dir: "out" }, { at: noonReply + 3 * 60_000, dir: "in" }] },
  { id: 12, messages: [{ at: noonReply, dir: "in" }, { at: noonReply + 90 * 60_000, dir: "out" }] },
], TZ);
assert.deepEqual(mixed.all.map((deal) => deal.id), [12, 11]);
const byMean = replyAudit([
  { id: 21, messages: [{ at: noonReply, dir: "in" }, { at: noonReply + 10 * 60_000, dir: "out" }, { at: noonReply + 11 * 60_000, dir: "in" }, { at: noonReply + 211 * 60_000, dir: "out" }] },
  { id: 22, messages: [{ at: noonReply, dir: "in" }, { at: noonReply + 180 * 60_000, dir: "out" }] },
], TZ);
assert.equal(byMean.rows[0].mean, 180);
assert.equal(byMean.rows[1].mean, 105);
assert.deepEqual(byMean.all.map((deal) => deal.id), [22, 21]);
assert.equal(mixed.rows[1].max < mixed.cutoff, true);
assert.equal(mixed.rows[1].pending, true);
const stillOpen = deal({ id: 31, status: 100, created: monday - 86400_000 }, { history: [{ stage: "Новая заявка", at: monday - 86400_000 }], historyComplete: true });
const closedLater = deal({ id: 32, status: 142, created: monday, closed: bounds.cut + 86400_000 }, { history: [{ stage: "Новая заявка", at: monday }, { stage: "Успех", at: bounds.cut + 86400_000 }], historyComplete: true });
assert.equal(dealOutcome(won, "results", bounds), "success");
assert.equal(dealOutcome(lost, "results", bounds), "fail");
assert.equal(dealOutcome(stillOpen, "results", bounds), "open");
assert.equal(dealOutcome(closedLater, "results", bounds), "open");
const closedRows = [won, lost, spam];
assert.deepEqual(restrictDeals(closedRows, [stillOpen, closedLater], "results", bounds, {}).map((deal) => deal.id), [1, 2, 4, 31, 32]);
assert.deepEqual(restrictDeals(closedRows, [stillOpen, closedLater], "results", bounds, { outcomes: ["success", "fail"] }).map((deal) => deal.id), [1, 2, 4]);
assert.deepEqual(restrictDeals(closedRows, [stillOpen, closedLater], "results", bounds, { outcomes: ["fail", "open"] }).map((deal) => deal.id), [2, 4, 31, 32]);
assert.deepEqual(restrictDeals(closedRows, [stillOpen], "results", bounds, { outcomes: ["success", "fail", "open"], reasons: ["Спам"] }).map((deal) => deal.id), [4]);
assert.deepEqual(restrictDeals(closedRows, [stillOpen, closedLater], "results", bounds, { outcomes: ["success", "fail", "open"], reasons: ["Спам", "Дорого"] }).map((deal) => deal.id), [4]);
assert.deepEqual(restrictDeals(closedRows, [stillOpen], "results", bounds, { outcomes: [] }).map((deal) => deal.id), []);
assert.equal(general(restrictDeals(closedRows, [], "results", bounds, { reasons: ["Спам"] }), "results", bounds, { ready: true }).fail.length, 1);
const sourceFail = deal({ id: 41, status: 143, created: monday, closed: monday + 86400_000, fields: [field(3134051, "Спам")] }, { history: [{ stage: "Провал", at: monday + 86400_000 }], historyComplete: true });
const sourceOpen = deal({ id: 42, status: 100, created: monday }, { history: [{ stage: "Новая заявка", at: monday }], historyComplete: true });
const sourceWon = deal({ id: 43, status: 142, created: monday, closed: monday + 86400_000 }, { history: [{ stage: "Успех", at: monday + 86400_000 }], historyComplete: true });
const sourceRows = cohort([sourceFail, sourceOpen, sourceWon], "sources", bounds, {});
assert.deepEqual(restrictDeals(sourceRows, [], "sources", bounds, { outcomes: ["fail"], reasons: ["Спам"] }).map((item) => item.id), [41]);
assert.deepEqual(restrictDeals(sourceRows, [], "sources", bounds, { outcomes: ["open"] }).map((item) => item.id), [42]);
assert.equal(general(restrictDeals(sourceRows, [], "sources", bounds, { outcomes: ["success", "open"] }), "sources", bounds, { ready: true }).success.length, 1);
const blankLoss = { ...lost, id: 44, reason: null };
const unknown = { ...sourceOpen, id: 45, historyComplete: false };
const selectedReasons = [spam, lost, blankLoss, won];
const applyReasons = (reasons, reasonMode) => restrictDeals(selectedReasons, [stillOpen, closedLater], "results", bounds, { reasons, reasonMode }).map(row => row.id);
assert.deepEqual(applyReasons(["Спам"], "exclude"), [2, 44, 1, 31, 32]);
assert.deepEqual(applyReasons(["Спам", "Не подошла цена"], "include"), [4, 2]);
assert.deepEqual(applyReasons(["Спам", "Не подошла цена"], "exclude"), [44, 1, 31, 32]);
assert.deepEqual(applyReasons([], "exclude"), applyReasons([], "include"));
assert.deepEqual(restrictDeals([unknown], [], "sources", bounds, { reasons: ["Спам"], reasonMode: "exclude" }), [unknown]);
assert.deepEqual(restrictDeals([unknown], [], "sources", bounds, { reasons: ["Спам"] }), []);
assert.deepEqual(general([closedLater], "results", bounds, { ready: true }).success, []);
const staleReason = { ...won, reason: "Спам" };
assert.deepEqual(restrictDeals([staleReason], [], "results", bounds, { reasons: ["Спам"] }), []);
assert.deepEqual(restrictDeals([staleReason], [], "results", bounds, { reasons: ["Спам"], reasonMode: "exclude" }), [staleReason]);
assert.deepEqual(applyReasons(["Причина не указана"], "include"), [44, 1, 31, 32]);
assert.deepEqual(applyReasons(["Причина не указана"], "exclude"), [4, 2]);
assert.deepEqual(restrictDeals([unknown], [], "sources", bounds, { reasons: ["Причина не указана"] }), [unknown]);
const paced = deal({ id: 25, status: 142, closed: monday + 5 * 3600000 }, {
  historyComplete: true,
  history: [{ stage: "Дано обещание", at: monday }, { stage: "Доставлен", at: monday + 5 * 3600000 }],
});
assert.equal(medianHours([paced], ["Дано обещание", "Доставлен"]).hours, 5);
assert.equal(stageAt(paced, monday + 1000), "Дано обещание");
assert.equal(stageAt(paced, monday + 5 * 3600000), "Доставлен");
assert.equal(stageAt(deal({ id: 26 }, { historyComplete: false, history: [{ stage: "Ждет товар", at: monday }] }), monday + 1000), "");
const noon = zonedTimeToUtc(2026, 11, 20, 12, 0, 0, TZ);
const archive = queueArchiveStart(noon, TZ, 14);
const points = queueHistory([
  deal({ id: 40, created: archive - 86400_000 }, { historyComplete: true }),
  deal({ id: 41, status: 142, created: archive - 86400_000, closed: archive + 3 * 86400_000 }, { historyComplete: true }),
], noon, TZ, 14);
assert.equal(points.length, 14);
assert.equal(points[0].at >= archive, true);
assert.equal(points[0].ids.includes(40) && points[0].ids.includes(41), true);
assert.equal(points.filter((point) => point.at > archive + 3 * 86400_000).every((point) => point.ids.includes(40) && !point.ids.includes(41)), true);
const asOf = monday + 86400_000 + 7 * 3600_000;
const openedDuringDay = deal({ id: 401, created: asOf - 1000 }, { historyComplete: false });
const stagesAtCut = [deal({ id: 400, created: monday - 1000 }, {
  historyComplete: true, stage: "Новая заявка", history: [{ stage: "Новая заявка", at: monday - 1000, pipelineId: SALES }],
}), openedDuringDay];
assert.deepEqual(dailyQueueHistory(stagesAtCut, { from: monday, cut: asOf }, TZ, asOf), [
  { at: monday + 86400_000 - 1, ids: [400], uncertain: 0 },
  { at: asOf, ids: [400, 401], partial: true },
]);
assert.equal(dailyQueueHistory([], { from: monday, cut: monday + 32 * 86400_000 }, TZ).length, 32);
assert.deepEqual(dailyQueueHistory([], { from: monday, cut: monday + 86400_000 }, TZ, monday + 86400_000), [
  { at: monday + 86400_000 - 1, ids: [], uncertain: 0 },
]);
const gate = acceptance({ fieldProblems: [], eventsAvailable: true, tasksAvailable: true, timezoneConfirmed: true, weekStartConfirmed: false, reopenVerified: true, partial: false, discrepancies: 0, checkboxCount: 0, kassa: "checked" });
assert.equal(gate.accepted, false);
const clearWeek = { fieldProblems: [], eventsAvailable: true, tasksAvailable: true, timezoneConfirmed: true, weekStartConfirmed: true, reopenVerified: true, partial: false, discrepancies: 0, checkboxCount: 0, kassa: "checked" };
assert.equal(acceptance(clearWeek).accepted, true);
assert.equal(reopenGate({ scanComplete: true, found: false, closedAtCleared: false }).verified, true);
assert.equal(acceptance({ ...clearWeek, reopenVerified: reopenGate({ scanComplete: true, found: false, closedAtCleared: false }).verified }).accepted, true);
assert.equal(reopenGate({ scanComplete: false, found: false, closedAtCleared: false }).verified, false);
assert.equal(reopenGate({ scanComplete: true, found: true, closedAtCleared: false }).verified, false);
const mismatch = kassaStatus(true, { onlyKassa: [1], closedOpen: [], amoMissing: [] });
assert.equal(mismatch, "mismatch");
assert.equal(acceptance({ ...clearWeek, kassa: mismatch }).accepted, false);
assert.equal(acceptance({ ...clearWeek, kassa: mismatch }).blockers.includes("Касса за эту неделю расходится с amo"), true);
assert.equal(kassaStatus(true, { onlyKassa: [], closedOpen: [], amoMissing: [] }), "checked");
assert.equal(kassaStatus(false, { onlyKassa: [], closedOpen: [], amoMissing: [] }), "unavailable");
assert.equal(isKassaWeekSuccess({ stage: "Успех", completedAt: monday + 1000 }, bounds.from, bounds.to), true);
assert.equal(isKassaWeekSuccess({ stage: "Ждет товар", completedAt: monday + 1000 }, bounds.from, bounds.to), false);
assert.equal(isKassaWeekSuccess({ stage: "Успех", isTest: true, completedAt: monday + 1000 }, bounds.from, bounds.to), false);
assert.equal(isKassaWeekSuccess({ id: "amo-1", stage: "Успех", paid: 0, payments: [], completedAt: monday + 1000 }, bounds.from, bounds.to), false);
assert.equal(isKassaWeekSuccess({ id: "amo-2", stage: "Успех", paid: 100, completedAt: monday + 1000 }, bounds.from, bounds.to), true);
assert.equal(isKassaWeekSuccess({ kind: "company", stage: "Товар выдан", issued: true, history: [{ action: "Этап изменён: Оплачено → Товар выдан", at: monday + 2000 }] }, bounds.from, bounds.to), true);
assert.equal(isKassaWeekSuccess({ kind: "company", stage: "Товар выдан", issued: false, completedAt: monday + 1000 }, bounds.from, bounds.to), false);
assert.equal(isKassaWeekSuccess({ stage: "Успех", completedAt: bounds.to + 1000 }, bounds.from, bounds.to), false);
assert.equal(kassaNumberFromLink("https://kassa/#board/all/all/57642834", 61703360), 57642834);
assert.equal(kassaNumberFromLink("https://kassa/#board/all/all/61703360", 61703360), null);
const sales = [
  { number: 1, amoLeadId: null, isTest: false, completedAt: monday + 1000 },
  { number: 2, amoLeadId: 1, isTest: false, completedAt: monday + 1000 },
  { number: 3, amoLeadId: 99, isTest: false, completedAt: monday + 1000 },
  { number: 4, amoLeadId: null, isTest: true, completedAt: monday + 1000 },
];
const cases = kassaCases([won], sales, bounds.from, bounds.to);
assert.deepEqual(cases.onlyKassa, [1]);
const lostSale = kassaCases([{ id: 1, result: "Провал" }], [sales[1]], bounds.from, bounds.to);
assert.equal(kassaStatus(true, lostSale), "mismatch");
assert.deepEqual(lostSale.closedLost, [{ number: 2, leadId: 1 }]);
assert.deepEqual(cases.amoMissing, [{ number: 3, leadId: 99 }]);
assert.equal(cases.closedOpen.length, 0);
assert.equal(periodCovered("results", bounds, { complete: true, closedFrom: bounds.from, closedTo: bounds.to }), true);
assert.equal(periodCovered("sources", bounds, { complete: true, closedFrom: bounds.from, closedTo: bounds.to, createdFrom: bounds.to, createdTo: bounds.to }), false);

// A colleague, an unattributed outgoing, and a dismissal each close a series
// without crediting its next outgoing message to the selected manager.
{
  const tz = "Europe/Moscow";
  const start = Date.parse("2026-11-16T08:00:00Z");
  const event = (minute, dir, authorId) => ({ at: start + minute * 60000, talk: 7, dir, authorId });
  const messages = [event(-5, "in"), event(-4, "out", 1), event(-1, "in"), event(1, "out", 2),
    event(2, "out", 1), event(3, "in"), event(4, "in"), event(6, "out", 1),
    event(7, "in"), event(8, "out", 0), event(9, "in"), event(10, "dismiss"), event(11, "in"),
    event(12, "out", 1), event(12, "out", 2), event(13, "in")];
  const sample = [{ id: 8, ownerId: 2, messages }];
  for (const [id, mean, pending] of [[1, 3, 0], [2, 2, 1]]) {
    const manager = { id, from: start };
    const summary = responseSummary(sample, tz, manager);
    assert.deepEqual([summary.count, summary.mean, summary.pending], [1, mean, pending]);
    assert.deepEqual(replyAudit(sample, tz, manager).rows[0].stat.minutes, [mean]);
  }
}



const atMsk = (day,time) => Date.parse(`2026-12-${day}T${time}+03:00`);
const entered = atMsk("01","12:00:00");
const leadAt = (stage, at, dateId, value) => stageSla({pipeline_id:SALES,
  custom_fields_values:dateId ? [{field_id:dateId,values:[{value:value/1000}]}] : []},stage,at);
assert.equal(leadAt("Новая заявка",atMsk("01","22:59:00")).due,atMsk("01","23:14:00"));
assert.equal(leadAt("Новая заявка",atMsk("01","23:00:00")).due,atMsk("02","10:15:00"));
const meet = leadAt("Встреча назначена",entered,3382311,atMsk("08","17:00:00"));
assert.equal(meet.tasks.find(t=>t.kind==="visit_followup").start,atMsk("10","10:00:00"));
assert.equal(meet.tasks.find(t=>t.kind==="visit_followup").due,atMsk("10","23:59:59"));
const decemberFifth = leadAt("Встреча назначена",entered,3382311,atMsk("05","19:30:00"));
assert.deepEqual(decemberFifth.tasks.find(t=>t.kind==="visit_followup"), {
  kind:"visit_followup", start:atMsk("07","10:00:00"), due:atMsk("07","23:59:59")});
assert.equal(meet.due,atMsk("11","23:59:59"));
assert.equal(leadAt("Сертификат оплачен",entered).due,null);
assert.equal(leadAt("Сертификат оплачен",entered,3169911,atMsk("08","00:00:00")).tasks[0].start,atMsk("08","10:00:00"));
const openTask = {tasks:[{id:1,createdAt:entered,done:null,due:atMsk("01","23:59:59")}]};
assert.equal(overdueTasks([openTask],TZ,atMsk("01","23:59:59")).length,0);
assert.equal(overdueTasks([openTask],TZ,atMsk("02","00:00:00")).length,1);

assert.equal(overdueTasks([openTask],TZ,atMsk("01","23:59:59")+999).length,0);

const callDay = Date.parse("2026-12-02T00:00:00+03:00");
const callHour = 3600000;
const genericNote={id:1,entity_id:3,note_type:"call_in",created_at:1,responsible_user_id:9,
  params:{source:"Телфин",uniq:"sample"}};
assert.equal(crmNote("contacts",genericNote).owner,null);
assert.equal(crmNote("contacts",{...genericNote,params:{...genericNote.params,call_responsible:11}}).owner,11);
const phone = "+79990000001";
const ev = (id,h,inbound,result) => ({id,at:callDay+h*callHour,end:callDay+h*callHour+5000,
  inbound,result,phone,external:true});
const events = [ev("a",22,true,"answered"),ev("b",23,true,"failed"),ev("first",23.5,false,"busy"),
  ev("second",32,false,"bridged"),ev("retry",33,false,"bridged"),ev("self",36,true,"bridged"),ev("test",38,true,"answered")];
const notes=events.map((c,i)=>({uniq:c.id,at:c.at,inbound:c.inbound,kind:"leads",entity:c.id==="test"?9:4,owner:1,phone,noteId:i+1}));
const matches=relateCalls(events,notes,new Set([9]));
const {snapshot:calls,audit:callAudit}=makeProviderSnapshot(events,matches,callDay,callDay+50*callHour);
assert.equal(callAudit.filter(r=>r.decision==="test").length,1);
assert.equal(calls.inbound,3);
assert.equal(calls.outgoing,3);
assert.throws(()=>providerCall({flow:"in"}));
const callPeriod = {from:callDay,cut:callDay + 24*callHour};
const sameDay = callbackMetrics(calls,callPeriod,"all");
assert.deepEqual(sameDay.missed.map(row => row.id),["a","b"]);
assert.equal(sameDay.attempted.length,1);
assert.equal(sameDay.reached.length,0);
assert.equal(sameDay.pending.length,1);
assert.equal(sameDay.cutoff, callPeriod.cut - 1);
assert.equal(sameDay.missed[0].due, callDay + 47 * callHour);
assert.equal(new Set(sameDay.missed.flatMap(row => row.history.map(event => event.id))).size, 4);
const extendedPeriodCalls = callbackMetrics(calls, { ...callPeriod, cut: callDay + 48 * callHour }, 1);
assert.equal(extendedPeriodCalls.attempted.length, 2);
assert.equal(extendedPeriodCalls.reached.length, 2);

const snapshotAt = (events,links=new Map()) => makeProviderSnapshot(events,links,callDay,callDay+100*callHour).snapshot;
const opening=ev("open",12,true,"answered");
const nextDue=callDay+47*callHour;
const exactDeadline={...ev("deadline",47,false,"bridged"),at:nextDue,connectedAt:nextDue};
const onTime=snapshotAt([opening,exactDeadline]);
assert.equal(onTime.rows[0].reached.id,"deadline");
const late=snapshotAt([opening,{...exactDeadline,at:nextDue+1}]);
assert.equal(late.rows[0].attempt,undefined);
assert.equal(late.rows[0].history[0].kind,"late");
const unknownPhone=snapshotAt([{...opening,phone:""},exactDeadline]);
assert.equal(unknownPhone.rows[0].history.length,0);
const ambiguousLinks=new Map([["open",{owner:1,contacts:[11]}],["other",{contacts:[12]}]]);
const disputed=snapshotAt([opening,ev("other",35,false,"bridged")],ambiguousLinks);
assert.equal(callbackMetrics(disputed,callPeriod,"all").unassigned.length,0);
assert.equal(callbackMetrics(disputed,{...callPeriod,cut:nextDue},"all").unassigned.length,1);
assert.equal(disputed.rows[0].attempt,undefined);

const acrossDeadline = snapshotAt([opening,{...exactDeadline,at:nextDue-1000,connectedAt:nextDue+1000,end:nextDue+5000}]);
assert.equal(acrossDeadline.rows[0].attempt.id,"deadline");
assert.equal(acrossDeadline.rows[0].reached,undefined);
const unfinished = snapshotAt([{...opening,at:callPeriod.cut-1000,end:callPeriod.cut+30000}]);
assert.equal(callbackMetrics(unfinished,callPeriod,"all").missed.length,0);

const sameRing=snapshotAt([{...opening,end:opening.at+17000},{...exactDeadline,at:opening.at+1000,
  connectedAt:opening.at+3000,end:opening.at+20000}],new Map([["open",{owner:1,contacts:[]}]]));
assert.equal(sameRing.rows[0].attempt,undefined);
assert.equal(sameRing.rows[0].reviewAt,opening.at+17000);
console.log("check-crm-analytics: ok");
