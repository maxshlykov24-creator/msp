"use strict";
const meta = window.SNAPSHOT.meta;
const tz = meta.timeZone;
const deals = window.SNAPSHOT.deals;
const byId = new Map(deals.map((deal) => [deal.id, deal]));
const builtAt = Date.parse(meta.builtAt);
document.querySelector(".demo")?.remove();
const fmt = (value) => new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(value);
const plural = (count, one, few, many) => { const n = Math.abs(count) % 100; const n1 = n % 10; if (n > 10 && n < 20) return many; if (n1 === 1) return one; if (n1 > 1 && n1 < 5) return few; return many; };
const percent = (part, whole) => whole ? fmt(100 * part / whole) + "%" : "—";
const pad = (value) => String(value).padStart(2, "0");
const dayKey = (ms) => { const zone = zonedParts(ms, tz); return `${zone.y}-${pad(zone.m)}-${pad(zone.d)}`; };
const dateFmt = (ms, month = "short") => new Intl.DateTimeFormat("ru-RU", { timeZone: tz, day: "numeric", month, year: "numeric" }).format(ms).replace(" г.", "");
const stamp = (ms) => `${dateFmt(ms)} · ${new Intl.DateTimeFormat("ru-RU", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(ms)}`;
const CHANNEL = { off: "Офлайн", on: "Онлайн", unknown: "Тип клиента не определён" };
const touchText = { yes: "С касанием", no: "Без касания", unknown: "Касание не определено" };
const titles = { home: "Статистика", quality: "Качество работы", general: "Общая статистика", effect: "Эффективность", log: "Логистика", queue: "Сейчас в работе" };
const icons = { crm: '<path d="M4 19V5m0 14h16M8 15v-4m5 4V7m5 8v-6"/>', log: '<path d="M3 6h11v10H3zM14 10h4l3 4v2h-7z"/><circle cx="7" cy="18" r="2"/><circle cx="18" cy="18" r="2"/>', queue: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 4v16m4-11h5m-5 4h3"/>', right: '<path d="m9 5 7 7-7 7"/>', left: '<path d="m15 5-7 7 7 7"/>', goods: '<path d="m3 8 9-5 9 5v9l-9 5-9-5zM3 8l9 5 9-5m-9 5v9"/>', users: '<circle cx="10" cy="8" r="3"/><path d="M3 20v-2a7 7 0 0 1 14 0v2m-1-15a3 3 0 0 1 0 6m3 3c1 .8 2 2.5 2 5"/>', quality: '<path d="m3 12 4 0 3-7 4 14 3-7h4"/>', general: '<path d="M3 5h18l-7 8v5l-4 2v-7z"/>', effect: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><path d="m12 12 8-8"/>' };
const ic = (name) => `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${icons[name] ?? ""}</svg>`;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const app = document.querySelector("#app");
const drawer = document.querySelector("#drawer");
const embedded = window.self !== window.top;
if (embedded) document.body.classList.add("embedded");
function standalonePage() {
  const target = location.hash.slice(1);
  if (target === "crm") return "general";
  return Object.hasOwn(titles, target) ? target : "home";
}
const initialPage = embedded && document.documentElement?.dataset?.kassaPage;
let page = embedded ? (Object.hasOwn(titles, initialPage) ? initialPage : "home") : standalonePage();
let actions = new Map();
let dialogActions = new Map();
let serial = 0;
const qualityManagers = [[14292162, "Нина"], [14077886, "Ангелина"]];
const qualityOptions = [...qualityManagers, ["all", "Общее"]];
function qualityScope(from) {
  const ids = new Set(state.manager === "all" ? qualityManagers.map(([id]) => id) : [state.manager]);
  return { ids, from, includeDismissals: state.manager === "all" };
}
const state = { manager: qualityManagers[0][0], kind: "week", date: meta.week.from + 3600000, range: null, mode: "results", source: "*", touch: "*", lane: "off", outcomes: new Set(["success", "fail", "open"]), reasons: new Set(), reasonMode: "include", filterMenu: null, reasonQuery: "", reasonFocus: false, reasonCaret: 0 };
function reg(fn, dialog = false) { const key = String(++serial); (dialog ? dialogActions : actions).set(key, fn); return `data-act="${key}"`; }
function nav(next, notifyParent = true) {
  if (!Object.hasOwn(titles, next) || next === page) return;
  if (meta.overview && embedded && next !== "home") {
    if (notifyParent) parent.postMessage({ type: "kassa-report-page", page: next }, "*");
    return;
  }
  if (!embedded && notifyParent) { location.hash = next; return; }
  if (drawer.open) closeDrawer();
  state.filterMenu = null;
  state.reasonQuery = "";
  page = next;
  render();
  window.scrollTo(0, 0);
  if (embedded && notifyParent) parent.postMessage({ type: "kassa-report-page", page }, "*");
}
addEventListener("hashchange", () => { if (!embedded) nav(standalonePage(), false); });
addEventListener("message", event => {
  if (!embedded || event.source !== parent || event.data?.type !== "kassa-report-set-page" ||
      typeof event.data.page !== "string") return;
  if (event.data.page === "review") {
    nav("home", false);
    parent.postMessage({ type: "kassa-report-page", page: "home" }, "*");
    return;
  }
  nav(event.data.page, false);
  if (event.data.page === "home" && event.data.mailingOverview === true) requestMailingOverview();
});
document.addEventListener("click", (event) => { const el = event.target.closest("[data-page],[data-act]"); if (!el) return; if (el.dataset.page) nav(el.dataset.page); else (dialogActions.get(el.dataset.act) ?? actions.get(el.dataset.act))?.(); });
document.addEventListener("click", (event) => {
  if (state.filterMenu && !event.target.closest(".reasonbox.is-open")) closeFilter();
}, true);
document.addEventListener("input", (event) => {
  const input = event.target;
  if (!input.classList?.contains("reason-search")) return;
  state.reasonQuery = input.value;
  state.reasonCaret = input.selectionStart ?? input.value.length;
  state.reasonFocus = true;
  render();
});
addEventListener("scroll", placeFilterMenu, true);
addEventListener("resize", placeFilterMenu);
let dialogBack = null;
function closeDrawer() { dialogBack = null; drawer.close(); }
drawer.addEventListener("click", (event) => { if (event.target === drawer) closeDrawer(); });
drawer.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  if (dialogBack) dialogBack();
  else closeDrawer();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (state.filterMenu && !drawer.open) { event.preventDefault(); closeFilter(true); return; }
  if (!drawer.open) return;
  event.preventDefault();
  if (dialogBack) dialogBack();
  else closeDrawer();
}, true);
document.querySelector("#close").onclick = () => closeDrawer();
drawer.addEventListener("close", () => { dialogActions.clear(); dialogBack = null; document.body.style.overflow = ""; });
function show(title, note, html, scroll = 0, back = null) {
  dialogBack = typeof back === "function" ? back : null;
  document.querySelector("#dlgtitle").textContent = title;
  document.querySelector("#dlgmeta").textContent = note;
  document.querySelector("#dlgbody").innerHTML = html;
  if (!drawer.open) { drawer.showModal(); document.body.style.overflow = "hidden"; }
  drawer.querySelector(".sheet").scrollTop = scroll;
}
function showReadingGuide() {
  document.getElementById("reading-guide")?.focus({ preventScroll: true });
  show("Как читать статистику", "", `<div class="stack">
    <p><strong>Результаты.</strong> Сделки, закрытые за период. «В работе» добавляет сделки, открытые на конец периода.</p>
    <p><strong>Тип клиента.</strong> Онлайн или офлайн по воронке и полю «Тип клиента» в amoCRM. <strong>Источник.</strong> Откуда пришёл клиент, по полю «Источник» в amoCRM.</p>
    <p><strong>Источники.</strong> Заявки, созданные за период. Исход смотрим на конец этого периода.</p>
    <p><strong>Целевые.</strong> Заявки с датой взятия в работу. Чтобы убрать из отчета «Ателье», «Спам», «Сара», «Сдвоенная заявка» и «Не целевой», отметь их в фильтре «Причина провала» и выбери «Исключить».</p>
    <p><strong>КВАЛы.</strong> Заявки с датой квалификации, кроме провалов со «Спамом». Дата ставится на этапах «Встреча назначена», «Передан на сборку» и «Сертификат оплачен». Успех входит и в целевые, и в КВАЛы. Процент КВАЛов считаем от целевых.</p>
    <p><strong>Конверсия от квалов.</strong> Нажми на «Успех» или «Провал». В окне видна доля квалов с этим исходом среди всех квалов с выбранными фильтрами. В строке источника учитываем только его заявки.</p>
    <p><strong>Скорость обработки.</strong> Берём закрытые за период заявки по ответственному в amoCRM. Считаем календарное время по датам создания, взятия в работу, квалификации и закрытия. Переходы считаем по минутам. Пропущенные даты не подставляем. Полный цикл считаем от создания до закрытия, даже если промежуточных дат нет.</p>
    <p><strong>Без касания.</strong> Покупка в магазине, которую касса сразу записала в «Успех», без переписки, звонков и других зафиксированных контактов с клиентом до покупки.</p>
    <p><strong>Качество.</strong> Время ответа в мессенджерах считаем по переписке из Wazzup с первого входящего, с 10:00 до 23:00 МСК. Ответ учитываем по автору, просрочку задачи по исполнителю, просрочку этапа по ответственному за сделку.</p>
    <p><strong>Эффективность.</strong> Из заявок, которые побывали на этапе, считаем долю дошедших до цели. Каждую заявку считаем на этапе один раз.</p>
    <p><strong>Очередь.</strong> Заявки, оставшиеся открытыми на конец дня.</p>
    <p><strong>Рассылки.</strong> «Ответили» считаем по получателям, которые написали после отправки. «Успех в продажах» берем из amoCRM. Покупку подтверждаем по документам оплаты.</p>
  </div>`);
}
const empty = (text) => `<div class="empty"><strong>Нет записей</strong>${text}</div>`;
const coveragePeriod = meta.range ?? meta.week;
const reportThrough = () => page === "quality" && meta.calls ? Math.max(builtAt,meta.calls.through + 1) : builtAt;
const presetBounds = (kind, date) => periodBounds(kind, date, reportThrough(), tz, meta.weekStartsOn);
const queuePeriod = { kind: "week", date: builtAt - 1, range: null };
const logisticsDefaultLane = "on";
const logisticsState = { kind: "week", date: builtAt - 1, range: null, lane: logisticsDefaultLane, selection: "presence" };
const queueFrom = meta.queueArchiveFrom ?? coveragePeriod.from;
const periodState = () => page === "queue" ? queuePeriod : page === "log" ? logisticsState : state;
function bounds() {
  const { kind, date, range } = periodState();
  const period = range ?? presetBounds(kind, date);
  return page === "queue" ? { ...period, from: Math.max(period.from, queueFrom) } : period;
}
const modeOf = () => page === "general" && state.mode === "created" ? "sources" : "results";
const ready = () => periodCovered(modeOf(), bounds(), meta.coverage);
function replyListMeta(row, cutoff) {
  if (!row) return null;
  const { stat, max, mean, pending } = row;
  const long = max != null && max >= cutoff;
  const parts = [];
  if (pending) parts.push(`<span class="replytag warn">без ответа</span>`);
  if (mean != null) {
    const count = stat.series.length;
    parts.push(`<span class="replytag${mean >= cutoff ? " warn" : ""}">среднее ${esc(fmt(mean))} мин</span>`);
    if (count > 1) parts.push(`<span class="replytag${long ? " warn" : ""}">макс. ${esc(fmt(max))} мин</span><small class="replycount">${count} ${plural(count, "ответ", "ответа", "ответов")}</small>`);
  }
  return { html: parts.join(""), slow: long };
}
const closeLabel = { reply: "ответ", no_reply: "не требует ответа", closed: "беседа закрыта" };
function replyRows(deal, cutoff = 60) {
  const scope = page === "quality" ? qualityScope(bounds().from) : null;
  const manager = scope && { ...scope, ownsDeal: scope.ids.has(deal.ownerId) };
  const stat = wazzupReplies(deal.messages, tz, manager);
  if (!stat.series.length && !stat.pending) return "";
  const rows = stat.series.map((item) => {
    const mark = item.minutes >= cutoff;
    const action = closeLabel[item.close] ?? "ответ";
    return `<div class="dlgrow${mark ? " highlight" : ""}"><span>Вопрос ${esc(stamp(item.from))}<br>${esc(action)} ${esc(stamp(item.to))}</span><strong>${esc(fmt(item.minutes))} мин${mark ? " · долгий" : ""}</strong></div>`;
  }).join("");
  const waits = stat.waiting?.length ? stat.waiting : (stat.pending ? [stat.pendingFrom] : []);
  const waiting = waits.map((from) => `<div class="dlgrow highlight"><span>Серия без ответа с ${esc(stamp(from))}</span><strong>ещё нет</strong></div>`).join("");
  return `<h3 class="sectiontitle">Время ответа</h3>${rows}${waiting}`;
}
function openReplyList(title, audit, onlySlow = false) {
  const records = onlySlow ? audit.slow : audit.rows.filter(row => row.mean != null).map(row => row.deal);
  const byId = new Map(audit.rows.map((row) => [row.deal.id, row]));
  list(title, records, "", (deal) => replyListMeta(byId.get(deal.id), audit.cutoff), null, audit.cutoff);
}
function stageInReport(deal) {
  if (page !== "general" && page !== "effect") return deal.stage || deal.result || "Без этапа";
  const period = bounds();
  if (period.cut === builtAt) return deal.stage || deal.result || "Без этапа";
  return stageAt(deal, period.cut - 1) || ({success: "Успех", fail: "Провал", open: "В работе"}[dealOutcome(deal, modeOf(), period)] ?? "Этап не определён");
}
function list(title, records, explain, timeOf, returnTo, replyCutoff, header) {
  const openList = (limit = 40, scroll = 0) => {
    dialogActions.clear();
    const listBack = () => openList(limit, drawer.querySelector(".sheet").scrollTop);
    const navBack = typeof returnTo === "function" ? `<p class="actions"><button class="back" ${reg(returnTo, true)}>Назад</button></p>` : "";
    const items = records.slice(0, limit).map((deal) => {
      const time = timeOf ? timeOf(deal) : null;
      const timed = Boolean(time);
      const slow = timed && time.slow;
      const timeHtml = timed ? `<b class="replytime${slow ? " slow" : ""}">${time.html}</b>` : "";
      return `<button class="item${timed ? " timed" : ""}${slow ? " slowreply" : ""}" ${reg(() => detail(deal, listBack, replyCutoff), true)}><span><strong>${deal.id}</strong> · ${esc(stageInReport(deal))}<small>${esc(dateFmt(deal.created) + " · " + (CHANNEL[deal.lane] ?? "") + " · " + deal.source)}</small></span>${timeHtml}</button>`;
    }).join("");
    show(title, `${fmt(records.length)} ${plural(records.length, "сделка", "сделки", "сделок")}`, navBack + (header ? header(listBack) : "") + (explain ? `<p class="note">${esc(explain)}</p>` : "") + (items ? `<div class="stack">${items}</div>` : empty("По выбранным условиям ничего не найдено.")) + (limit < records.length ? `<p class="actions"><button class="pill" ${reg(() => openList(limit + 60, scroll), true)}>Показать ещё</button></p>` : ""), scroll, returnTo ?? null);
  };
  openList();
}
function detail(deal, back, replyCutoff) {
  dialogActions.clear();
  const mode = modeOf();
  const flags = general([deal], mode, bounds(), { ready: true });
  const target = flags.target.length > 0;
  const qual = flags.qual.length > 0;
  const props = [
    ["Создана", stamp(deal.created)],
    ["Тип клиента", deal.laneConflict ? "Тип клиента расходится с воронкой" : CHANNEL[deal.lane] ?? CHANNEL.unknown],
    ["Источник", deal.source],
    ["Касание", touchText[deal.touch] ?? touchText.unknown],
    ["Ответственный", deal.owner],
    ["Целевая · квал", `${target ? "Да" : "Нет"} · ${qual ? "Да" : "Нет"}`],
  ];
  if (page === "quality") {
    if (deal.takenAt) props.push(["Взята в работу", stamp(deal.takenAt)]);
    if (deal.qualAt) props.push(["Квалификация", stamp(deal.qualAt)]);
  }
  if (deal.closed) props.push([deal.closed >= bounds().cut && (page === "general" || page === "effect") ? "Завершена после периода" : "Завершена", stamp(deal.closed)]);
  if (deal.result === "Провал") props.push(["Причина провала", deal.reason]);
  if (deal.kassaNumber) props.push(["Заявка кассы", String(deal.kassaNumber)]);
  const history = (deal.history ?? []).map((event) => `<li>${esc(event.stage)}<small>${stamp(event.at)}</small></li>`).join("");
  const tasks = (deal.tasks ?? []).map((task) => `<div class="dlgrow"><span class="taskname">${page === "quality" ? stageBadge(taskStage(deal, task)) + "<br>" : ""}${esc(task.name)}</span><strong>Срок ${stamp(task.due)}<br><small class="tiny">${task.done ? "Обновлена " + stamp(task.done) : "Ещё открыта"}</small></strong></div>`).join("");
  const audit = replyAudit([deal], tz, page === "quality" ? qualityScope(bounds().from) : null);
  const backButton = typeof back === "function" ? `<p class="actions"><button class="back" ${reg(() => back(), true)}>К списку</button></p>` : "";
  show("Заявка " + deal.id, page === "general" || page === "effect" ? "На конец периода · " + stageInReport(deal) : deal.result ?? "В работе", backButton + `<p><a class="link" href="https://mansband.amocrm.ru/leads/detail/${deal.id}" target="_blank" rel="noreferrer">Открыть в amoCRM</a>${deal.kassaNumber ? ` · <a class="link" href="https://mansband-kassa.ru/#board/all/all/${deal.kassaNumber}" target="_blank" rel="noreferrer">Заявка кассы ${deal.kassaNumber}</a>` : ""}</p>` + props.map(([key, value, hint]) => `<div class="dlgrow"><span>${esc(key)}${hint ? `<br><small class="tiny">${esc(hint)}</small>` : ""}</span><strong>${esc(value)}</strong></div>`).join("") + replyRows(deal, replyCutoff ?? audit.cutoff) + `<h3 class="sectiontitle">История этапов</h3>${history ? `<ol class="timeline">${history}</ol>` : empty(deal.historyComplete ? "Смен этапа нет." : "История этапа неполная.")}` + (tasks ? `<h3>Задачи</h3>${tasks}` : ""), 0, typeof back === "function" ? back : null);
}
const openButton = (target, cls, body) => `<button class="${cls}" data-page="${target}">${body}</button>`;
function spark(values) {
  if (!values.length) return "";
  const max = Math.max(1, ...values);
  const width = 100 / values.length;
  return `<svg aria-hidden="true" class="spark" viewBox="0 0 100 32" preserveAspectRatio="none">${values.map((value, index) => `<rect x="${index * width}" y="${32 - 30 * value / max}" width="${Math.max(0.8, width - 1.7)}" height="${Math.max(0, 30 * value / max)}" rx="1" opacity="${0.5 + 0.5 * (index + 1) / values.length}" fill="currentColor"/>`).join("")}</svg>`;
}
function archivedQueue() {
  const from = Number(meta.queueArchiveFrom);
  if (!meta.queueComplete || !Number.isFinite(from)) return [];
  return queueHistory(deals, builtAt, tz).filter((point) => point.at >= from);
}
let lastMailingOverviewRequest = -Infinity;
let mailingOverview = { sent: null, stale: false };
function requestMailingOverview() {
  if (Date.now() - lastMailingOverviewRequest < 60_000) return;
  lastMailingOverviewRequest = Date.now();
  if (mailingOverview.sent === null) {
    mailingOverview.sent = undefined;
    updateMailingOverview();
  }
  parent.postMessage({ type: "kassa-report-mailing-overview" }, "*");
}
function mailingOverviewCaption() {
  if (mailingOverview.sent === undefined) return "Загрузка данных рассылки…";
  if (mailingOverview.sent === null) return "Данные рассылки недоступны";
  return mailingOverview.stale ? "«Новая коллекция» · отправлено по последнему срезу" : "Отправлено с начала «Новой коллекции»";
}
function updateMailingOverview() {
  const value = document.querySelector("#mailing-overview-value");
  const caption = document.querySelector("#mailing-overview-caption");
  if (value) value.textContent = mailingOverview.sent == null ? "—" : fmt(mailingOverview.sent);
  if (caption) caption.textContent = mailingOverviewCaption();
}
window.addEventListener("message", event => {
  if (!embedded || event.source !== parent || event.data?.type !== "kassa-report-mailing-overview-data") return;
  const { sent, stale } = event.data;
  mailingOverview = { sent: Number.isSafeInteger(sent) && sent >= 0 ? sent : null, stale: stale === true };
  updateMailingOverview();
});
function home() {
  const { closed, shipped, logCovered, logFrom, queue, trail } = meta.overview ?? overviewFigures(window.SNAPSHOT);
  const logCaption = !logCovered ? "Неделя вне среза" : shipped != null
    ? `На этапе «Отправлен» за неделю с ${dateFmt(logFrom)}` : "Этап «Отправлен» отсутствует";
  const crm = openButton("general", "entry hero", `<h2>CRM</h2><div class="cardfoot"><div><div class="big">${closed != null ? fmt(closed) : "—"}</div><div class="caption">${closed != null ? "завершено за прошлую неделю" : "период вне среза"}</div></div></div>`);
  const log = openButton("log", "entry log", `<h2>Логистика</h2><div class="cardfoot"><div><div class="big">${shipped != null ? fmt(shipped) : "—"}</div><div class="caption">${esc(logCaption)}</div></div></div>`);
  const sent = mailingOverview.sent == null ? "—" : fmt(mailingOverview.sent);
  const mailingCard = `<h2>Рассылки</h2><div class="cardfoot"><div><div class="big" id="mailing-overview-value">${sent}</div><div class="caption" id="mailing-overview-caption">${mailingOverviewCaption()}</div></div></div>`;
  const mailings = embedded
    ? `<button type="button" class="entry mailings" ${reg(() => parent.postMessage({ type: "kassa-report-mailings" }, "*"))}>${mailingCard}</button>`
    : `<a class="entry mailings" href="https://mansband-kassa.ru/#crm-analytics/mailings">${mailingCard}</a>`;
  return `<div class="cards overview-cards">${crm}${log}${mailings}</div>` +
    openButton("queue", "entry wide", `<h2>Сейчас в работе</h2><div class="flex">${spark(trail)}<strong class="big">${queue != null ? fmt(queue) : "—"}</strong></div>`);
}
function segment(key, options, target = state) {
  return `<div class="seg">${options.map(([value, label]) => {
    const active = target[key] === value && (key !== "kind" || !target.range);
    return `<button type="button" aria-pressed="${active}" ${reg(() => {
      if (key === "kind") {
        if (target === state && (state.range || value === "year")) state.date = reportThrough();
        if (target === logisticsState && (target.range || value === "year")) target.date = builtAt - 1;
        target.range = null;
      }
      target[key] = value;
      render();
    })}>${label}</button>`;
  }).join("")}</div>`;
}
function shift(dir) {
  const period = bounds();
  const target = periodState();
  if (page === "queue" && target.range) {
    const first = queueDayNumber(period.from);
    const last = queueDayNumber(period.cut - 1);
    const days = last - first + 1;
    const nextFrom = Math.max(queueDayNumber(queueFrom), first + dir * days);
    const nextTo = Math.min(queueDayNumber(builtAt - 1), last + dir * days);
    const key = day => new Date(day * 86400000).toISOString().slice(0, 10);
    setReportRange(target, key(nextFrom), key(nextTo));
  } else {
    target.date = dir < 0 ? period.from - 1 : period.to;
  }
  render();
}
function laneFilter(target = state) {
  return segment("lane", [["off", "Офлайн"], ["on", "Онлайн"]], target);
}
function toolbar() {
  const period = bounds();
  const target = periodState();
  const queue = page === "queue";
  const first = page === "quality" && meta.calls ? Math.min(meta.calls.from,coveragePeriod.from) : coveragePeriod.from;
  const min = dayKey(queue ? queueFrom : first);
  const max = dayKey((page === "quality" && meta.calls ? reportThrough() : queue ? builtAt : Math.min(builtAt, coveragePeriod.to)) - 1);
  const current = { from: dayKey(period.from), to: dayKey(Math.max(period.from, period.cut - 1)) };
  const backDisabled = (!queue && target.range) || period.from <= (queue ? queueFrom : first) ? "disabled" : "";
  const forwardDisabled = (!queue && target.range) || period.to >= reportThrough() ? "disabled" : "";
  const presets = segment("kind", [["day", "День"], ["week", "Неделя"], ["month", "Месяц"], ["year", "Год"]], target);
  const fields = [["from", "От"], ["to", "До"]].map(([key, label]) =>
    `<label class="range-date"><span>${label}</span><input class="date" type="date" name="${key}" min="${min}" max="${max}" value="${esc(current[key])}" required></label>`
  ).join("");
  return `<div class="toolbar">${presets}
    <div class="report-range" id="report-range" role="group" aria-label="Период" data-from="${current.from}" data-to="${current.to}">
      <div class="report-range-controls">
        <div class="range-steps">
          <button type="button" class="step" aria-label="Предыдущий период" ${backDisabled} ${reg(() => shift(-1))}>${ic("left")}</button>
          <button type="button" class="step" aria-label="Следующий период" ${forwardDisabled} ${reg(() => shift(1))}>${ic("right")}</button>
        </div>
        <div class="range-dates">${fields}</div>
      </div>
    </div>
    ${page === "log" ? laneFilter(logisticsState) : ""}
  </div>`;
}
function dateBounds(value) {
  const [y, m, d] = value.split("-").map(Number);
  return presetBounds("day", zonedTimeToUtc(y, m, d, 12, 0, 0, tz));
}
function setReportRange(target, from, to) {
  const end = dateBounds(to);
  target.range = { from: dateBounds(from).from, to: end.to, cut: end.cut };
  target.date = end.from;
}
function applyReportDate(field) {
  const group = field.closest("#report-range");
  const { name, value } = field;
  if (!field.validity.valid) {
    field.value = group.dataset[name];
    return;
  }
  if (value === group.dataset[name]) return;
  const dates = { from: group.dataset.from, to: group.dataset.to, [name]: value };
  // When the bounds cross, keep the day the user picked as a one-day range.
  if (dates.from > dates.to) {
    dates.from = value;
    dates.to = value;
  }
  const keepFocus = document.activeElement === field;
  setReportRange(periodState(), dates.from, dates.to);
  render();
  if (keepFocus) document.querySelector(`#report-range [name="${name}"]`)?.focus({ preventScroll: true });
}
document.addEventListener("change", (event) => {
  if (event.target.matches("#report-range input[type=date]")) applyReportDate(event.target);
  else if (event.target.dataset.outcome) {
    const key = event.target.dataset.outcome;
    if (event.target.checked) state.outcomes.add(key); else state.outcomes.delete(key);
    render();
  }
});
function closeFilter(restoreFocus = false) {
  state.filterMenu = null;
  state.reasonQuery = "";
  const open = document.querySelector(".reasonbox.is-open");
  if (!open) return;
  const trigger = open.querySelector(".reason-trigger");
  open.classList.remove("is-open");
  open.querySelector(".reason-menu")?.remove();
  trigger.setAttribute("aria-expanded", "false");
  trigger.removeAttribute("aria-controls");
  if (restoreFocus) trigger.focus();
}
function filterDropdown(key, label, summary, isAll, items, before = "", after = "") {
  const open = state.filterMenu === key;
  const toggle = reg(() => {
    if (state.filterMenu === key) { closeFilter(true); return; }
    state.filterMenu = key;
    state.reasonQuery = "";
    render();
    const menu = document.querySelector(".reasonbox.is-open");
    (menu?.querySelector(".reason-search") ?? menu?.querySelector('[aria-selected="true"]') ?? menu?.querySelector(".reason-item") ?? menu?.querySelector(".reason-trigger"))?.focus();
  });
  const menu = open ? `<div class="reason-menu">${before}
    <div class="reason-list" id="options-${key}" role="listbox" aria-labelledby="trigger-${key}" ${key === "reasons" ? 'aria-multiselectable="true"' : ""}>${items}</div>
    ${after}</div>` : "";
  return `<div class="reasonbox${open ? " is-open" : ""}" data-filter="${key}">
    <button type="button" id="trigger-${key}" class="reason-trigger" aria-haspopup="listbox" aria-expanded="${open}" ${open ? `aria-controls="options-${key}"` : ""} ${toggle}>
      <span class="reason-kicker">${label}</span><span class="reason-value${isAll ? " is-all" : ""}">${esc(summary)}</span>
      <svg class="reason-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>${menu}
  </div>`;
}
function filterItem(name, selected, onSelect, count = "") {
  return `<button type="button" class="reason-item${selected ? " is-on" : ""}" role="option" aria-selected="${selected}" title="${esc(name)}" ${reg(onSelect)}><span class="reason-check" aria-hidden="true"></span><span class="reason-name">${esc(name)}</span>${count === "" ? "" : `<span class="reason-count">${fmt(count)}</span>`}</button>`;
}
function selectFilter(key, label, options) {
  const current = options.find(([value]) => value === state[key]) ?? options[0];
  const items = state.filterMenu === key ? options.map(([value, name]) => filterItem(name, value === current[0], () => {
    state[key] = value;
    closeFilter();
    render();
    document.querySelector(`#trigger-${key}`)?.focus();
  })).join("") : "";
  return filterDropdown(key, label, current[0] === "*" ? "Все" : current[1], current[0] === "*", items);
}
document.addEventListener("keydown", (event) => {
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  const option = event.target.closest(".reason-item");
  if (!option) return;
  const options = [...option.parentElement.querySelectorAll(".reason-item")];
  const index = options.indexOf(option);
  const next = { ArrowUp: Math.max(0, index - 1), ArrowDown: Math.min(options.length - 1, index + 1), Home: 0, End: options.length - 1 }[event.key];
  event.preventDefault();
  options[next].focus();
});
function failReasonNames(rows, mode, period) {
  const counts = new Map();
  for (const deal of rows) {
    const name = reasonAt(deal, dealOutcome(deal, mode, period), period);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ru"));
}
function placeFilterMenu() {
  const open = document.querySelector(".reasonbox.is-open");
  const trigger = open?.querySelector(".reason-trigger");
  const menu = open?.querySelector(".reason-menu");
  if (!trigger || !menu) return;
  const rect = trigger.getBoundingClientRect();
  const width = Math.min(Math.max(rect.width, 300), window.innerWidth - 16);
  let left = rect.left;
  if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
  if (left < 8) left = 8;
  const gap = 8;
  const below = window.innerHeight - rect.bottom - gap;
  const above = rect.top - gap;
  const up = below < 260 && above > below;
  const maxH = Math.min(420, Math.max(0, (up ? above : below) - gap));
  menu.style.left = `${left}px`;
  menu.style.width = `${width}px`;
  menu.style.maxHeight = `${maxH}px`;
  if (up) { menu.style.top = "auto"; menu.style.bottom = `${window.innerHeight - rect.top + gap}px`; }
  else { menu.style.bottom = "auto"; menu.style.top = `${rect.bottom + gap}px`; }
}
function outcomeBar(rows, mode, period, leading = "", trailing = "") {
  const names = failReasonNames(rows, mode, period);
  for (const name of state.reasons) {
    if (!names.some(([option]) => option === name)) names.push([name, 0]);
  }
  const checks = [["success", "Успех"], ["fail", "Провал"], ["open", "В работе"]].map(([key, label]) => `<label><input type="checkbox" data-outcome="${key}" ${state.outcomes.has(key) ? "checked" : ""}>${label}</label>`).join("");
  const picked = [...state.reasons];
  const summary = picked.length === 0 ? "Все" : (state.reasonMode === "exclude" ? "Кроме: " : "") + picked.join(", ");
  const modeSwitch = `<div class="seg" role="group" aria-label="Режим фильтра причин">${[["include", "Включить"], ["exclude", "Исключить"]].map(([value, label]) =>
    `<button type="button" data-reason-mode="${value}" aria-pressed="${state.reasonMode === value}" ${reg(() => {
      state.reasonMode = value;
      render();
      document.querySelector(`[data-reason-mode="${value}"]`)?.focus();
    })}>${label}</button>`).join("")}</div>`;
  const query = state.reasonQuery.trim().toLowerCase();
  const visible = query ? names.filter(([name]) => name.toLowerCase().includes(query)) : names;
  const search = names.length > 8 ? `<input class="reason-search" type="search" placeholder="Найти" aria-label="Найти причину" value="${esc(state.reasonQuery)}">` : "";
  const items = visible.map(([name, count], index) => filterItem(name, state.reasons.has(name), () => {
    if (state.reasons.has(name)) state.reasons.delete(name); else state.reasons.add(name);
    render();
    document.querySelectorAll("#options-reasons .reason-item")[index]?.focus();
  }, count)).join("");
  const empty = names.length === 0 ? `<p class="reason-empty">Сделок по выбранным условиям нет.</p>` : (visible.length ? "" : `<p class="reason-empty">Ничего не найдено</p>`);
  const reset = picked.length ? `<button type="button" class="reason-reset" ${reg(() => {
    state.reasons.clear();
    render();
    document.querySelector("#options-reasons .reason-item")?.focus();
  })}>Сбросить</button>` : "";
  return `<div class="filterbar">${leading}<fieldset class="checks"><span class="checks-kicker">Исход</span>${checks}</fieldset>${filterDropdown("reasons", "Причина провала", summary, picked.length === 0, items + empty, modeSwitch + search, reset)}${trailing}</div>`;
}
function crmSelection(extraFilter = "") {
  const mode = modeOf();
  const period = bounds();
  const rows = cohort(deals, mode, period, { touch: state.touch });
  const narrowed = mode === "sources" && state.source !== "*" ? rows.filter(deal => deal.source === state.source) : rows;
  let openRows = [];
  let openGap = "";
  // История качества привязана к сделкам, закрытым за период.
  if (page !== "quality" && mode === "results" && state.outcomes.has("open")) {
    const at = period.cut - 1;
    if (period.cut < builtAt && meta.yearCoverage) {
      const history = historicalQueueAt(deals, at);
      openRows = history.rows;
      if (history.uncertain) openGap = "Часть открытых сделок нельзя подтвердить по истории этапов.";
    } else {
      openRows = queueAt(deals, at);
    }
    if (!meta.queueComplete) openGap = "Список открытых сделок в срезе неполный.";
    if (state.touch !== "*") openRows = openRows.filter(deal => deal.touch === state.touch);
  }
  const candidates = restrictDeals(narrowed, openRows, mode, period, { outcomes: state.outcomes });
  const picked = restrictDeals(candidates, [], mode, period, { outcomes: state.outcomes, reasons: state.reasons, reasonMode: state.reasonMode });
  const filters = outcomeBar(candidates, mode, period, crmFilters(rows, mode), extraFilter) + (openGap ? `<p class="note">${openGap}</p>` : "");
  return { mode, period, picked, filters };
}
function metric(name, value, sub, fn, tone = "") { return `<button class="metric" ${reg(fn)}><span>${name}</span><strong class="${tone}">${value}</strong>${sub == null ? "" : `<small>${sub}</small>`}</button>`; }
const closedPanels = new Set();
const panel = (title, text, body) => `<section class="panel"><h2>${title}</h2>${text ? `<p class="note aside">${text}</p>` : ""}${body}</section>`;
function barRow(label, count, total, fn, sub = "", stage = null) {
  const title = stage ? `${stageBadge(stage)}<span class="task-title">${esc(label)}</span>` : esc(label);
  return `<button class="stage bar-row${stage ? " taskname" : ""}" ${reg(fn)}><span>${title}${sub ? `<small>${esc(sub)}</small>` : ""}</span><span class="track"><i style="width:${total ? 100 * count / total : 0}%"></i></span><span class="alignr"><b>${count}</b><small>${percent(count, total)}</small></span></button>`;
}
function missingSource(title, reason) { show(title, "", `<p class="note">${esc(reason)}</p>`); }
const SOURCE_ORDER = [["all", "Все заявки"], ["target", "Целевые"], ["qual", "Квалы"], ["success", "Успех"], ["fail", "Провал"]];
function openGeneralMetric(title, groups, key, returnTo) {
  if (key !== "success" && key !== "fail") return list(title, groups[key], "", null, returnTo);
  const qualified = qualifiedOutcome(groups, key);
  const total = groups.qual.length;
  const header = back => {
    if (!total) return '<p class="note">Квалов нет, конверсия не рассчитывается.</p>';
    const rate = percent(qualified.length, total);
    const caption = `От квалов · ${fmt(qualified.length)} из ${fmt(total)}`;
    const tone = key === "success" ? "accent" : "bad";
    const open = () => list(title + " · только квалы", qualified, caption, null, back);
    return `<button class="item" ${reg(open, true)}><span>${caption}<small>Показать сделки</small></span><strong class="${tone}">${rate}</strong></button><h3>Все сделки с этим исходом</h3>`;
  };
  list(title, groups[key], "", null, returnTo, null, header);
}
function breakdownTableHtml(records, period, byReason = false) {
  const buckets = new Map();
  for (const deal of records) {
    const name = byReason ? failReason(deal) : deal.source;
    if (!buckets.has(name)) buckets.set(name, []);
    buckets.get(name).push(deal);
  }
  if (!buckets.size) return empty(byReason ? "Провалов за период нет." : "По выбранным условиям заявок нет.");
  const ranked = [...buckets].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], "ru"));
  const order = byReason ? SOURCE_ORDER.filter(([key]) => key !== "success") : [...SOURCE_ORDER, ["open", "В работе"]];
  const returnTo = byReason ? null : () => openSourceTableDialog(records, period);
  const basis = (key) => key === "qual" ? "от целевых" : byReason && key === "fail" ? "от всех провалов" : "от всех";
  const headers = order.map(([key, label]) => `<th>${label}${key === "all" ? "" : `<small>${basis(key)}</small>`}</th>`).join("");
  const rows = ranked.map(([name, recordsInRow]) => {
    const group = general(recordsInRow, byReason ? "results" : "sources", period, { ready: true });
    if (!byReason) group.open = recordsInRow.filter(deal => dealOutcome(deal, "sources", period) === "open");
    if (byReason) {
      const targetIds = new Set(group.target.map(deal => deal.id));
      group.qual = group.qual.filter(deal => targetIds.has(deal.id));
    }
    const cells = order.map(([key, label]) => {
      const count = group[key].length;
      const rate = key === "all" ? "" : percent(count, key === "qual" ? group.target.length : byReason && key === "fail" ? records.length : group.all.length);
      const description = rate ? `${fmt(count)} · ${rate} ${basis(key)}` : fmt(count);
      const open = () => byReason
        ? list(name + " · " + label, group[key], "")
        : openGeneralMetric(name + " · " + label, group, key, returnTo);
      return `<td><button aria-label="${esc(name + " · " + label + " · " + description)}" ${reg(open)}><span class="source-label">${label}${rate ? ` <small>${basis(key)}</small>` : ""}</span><span class="source-figure"><span>${fmt(count)}</span>${rate ? `<small>${rate}</small>` : ""}</span></button></td>`;
    }).join("");
    return `<tr><td><button class="sourcename" ${reg(() => list(name, group.all, "", null, returnTo))}>${esc(name)}</button></td>${cells}</tr>`;
  }).join("");
  return `<div class="tablewrap source-table"><table><thead><tr><th>${byReason ? "Причина провала" : "Источник"}</th>${headers}</tr></thead><tbody>${rows}</tbody></table></div>`;
}
function openSourceTableDialog(records, period) {
  dialogActions.clear();
  show("Результаты по источникам", "", breakdownTableHtml(records, period));
}
function crmFilters(rows, mode) {
  const tabs = page === "general" ? segment("mode", [["results", "Результаты"], ["created", "Источники"]]) : "";
  const touch = selectFilter("touch", "Касание", [["*", "Все заявки"], ["yes", "С касанием"], ["no", "Без касания"]]);
  if (mode !== "sources") return tabs + touch;
  const sources = new Set([...(meta.sourceNames ?? []), ...rows.map(deal => deal.source)]);
  if (state.source !== "*") sources.add(state.source);
  const options = [...sources].sort((a, b) => a.localeCompare(b, "ru")).map(source => [source, source]);
  return tabs + touch + selectFilter("source", "Источник", [["*", "Все источники"], ...options]);
}
function generalReport() {
  if (!ready()) return uncovered();
  const { period, mode, picked, filters } = crmSelection();
  if (!state.outcomes.size) return filters + empty("Отметьте хотя бы один исход.");
  const groups = general(picked, mode, period, { ready: true });
  groups.open = picked.filter(deal => dealOutcome(deal, mode, period) === "open");
  const order = [...SOURCE_ORDER, ["open", "В работе"]];
  const den = { target: groups.all.length, qual: groups.target.length, success: groups.all.length, fail: groups.all.length, open: groups.all.length };
  const suffix = { target: "от всех", qual: "от целевых", success: "от всех", fail: "от всех", open: "от всех" };
  let html = filters;
  const allCaption = mode === "sources" ? "создано за период" : groups.open.length ? (groups.open.length === picked.length ? "в работе на конец периода" : "закрытые и в работе") : "закрыто за период";
  html += `<div class="metrics">${order.map(([key, label], index) => metric(label, fmt(groups[key].length), key === "all" ? allCaption : percent(groups[key].length, den[key]) + " " + suffix[key], () => openGeneralMetric(label, groups, key), index === 3 ? "accent" : index === 4 ? "bad" : "")).join("")}</div>`;
  if (state.mode === "created") {
    const outside = qualOutsideTarget(groups, "sources", period);
    html += panel("Результаты по источникам", "", breakdownTableHtml(picked, period));
    const tails = [];
    if (groups.unknown.length) tails.push(`исход неизвестен ${fmt(groups.unknown.length)}`);
    if (outside.length) tails.push(`квалы без даты ${fmt(outside.length)}`);
    if (tails.length) html += `<p class="note">${tails.join(", ")}</p>`;
  } else {
    html += panel("Причины провалов", "", breakdownTableHtml(groups.fail, period, true));
  }
  return html;
}
function taskStage(deal, task) {
  const unknown = { name: "Этап не определён", color: "" };
  if (!Number.isFinite(task.createdAt) || !deal.historyComplete) return unknown;
  const event = deal.history.findLast(item => item.at <= task.createdAt && item.stage);
  if (!event) return unknown;
  const sameTime = deal.history.filter(item => item.at === task.createdAt);
  const simultaneous = new Set(sameTime.map(item => JSON.stringify([item.pipelineId ?? deal.pipelineId, item.stage])));
  if (simultaneous.size > 1) return { name: "Этап неоднозначен", color: "" };
  const color = meta.stageColors?.[event.pipelineId ?? deal.pipelineId]?.[event.stage] ?? "";
  return { name: event.stage, color };
}
function stageBadge({ name, color }) {
  let style = "";
  if (/^#[0-9a-f]{6}$/i.test(color)) {
    const rgb = color.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
    const [r, g, b] = rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    const text = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "#000" : "#fff";
    style = ` style="--stage-color:${color};--stage-text:${text}"`;
  }
  return `<span class="task-stage"${style}>${esc(name)}</span>`;
}
let slaRequestedAt = 0;
let currentSlaSnapshot;
function requestSla() {
  const now = Date.now();
  if (now - slaRequestedAt < 60000) return;
  slaRequestedAt = now;
  if (embedded) parent.postMessage({ type: "kassa-report-sla", day: "" }, "*");
}
window.addEventListener("message", event => {
  if (event.source !== window.parent || event.data?.type !== "kassa-report-sla-data") return;
  const { day, snapshot } = event.data;
  if (day !== "" || !slaRequestedAt) return;
  currentSlaSnapshot = snapshot;
  if (page !== "quality" && page !== "queue" || drawer.open) return;
  if (page === "queue") {
    const queue = document.getElementById("live-queue");
    if (queue && !queue.contains(document.activeElement)) {
      for (const control of queue.querySelectorAll("[data-act]")) actions.delete(control.dataset.act);
      queue.outerHTML = liveQueue();
    }
    return;
  }
  const current = document.getElementById("sla-current");
  if (!current) return;
  for (const control of current.querySelectorAll("[data-act]")) actions.delete(control.dataset.act);
  current.outerHTML = slaPanel();
});
setInterval(() => {
  if (["quality", "queue"].includes(page) && !document.hidden) requestSla();
}, 60000);
let callsFailed = false;
function callsAreStale() {
  return !meta.calls || Date.now() - meta.calls.through > 32 * 60000;
}
let callsWereStale = callsAreStale();
let callsRequestedAt = 0;
function requestCalls() {
  if (!embedded || page !== "quality" || document.hidden || Date.now() - callsRequestedAt < 55000) return;
  callsRequestedAt = Date.now();
  parent.postMessage({ type: "kassa-report-calls", through: meta.calls?.through || 0 }, "*");
}
setInterval(requestCalls, 60000);
document.addEventListener("visibilitychange", requestCalls);
window.addEventListener("message", event => {
  if (event.source !== parent || event.data?.type !== "kassa-report-calls-data") return;
  const next = event.data.snapshot;
  const updated = next?.version === 2 && next.through > (meta.calls?.through || 0);
  const failed = !!event.data.failed;
  if (updated) meta.calls = next;
  const stale = callsAreStale();
  if (!updated && failed === callsFailed && stale === callsWereStale) return;
  callsFailed = failed;
  callsWereStale = stale;
  if (page !== "quality") return;
  const panel = document.getElementById("call-history");
  if (panel) {
    for (const control of panel.querySelectorAll("[data-act]")) actions.delete(control.dataset.act);
    panel.outerHTML = callHistory(bounds());
  }
  // Existing calendar controls remain focused and keep their selected dates.
  for (const field of document.querySelectorAll("#report-range input[type=date]"))
    field.max = dayKey(reportThrough() - 1);
  if (!state.range) {
    const forward = document.querySelector('button[aria-label="Следующий период"]');
    if (forward) forward.disabled = bounds().to >= reportThrough();
  }
});
function callHistory(period) {
  requestCalls();
  return '<div id="call-history">' + renderCallHistory(period) + '</div>';
}
function renderCallHistory(period) {
  const title = "Пропущенные звонки и перезвоны";
  const snapshot = meta.calls;
  if (!snapshot) return panel(title, "", '<p class="note">Проверенный срез Телфин недоступен.</p>');
  const callPeriod = { ...period, cut: Math.min(period.to, snapshot.through + 1) };
  const availableFrom = Math.max(period.from, snapshot.from);
  if (callPeriod.cut <= availableFrom) {
    return panel(title, "", `<p class="note">Звонки доступны с ${stamp(snapshot.from)} по ${stamp(snapshot.through)} МСК.</p>`);
  }
  const stats = callbackMetrics(snapshot, callPeriod, state.manager);
  const overall = state.manager === "all" ? stats : callbackMetrics(snapshot, callPeriod, "all");
  const kinds = {attempt:"Перезвон",late:"Поздний перезвон",incoming:"Клиент позвонил сам"};
  const who = id => qualityManagers.find(([user]) => user === id)?.[1] ?? (id ? "Сотрудник №" + id : "Ответственный не установлен");
  const showCalls = (title, rows) => show(title, rows.length ? fmt(rows.length) + " звонков" : "", rows.map(row => {
    const link = ["contacts","leads"].includes(row.link?.kind) && Number.isSafeInteger(row.link.id) && row.link.id > 0
      ? `<a href="https://mansband.amocrm.ru/${row.link.kind}/detail/${row.link.id}" target="_blank" rel="noopener">${row.link.kind === "leads" ? "Сделка" : "Контакт"} №${row.link.id}</a>` : "";
    const history = row.history.filter(item => item.at <= stats.cutoff).map(item =>
      `<li>${esc(kinds[item.kind])} · ${stamp(item.at)} · ${esc(who(item.actor))}${item.kind === "incoming" ? "" : item.reached && (item.connectedAt ?? item.at) <= stats.cutoff ? " · разговор состоялся" : item.endedAt > stats.cutoff ? " · результат ещё не известен" : " · без разговора"}</li>`).join("");
    return `<div class="dlgrow" data-call-id="${esc(row.id)}"><span>${link}<br>${stamp(row.at)} · ${esc(who(row.owner))}
      ${(row.ambiguous || row.reviewAt <= stats.cutoff) ? "<br>Связь требует проверки" : ""}${history ? '<ul class="reasonlist">'+history+'</ul>' : ""}</span><strong>Срок ${stamp(row.due)}</strong></div>`;
  }).join("") || empty("За выбранный период звонков нет."));
  const cards = [["Пропущено", "missed", false], ["Перезвонили в срок", "attempted", true], ["Дозвонились в срок", "reached", true],
    ["Ещё в сроке", "pending", false], ["Срок истёк без попытки", "expired", false], ["На проверку", "unassigned", false]];
  const coverage = availableFrom > period.from || callPeriod.cut < period.cut
    ? `Данные с ${stamp(availableFrom)} по ${stamp(callPeriod.cut - 1)} МСК.` : "";
  const stale = callsAreStale();
  const notice = [coverage, snapshot.crmThrough < snapshot.through - 32*60000 ? "Привязки CRM обновляются с задержкой." : "", stale || callsFailed ? "Обновление задержано." : ""].filter(Boolean).join(" ");
  const metricsFor = (data, list, group) => `<div class="metrics">${list.map(([name,key,ratio]) => {
    const sub = ratio && data.missed.length ? percent(data[key].length,data.missed.length) : null;
    return metric(name, fmt(data[key].length), sub, () => showCalls(group + " · " + name, data[key]));
  }).join("")}</div>`;
  const person = state.manager === "all" ? "" : `<h3 class="sectiontitle">${esc(who(state.manager))}</h3>
    ${metricsFor(stats, cards.slice(0, 3), who(state.manager))}`;
  return panel(title, "Все консультанты · данные на " + stamp(callPeriod.cut - 1) + " МСК",
    `${notice ? `<p class="note">${notice}</p>` : ""}${metricsFor(overall, cards, "Все консультанты")}${person}`);

}

const currentSlaStyles = `
.sla-overview{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin:12px 0}
body.report .sla-overview>.panel{margin:0;min-width:0}
.sla-heading{display:grid;gap:3px}
#sla-current .note,#sla-period .note{margin:0}
.sla-actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.sla-count{display:flex;flex-direction:column;justify-content:space-between;align-items:flex-start;gap:6px;min-width:0;min-height:78px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--panel2);color:var(--text);text-align:left}
.sla-count span{font-size:15px;line-height:1.25}
.sla-count strong{font-size:28px;line-height:1.1;font-variant-numeric:tabular-nums}
#sla-period .sla-count strong{font-size:32px}
.sla-count:hover,.sla-count:focus-visible{border-color:var(--mute)}
@media(max-width:900px){.sla-overview{grid-template-columns:minmax(0,1fr);gap:10px}}
@media(max-width:520px){.sla-count{min-height:68px;padding:8px 10px}}
`;

function slaPanel() {
  requestSla();
  const renderPanel = (note, controls = "") => `<section class="panel" id="sla-current"><style>${currentSlaStyles}</style><div class="sla-heading"><h2>Сейчас просрочено</h2><p class="note">${note}</p></div>${controls}</section>`;
  const s = currentSlaSnapshot;
  if (!s) return renderPanel(s === undefined ? "Загрузка среза…" : "Свежий срез недоступен.");
  const included = r => {
    if(state.manager !== "all" && Number(r.owner)!==Number(state.manager))return false;
    const card=s.cards?.[r.lead_id];
    const outcome=card?.outcome ?? (r.stage==="Провал"?"fail":r.stage==="Успех"?"success":"open");
    if(!state.outcomes.has(outcome))return false;
    if(!state.reasons.size)return true;
    const matches=state.reasons.has(card?.reason ?? "Причина не указана");
    return state.reasonMode==="exclude"?!matches:matches;
  };
  const late = rows => rows.filter(r => included(r) && Math.floor(r.due/1000) < Math.floor(s.at/1000));
  const categories = [["Задачи", late(s.tasks)], ["Этапы", late(s.stages)]];
  function rowsView(name,rows) {
    const sorted = [...rows].sort((a,b) => (a.due??0)-(b.due??0) || Number(a.lead_id)-Number(b.lead_id));
    const details = sorted.map(r => {
      const id = Number(r.lead_id);
      const ref = id > 0 ? `<a href="https://mansband.amocrm.ru/leads/detail/${id}" target="_blank" rel="noopener">Сделка ${id}</a>` : "";
      const cash=r.source==="cash" && r.id && r.role ? `<a href="https://mansband-kassa.ru/#tasks/${encodeURIComponent(r.role)}/pending/${encodeURIComponent(r.id)}" target="_blank" rel="noopener">Касса №${esc(r.number)}</a>` : "";
      return `<div class="dlgrow"><span>${ref}${cash?" "+cash:r.number?" · Касса №"+esc(r.number):""}${r.id?" · Задача "+esc(r.id):""}<br>${esc(r.stage)}</span><strong>${r.reason?esc(r.reason):stamp(r.due)}</strong></div>`;
    }).join("");
    show(name,stamp(s.at),details || empty("По выбранному ответственному записей нет."));
  }
  const info=stamp(s.at)+" МСК"+(s.stale?" · обновление задержано":"");
  const controls = categories.map(([name, rows]) =>
    `<button type="button" class="sla-count" ${reg(() => rowsView(name, rows))}><span>${name}</span><strong>${fmt(rows.length)}</strong></button>`
  ).join("");
  return renderPanel(info, `<div class="sla-actions">${controls}</div>`);
}
const overdueHistoryStyles = `
.overdue-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start;gap:20px}
.overdue-group{min-width:0}
.overdue-group summary{display:flex;align-items:center;gap:8px;min-height:44px;list-style:none;color:var(--text);font-size:16px;font-weight:600}
.overdue-group summary::-webkit-details-marker{display:none}
.overdue-group summary::before{content:"";width:7px;height:7px;flex:none;border:solid var(--mute);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg)}
.overdue-group[open] summary::before{transform:rotate(45deg)}
.overdue-body{display:grid;gap:6px}
.overdue-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:6px 12px;width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--panel2);text-align:left}
.overdue-row:hover{border-color:var(--mute)}
.overdue-label{display:grid;justify-items:start;gap:4px;min-width:0;white-space:pre-line;overflow-wrap:anywhere}
.overdue-label .task-stage{max-width:100%;padding:2px 6px;border-radius:5px;font-size:12px;line-height:1.4;color:var(--stage-text,var(--mute));background:var(--stage-color,var(--panel))}
.overdue-values{display:grid;justify-items:end;gap:2px;white-space:nowrap;font-variant-numeric:tabular-nums}
.overdue-values small{color:var(--mute);font-size:13px}
.overdue-row .track{grid-column:1/-1;height:3px}
.overdue-total{justify-self:end;min-height:44px;padding:4px}
@media(max-width:760px){.overdue-columns{grid-template-columns:minmax(0,1fr);gap:10px}.overdue-group+.overdue-group{border-top:1px solid var(--line)}}
`;
function overdueHistory(picked, period) {
  const matches = owner => state.manager === "all" || owner === state.manager;
  const asOf = period.cut - 1;
  const tasksReady = meta.tasksAvailable !== false && picked.every(deal => deal.tasksComplete !== false);
  const tasks = overdueTasks(picked, tz, asOf).filter(({ task }) => matches(task.responsibleId));
  const stages = overdueStages(picked.filter(deal => matches(deal.ownerId)), asOf);
  const stageGap = stages.missing.length ? `Этапы с неполными данными · ${fmt(stages.missing.length)}` : "";
  function openRows(title, rows) {
    dialogActions.clear();
    const back = () => openRows(title, rows);
    const buttons = rows.map(({ deal, task, stage, due }) =>
      `<button class="item" ${reg(() => detail(deal, back), true)}><span><strong>${esc(task ? task.name : stage)}</strong><small>Сделка №${esc(deal.id)}</small></span><span>${stamp(task ? task.due : due)}</span></button>`
    ).join("");
    show(title, "", buttons ? `<div class="stack">${buttons}</div>` : empty("По выбранным условиям записей нет."));
  }
  function breakdown(title, rows, isTask) {
    const groups = new Map();
    for (const row of rows) {
      const name = isTask ? row.task.name || "Без названия" : row.stage;
      const stage = isTask ? taskStage(row.deal, row.task) : null;
      const key = JSON.stringify([name, stage?.name]);
      if (!groups.has(key)) groups.set(key, { name, stage, items: [] });
      groups.get(key).items.push(row);
    }
    const sorted = [...groups.values()].sort((a, b) => b.items.length - a.items.length || a.name.localeCompare(b.name, "ru"));
    const buttons = sorted.map(({ name, stage, items }) => `<button class="overdue-row" ${reg(() => openRows(stage ? name + " · " + stage.name : name, items))}>
      <span class="overdue-label">${stage ? stageBadge(stage) : ""}<span>${esc(name)}</span></span>
      <span class="overdue-values"><b>${fmt(items.length)}</b><small>${percent(items.length, rows.length)}</small></span>
      <span class="track" aria-hidden="true"><i style="width:${100 * items.length / rows.length}%"></i></span>
    </button>`).join("");
    const total = `<button class="link overdue-total" aria-label="${title}, всего ${fmt(rows.length)}" ${reg(() => openRows(title, rows))}>Всего · ${fmt(rows.length)}</button>`;
    const id = isTask ? "overdue-tasks" : "overdue-stages";
    return `<details class="overdue-group" data-panel="${id}" ${closedPanels.has(id) ? "" : "open"}><summary>${title}</summary><div class="overdue-body">${rows.length ? buttons + total : empty("Просрочек по выбранным условиям нет.")}</div></details>`;
  }
  const taskPanel = tasksReady ? breakdown("Задачи", tasks, true) : '<div class="overdue-group"><h3>Задачи</h3><p class="note">История задач неполная.</p></div>';
  const periodCount = (label, title, rows, available = true) => `<button type="button" class="sla-count" aria-label="${title} за период: ${available ? fmt(rows.length) : "нет данных"}" ${reg(() => available ? openRows(title, rows) : missingSource(title, "История задач неполная."))}><span>${label}</span><strong>${available ? fmt(rows.length) : "—"}</strong></button>`;
  const summary = `<section class="panel" id="sla-period"><div class="sla-heading"><h2>Просрочки за период</h2>
    ${!tasksReady ? '<p class="note">История задач неполная.</p>' : ""}${stageGap ? `<p class="note">${stageGap}</p>` : ""}</div>
    <div class="sla-actions">${periodCount("Задачи", "Просроченные задачи", tasks, tasksReady)}${periodCount("Этапы", "Просроченные этапы", stages.overdue)}</div></section>`;
  const details = panel("Просрочки по закрытым сделкам", "", `<style>${overdueHistoryStyles}</style><div class="overdue-columns">${taskPanel}${breakdown("Этапы", stages.overdue, false)}</div>`);
  return { summary, details };
}
function processingDuration(ms) {
  if (ms == null) return "—";
  if (ms < 60000) return "&lt; 1 мин";
  const minutes = Math.round(ms / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  const rest = minutes % 60;
  return [days && fmt(days) + "\u00a0д", hours && hours + "\u00a0ч", rest && rest + "\u00a0мин"].filter(Boolean).join(" ");
}
const processingStyles = `
body.report .processing .metric strong{font-size:clamp(20px,2.25vw,30px);text-wrap:balance}
@media(max-width:940px){body.report .processing.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:540px){
  body.report .processing.metrics{grid-template-columns:1fr;gap:8px}
  body.report .processing .metric{grid-row:auto;grid-template-columns:1fr 1fr;grid-template-rows:auto auto;gap:3px 8px;min-height:0;padding:12px}
  body.report .processing .metric strong{grid-column:2;grid-row:1/3;align-self:center;text-align:right;font-size:clamp(17px,4.8vw,21px)}
}
`;
function processingPanel(picked, period) {
  const times = processingTimes(picked, period, state.manager);
  const count = times.cycle.entries.length;
  if (!count) return panel("Скорость обработки", "", empty("Нет закрытых сделок с корректными датами создания и закрытия."));
  const steps = [
    ["target", "Заявка → Целевая"],
    ["qualification", "Целевая → Квал"],
    ["result", "Квал → Результат"],
    ["cycle", "Весь цикл"],
  ];
  const cards = steps.map(([key, label]) => {
    const { entries, mean, total } = times[key];
    const title = key === "cycle" ? "Заявка → Результат" : label;
    const records = entries.map(entry => entry.deal);
    const open = () => {
      if (!entries.length) return missingSource(title, "Нет пар дат для расчёта этого перехода.");
      const durations = new Map(entries.map(({ deal, ms }) => [deal.id, ms]));
      const header = () => `<div class="dlgrow"><span>В среднем</span><strong>${processingDuration(mean)}</strong></div><div class="dlgrow"><span>Суммарно</span><strong>${processingDuration(total)}</strong></div>`;
      list(title, records, "", deal => ({ html: processingDuration(durations.get(deal.id)) }), null, null, header);
    };
    const sub = entries.length ? dealCount(records) : "Нет пар дат";
    return metric(label, processingDuration(mean), sub, open, key === "cycle" ? "accent" : "");
  });
  return panel("Скорость обработки", "", `<style>${processingStyles}</style>
    <div class="metrics processing" aria-label="Среднее время по закрытым сделкам" role="group">${cards.join("")}</div>`);
}
function qualityReport() {
  const responseTitle = "Ответы в мессенджерах";
  const consultantControl = selectFilter("manager", "Консультант", qualityOptions);
  if (!ready()) return `<div class="filterbar">${consultantControl}</div>` + slaPanel() + callHistory(bounds()) + uncovered();
  const { period, picked, filters } = crmSelection(consultantControl);
  if (!state.outcomes.size) return filters + empty("Отметьте хотя бы один исход.") + slaPanel() + callHistory(period);
  const history = overdueHistory(picked, period);
  const sections = filters + `<div class="sla-overview">${history.summary}${slaPanel()}</div>` + processingPanel(picked, period) + callHistory(period);
  if (!meta.qualityAuthors) return sections + panel(responseTitle, "", '<p class="note">Нет данных об авторах ответов.</p>') + history.details;
  const manager = qualityScope(period.from);
  const group = picked.map(deal => ({
    ...deal,
    messages: deal.messages?.filter(message => message.at < period.cut) ?? null,
  }));
  const replies = responseSummary(group, tz, manager);
  const audit = replyAudit(group, tz, manager);
  const missingChats = group.filter(deal => !Array.isArray(deal.messages)).length;
  const chatReady = meta.chat === "wazzup" && !missingChats;
  const chatGap = missingChats
    ? `Нет данных по ${fmt(missingChats)} ${plural(missingChats, "сделке", "сделкам", "сделкам")}.`
    : "Нет данных об ответах.";
  const cards = [
    metric("Ответы клиентам", chatReady ? fmt(replies.count) : "—", chatReady ? dealCount(replies.deals) : null, () => chatReady ? openReplyList("Ответы клиентам", audit) : missingSource("Ответы клиентам", chatGap)),
    metric("Среднее время ответа", chatReady && replies.mean != null ? fmt(replies.mean) + " мин" : "—", null, () => chatReady ? openReplyList("Ответы в мессенджерах", audit) : missingSource("Среднее время ответа", chatGap)),
    metric("Долгие ответы", chatReady ? fmt(audit.slow.length) : "—", chatReady && audit.slow.length ? `от ${fmt(Math.ceil(audit.cutoff))} мин или без ответа` : null, () => chatReady ? openReplyList("Долгие ответы", audit, true) : missingSource("Долгие ответы", chatGap), audit.slow.length ? "bad" : ""),
  ];
  return sections + panel(responseTitle, "", `${chatReady ? "" : `<p class="note">${chatGap}</p>`}<div class="metrics">${cards.join("")}</div>${chatReady && replies.pending ? `<p class="note">Без ответа · ${fmt(replies.pending)}</p>` : ""}`) + history.details;
}
function dealCount(rows) {
  const n = new Set(rows.map(deal => deal.id)).size;
  return fmt(n) + " " + plural(n, "сделка", "сделки", "сделок");
}
function funnelReport(logistics) {
  const period = bounds();
  if (!periodCovered("results", period, meta.coverage)) return uncovered();
  const lane = logistics ? logisticsState.lane : state.lane;
  const stages = chain(logistics ? "logistics" : "effect", lane, new Set(meta.liveStages));
  let filters = "", aside = [], report;
  if (logistics) {
    filters = segment("selection", [["presence", "Находились на этапе"], ["closed", "По дате завершения"]], logisticsState);
    report = logisticsFunnel(deals, lane, stages, period, logisticsState.selection);
  } else {
    const selection = crmSelection(laneFilter());
    filters = selection.filters;
    if (!state.outcomes.size) return filters + empty("Отметьте хотя бы один исход.");
    report = funnel(selection.picked.filter(deal => deal.lane === state.lane), stages, period.cut, state.lane);
    aside = selection.picked.filter(deal => deal.lane !== state.lane);
  }
  const rowsHtml = report.analysis.map(item => {
    const count = logistics ? item.visited.length : item.hit.length;
    const sub = logistics ? `До цели · ${item.hit.length} из ${item.visited.length} (${percent(item.hit.length, item.visited.length)})` : `Побывали · ${item.visited.length}`;
    return `<button class="stage bar-row" ${reg(() => stageDetail(item, report.goal))}><span><strong>${esc(item.stage)}</strong><small>${sub}</small></span><span class="track"><i style="width:${item.visited.length ? 100 * item.hit.length / item.visited.length : 0}%"></i></span><span class="alignr"><b>${count}</b><small>${logistics ? "были на этапе" : "до цели · " + percent(item.hit.length, item.visited.length)}</small></span></button>`;
  }).join("");
  const speed = logistics && stages.length ? report.speed : null;
  const speedPanel = speed ? panel("Время до цели", `От «${stages[0]}» до «${report.goal}» для сделок, достигших цели за период.`, `<button class="item" ${reg(() => list("Полный путь", speed.ids.map((id) => byId.get(id)).filter(Boolean), ""))}><span>Медианное время<small>${fmt(speed.ids.length)} заявок с полным путём</small></span><strong>${speed.hours == null ? "—" : fmt(speed.hours) + " ч"}</strong></button>`) : "";
  return filters +
    panel("Цель · " + (report.goal || "в живой воронке не найдена"), "", stages.length ? `<div class="stack">${rowsHtml}</div>` : empty("В живой воронке нет этапов этой цепочки.")) +
    speedPanel +
    (logistics && report.unassigned.length ? `<button class="link" ${reg(() => list("Без канала на общих этапах", report.unassigned, "В воронке «Продажи» не указан онлайн или офлайн для общего этапа."))}>Без канала на общих этапах · ${dealCount(report.unassigned)}</button>` : "") +
    (aside.length ? `<p class="note">Другой канал: ${fmt(aside.length)}</p>` : "");
}
function stageDetail(item, goal) {
  const missed = item.missed;
  const byReason = new Map();
  for (const deal of missed) {
    const outcome = dealOutcome(deal, page === "log" ? "sources" : "results", bounds());
    const reason = outcome === "fail" ? failReason(deal) : { success: page === "log" ? "Успех без достижения цели" : "Успех без этого этапа", open: "В работе", unknown: "Исход неизвестен" }[outcome];
    byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  }
  const why = [...byReason.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => `<li>${esc(name)} · ${count}</li>`).join("");
  const returnTo = () => stageDetail(item, goal);
  show(item.stage, "Цель · " + goal, `<div class="stack">${[["Побывали на этапе", item.visited], ["Дошли до цели", item.hit], ["Не дошли до цели", missed]].map(([label, group]) => `<button class="item" ${reg(() => list(label, group, "", null, returnTo), true)}><span>${label}</span><strong>${group.length}</strong></button>`).join("")}</div>${why ? `<h3 class="sectiontitle">Причины и исходы</h3><ul class="reasonlist">${why}</ul>` : ""}`);
}
const dailyQueueState = { key: "", trail: [], at: null, cleared: false, expanded: false };
const queueAgeBands = [
  ["До 7 дней", 7],
  ["7–13 дней", 14],
  ["14–29 дней", 30],
  ["30 дней и больше", Infinity],
];
const queueSigned = value => value === 0 ? "0" : (value > 0 ? "+" : "−") + fmt(Math.abs(value));
const queueRows = point => point.queue
  ? point.queue.map(row => ({...byId.get(row.id),...row,savedStage:row.stage}))
  : point.ids.map(id => byId.get(id)).filter(Boolean);
const queueDayNumber = at => Date.parse(dayKey(at) + "T00:00:00Z") / 86400000;
const queueAge = (deal, at) => queueDayNumber(at) - queueDayNumber(deal.created);
const queueStage = (deal, at) => deal.savedStage || (at === builtAt ? deal.stage : stageAt(deal, at)) || "Этап не восстановлен";
const queueDateShort = new Intl.DateTimeFormat("ru-RU", { timeZone: tz, day: "numeric", month: "short" });

function queueGroups(records, labelFor) {
  const groups = new Map();
  for (const record of records) {
    const label = labelFor(record);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(record);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], "ru"));
}

function queueMovementReason(deal, at, entering) {
  if (entering && deal.created > at) return "Созданы за день";
  const event = deal.historyComplete ? deal.history.findLast(item => item.at <= at) : null;
  if (!event?.stage || event.pipelineId == null) return "Причина не установлена";
  if (!isReportStage(event)) return entering ? "Пришли из других воронок" : "Ушли в другие воронки";
  if (entering && ["Успех", "Провал"].includes(event.stage)) return "Возвращены в работу";
  if (!entering && event.stage === "Успех") return "Закрыты успешно";
  if (!entering && event.stage === "Провал") return "Закрыты с провалом";
  return "Причина не установлена";
}

function queueDayList(label, point, records) {
  const rows = records.slice().sort((a, b) => a.created - b.created || a.id - b.id)
    .map(deal => ({ deal, age: queueAge(deal, point.at), stage: queueStage(deal, point.at) }));
  let query = "";
  let limit = 40;
  const open = (scroll = 0) => {
    show(label, point.partial ? stamp(point.at) + " МСК" : dateFmt(point.at), `<div class="queue-day-list">
      <label>Номер сделки или заявки кассы<input type="search" inputmode="numeric" class="date queue-search" value="${esc(query)}" autocomplete="off"></label>
      <p class="note queue-matches" role="status"></p><div class="queue-list-results"></div></div>`, scroll);
    const sheet = drawer.querySelector(".sheet");
    const search = drawer.querySelector(".queue-search");
    const results = drawer.querySelector(".queue-list-results");
    const back = () => open(scroll);
    const paint = () => {
      dialogActions.clear();
      const term = query.trim().replace(/^#\s*/, "");
      const matches = rows.filter(({ deal }) => !term || String(deal.id).includes(term) ||
        (deal.kassaNumber != null && String(deal.kassaNumber).includes(term)));
      drawer.querySelector(".queue-matches").textContent = `${fmt(matches.length)} из ${fmt(rows.length)}`;
      const items = matches.slice(0, limit).map(({deal, age, stage}) => `<div class="queue-list-row">
        <button type="button" ${reg(() => { scroll = sheet.scrollTop; detail(deal, back); }, true)}><b>${deal.id}</b><span>${esc(stage)} · ${fmt(age)} дн.</span></button>
        <a class="link" href="https://mansband.amocrm.ru/leads/detail/${deal.id}" target="_blank" rel="noreferrer"
          aria-label="Открыть сделку ${deal.id} в amoCRM">amoCRM</a>
      </div>`).join("");
      results.innerHTML = (items || empty(term ? "Такой номер в этой группе не найден." : "Заявок в этой группе нет.")) +
        (limit < matches.length ? `<p class="actions"><button class="pill" data-queue-more ${reg(() => {
          const before = results.querySelectorAll(".queue-list-row").length;
          limit += 60;
          paint();
          results.querySelectorAll(".queue-list-row button")[before]?.focus({ preventScroll: true });
        }, true)}>Показать ещё</button></p>` : "");
    };
    paint();
    sheet.scrollTop = scroll;
    search.addEventListener("input", () => {
      query = search.value;
      limit = 40;
      paint();
    });
  };
  open();
}

function dailyQueueChart(trail) {
  const model = dailyQueueState;
  const first = trail[0];
  const last = trail.at(-1);
  const active = trail.find(point => point.at === model.at) ?? last;
  model.at = active.at;
  const selected = model.cleared ? null : active;
  const choose = (point, focus, toggle = false) => {
    if (!point) return;
    Object.assign(model, { at: point.at, cleared: toggle && point === selected, expanded: false });
    render();
    const control = document.querySelector(focus);
    (control && !control.disabled ? control : document.querySelector('.qd-bar[tabindex="0"]'))?.focus({ preventScroll: true });
  };
  const maximum = trail.reduce((a, b) => b.ids.length >= a.ids.length ? b : a);
  const change = last.ids.length - first.ids.length;
  const baseline = first.ids.length > 0 ? " · " + percent(Math.abs(change), first.ids.length).replace(/^/, change < 0 ? "−" : "") : "";
  const axisStep = Math.max(1, Math.ceil(maximum.ids.length / 3 / 10) * 10);
  const scale = axisStep * 3;
  const ticks = [0, axisStep, 2 * axisStep, scale];
  const scrollable = trail.length > 31;
  const dateIndexes = new Set([0, trail.length - 1]);
  const extraDateIndexes = new Set();
  if (scrollable) {
    for (let i = 7; i < trail.length - 3; i += 7) dateIndexes.add(i);
  } else {
    dateIndexes.add(Math.round((trail.length - 1) / 2));
    extraDateIndexes.add(Math.round((trail.length - 1) / 4));
    extraDateIndexes.add(Math.round((trail.length - 1) * 3 / 4));
  }
  const shortDate = at => queueDateShort.format(at).replace(/\.$/, "");
  const bars = trail.map(point => {
    const value = point.ids.length;
    const current = point === selected;
    const pointLabel = point.partial ? stamp(point.at) + " МСК" : dateFmt(point.at);
    const mark = `.qd-bar[data-qd-point="${point.at}"]`;
    return `<button type="button" class="qd-bar" data-qd-point="${point.at}" tabindex="${point === active ? 0 : -1}" aria-pressed="${current}"
      aria-label="${esc(pointLabel)}, ${fmt(value)} в очереди" style="--size:${100 * value / scale}%"
      ${reg(() => choose(point, mark, true))}><span class="qd-column"></span><b class="qd-value" aria-hidden="true">${fmt(value)}</b></button>`;
  }).join("");
  const dates = trail.map((point, i) => `<span${extraDateIndexes.has(i) && !dateIndexes.has(i) ? ' class="qd-extra-date"' : ""}>${dateIndexes.has(i) || extraDateIndexes.has(i) ? esc(shortDate(point.at)) : ""}</span>`).join("");
  const summary = trail.length > 1 ? `<div class="qd-summary">
    <div><span>Изменение к ${esc(shortDate(first.at))}</span><strong>${queueSigned(change)}<small>${baseline}</small></strong></div>
    <div><span>Максимум</span><strong>${fmt(maximum.ids.length)} <small>${esc(shortDate(maximum.at))}</small></strong></div>
  </div>` : "";
  return `<section class="panel qd" aria-labelledby="qd-title">
    <h2 id="qd-title">Очередь по дням</h2>
    ${summary}
    <div class="qd-scroll"><div class="qd-series" style="min-width:${trail.length * (scrollable ? 22 : 13) + 33}px">
      <div class="qd-graph" role="group" aria-label="Открытые заявки по дням">
        <div class="qd-grid" aria-hidden="true">${ticks.map(value => `<div style="bottom:${100 * value / scale}%"><span>${fmt(value)}</span></div>`).join("")}</div>
        <div class="qd-bars">${bars}</div>
      </div>
      <div class="qd-dates" aria-hidden="true">${dates}</div>
    </div></div>
    ${selected ? queueDayDetail(trail, selected, choose) : ""}</section>`;
}
function queueDayDetail(trail, selected, choose) {
  const model = dailyQueueState;
  const index = trail.indexOf(selected);
  const records = queueRows(selected);
  let prev = trail[index - 1];
  if (!prev && meta.yearCoverage && meta.queueArchiveFrom != null) {
    const picked = dateBounds(dayKey(selected.at));
    const before = dateBounds(dayKey(picked.from - 1));
    if (before.from >= queueFrom && periodCovered("results", before, meta.coverage)) {
      const history = historicalQueueAt(deals, before.to - 1);
      prev = { at: before.to - 1, ids: history.rows.map(deal => deal.id), uncertain: history.uncertain };
    }
  }
  const priorRecords = prev ? queueRows(prev) : [];
  const uncertain = point => point.uncertain > 0 || point.incomplete;
  const dayTitle = dateFmt(selected.at);
  const groupButton = (label, group, delta, point = selected) => `<button type="button" class="qd-row" ${reg(() => queueDayList(label, point, group))}>
    <span>${esc(label)}</span><b>${fmt(group.length)}</b>${delta == null ? "" : `<small aria-label="Изменение за день: ${queueSigned(delta)}">${queueSigned(delta)}</small>`}</button>`;
  let flow = "";
  if (prev) {
    const before = new Set(prev.ids);
    const after = new Set(selected.ids);
    const entered = records.filter(deal => !before.has(deal.id));
    const left = priorRecords.filter(deal => !after.has(deal.id));
    const flowGroup = (label, rows, sign, reason) => `<div><h4><span>${label}</span><strong>${rows.length ? sign : ""}${fmt(rows.length)}</strong></h4>
      ${queueGroups(rows, reason).map(([name, group]) => groupButton(name, group, null)).join("")}</div>`;
    flow = `<div class="qd-flow">${flowGroup("Вошли в очередь", entered, "+", deal => queueMovementReason(deal, prev.at, true))}
      ${flowGroup("Вышли из очереди", left, "−", deal => queueMovementReason(deal, selected.at, false))}</div>`;
  }
  const stages = queueGroups(records, deal => queueStage(deal, selected.at));
  const priorStages = new Map(queueGroups(priorRecords, deal => queueStage(deal, prev.at)));
  const compare = prev && !uncertain(prev) && !uncertain(selected);
  const ageGroups = queueGroups(records, deal => queueAgeBands.find(([, until]) => queueAge(deal, selected.at) < until)[0]);
  const byAge = new Map(ageGroups);
  const toggle = stages.length > 5 ? `<button type="button" class="link qd-expand" aria-expanded="${model.expanded}" ${reg(() => {
    model.expanded = !model.expanded;
    render();
    document.querySelector(".qd-expand")?.focus({ preventScroll: true });
  })}>${model.expanded ? "Свернуть этапы" : "Все этапы · " + stages.length}</button>` : "";
  return `<div class="qd-detail">
    <div class="qd-head"><div aria-live="polite"><h3>${esc(dayTitle)} · ${fmt(records.length)} в очереди</h3>
      ${prev ? `<p class="note">${queueSigned(records.length - priorRecords.length)} к концу предыдущего дня${compare ? "" : " по восстановленной истории"}</p>` : ""}</div>
      ${trail.length > 1 ? `<div class="qd-steps"><button type="button" class="step" data-qd-prev aria-label="Предыдущий день" ${index === 0 ? "disabled" : ""} ${reg(() => choose(trail[index - 1], "[data-qd-prev]"))}>${ic("left")}</button>
      <button type="button" class="step" data-qd-next aria-label="Следующий день" ${index === trail.length - 1 ? "disabled" : ""} ${reg(() => choose(trail[index + 1], "[data-qd-next]"))}>${ic("right")}</button></div>` : ""}</div>
    <p class="note">${selected.partial ? "Текущий день на " + stamp(selected.at) + " МСК" : selected.queue ? "Сохранённый срез на " + stamp(selected.at) + " МСК" : "Восстановлено по истории CRM"}.${selected.uncertain ? ` Не удалось подтвердить ${fmt(selected.uncertain)} заявок.` : ""}</p>
    ${flow}
    ${records.length ? `<div class="qd-breakdown"><div><h4>По этапам${compare ? " · изменение за день" : ""}</h4>
      ${stages.slice(0, model.expanded ? stages.length : 5).map(([name, group]) => groupButton(name, group, compare ? group.length - (priorStages.get(name)?.length ?? 0) : null)).join("")}
      ${toggle}</div><div><h4>Возраст заявки</h4>${queueAgeBands.filter(([label]) => byAge.has(label)).map(([label]) => groupButton(label, byAge.get(label), null)).join("")}</div></div>
      <button type="button" class="link qd-all" ${reg(() => queueDayList("Все заявки в очереди", selected, records))}>Все заявки в очереди</button>` : `<p class="note">Очередь пуста.</p>`}
    </div>`;
}

document.addEventListener("keydown", event => {
  if (!event.target.matches(".qd-bar") || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const bars = [...event.target.parentElement.children];
  const i = bars.indexOf(event.target);
  const next = { ArrowLeft: Math.max(0, i - 1), ArrowRight: Math.min(bars.length - 1, i + 1), Home: 0, End: bars.length - 1 }[event.key];
  event.preventDefault();
  if (next !== i || bars[i].getAttribute("aria-pressed") !== "true") bars[next].click();
});

const queueStyles = `
#live-queue{gap:8px;padding:12px 16px}
.queue-live-head{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:4px 12px}
.queue-live-total{display:inline-flex;align-items:center;gap:6px;min-height:36px;padding:4px 10px;white-space:nowrap;justify-self:end}
.queue-live-total strong{font-variant-numeric:tabular-nums}
#live-queue .stack{gap:4px}
#live-queue .bar-row{min-height:36px;padding:6px 10px;gap:4px 12px}
#live-queue .bar-row .track{height:4px}
#live-queue .bar-row .alignr{flex-direction:row;align-items:baseline;gap:6px;white-space:nowrap;font-variant-numeric:tabular-nums}
#live-queue .bar-row .alignr b{min-width:3ch}
#live-queue .bar-row .alignr small{min-width:5ch}
@media(max-width:560px){
  #live-queue{padding-inline:12px}
  .queue-live-head{grid-template-columns:minmax(0,1fr) auto;column-gap:8px}
  .queue-live-head .note{grid-column:1/-1;grid-row:2}
  .queue-live-total{grid-column:2;grid-row:1;min-height:44px}
  #live-queue .bar-row{min-height:44px;padding-inline:8px;column-gap:8px}
}
.qd-head{display:flex;align-items:center;justify-content:space-between;gap:8px 14px;flex-wrap:wrap}
.qd-head h2,.qd-head h3,.qd h4{margin:0}
.qd-head p.note{margin:2px 0 0}
.qd-summary{display:flex;flex-wrap:wrap;border-block:1px solid var(--line)}
.qd-summary>div{flex:1 1 105px;padding:8px 12px;display:grid;gap:2px}
.qd-summary>div:first-child{padding-left:0}
.qd-summary>div+div{border-left:1px solid var(--line)}
.qd-summary span,.qd-summary small{font-size:12px;color:var(--mute);font-weight:400}
.qd-summary strong{font-size:22px;line-height:1.2}
.qd-scroll{overflow-x:auto;min-width:0;padding:16px 3px 4px 0}
.qd-graph{height:clamp(116px,20vw,182px);position:relative;margin:0 0 0 33px}
.qd-grid,.qd-bars{position:absolute;inset:0}
.qd-grid{pointer-events:none}
.qd-grid>div{position:absolute;left:0;right:0;border-bottom:1px solid var(--line)}
.qd-grid span{position:absolute;right:calc(100% + 6px);font-size:11px;color:var(--mute);transform:translateY(-50%)}
.qd-bars,.qd-dates{display:flex;gap:clamp(1px,.4vw,6px)}
.qd-bars button{flex:1;min-width:0;padding:0;position:relative}
.qd-bars button:focus-visible{outline:2px solid var(--accent);outline-offset:0;z-index:1}
.qd-column{position:absolute;inset:auto 0 0;height:max(1px,var(--size));border-radius:4px 4px 0 0;background:var(--accent);opacity:.55;pointer-events:none}
.qd-bar[aria-pressed=true] .qd-column{opacity:1}
.qd-value{display:none;pointer-events:none;position:absolute;bottom:calc(max(1px,var(--size)) + 2px);left:50%;transform:translateX(-50%);background:var(--panel);font-size:12px;padding:0 2px;border-radius:3px}
.qd-bar[aria-pressed=true] .qd-value,.qd-bar:focus-visible .qd-value{display:block}
@media (hover:hover){
  .qd-bar:hover{z-index:2}
  .qd-bar:hover .qd-column{opacity:.8}
  .qd-bar:hover .qd-value{display:block}
}
.qd-dates{margin:2px 0 0 33px;color:var(--mute);font-size:11px}
.qd-dates span{flex:1;min-width:0;text-align:center;display:flex;justify-content:center;white-space:nowrap}
.qd-dates span:first-child{justify-content:flex-start}
.qd-dates span:last-child{justify-content:flex-end}
.qd-detail{border-top:1px solid var(--line);padding-top:12px;display:grid;gap:9px}
.qd-steps{display:flex;gap:5px}
.qd-steps .step:disabled{opacity:.35}
.qd-flow,.qd-breakdown{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.qd-flow>div{padding:8px 12px;background:var(--panel2);border-radius:10px}
.qd h4{font-size:14px;line-height:1.35;padding:5px 0}
.qd-flow h4{display:flex;gap:4px;justify-content:space-between;align-items:center}
.qd-flow h4 strong{font-size:18px;white-space:nowrap}
.qd-row{width:100%;min-height:37px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:center;text-align:left;font-size:13px;padding:5px 0;border-top:1px solid var(--line)}
.qd-row:hover{color:var(--accent)}
.qd-row:has(small){grid-template-columns:minmax(0,1fr) auto 3ch}
.qd-row small{text-align:right;color:var(--mute)}
.qd-expand,.qd-all{justify-self:start;min-height:36px}
.queue-day-list{display:grid;gap:8px}
.queue-day-list label{display:grid;gap:5px;color:var(--mute);font-size:13px}
.queue-day-list .queue-search{width:100%;max-width:none;font-size:16px}
.queue-list-row{display:flex;justify-content:space-between;gap:8px;align-items:center;border-top:1px solid var(--line);padding:6px 0}
.queue-list-row button{display:grid;gap:2px;text-align:left;min-height:36px}
.queue-list-row span{font-size:12px;color:var(--mute)}
.queue-list-row a{min-height:36px;display:inline-flex;align-items:center;white-space:nowrap}
@media(max-width:520px){
  .qd-summary>div{flex-basis:68px;padding-inline:6px}.qd-summary strong{font-size:20px}.qd-summary small{display:block}
  .qd-extra-date{visibility:hidden}.qd-breakdown{grid-template-columns:1fr;gap:8px}
  .qd-flow{gap:6px}.qd-flow>div{padding-inline:7px}.qd-flow h4{font-size:12px}
  .qd-flow h4 strong{font-size:16px}.qd-row{min-height:42px}
}
`;

function queueReport() {
  const current = `<style>${queueStyles}</style>` + liveQueue();
  if (!meta.queueComplete) return current + empty("История очереди прочитана не полностью.");
  const period = bounds();
  if (period.from >= period.cut) return current + uncovered();
  const key = `${period.from}/${period.cut}`;
  if (dailyQueueState.key !== key) {
    const history = meta.yearCoverage ? dailyQueueHistory(deals, period, tz, builtAt)
      : archivedQueue().filter(point => point.at >= period.from && point.at < period.cut);
    const trail = history.map(point => {
      const saved = meta.queueDays?.[dayKey(point.at)];
      if (point.partial || !Array.isArray(saved?.queue) || saved.at > point.at || point.at - saved.at > 10 * 60000) return point;
      return {...point,at:saved.at,queue:saved.queue,ids:saved.queue.map(row=>row.id),uncertain:0};
    });
    if (!meta.yearCoverage && period.cut === builtAt && dayKey(builtAt) === dayKey(builtAt - 1)) {
      trail.push({ at: builtAt, ids: queueAt(deals, builtAt).map(deal => deal.id), partial: true });
    }
    Object.assign(dailyQueueState, { key, trail, at: null, cleared: false, expanded: false });
  }
  const { trail } = dailyQueueState;
  return current + (trail.length ? dailyQueueChart(trail) : empty("За выбранные даты нет срезов очереди."));
}
function liveQueue() {
  requestSla();
  const snapshot = currentSlaSnapshot;
  const live = Array.isArray(snapshot?.queue);
  const at = live ? snapshot.at : builtAt;
  const rows = live ? snapshot.queue : meta.queueComplete ? queueAt(deals,builtAt) : null;
  const rowsDialog = (name, deals) => show(name,stamp(at),deals.map(deal =>
    `<div class="dlgrow" data-queue-id="${Number(deal.id)}"><span><a href="https://mansband.amocrm.ru/leads/detail/${Number(deal.id)}" target="_blank" rel="noopener">Сделка №${Number(deal.id)}</a><br>${esc(deal.stage)}</span><strong>Создана ${stamp(deal.created)}</strong></div>`
  ).join("") || empty("Открытых сделок нет."));
  if (!rows) return '<section id="live-queue" class="panel"><h2>Открытые сделки</h2><p class="note">Срез недоступен.</p></section>';
  const label = live ? "Данные на" : "Последний годовой срез на";
  const byStage = queueGroups(rows, deal => deal.stage || "Этап не установлен");
  return `<section id="live-queue" class="panel">
    <div class="queue-live-head">
      <h2>Открытые сделки</h2>
      <p class="note">${label} ${stamp(at)} МСК${snapshot?.stale ? " · обновление задержано" : ""}</p>
      <button type="button" class="link queue-live-total" ${reg(() => rowsDialog("Открытые сделки", rows))}>
        <span>Всего</span><strong>${fmt(rows.length)}</strong>
      </button>
    </div>
    ${byStage.length ? `<div class="stack">${byStage.map(([name, records]) =>
      barRow(name, records.length, rows.length, () => rowsDialog(name, records))).join("")}</div>` : ""}
  </section>`;
}
function uncovered() { return `<div class="empty"><strong>Этот период в срезе не собран</strong>Доступен период ${esc(coveragePeriod.label)}.</div>`; }
function render() {
  for (const panel of app.querySelectorAll("details[data-panel]")) {
    if (panel.open) closedPanels.delete(panel.dataset.panel);
    else closedPanels.add(panel.dataset.panel);
  }
  actions.clear();
  document.body.classList.toggle("hub", page === "home");
  document.body.classList.toggle("report", page !== "home");
  const inCrm = ["quality", "general", "effect"].includes(page);
  const report = inCrm || ["log", "queue"].includes(page);
  const crumbs = embedded ? "" : `<nav class="crumbs" aria-label="Путь раздела"><span>Касса</span>${ic("right")}${page === "home" ? "<b>Статистика</b>" : `<button data-page="home">Статистика</button>${ic("right")}<b>${titles[page]}</b>`}</nav>`;
  const content = meta.callsOnly && page !== "quality" ? () => empty("Срез CRM недоступен. Звонки доступны в разделе «Качество».") : { home, quality: qualityReport, general: generalReport, effect: () => funnelReport(false), log: () => funnelReport(true), queue: queueReport }[page];
  app.innerHTML = crumbs + `<header class="intro"><h1>${titles[page]}</h1></header>` +
    (inCrm ? `<nav class="subnav" aria-label="Отчёты CRM">${[["general", "Общая статистика"], ["quality", "Качество"], ["effect", "Эффективность"]].map(([key, label]) => `<button data-page="${key}" ${page === key ? 'aria-current="page"' : ""}>${label}</button>`).join("")}</nav>` : "") +
    (report ? toolbar() : "") + content() + `<footer class="footer"><div class="flex">
      ${page === "quality" ? "" : `<button type="button" class="link" id="reading-guide" ${reg(showReadingGuide)}>Как читать</button>`}
    </div><span>${stamp(builtAt)} МСК</span></footer>`;
  if (page === "queue") {
    const chart = app.querySelector(".qd-scroll");
    const selected = chart?.querySelector('.qd-bar[tabindex="0"]');
    if (selected) chart.scrollLeft = selected.getBoundingClientRect().left - chart.getBoundingClientRect().left - chart.clientWidth / 2;
  }
  document.title = titles[page] + " · MANSBAND";
  placeFilterMenu();
  if (state.reasonFocus) {
    const search = document.querySelector(".reason-search");
    if (search) { search.focus(); const caret = Math.min(state.reasonCaret ?? search.value.length, search.value.length); search.setSelectionRange(caret, caret); }
    state.reasonFocus = false;
  }
}
render();
