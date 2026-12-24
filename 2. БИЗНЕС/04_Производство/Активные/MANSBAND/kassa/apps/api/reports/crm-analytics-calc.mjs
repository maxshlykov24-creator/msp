// Расчёт статистики CRM и логистики MANSBAND.
// Пустые поля не достраиваются. Чекбокс «Целевой» число не меняет.

export const SALES = 9601214;
export const OFFLINE = 11482373;
export const ONLINE = 11482377;
export const REPORT_PIPELINES = [SALES, OFFLINE, ONLINE];
export const DIGEST_PIPELINES = [9601214, 9601246, 10730010, 11482373, 11482377, 11482381, 11482385];
export const WON = 142;
export const LOST = 143;
export const TEST_TAG = "ТЕСТ НЕ ОТПРАВЛЯТЬ";
export const SPAM = "Спам";
export const DUPLICATE_REASON = "Сдвоенная заявка";

export const FIELD_NAMES = {
  3434463: "Дата Взято в работу",
  3434465: "Дата Квалификация",
  3796755: "Целевой",
  3781223: "Источник",
  3134043: "Источник (техническое)",
  3134039: "Тип клиента",
  3134051: "Причина провала",
  3169911: "Сертификат действителен До",
  3279145: "Переход на след. этап до",
  3382311: "Дата встречи",
  3185681: "Примерная дата встречи / отправки",
  3815335: "Актуально до (обещание)",
  3810739: "Отложка до",
  3815337: "Аренда от",
  3322895: "Аренда до",
  3134989: "План. дата оплаты",
};

export const STAGE_DATE_FIELDS = {
  "Дано обещание": 3815335,
  "Товар отложен": 3810739,
  "Встреча назначена": 3382311,
  "Аренда оплачена": 3815337,
  "В аренде": 3322895,
  "Счет выставлен": 3134989,
  "Сертификат оплачен": 3169911,
};

// SLA MANSBAND. Все времена — миллисекунды Unix. Календарные границы — Москва.
export const SLA_PIPELINES = [SALES, OFFLINE, ONLINE, 11482381, 11482385];
const SLA_DAY = 86400000;
export const SLA_STAGES = {
  "Новая заявка": "new", "Взято в работу": "qualify", "Дано обещание": "promise",
  "Хочет прийти": "wants_visit", "Хочет заказать": "wants_order", "Встреча назначена": "meeting",
  "Ждет товар": "transfer", "Товар в магазине": "reserve", "Товар отложен": "hold",
  "Передан на сборку": "assembly", "Собран": "courier", "Отправлен": "shipped",
  "Доставлен": "pickup", "Не выкуплен": "not_purchased", "В аренде": "rental", "Сертификат оплачен": "certificate",
};

export function slaMidnight(ms, offset = 0) {
  const d = zonedParts(ms, "Europe/Moscow");
  return Date.UTC(d.y, d.m - 1, d.d + offset, -3);
}

// A date field is usable only with one real value; old placeholders predate 2020.
export function slaDate(lead, id) {
  const values = lead.custom_fields_values?.filter(f => f.field_id === id).flatMap(f => f.values || []);
  if (values?.length !== 1) return null;
  const ms = unixDate(values[0].value);
  return ms >= Date.UTC(2020, 0, 1, -3) ? slaMidnight(ms) : null;
}

// Times in this function are milliseconds. The bridge reports due times in seconds.
export function reminderControl({rule, date, now, changed, jobs, enabled, stale}) {
  const meeting = rule === "legacy-meeting_today";
  const paid = rule === "legacy-paid_hold";
  if (!date) return {reason:paid ? "Уточни дату окончания отложки" : "Уточни дату встречи"};
  const target = new Date(date+3*3600000).toISOString().slice(0,10);
  const due = slaMidnight(date, meeting ? 0 : paid ? -3 : 1) + (meeting || paid ? 600 : 630)*60000;
  const j = jobs.find(row=>row.rule===rule && row.date===target);
  if (j && ["sent","delivered"].includes(j.state)) return {wait:true};
  if (now >= slaMidnight(due,1) && !paid) return {wait:true};
  if (j && ["pending","inflight","uncertain"].includes(j.state)) {
    if (j.state!=="uncertain" && now < due + 5*60000) return {wait:true};
    return {reason:"Отправка не подтверждена. Проверь переписку, до проверки не повторяй"};
  }
  if (enabled && !enabled.includes(rule)) return {reason:"Автошаблон выключен. Проверь переписку"};
  if (j && j.due*1000!==due) return {reason:"Плановое время отличается от согласованного. Проверь расписание"};
  if (changed>due && !paid) return {reason:"Дата или этап изменились после времени напоминания. Проверь переписку"};
  if (j?.reason) return {reason:j.reason};
  if (j && j.state!=="ready") return {reason:"Напоминание не отправлено. Проверь причину в журнале"};
  if (stale) return {reason:"Нет свежего отчёта от сервиса напоминаний. До проверки не повторяй"};
  if (now<due || (!j && now<due+5*60000)) return {wait:true};
  if (!j) return {reason:paid && changed>due ? "Отложка оформлена или изменена позже срока напоминания за три дня" :
    "В очереди нет напоминания на эту дату. Проверь переписку и журнал"};
  if (now<=due+(meeting ? 30 : 5)*60000) return {wait:true};
  return {reason:"Напоминание задержано. Проверь журнал и переписку, до проверки не повторяй"};
}

export function holdControl(lead, link) {
  const type = fieldValue(lead,3810737);
  if (!["Бесплатная","Платная"].includes(type)) return "Уточни вид отложки";
  const date = slaDate(lead,3810739);
  if (!date) return "Уточни дату окончания отложки";
  if (link && link.until!==new Date(date+3*3600000).toISOString().slice(0,10)) return "Сверь срок отложки в кассе и amoCRM";
  if (type==="Платная") return "";
  const shop = String(fieldValue(lead,3158921) || "").toLowerCase().trim();
  if (!["на бауманской","на пятницкой"].includes(shop)) return "Уточни магазин у консультанта и заполни адрес в amoCRM";
  if (!link || link.mirror || fieldValue(lead,3825941)!=="https://mansband-kassa.ru/#board/all/all/"+link.number)
    return "Проверь наличие отложки в кассе. Ссылка в сделке не подтверждает оформление резерва";
  if (shop!==link.store?.toLowerCase()) return "Сверь магазин заявки в кассе и amoCRM";
  return "";
}

export function stageSla(lead, stage, entered, options = {}) {
  const dayEnd = (ms, more = 0) => slaMidnight(ms, more + 1) - 1000;
  const key = SLA_PIPELINES.includes(lead.pipeline_id) ? SLA_STAGES[stage] : null;
  const date = id => slaDate(lead, id);
  const out = { key: key || null, due: null, tasks: [], missing: [] };
  const action = (kind, due, start = entered) => {
    if (Number.isFinite(due) && Number.isFinite(start)) out.tasks.push({kind, due, start});
  };
  if (!key) {
    const field = STAGE_DATE_FIELDS[stage] || 3279145;
    const value = date(field);
    if (value) out.due = dayEnd(value);
    else if (field !== 3279145) out.missing.push(FIELD_NAMES[field]);
    return out;
  }
  if (!Number.isFinite(entered)) { out.missing.push("Время входа на этап"); return out; }
  const inDays = days => entered + days * SLA_DAY;
  const dated = field => {
    const value = date(field);
    if (value == null) out.missing.push(FIELD_NAMES[field]);
    return value;
  };
  const dateLimit = (field, days) => {
    const value = dated(field);
    out.due = inDays(days);
    action(key, value ? Math.min(out.due, dayEnd(value)) : out.due);
  };
  if (key === "new") {
    const h = zonedParts(entered, "Europe/Moscow").hh;
    const start = h < 10 || h >= 23 ? slaMidnight(entered, h >= 23 ? 1 : 0) + 10 * 3600000 : entered;
    out.due = start + 15 * 60000; action(key, out.due);
  } else if (key === "wants_visit" || key === "wants_order") {
    dateLimit(3185681, key === "wants_visit" ? 30 : 14);
  } else if (key === "promise" || key === "hold") {
    const value = dated(key === "hold" ? 3810739 : 3815335);
    const holdType = fieldValue(lead, 3810737);
    const paid = options.holdType ?? holdType;
    if (key === "hold" && !["Платная", "Бесплатная"].includes(paid)) out.missing.push("Вид отложки");
    const cap = key === "hold" && paid === "Бесплатная" ? dayEnd(entered, 1) : dayEnd(entered, 7);
    out.due = value ? dayEnd(value) : key === "promise" || ["Платная", "Бесплатная"].includes(paid) ? cap : null;
    if (value && out.due > cap && ((key === "hold" && paid === "Бесплатная") || entered >= (options.since ?? Infinity))) {
      out.due = cap;
      out.missing.push("Дата новой договорённости превышает норматив");
    }
    action(key, out.due);
    if (value && out.due > cap) action("agreement_control", cap, slaMidnight(cap) + 10 * 3600000);
  } else if (key === "meeting") {
    const value = dated(3382311);
    out.due = value ? dayEnd(value, 3) : inDays(14);
    action("meeting_reminder", value ? Math.min(dayEnd(value), inDays(14)) : inDays(14));
    if (value) action("visit_followup", dayEnd(value, 2), slaMidnight(value, 2) + 10 * 3600000);
  } else if (key === "rental" || key === "certificate") {
    const value = dated(key === "rental" ? 3322895 : 3169911) ?? options.verifiedDate;
    if (Number.isFinite(value)) {
      out.missing = [];
      out.due = dayEnd(value);
      action(key, out.due, slaMidnight(value) + 10 * 3600000);
    }
  } else {
    const days = {qualify: 2, transfer: 4, assembly: 1, shipped: 7, pickup: 7, not_purchased: 7};
    out.due = key === "reserve" || key === "courier" ? dayEnd(entered, key === "courier" ? 1 : 0) : inDays(days[key]);
    action(key, out.due);
  }
  return out;
}

const EFFECT = {
  off: ["Взято в работу", "Дано обещание", "Хочет прийти", "Ждет товар", "Товар в магазине", "Товар отложен", "Встреча назначена"],
  on: ["Взято в работу", "Дано обещание", "Хочет заказать", "Ждет товар", "Товар в магазине", "Товар отложен", "Передан на сборку"],
};
const LOGISTICS = {
  off: ["Дано обещание", "Ждет товар", "Товар в магазине"],
  on: ["Дано обещание", "Ждет товар", "Товар в магазине", "Передан на сборку", "Собран", "Отправлен", "Доставлен"],
};

export const QUALITY_SOURCES = {
  response: { available: false, reason: "Журнал сообщений Wazzup в этот срез не вошёл." },
};

export function acceptance(input) {
  const blockers = [];
  if (input.fieldProblems?.length) blockers.push("Имена полей amo не совпали с формулами");
  if (!input.eventsAvailable) blockers.push("События amo не прочитаны");
  if (!input.tasksAvailable) blockers.push("Задачи amo не прочитаны");
  if (!input.timezoneConfirmed) blockers.push("Часовой пояс аккаунта amo не прочитан");
  if (!input.weekStartConfirmed) blockers.push("Первый день недели в аккаунте amo не прочитан");
  if (!input.reopenVerified) blockers.push("Повторное открытие не проверено на живой сделке");
  if (input.partial) blockers.push("Выборка amo оборвалась");
  if (input.discrepancies) blockers.push("Есть расхождения с фильтром amo");
  if (input.checkboxCount) blockers.push("Чекбокс «Целевой» расходится с датой взятия в работу");
  if (input.kassa === "mismatch") blockers.push("Касса за эту неделю расходится с amo");
  else if (input.kassa !== "checked") blockers.push("Касса за эту неделю не сверена");
  return { accepted: blockers.length === 0, blockers };
}

/** Полный поиск без события не блокирует бейдж. Оборванный поиск и неснятый closed_at блокируют. */
export function reopenGate({ scanComplete, found, closedAtCleared }) {
  if (!scanComplete) return { verified: false, note: "Поиск повторного открытия оборвался, правило не проверено" };
  if (!found) return { verified: true, note: "За закрытую неделю повторного открытия не было" };
  if (closedAtCleared) return { verified: true, note: "Повторно открытая сделка выпала из закрытых: closed_at пуст" };
  return { verified: false, note: "После выхода из успеха карточка не совпала с правилом" };
}

export function kassaStatus(readOk, cases) {
  if (!readOk) return "unavailable";
  const empty = !cases.onlyKassa.length && !cases.closedOpen.length && !cases.amoMissing.length && !cases.closedLost?.length;
  return empty ? "checked" : "mismatch";
}

function successInstant(sale) {
  if (sale.completedAt != null) {
    const direct = typeof sale.completedAt === "number" ? sale.completedAt : Date.parse(sale.completedAt);
    if (Number.isFinite(direct)) return direct;
  }
  const company = sale.kind === "company" && sale.stage === "Товар выдан" && sale.issued === true;
  const pattern = company ? /→ Успех|→ Товар выдан|товар выдан/i : /→ Успех/;
  const stamp = [...(sale.history ?? [])].reverse().find((row) => pattern.test(row.action ?? ""))?.at;
  const at = typeof stamp === "number" ? stamp : Date.parse(stamp ?? "");
  return Number.isFinite(at) ? at : null;
}

/** Успех кассы за неделю. Открытая отложка, провал, тест и непроведённое зеркало сюда не входят. */
export function isKassaWeekSuccess(sale, from, to) {
  if (!sale || sale.isTest) return false;
  if (typeof sale.id === "string" && sale.id.startsWith("amo-")) {
    const paid = sale.paid ?? 0;
    const paidLine = (sale.payments ?? []).some((payment) => payment.amount > 0);
    if (paid <= 0 && !paidLine && !sale.localPostedAt && !sale.msOrderId && !sale.msDemandId) return false;
  }
  const success = sale.stage === "Успех" || (sale.kind === "company" && sale.stage === "Товар выдан" && sale.issued === true);
  if (!success) return false;
  const at = successInstant(sale);
  return at != null && at >= from && at < to;
}

export function kassaComparableSale(sale) {
  const at = successInstant(sale);
  if (at == null) return null;
  const lead = sale.amoLeadId == null || sale.amoLeadId === "" ? null : Number(sale.amoLeadId);
  return {
    number: Number(sale.number),
    amoLeadId: Number.isInteger(lead) ? lead : null,
    isTest: false,
    completedAt: at,
  };
}

/** Номер из ссылки кассы. Id сделки amo номером не становится, потолка в миллион нет. */
export function kassaNumberFromLink(link, leadId) {
  const numberMatch = typeof link === "string" ? link.match(/#board\/all\/all\/(\d+)/) : null;
  const number = numberMatch ? Number(numberMatch[1]) : null;
  return Number.isInteger(number) && number > 0 && number !== Number(leadId) ? number : null;
}

export const DICTIONARY = [
  { id: "all", name: "Все заявки", period: "Результаты: дата закрытия. Источники: дата создания.", source: "amoCRM", empty: "Ноль, если выборка пуста." },
  { id: "target", name: "Целевые", period: "Та же когорта.", source: "Дата Взято в работу 3434463 либо успех к границе периода.", empty: "Пустая дата не считается целевой. Чекбокс 3796755 не используется." },
  { id: "qual", name: "Квалы", period: "Та же когорта.", source: "Дата Квалификация 3434465 либо успех. Провал «Спам» квалом не считается.", empty: "Пустая дата не дорисовывается из истории этапов." },
  { id: "success", name: "Успех", period: "Результаты: текущий успех и дата закрытия. Источники: успех на конец периода по событиям.", source: "Статус 142.", empty: "Неполная история в источниках даёт «исход неизвестен», не текущий успех." },
  { id: "fail", name: "Провал", period: "Как у успеха.", source: "Статус 143 и причина 3134051.", empty: "Пустая причина остаётся «причина не указана»." },
  { id: "overdueTasks", name: "Просроченные задачи", period: "Задачи сделок, закрытых в периоде, включая уже выполненные.", source: "complete_till и updated_at выполненной задачи. Срок раньше 10:00 МСК считается с 10:00 этих суток, срок с 23:00 считается со следующих 10:00. Отдельного времени выполнения amo не отдаёт.", empty: "Нет задач — ноль. Не путать с открытыми задачами на сейчас." },
  { id: "overdueStages", name: "Просроченные этапы", period: "Закрытые в периоде, только сохранившийся срок.", source: "Поля STAGE_DATE_FIELDS и задачи. Поле 3279145 для прошлого этапа не используется.", empty: "Нет сохранённого срока — строка «срок не сохранился», не просрочка." },
  { id: "digest", name: "Сейчас просрочено", period: "Открытые сделки и задачи на момент среза.", source: "Те же правила, что ежедневная сводка моста, календарь Москвы.", empty: "Пропуски сводки показываются отдельно и не добиваются." },
  { id: "response", name: "Среднее время ответа", period: "Сделки, закрытые в выбранном периоде.", source: "Сообщения Wazzup за 90 дней до начала недели и до среза: от первого входящего в серии до исходящего сообщения, отметки «Не требует ответа» или закрытия беседы. В среднее входят минуты с 10:00 до 23:00 МСК, каждый день. С 23:00 до 10:00 счёт стоит. Звонки и прочие каналы не входят.", empty: "Нет пары входящее и ответ: прочерк, не ноль. Неотвеченная серия в среднее не входит." },
];

export function canonicalStage(name) {
  return String(name ?? "").replaceAll("Счёт", "Счет");
}

export function catalogProblems(fields) {
  const byId = new Map(fields.map((field) => [field.id, field.name]));
  const problems = [];
  for (const [id, name] of Object.entries(FIELD_NAMES)) {
    const live = byId.get(Number(id));
    if (live !== name) problems.push(`${id}: в каталоге «${live ?? "нет поля"}», ожидалось «${name}»`);
  }
  return problems;
}

export function liveStageNames(pipelines) {
  const names = new Set();
  for (const pipeline of pipelines) {
    if (!REPORT_PIPELINES.includes(pipeline.id)) continue;
    for (const status of pipeline._embedded?.statuses ?? []) names.add(canonicalStage(status.name));
  }
  return names;
}

export function chain(kind, lane, liveNames) {
  const source = (kind === "logistics" ? LOGISTICS : EFFECT)[lane] ?? [];
  const ordered = [...liveNames];
  const goods = ordered.filter((name) => name === "Товар в пути" || name === "Ждет товар");
  const used = new Set();
  const stages = [];
  for (const name of source) {
    const found = name === "Ждет товар" ? goods : (liveNames.has(name) ? [name] : []);
    for (const stage of found) {
      if (used.has(stage)) continue;
      used.add(stage);
      stages.push(stage);
    }
  }
  return stages;
}

const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const zonedFormatters = new Map();
export function zonedParts(ms, timeZone) {
  let formatter = zonedFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
    });
    zonedFormatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(ms).map((part) => [part.type, part.value]));
  return {
    y: Number(parts.year), m: Number(parts.month), d: Number(parts.day),
    hh: Number(parts.hour), mm: Number(parts.minute), ss: Number(parts.second),
    weekday: WEEKDAY[parts.weekday],
  };
}

export function zonedTimeToUtc(y, m, d, hh, mm, ss, timeZone) {
  let utc = Date.UTC(y, m - 1, d, hh, mm, ss);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const zone = zonedParts(utc, timeZone);
    const got = Date.UTC(zone.y, zone.m - 1, zone.d, zone.hh, zone.mm, zone.ss);
    const want = Date.UTC(y, m - 1, d, hh, mm, ss);
    if (got === want) return utc;
    utc += want - got;
  }
  return utc;
}

function addDays(y, m, d, days) {
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

export function periodBounds(kind, anchorMs, nowMs, timeZone, weekStartsOn = 1) {
  const zone = zonedParts(anchorMs, timeZone);
  let start = { y: zone.y, m: zone.m, d: zone.d };
  if (kind === "week") start = addDays(zone.y, zone.m, zone.d, -((zone.weekday - weekStartsOn + 7) % 7));
  if (kind === "month") start = { y: zone.y, m: zone.m, d: 1 };
  if (kind === "year") start = { y: zone.y, m: 1, d: 1 };
  const end = kind === "day" ? addDays(start.y, start.m, start.d, 1)
    : kind === "week" ? addDays(start.y, start.m, start.d, 7)
    : kind === "month" ? (start.m === 12 ? { y: start.y + 1, m: 1, d: 1 } : { y: start.y, m: start.m + 1, d: 1 })
    : { y: start.y + 1, m: 1, d: 1 };
  const from = zonedTimeToUtc(start.y, start.m, start.d, 0, 0, 0, timeZone);
  const to = zonedTimeToUtc(end.y, end.m, end.d, 0, 0, 0, timeZone);
  return { from, to, cut: Math.min(to, nowMs) };
}

function unixDate(value) {
  if (typeof value === "boolean" || value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number > 10_000_000_000 ? number : number * 1000;
}

function fieldValue(lead, fieldId) {
  const field = (lead.custom_fields_values ?? []).find((item) => item.field_id === fieldId);
  const value = field?.values?.[0]?.value;
  if (value && typeof value === "object") return value.value ?? value.enum ?? null;
  return value ?? null;
}

function calendarDay(ms, timeZone) {
  const zone = zonedParts(ms, timeZone);
  return zone.y * 10000 + zone.m * 100 + zone.d;
}

export function normalizeLead(lead, users, extras = {}) {
  const tags = lead._embedded?.tags ?? [];
  const test = tags.some((tag) => String(tag.name ?? "").trim().toUpperCase() === TEST_TAG) || extras.kassaTest === true;
  const statusId = Number(lead.status_id);
  const result = statusId === WON ? "Успех" : statusId === LOST ? "Провал" : null;
  const closed = result ? unixDate(lead.closed_at) : null;
  const pipelineId = Number(lead.pipeline_id);
  const type = String(fieldValue(lead, 3134039) ?? "");
  const typeLane = type === "Оффлайн" ? "off" : type === "Онлайн" ? "on" : "unknown";
  const pipelineLane = pipelineId === OFFLINE ? "off" : pipelineId === ONLINE ? "on" : null;
  const lane = pipelineLane ?? typeLane;
  const laneConflict = pipelineLane != null && typeLane !== "unknown" && pipelineLane !== typeLane;
  const source = String(fieldValue(lead, 3781223) ?? "").trim();
  const technical = String(fieldValue(lead, 3134043) ?? "").trim();
  const reasonValue = fieldValue(lead, 3134051);
  const reason = result === "Провал" ? (String(reasonValue ?? "").trim() || "Причина не указана") : null;
  const history = (extras.history ?? []).map((event) => ({ stage: canonicalStage(event.stage), at: event.at, ...(Number.isInteger(event.pipelineId) ? { pipelineId: event.pipelineId } : {}) }))
    .filter((event) => event.stage && Number.isFinite(event.at))
    .sort((a, b) => a.at - b.at);
  const checkbox = fieldValue(lead, 3796755);
  const ownerId = Number(lead.responsible_user_id);
  return {
    id: Number(lead.id),
    created: unixDate(lead.created_at) ?? 0,
    closed,
    result,
    pipelineId,
    stage: canonicalStage(extras.stage ?? ""),
    lane: laneConflict ? "unknown" : lane,
    laneConflict,
    source: source || "Не указан",
    sourceTechnical: technical || null,
    sourceConflict: Boolean(source && technical && source !== technical),
    touch: extras.touch ?? "unknown",
    takenAt: unixDate(fieldValue(lead, 3434463)),
    qualAt: unixDate(fieldValue(lead, 3434465)),
    targetFlag: checkbox == null || checkbox === "" ? null : checkbox === true || checkbox === 1 || checkbox === "1",
    reason,
    history,
    historyComplete: extras.historyComplete === true,
    tasks: extras.tasks ?? [],
    ...(extras.tasksComplete === undefined ? {} : { tasksComplete: extras.tasksComplete }),
    stageDue: stageDue(lead, extras.stage),
    stageDues: stageDues(lead),
    fallbackDue: unixDate(fieldValue(lead, 3279145)),
    test,
    kassaNumber: extras.kassaNumber ?? null,
    unsorted: extras.unsorted === true,
    duplicate: reason === DUPLICATE_REASON,
    ownerId: ownerId || 0,
    owner: users.get(ownerId) ?? (ownerId ? `Сотрудник ${ownerId}` : "Не указан"),
    messages: Array.isArray(extras.messages)
      ? extras.messages.flatMap((item) => {
          if (!item || !Number.isFinite(Number(item.at))) return [];
          if (item.dir !== "in" && item.dir !== "out" && item.dir !== "dismiss") return [];
          const message = { at: Number(item.at), dir: item.dir };
          if (item.dir !== "in") message.authorId = Number(item.authorId) || 0;
          const talk = Number(item.talk);
          if (Number.isFinite(talk) && talk > 0) message.talk = talk;
          if (item.dir === "dismiss") message.reason = item.reason === "closed" ? "closed" : "no_reply";
          return [message];
        })
      : null,
  };
}

function readDue(lead, fieldId) {
  const due = unixDate(fieldValue(lead, fieldId));
  if (due == null) return null;
  if ((fieldId === 3382311 || fieldId === 3185681) && calendarDay(due, "Europe/Moscow") < 20200101) return null;
  return due;
}

function stageDue(lead, stage) {
  const name = canonicalStage(stage ?? "");
  const fieldId = STAGE_DATE_FIELDS[name];
  if (!fieldId) return null;
  const due = readDue(lead, fieldId);
  return due == null ? null : { stage: name, due, fieldId, dateOnly: true };
}

function stageDues(lead) {
  const dues = {};
  for (const [stage, fieldId] of Object.entries(STAGE_DATE_FIELDS)) {
    const due = readDue(lead, fieldId);
    if (due != null) dues[stage] = { stage, due, fieldId, dateOnly: true };
  }
  return dues;
}

export function successBy(deal, at) {
  if (!deal.historyComplete) return null;
  const stage = [...deal.history].reverse().find((event) => event.at <= at)?.stage ?? "";
  if (stage === "Успех") return true;
  if (stage === "Провал") return false;
  return null;
}

export function isTarget(deal, at, mode) {
  if (mode === "results") return deal.result === "Успех" || (deal.takenAt != null && deal.takenAt <= at);
  const success = successBy(deal, at);
  if (success === true) return true;
  return deal.takenAt != null && deal.takenAt <= at;
}

export function isQual(deal, at, mode) {
  if (mode === "results") {
    if (deal.result === "Успех") return true;
    if (deal.result === "Провал" && deal.reason === SPAM) return false;
    return deal.qualAt != null && deal.qualAt <= at;
  }
  if (successBy(deal, at) === true) return true;
  if (deal.qualAt == null || deal.qualAt > at) return false;
  if (deal.result === "Провал" && deal.reason === SPAM && deal.closed != null && deal.closed <= at) return false;
  return true;
}

export function outcomeAt(deal, at) {
  if (!deal.historyComplete) return "unknown";
  const success = successBy(deal, at);
  if (success === true) return "Успех";
  if (success === false) return "Провал";
  return "В работе";
}

/** Исход сделки относительно конца периода. В режиме результатов закрытые в периоде берутся по полю результата, как карточки успеха и провала. */
export function dealOutcome(deal, mode, bounds) {
  if (mode === "results") {
    if (deal.closed != null && deal.closed >= bounds.from && deal.closed < bounds.cut && deal.result === "Успех") return "success";
    if (deal.closed != null && deal.closed >= bounds.from && deal.closed < bounds.cut && deal.result === "Провал") return "fail";
    if (deal.created < bounds.cut && (deal.closed == null || deal.closed >= bounds.cut)) return "open";
    return "unknown";
  }
  const outcome = outcomeAt(deal, bounds.cut - 1);
  if (outcome === "Успех") return "success";
  if (outcome === "Провал") return "fail";
  if (outcome === "В работе") return "open";
  return "unknown";
}

export function failReason(deal) {
  const name = String(deal.reason ?? "").replace(/\s+/g, " ").trim();
  return name || "Причина не указана";
}

/** У успешной и открытой сделки причины провала нет, даже если в карточке осталось значение. */
export function reasonAt(deal, outcome, period) {
  return outcome === "fail" && deal.result === "Провал" && deal.closed != null && deal.closed < period.cut
    ? failReason(deal) : "Причина не указана";
}

/** Пустой набор причин значит «все». «В работе» добавляет сделки, открытые на конец периода, и снимается вместе с галочкой. */
export function restrictDeals(rows, openRows, mode, bounds, filters = {}) {
  const selected = filters.outcomes instanceof Set ? filters.outcomes : new Set(filters.outcomes ?? ["success", "fail", "open"]);
  const reasonSet = filters.reasons instanceof Set ? filters.reasons : new Set([...(filters.reasons ?? [])].map((name) => String(name).replace(/\s+/g, " ").trim()));
  if (selected.size === 0) return [];
  const allOn = selected.has("success") && selected.has("fail") && selected.has("open");
  const pool = rows.slice();
  if (selected.has("open")) {
    const ids = new Set(pool.map((deal) => deal.id));
    for (const deal of openRows ?? []) {
      if (ids.has(deal.id)) continue;
      ids.add(deal.id);
      pool.push(deal);
    }
  }
  return pool.filter((deal) => {
    const outcome = dealOutcome(deal, mode, bounds);
    if (outcome === "unknown" ? !allOn : !selected.has(outcome)) return false;
    if (!reasonSet.size) return true;
    const matches = reasonSet.has(reasonAt(deal, outcome, bounds));
    return filters.reasonMode === "exclude" ? !matches : matches;
  });
}

export function cohort(deals, mode, bounds, filters = {}) {
  return deals.filter((deal) => {
    if (deal.test || !REPORT_PIPELINES.includes(deal.pipelineId)) return false;
    if (filters.touch && filters.touch !== "*" && deal.touch !== filters.touch) return false;
    if (filters.source && filters.source !== "*" && deal.source !== filters.source) return false;
    if (filters.lane && filters.lane !== "*" && deal.lane !== filters.lane) return false;
    if (mode === "results") return deal.closed != null && deal.result != null && deal.closed >= bounds.from && deal.closed < bounds.cut;
    return deal.created >= bounds.from && deal.created < bounds.cut;
  });
}

export function general(deals, mode, bounds, filters = {}) {
  const rows = filters.ready ? deals : cohort(deals, mode, bounds, filters);
  const groups = { all: rows, target: [], qual: [], success: [], fail: [], unknown: [] };
  const at = bounds.cut - 1;
  for (const deal of rows) {
    const outcome = dealOutcome(deal, mode, bounds);
    if (outcome === "success") groups.success.push(deal);
    else if (outcome === "fail") groups.fail.push(deal);
    else if (outcome === "unknown") groups.unknown.push(deal);
    if (outcome === "success" || (deal.takenAt != null && deal.takenAt <= at)) groups.target.push(deal);
    const spam = outcome === "fail" && deal.reason === SPAM && deal.closed != null && deal.closed <= at;
    if (outcome === "success" || (!spam && deal.qualAt != null && deal.qualAt <= at)) groups.qual.push(deal);
  }
  return groups;
}

// Use the same filtered cohort and historical outcome as the visible cards.
export function qualifiedOutcome(groups, key) {
  const qualified = new Set(groups.qual.map(deal => deal.id));
  return groups[key].filter(deal => qualified.has(deal.id));
}

// Quality receives filtered results. A successful sale can count as a qual
// without timestamps, but it cannot supply missing transition times.
export function processingTimes(rows, period, manager) {
  const samples = { target: [], qualification: [], result: [], cycle: [] };
  const minute = ms => Math.floor(ms / 60000);
  for (const deal of rows) {
    if (manager !== "all" && deal.ownerId !== manager) continue;
    const { created, closed, takenAt, qualAt } = deal;
    const outcome = dealOutcome(deal, "results", period);
    if (outcome !== "success" && outcome !== "fail") continue;
    if (!Number.isFinite(created) || created <= 0 || !Number.isFinite(closed) || closed < created) continue;
    samples.cycle.push({ deal, ms: closed - created });

    // amoCRM records these fields to the minute, creation/closure to the second.
    const within = ms => Number.isFinite(ms) && ms < period.cut &&
      minute(created) <= minute(ms) && minute(ms) <= minute(closed);
    const target = within(takenAt);
    const qual = within(qualAt) && isQual(deal, period.cut - 1, "results");
    if (target && qual && minute(qualAt) < minute(takenAt)) continue;
    if (target) samples.target.push({ deal, ms: (minute(takenAt) - minute(created)) * 60000 });
    if (target && qual) samples.qualification.push({ deal, ms: (minute(qualAt) - minute(takenAt)) * 60000 });
    if (qual) samples.result.push({ deal, ms: (minute(closed) - minute(qualAt)) * 60000 });
  }
  return Object.fromEntries(Object.entries(samples).map(([key, entries]) => {
    const total = entries.reduce((sum, entry) => sum + entry.ms, 0);
    return [key, { entries, total, mean: entries.length ? total / entries.length : null }];
  }));
}

export function qualOutsideTarget(groups, mode, bounds) {
  const targetIds = new Set(groups.target.map((deal) => deal.id));
  return groups.qual.filter((deal) => !targetIds.has(deal.id) && !(mode === "results" && deal.result === "Успех") && successBy(deal, bounds.cut - 1) !== true);
}

export function checkboxDisagreements(deals) {
  return deals.filter((deal) => {
    if (deal.test || !REPORT_PIPELINES.includes(deal.pipelineId)) return false;
    const byDate = deal.result === "Успех" || deal.takenAt != null;
    if (deal.targetFlag == null) return false;
    return deal.targetFlag !== byDate;
  });
}

/** Срок вне 10:00–23:00 сдвигается к началу ближайшего рабочего окна. Ночные часы до открытия не делают задачу просроченной. */
export function workingDue(ms, timeZone = "Europe/Moscow") {
  if (!Number.isFinite(ms)) return ms;
  const zone = zonedParts(ms, timeZone);
  if (zone.hh >= 10 && zone.hh < 23) return ms;
  if (zone.hh < 10) return zonedTimeToUtc(zone.y, zone.m, zone.d, 10, 0, 0, timeZone);
  const next = addDays(zone.y, zone.m, zone.d, 1);
  return zonedTimeToUtc(next.y, next.m, next.d, 10, 0, 0, timeZone);
}

function taskOverdue(task, closed, timeZone, asOf) {
  if (Number.isFinite(asOf) && task.createdAt > asOf) return false;
  const done = task.done;
  const limit = Number.isFinite(asOf) ? Math.min(done ?? asOf, asOf) : done ?? closed;
  if (limit == null || !Number.isFinite(task.due)) return false;
  if(task.slaExact || Number.isFinite(asOf) && (task.done==null || task.done>asOf))
    return Math.floor(task.due/1000)<Math.floor(limit/1000);
  return workingDue(task.due,timeZone)<limit;
}

export function overdueTasks(rows, timeZone = "Europe/Moscow", asOf) {
  const records = [];
  for (const deal of rows) {
    for (const task of deal.tasks) records.push({ deal, task, overdue: taskOverdue(task, deal.closed, timeZone, asOf) });
  }
  return records.filter((record) => record.overdue);
}

export function isReportStage(event) {
  return event.pipelineId == null || REPORT_PIPELINES.includes(event.pipelineId);
}

export function overdueStages(rows, nowMs) {
  const overdue = [];
  const missing = [];
  for (const deal of rows) {
    if (!deal.historyComplete) {
      missing.push({ deal, stage: deal.stage || "История неполная" });
      continue;
    }
    for (let index = 0; index < deal.history.length; index += 1) {
      const event = deal.history[index];
      if (event.at > nowMs || !isReportStage(event) || event.stage === "Успех" || event.stage === "Провал") continue;
      const until = Math.min(deal.history[index + 1]?.at ?? deal.closed ?? nowMs, nowMs);
      const due = deal.stageDues?.[event.stage] ?? null;
      if (!due || due.fieldId === 3279145 || deal.history.some((other, pos) => pos !== index && other.stage === event.stage)) {
        missing.push({ deal, stage: event.stage });
        continue;
      }
      const dueDay = calendarDay(due.due, "Europe/Moscow");
      const exitDay = calendarDay(until, "Europe/Moscow");
      if (exitDay > dueDay) overdue.push({ deal, stage: event.stage, due: due.due, until });
    }
  }
  return { overdue, missing };
}

export function digestOverdue(deals, nowMs) {
  const tasks = [];
  const stages = [];
  const missingDates = [];
  const unavailableTasks = [];
  for (const deal of deals) {
    if (deal.test || !DIGEST_PIPELINES.includes(deal.pipelineId)) continue;
    for (const task of deal.tasks) {
      if (task.done != null) continue;
      if (task.leadMissing) unavailableTasks.push(task.id);
      else if (task.due < nowMs) tasks.push({ deal, task });
    }
    if (deal.result != null || !deal.stage || deal.unsorted || deal.stage === "Неразобранное") continue;
    const fieldId = STAGE_DATE_FIELDS[deal.stage] ?? 3279145;
    const due = fieldId === deal.stageDue?.fieldId ? deal.stageDue.due : (fieldId === 3279145 ? deal.fallbackDue ?? null : null);
    if (due == null || calendarDay(due, "Europe/Moscow") < 20200101) {
      if (fieldId !== 3279145) missingDates.push(deal.id);
      continue;
    }
    if (calendarDay(due, "Europe/Moscow") < calendarDay(nowMs, "Europe/Moscow")) stages.push({ deal, due });
  }
  return { tasks, stages, missingDates, unavailableTasks };
}

export function funnel(rows, stages, before = Infinity, lane = null) {
  const goal = stages.at(-1) ?? "";
  const known = new Set(stages);
  const inChain = (event) => event.at < before && isReportStage(event) && known.has(event.stage) &&
    (lane == null || event.pipelineId !== (lane === "off" ? ONLINE : OFFLINE));
  const analysis = stages.map((stage) => {
    const visited = rows.filter((deal) => deal.historyComplete && deal.history.some((event) => inChain(event) && event.stage === stage));
    const hit = visited.filter((deal) => {
      const first = deal.history.find((event) => inChain(event) && event.stage === stage);
      return deal.history.some((event) => inChain(event) && event.stage === goal && event.at >= first.at);
    });
    return { stage, visited, hit, missed: visited.filter((deal) => !hit.includes(deal)) };
  });
  const incomplete = rows.filter((deal) => !deal.historyComplete);
  const remainder = rows.filter((deal) => deal.historyComplete && !deal.history.some((event) => inChain(event)));
  return { goal, analysis, remainder, incomplete };
}

// Интервал этапа кончается при следующем переходе, в том числе в другую воронку.
export function logisticsFunnel(deals, lane, stages, period, selection = "presence") {
  const goal = LOGISTICS[lane].at(-1);
  const start = LOGISTICS[lane][0];
  const analysis = stages.map(stage => ({ stage, visited: [], hit: [], missed: [] }));
  const known = new Set(stages);
  const closedOnly = selection === "closed";
  const unassigned = [];
  const samples = [];
  for (const deal of deals) {
    if (deal.test || deal.created >= period.cut || (deal.closed != null && deal.closed < period.from)) continue;
    if (closedOnly && (!REPORT_PIPELINES.includes(deal.pipelineId) || deal.closed == null || deal.closed >= period.cut)) continue;
    const visited = new Set();
    const reached = new Set();
    let unknownChannel = false;
    let startedAt = null;
    let hours = null;
    for (const [index, event] of deal.history.entries()) {
      if (event.at >= period.cut) break;
      if (!known.has(event.stage)) continue;
      const pipeline = event.pipelineId ?? deal.pipelineId;
      if (!REPORT_PIPELINES.includes(pipeline)) continue;
      // В «Продажах» сборка и доставка однозначно относятся к онлайн-маршруту.
      const shipping = LOGISTICS.on.includes(event.stage) && !LOGISTICS.off.includes(event.stage);
      const eventLane = pipeline === SALES ? (shipping ? "on" : deal.lane) : (pipeline === ONLINE ? "on" : "off");
      const entered = event.at >= period.from;
      const leftAt = deal.history[index + 1]?.at ?? deal.closed ?? period.cut;
      const present = closedOnly ? deal.historyComplete : entered || (deal.historyComplete && leftAt > period.from);
      if (eventLane === "unknown" && present) unknownChannel = true;
      if (eventLane !== lane) continue;
      if (deal.historyComplete && event.stage === start && startedAt == null) startedAt = event.at;
      if (!present) continue;
      visited.add(event.stage);
      if (event.stage === goal) {
        for (const stage of visited) reached.add(stage);
        if ((closedOnly || entered) && startedAt != null && hours == null) hours = (event.at - startedAt) / 3600000;
      }
    }
    for (const row of analysis) {
      if (!visited.has(row.stage)) continue;
      row.visited.push(deal);
      (reached.has(row.stage) ? row.hit : row.missed).push(deal);
    }
    if (unknownChannel) unassigned.push(deal);
    if (hours != null) samples.push({ id: deal.id, hours });
  }
  return { goal, analysis, unassigned, speed: medianSampleHours(samples) };
}

export function queueAt(deals, at) {
  return deals.filter((deal) => !deal.test && REPORT_PIPELINES.includes(deal.pipelineId) && deal.created <= at && (deal.closed == null || deal.closed > at));
}

// At historical cuts, use the actual lifecycle, including reopened deals.
export function historicalQueueAt(deals, at) {
  const rows = [];
  let uncertain = 0;
  for (const deal of deals) {
    if (deal.test || !REPORT_PIPELINES.includes(deal.pipelineId) || deal.created > at) continue;
    const history = deal.historyComplete ? deal.history.findLast(event => event.at <= at) : null;
    if (!history?.stage || history.pipelineId == null) {
      if (deal.closed == null || deal.closed > at) uncertain += 1;
      continue;
    }
    if (isReportStage(history) && history.stage !== "Успех" && history.stage !== "Провал") rows.push(deal);
  }
  return { rows, uncertain };
}

export function dailyQueueHistory(deals, bounds, timeZone, snapshotAt = null) {
  const start = zonedParts(bounds.from, timeZone);
  const points = [];
  let dayStart = bounds.from;
  for (let offset = 1; dayStart < bounds.cut; offset += 1) {
    const day = addDays(start.y, start.m, start.d, offset);
    const next = zonedTimeToUtc(day.y, day.m, day.d, 0, 0, 0, timeZone);
    const at = next - 1;
    if (at >= bounds.cut) {
      if (snapshotAt === bounds.cut) {
        points.push({ at: snapshotAt, ids: queueAt(deals, snapshotAt).map(deal => deal.id), partial: true });
      }
      break;
    }
    const { rows, uncertain } = historicalQueueAt(deals, at);
    points.push({ at, ids: rows.map(deal => deal.id), uncertain });
    dayStart = next;
  }
  return points;
}

/** Этап на момент времени. Пустая строка, если история оборвана: текущий этап карточки сюда не подставляется. */
export function stageAt(deal, at) {
  if (!deal?.historyComplete || !deal.history?.length) return "";
  let stage = "";
  for (const event of deal.history) {
    if (event.at <= at && event.stage) stage = event.stage;
  }
  return stage;
}

/** Начало суток, с которых хватает закрытых сделок для queueHistory. */
export function queueArchiveStart(nowMs, timeZone, days = 14) {
  const today = zonedParts(nowMs, timeZone);
  const day = addDays(today.y, today.m, today.d, -days);
  return zonedTimeToUtc(day.y, day.m, day.d, 0, 0, 0, timeZone);
}

export function queueHistory(deals, nowMs, timeZone, days = 14) {
  const today = zonedParts(nowMs, timeZone);
  const points = [];
  for (let index = days; index >= 1; index -= 1) {
    const day = addDays(today.y, today.m, today.d, -index);
    const next = addDays(day.y, day.m, day.d, 1);
    const at = zonedTimeToUtc(next.y, next.m, next.d, 0, 0, 0, timeZone) - 1;
    const rows = queueAt(deals, at);
    points.push({ at, ids: rows.map((deal) => deal.id), incomplete: rows.some((deal) => !deal.historyComplete) });
  }
  return points;
}

export function periodCovered(mode, bounds, coverage) {
  if (!coverage?.complete) return false;
  const from = mode === "results" ? coverage.closedFrom : coverage.createdFrom;
  const to = mode === "results" ? coverage.closedTo : coverage.createdTo;
  return Number.isFinite(from) && Number.isFinite(to) && bounds.from < bounds.cut && bounds.from >= from && bounds.cut <= to;
}

export function kassaCases(crmDeals, sales, from, to) {
  const crm = new Map(crmDeals.map((deal) => [deal.id, deal]));
  const onlyKassa = [];
  const closedOpen = [];
  const closedLost = [];
  const amoMissing = [];
  for (const sale of sales) {
    if (sale.isTest) continue;
    const at = sale.completedAt ?? sale.createdAt;
    if (at == null || at < from || at >= to) continue;
    if (sale.amoLeadId == null) {
      onlyKassa.push(sale.number);
      continue;
    }
    const deal = crm.get(sale.amoLeadId);
    if (deal?.test) continue;
    if (!deal) amoMissing.push({ number: sale.number, leadId: sale.amoLeadId });
    else if (deal.result === "Провал") closedLost.push({ number: sale.number, leadId: sale.amoLeadId });
    else if (deal.result == null) closedOpen.push({ number: sale.number, leadId: sale.amoLeadId });
  }
  return { onlyKassa, closedOpen, closedLost, amoMissing };
}

function shiftDay(y, m, d) {
  const date = new Date(Date.UTC(y, m - 1, d + 1));
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

/** Минуты внутри 10:00–23:00. С 23:00 до 10:00 интервал не растёт и продолжается на следующий день. */
export function workingMinutes(fromMs, toMs, timeZone = "Europe/Moscow") {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return 0;
  const end = zonedParts(toMs, timeZone);
  let cursor = zonedParts(fromMs, timeZone);
  let total = 0;
  while (true) {
    const open = zonedTimeToUtc(cursor.y, cursor.m, cursor.d, 10, 0, 0, timeZone);
    const close = zonedTimeToUtc(cursor.y, cursor.m, cursor.d, 23, 0, 0, timeZone);
    const sliceFrom = Math.max(fromMs, open);
    const sliceTo = Math.min(toMs, close);
    if (sliceTo > sliceFrom) total += (sliceTo - sliceFrom) / 60000;
    if (cursor.y === end.y && cursor.m === end.m && cursor.d === end.d) break;
    cursor = shiftDay(cursor.y, cursor.m, cursor.d);
  }
  return total;
}

function matchesManager(manager, id) {
  return manager.ids ? manager.ids.has(id) : manager.id === id;
}

/** Минуты до ответа Wazzup внутри рабочего окна. Повторные входящие в той же серии таймер не сбрасывают. Исходящее без вопроса не считается. Отметка «не требует ответа» и закрытие беседы заканчивают серию в этот момент. */
export function wazzupReplies(messages, timeZone = "Europe/Moscow", manager = null) {
  const usable = [...(messages ?? [])].filter((item) => item && (item.dir === "in" || item.dir === "out" || item.dir === "dismiss") && Number.isFinite(item.at));
  const groups = new Map();
  for (const message of usable) {
    const key = Number.isFinite(message.talk) ? message.talk : 0;
    const list = groups.get(key) ?? [];
    list.push(message);
    groups.set(key, list);
  }
  const series = [];
  const waiting = [];
  const order = { in: 0, out: 1, dismiss: 2 };
  for (const list of groups.values()) {
    const sorted = list.sort((a, b) => a.at - b.at || (order[a.dir] ?? 9) - (order[b.dir] ?? 9));
    const authors = new Map();
    if (manager) {
      // amoCRM timestamps have one-second precision. Tied authors cannot be ranked.
      for (const msg of sorted) {
        if (msg.dir !== "out") continue;
        const id = msg.authorId || 0;
        authors.set(msg.at, authors.has(msg.at) && authors.get(msg.at) !== id ? 0 : id);
      }
    }
    let open = null;
    for (const message of sorted) {
      if (message.dir === "in") {
        if (open == null) open = message.at;
      } else if (open != null) {
        const close = message.dir === "out" ? "reply" : (message.reason === "closed" ? "closed" : "no_reply");
        // Close the incoming series even when someone else answered it.
        if (!manager || (message.at >= manager.from && (close === "reply"
          ? matchesManager(manager, authors.get(message.at))
          : manager.includeDismissals || matchesManager(manager, message.authorId)))) {
          series.push({ from: open, to: message.at, minutes: workingMinutes(open, message.at, timeZone), close });
        }
        open = null;
      }
    }
    if (open != null && (!manager || manager.ownsDeal)) waiting.push(open);
  }
  series.sort((a, b) => a.from - b.from);
  waiting.sort((a, b) => a - b);
  return { minutes: series.map((item) => item.minutes), series, pending: waiting.length, pendingFrom: waiting[0] ?? null, waiting };
}

export function responseSummary(deals, timeZone = "Europe/Moscow", manager = null) {
  const minutes = [];
  const answered = [];
  let pending = 0;
  for (const deal of deals) {
    if (!Array.isArray(deal.messages)) continue;
    const stat = wazzupReplies(deal.messages, timeZone, manager && { ...manager, ownsDeal: matchesManager(manager, deal.ownerId) });
    pending += stat.pending;
    if (!stat.minutes.length) continue;
    minutes.push(...stat.minutes);
    answered.push(deal);
  }
  return {
    mean: minutes.length ? minutes.reduce((sum, value) => sum + value, 0) / minutes.length : null,
    count: minutes.length,
    pending,
    deals: answered,
  };
}

/** Порог для проверки: не ниже часа в рабочее время и выше типичного максимума по сделкам периода. */
export function slowReplyCutoff(dealMaxMinutes) {
  const values = dealMaxMinutes.filter((value) => Number.isFinite(value));
  if (!values.length) return 60;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.max(60, mean * 1.5);
}

/** Сделки с ответом Wazzup: по среднему времени серии, от большего к меньшему. */
export function replyAudit(deals, timeZone = "Europe/Moscow", manager = null) {
  const rows = [];
  for (const deal of deals) {
    if (!Array.isArray(deal.messages)) continue;
    const stat = wazzupReplies(deal.messages, timeZone, manager && { ...manager, ownsDeal: matchesManager(manager, deal.ownerId) });
    if (!stat.series.length && !stat.pending) continue;
    const minutes = stat.series.map((item) => item.minutes);
    const max = minutes.length ? Math.max(...minutes) : null;
    const mean = minutes.length ? minutes.reduce((sum, value) => sum + value, 0) / minutes.length : null;
    const at = stat.series.reduce((latest, item) => (item.minutes === max && item.to > latest ? item.to : latest), 0);
    rows.push({ deal, stat, max, mean, at, pending: stat.pending > 0 });
  }
  const cutoff = slowReplyCutoff(rows.map((row) => row.max).filter((value) => value != null));
  const rank = (row) => row.mean ?? Number.NEGATIVE_INFINITY;
  rows.sort((a, b) => rank(b) - rank(a) || (b.max ?? -1) - (a.max ?? -1) || a.deal.id - b.deal.id);
  const slow = rows.filter((row) => row.pending || (row.max != null && row.max >= cutoff));
  return { cutoff, rows, slow: slow.map((row) => row.deal), all: rows.map((row) => row.deal) };
}

export function medianHours(rows, stages) {
  const start = stages[0];
  const goal = stages.at(-1);
  if (!start || !goal) return { hours: null, ids: [] };
  const samples = [];
  for (const deal of rows) {
    if (!deal.historyComplete) continue;
    const from = deal.history.find((event) => isReportStage(event) && event.stage === start);
    const to = from && deal.history.find((event) => isReportStage(event) && event.stage === goal && event.at >= from.at);
    if (from && to) samples.push({ id: deal.id, hours: (to.at - from.at) / 3600000 });
  }
  return medianSampleHours(samples);
}

export function callbackMetrics(snapshot, period, owner) {
  const cutoff = Math.min(snapshot.through, period.cut - 1);
  const rows = snapshot.rows.filter(row => row.at >= period.from && row.at < period.cut && (row.settledAt ?? row.at) <= cutoff &&
    (owner === "all" || row.owner === owner));
  const timely = (row, event) => event != null && event.at <= cutoff && event.at <= row.due;
  return {
    missed: rows,
    attempted: rows.filter(row => timely(row, row.attempt)),
    reached: rows.filter(row => timely(row, row.reached) && (row.reached.connectedAt ?? row.reached.at) <= cutoff &&
      (row.reached.connectedAt ?? row.reached.at) <= row.due),
    pending: rows.filter(row => !timely(row, row.attempt) && row.due >= cutoff),
    expired: rows.filter(row => !timely(row, row.attempt) && row.due < cutoff),
    unassigned: rows.filter(row => !row.owner || row.ambiguous || row.reviewAt <= cutoff),
    cutoff,
  };
}

function medianSampleHours(samples) {
  samples.sort((a, b) => a.hours - b.hours);
  if (!samples.length) return { hours: null, ids: [] };
  const mid = Math.floor(samples.length / 2);
  const hours = samples.length % 2 ? samples[mid].hours : (samples[mid - 1].hours + samples[mid].hours) / 2;
  return { hours, ids: samples.map((sample) => sample.id) };
}

/** Figures shown on the landing page, using the same cohorts as the detailed reports. */
export function overviewFigures({ meta, deals }) {
  const at = Date.parse(meta.builtAt);
  const { from, to } = meta.week;
  const period = { from, to, cut: Math.min(to, at) };
  const closed = periodCovered("results", period, meta.coverage)
    ? cohort(deals, "results", period, {}).length : null;
  const week = periodBounds("week", at - 1, at, meta.timeZone, meta.weekStartsOn);
  const logCovered = periodCovered("results", week, meta.coverage);
  const stages = chain("logistics", "on", new Set(meta.liveStages));
  const shipped = logCovered ? logisticsFunnel(deals, "on", stages, week)
    .analysis.find(row => row.stage === "Отправлен")?.visited.length : null;
  const archive = Number(meta.queueArchiveFrom);
  const trail = meta.queueComplete && Number.isFinite(archive)
    ? queueHistory(deals, at, meta.timeZone).filter(point => point.at >= archive).map(point => point.ids.length) : [];
  return { closed, shipped: shipped ?? null, logCovered, logFrom: week.from,
    queue: meta.queueComplete ? queueAt(deals, at).length : null, trail };
}
