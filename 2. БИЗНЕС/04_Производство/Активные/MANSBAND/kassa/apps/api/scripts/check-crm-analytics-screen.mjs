import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadCrmSnapshot, readCrmAnalytics, renderCrmAnalytics, snapshotPath } from "../src/services/crmAnalyticsReport.ts";

import { overviewFigures } from "../reports/crm-analytics-calc.mjs";

const dir = new URL("../reports/", import.meta.url);
const files = {
  shell: readFileSync(new URL("crm-analytics.html", dir), "utf8"),
  calc: readFileSync(new URL("crm-analytics-calc.mjs", dir), "utf8"),
  view: readFileSync(new URL("crm-analytics-view.js", dir), "utf8"),
};
const scratch = mkdtempSync(path.join(tmpdir(), "crm-analytics-"));
writeFileSync(path.join(scratch, "broken.json"), "{");
assert.equal(loadCrmSnapshot(path.join(scratch, "missing.json")), null);
assert.equal(loadCrmSnapshot(path.join(scratch, "broken.json")), null);
const previous = process.env.CRM_ANALYTICS_DIR;
process.env.CRM_ANALYTICS_DIR = scratch;
assert.equal(snapshotPath(), path.join(scratch, "crm-analytics-snapshot.json"));
if (previous == null) delete process.env.CRM_ANALYTICS_DIR;
else process.env.CRM_ANALYTICS_DIR = previous;
rmSync(scratch, { recursive: true, force: true });
const demo = renderCrmAnalytics(null, files);
assert.equal(demo.mode, "demo");
assert.equal(demo.html.includes("function buildDeals"), true);
assert.equal(demo.html.includes("Демоданные"), true);

const snapshot = {
  meta: {
    accepted: false,
    builtAt: "2026-11-24T09:00:00.000Z",
    timeZone: "Europe/Moscow",
    weekStartsOn: 1,
    weekStartConfirmed: false,
    fieldProblems: [],
    week: { from: Date.parse("2026-11-15T21:00:00Z"), to: Date.parse("2026-11-22T21:00:00Z"), label: "16.11.2026 — 22.11.2026", closed: 1, created: 1, discrepancies: 0, checkbox: 1, duplicates: 0 },
    coverage: { complete: true, closedFrom: Date.parse("2026-11-15T21:00:00Z"), closedTo: Date.parse("2026-11-22T21:00:00Z"), createdFrom: Date.parse("2026-11-15T21:00:00Z"), createdTo: Date.parse("2026-11-22T21:00:00Z") },
    queueComplete: true,
    queueHistory: "not_archive",
    liveStages: ["Дано обещание", "Ждет товар", "Товар в пути", "Товар в магазине", "Встреча назначена", "Передан на сборку", "Доставлен"],
    reopen: { note: "не проверено" },
    blockers: ["Первый день недели в аккаунте amo не прочитан"],
    kassa: "unavailable",
    digest: null,
  },
  deals: [{
    id: 42, created: Date.parse("2026-11-16T10:00:00Z"), closed: Date.parse("2026-11-18T10:00:00Z"), result: "Успех",
    pipelineId: 9601214, stage: "Успех", lane: "off", source: "Сайт <script>", sourceConflict: false, touch: "yes",
    takenAt: null, qualAt: null, targetFlag: null, reason: null, history: [{ stage: "Успех", at: Date.parse("2026-11-18T10:00:00Z") }],
    historyComplete: true, tasks: [], stageDue: null, stageDues: {}, fallbackDue: null, test: false, kassaNumber: null,
    duplicate: false, owner: "Менеджер", unsorted: false, laneConflict: false,
  }],
};
const overviewDir = mkdtempSync(path.join(tmpdir(), "crm-overview-"));
try {
  const file = path.join(overviewDir, "snapshot.json");
  writeFileSync(file, JSON.stringify(snapshot));
  const compact = readCrmAnalytics(file, overviewFigures);
  const payload = JSON.parse(compact.html.match(/window\.SNAPSHOT=(.*?);\n/)[1]);
  assert.deepEqual(payload.deals, []);
  assert.deepEqual(payload.meta.overview, overviewFigures(snapshot));
  assert.equal(payload.meta.overview.closed, 1);
  assert.equal(compact.mode, "review");
} finally {
  rmSync(overviewDir, { recursive: true, force: true });
}
const review = renderCrmAnalytics(snapshot, files);
assert.equal(review.mode, "review");
assert.equal(review.html.includes("function buildDeals"), false);
assert.equal(review.html.includes("Нет данных об ответах."), true);
assert.equal(review.html.includes("Границы среза"), false);
assert.equal(review.html.includes("Статус сверки"), false);
assert.equal(review.html.includes("Как читать"), true);
assert.equal(review.html.includes("Демоданные"), false);
assert.equal(review.html.includes("<script>"), true);
assert.equal(review.html.includes("\\u003cscript"), true);
assert.equal(review.html.includes("Сайт <script>"), false);
assert.equal(review.html.includes("medianHours"), true);
assert.equal(review.html.includes("queueArchiveFrom"), true);
assert.equal(review.html.includes("stageAt"), true);
assert.equal(review.html.includes("Пояснения"), false);
assert.equal(review.html.includes("Пропущенные звонки и перезвоны"), true);
assert.equal(review.html.includes("Полнота по линиям АТС"), false);
assert.equal(review.html.includes("В журнале есть звонки с неполным статусом или ID"), false);
assert.equal(review.html.includes("Обработка по сроку"), false);
for (const hint of ["Статус на конец периода.", "Нажми на карточку", "Весь цикл считаем от заявки", "Учтены этапы с подтверждённым сроком.", "По сделкам, закрытым"]) {
  assert.equal(review.html.includes(hint), false, hint);
}
assert.ok(review.html.includes("Этапы с неполными данными"));
assert.equal(review.html.includes("Карточки на уточнение"), false);
assert.equal(review.html.includes("Сейчас просрочено"), true);
assert.equal(review.html.includes("Просроченные задачи"), true);
assert.equal(review.html.includes("Просроченные этапы"), true);
for (const label of ["overdue-tasks", "overdue-stages", '["Тип клиента",', '["Источник", deal.source]', "Ответы в мессенджерах"]) assert.ok(review.html.includes(label), label);
assert.ok(!review.html.includes("Ответы в Wazzup"));
assert.equal(review.html.includes("Открытые обязательства по последнему срезу дня"), false);
assert.equal(review.html.includes("Просрочки, возникшие за период"), false);
assert.equal(review.html.includes("responseSummary"), true);
assert.equal(review.html.includes("sourcename"), true);
assert.equal(review.html.includes("Время ответа"), true);
assert.equal(review.html.includes("replytime"), true);
assert.equal(review.html.includes("Долгие ответы"), true);
assert.equal(review.html.includes("Причина провала"), true);
assert.equal(review.html.includes("reason-trigger"), true);
assert.equal(review.html.includes("restrictDeals"), true);
assert.equal(review.html.includes("replyAudit"), true);
assert.equal(review.html.includes("К списку"), true);
assert.equal(review.html.includes("Назад"), true);
assert.equal(review.html.includes("dialogBack"), true);
assert.equal(review.html.includes("не требует ответа"), true);
assert.equal(review.html.includes("В выборке"), false);
assert.equal(review.html.includes("Снимите галочку"), false);
const live = renderCrmAnalytics({ ...snapshot, meta: { ...snapshot.meta, accepted: true } }, files);
assert.equal(live.mode, "live");
assert.equal(live.html.includes("Демоданные"), false);

// Exercise the rendered report's checkbox handler, including its pool of open deals.
const openDeal = { ...snapshot.deals[0], id: 43, closed: null, result: null, stage: "В работе",
  history: [{ stage: "В работе", at: snapshot.deals[0].created, pipelineId: 9601214 }] };
const checkboxReport = renderCrmAnalytics({ ...snapshot, deals: [...snapshot.deals, openDeal] }, files);
const app = { querySelectorAll: () => [], innerHTML: "" };
const controls = { "#app": app, "#drawer": { addEventListener() {} }, "#close": {} };
const listeners = new Map();
runInNewContext(checkboxReport.html.match(/<script>([\s\S]*?)<\/script>/)[1], {
  window: { addEventListener() {} }, location: { hash: "#general" }, addEventListener() {}, setInterval() {},
  document: {
    body: { classList: { toggle() {} } },
    querySelector: selector => controls[selector] ?? null,
    addEventListener: (name, handler) => listeners.set(name, handler),
  },
});
const total = () => Number(app.innerHTML.match(/<span>Все заявки<\/span><strong[^>]*>(\d+)<\/strong>/)[1]);
assert.equal(total(), 2);
for (const [checked, expected] of [[false, 1], [true, 2]]) {
  listeners.get("change")({ target: { matches: () => false, dataset: { outcome: "open" }, checked } });
  assert.equal(total(), expected);
}

console.log("check-crm-analytics-screen: ok");
