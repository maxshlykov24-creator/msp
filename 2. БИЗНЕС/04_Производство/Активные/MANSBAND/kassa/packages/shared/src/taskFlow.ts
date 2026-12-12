import type { BoardDeal } from "./pricing.js";
import { settledItems, cartLineTotal, isTestDeal } from "./pricing.js";
import type { Deal, DealKind, Task, TaskAssigneeRole, TaskKind, User } from "./types.js";

/** Продажа сохраняет вид на этапах обещания, доставки в магазин и резерва. */
export const HOLD_DEAL_KINDS: DealKind[] = ["sale", "company", "rental", "deferred", "promise"];
export const HOLD_STAGES = ["Дано обещание", "Ждет товар", "Товар в пути", "Товар в магазине", "Товар отложен"];
export const AUTOMATIC_HOLD_STAGES = ["Товар в пути", "Товар отложен"];
export function isHoldStage(stage: string): boolean { return HOLD_STAGES.includes(stage); }
export const PAID_HOLD_MINIMUM = 3000;
export function isPaidHold(paid: number): boolean { return paid >= PAID_HOLD_MINIMUM; }
export function canCancelMoney(deal: Pick<Deal, "kind" | "stage" | "paid" | "moneyCancellation">): boolean {
  if (deal.moneyCancellation) return true;
  if (["rental", "deferred", "cert_plastic", "cert_digital"].includes(deal.kind)) return deal.paid > 0;
  return HOLD_DEAL_KINDS.includes(deal.kind) && deal.stage === "Товар отложен" && isPaidHold(deal.paid);
}

export function taskDeadline(task: {kind: string; metadata?: Record<string, unknown> | null}): string {
  const explicit = task.metadata?.dueDate;
  if (typeof explicit === "string" && /^\d{4}-\d{2}-\d{2}$/.test(explicit)) return explicit;
  const until = task.metadata?.reservedUntil;
  if (!["reserve_call", "unreserve"].includes(task.kind) || typeof until !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(until)) return "";
  const day = new Date(until + "T12:00:00Z");
  if (!Number.isFinite(day.getTime())) return "";
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

export function stageTaskDeadline(kind: string, entryMs: number): Record<string, string> {
  const local = new Date(entryMs + 3 * 3600000);
  const end = (days: number) => Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + days + 1, -3) - 1000;
  let due: number;
  switch (kind) {
    case "movement": due = entryMs + 4 * 86400000; break;
    case "assemble_cdek": due = entryMs + 86400000; break;
    case "reserve": due = end(0); break;
    case "call_courier": due = end(1); break;
    default: return {};
  }
  return { dueAt: new Date(due).toISOString(), dueDate: new Date(due + 3 * 3600000).toISOString().slice(0, 10) };
}

export function taskDueLabel(task: {kind:string; metadata?:Record<string,unknown>|null}): string {
  const exact = task.metadata?.dueAt;
  if (typeof exact === "string" && Number.isFinite(Date.parse(exact))) {
    return new Intl.DateTimeFormat("ru-RU", {timeZone:"Europe/Moscow", day:"2-digit", month:"2-digit", year:"numeric", hour:"2-digit", minute:"2-digit"}).format(Date.parse(exact));
  }
  return taskDeadline(task).split("-").reverse().join(".");
}

export function isTaskOverdue(task: {kind:string; status:string; metadata?:Record<string,unknown>|null}, today: string, at = Date.now()): boolean {
  if (task.status !== "pending") return false;
  const exact = task.metadata?.dueAt;
  if (typeof exact === "string" && Number.isFinite(Date.parse(exact))) return Math.floor(at / 1000) > Math.floor(Date.parse(exact) / 1000);
  const due = taskDeadline(task);
  return !!due && due < today;
}

export function newAgreementError(deal: Pick<Deal, "stage" | "kind" | "paid" | "actualUntil" | "reservedUntil" | "deferredUntil">, prior?: Pick<Deal, "stage" | "actualUntil" | "reservedUntil" | "deferredUntil">): string | null {
  const promise = deal.stage === "Дано обещание";
  if (!promise && deal.stage !== "Товар отложен") return null;
  const until = promise ? deal.actualUntil : deal.reservedUntil || deal.deferredUntil;
  const saved = promise ? prior?.actualUntil : prior?.reservedUntil || prior?.deferredUntil;
  if (!until || (prior?.stage === deal.stage && until === saved)) return null;
  const paid = promise || isPaidHold(deal.paid ?? 0);
  const limit = paid ? defaultPromiseUntil() : defaultHoldUntil(0);
  if (until.slice(0, 10) <= limit) return null;
  return paid ? "Срок новой договорённости — до семи дней" : "Бесплатная отложка действует до конца следующего дня";
}

export function holdPaymentError(paid: number): string | null {
  return paid > 0 && !isPaidHold(paid) ? "Для платной отложки внесите не менее 3 000 ₽" : null;
}
export function defaultPromiseUntil(today?: string): string { return defaultHoldUntil(PAID_HOLD_MINIMUM, today); }
export function defaultHoldUntil(paid: number, today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(new Date())): string {
  const date = new Date(`${today}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + (isPaidHold(paid) ? 7 : 1));
  return date.toISOString().slice(0, 10);
}

/** Заявки, у которых срок «Отложка до» считается от оплаты. */
export const RESERVE_UNTIL_KINDS: DealKind[] = ["sale", "company", "rental", "deferred", "exchange"];

/** Оплата есть, но заказ ею не закрыт. */
export function isPartialPayment(paid: number, total: number): boolean {
  return paid > 0 && total > paid;
}

/**
 * Срок «Отложка до» при сохранении.
 * Оплата от 3 000 ₽ — выбранная дата или семь дней.
 * Без оплаты и не «Успех» — уже сохранённая дата или следующий день.
 * Полная оплата и пустой заказ срок не назначают.
 */
export function reserveUntilForSave(input: {
  paid: number;
  total: number;
  stage?: string;
  chosen?: string;
  today?: string;
}): string | undefined {
  if ((input.stage ?? "") === "Успех") return undefined;
  const chosen = (input.chosen ?? "").slice(0, 10);
  const hasChosen = /^\d{4}-\d{2}-\d{2}$/.test(chosen);
  if (holdPaymentError(input.paid)) return undefined;
  if (isPaidHold(input.paid) && (isPartialPayment(input.paid, input.total) || input.stage === "Товар отложен")) {
    return hasChosen ? chosen : defaultHoldUntil(input.paid, input.today);
  }
  if (input.paid <= 0) {
    if (input.total <= 0) return hasChosen ? chosen : undefined;
    return hasChosen ? chosen : defaultHoldUntil(0, input.today);
  }
  return undefined;
}

/**
 * Что писать в amo в поля «Отложка» и «Отложка до».
 * Частичная оплата от 3 000 ₽ — платная отложка, даже до этапа «Товар отложен».
 * Этап «Товар отложен» без оплаты — бесплатная. Полная оплата тип отложки не ставит.
 */
export function amoOtlozhka(deal: {
  paid?: number;
  total?: number;
  stage?: string;
  reservedUntil?: string;
  today?: string;
}): { kind: "Платная" | "Бесплатная" | null; until: string | null } {
  const paid = deal.paid ?? 0;
  const total = deal.total ?? 0;
  const partial = isPartialPayment(paid, total) && isPaidHold(paid);
  const stageHold = deal.stage === "Товар отложен";
  const stored = (deal.reservedUntil ?? "").slice(0, 10);
  const hasStored = /^\d{4}-\d{2}-\d{2}$/.test(stored);
  if (holdPaymentError(paid)) return { kind: null, until: null };
  if (!partial && !stageHold) return { kind: null, until: hasStored ? stored : null };
  return {
    kind: isPaidHold(paid) ? "Платная" : "Бесплатная",
    until: hasStored ? stored : defaultHoldUntil(paid, deal.today),
  };
}

export function holdStageError(deal: Pick<Deal, "kind" | "stage" | "comment" | "actualUntil" | "reservedUntil" | "deferredUntil" | "companyName" | "items"> & { paid?: number }): string | null {
  if (!HOLD_DEAL_KINDS.includes(deal.kind) || !isHoldStage(deal.stage)) return null;
  if (deal.stage === "Дано обещание") {
    if (!deal.comment?.trim()) return "Для обещания нужен комментарий";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deal.actualUntil || "")) return "Укажите, до какого числа актуально обещание";
  }
  if (deal.kind === "company" && !deal.companyName?.trim()) return "Укажите наименование компании";
  if (deal.kind === "company" && !deal.items.length) return "Укажите товары компании";
  if (deal.stage === "Товар отложен" && holdPaymentError(deal.paid ?? 0)) return holdPaymentError(deal.paid ?? 0);
  if (deal.stage === "Товар отложен" && !/^\d{4}-\d{2}-\d{2}$/.test(deal.reservedUntil || deal.deferredUntil || "")) return "Укажите срок отложки";
  return null;
}

const DATE_YMD = /^\d{4}-\d{2}-\d{2}$/;

/** Этапы, на которых нужна примерная дата встречи или заказа. */
export function isApproxDateStage(stage: string): boolean {
  return stage === "Хочет прийти" || stage === "Хочет заказать";
}

/** Обязательные даты этапов. Пустая строка даты не проходит. */
export function stageDateError(deal: { stage?: string; meetingDate?: string; approxMeetingDate?: string }): string | null {
  const stage = deal.stage ?? "";
  if (isApproxDateStage(stage) && !DATE_YMD.test(deal.approxMeetingDate || "")) {
    return "Укажите примерную дату встречи или заказа";
  }
  if (stage === "Встреча назначена" && !DATE_YMD.test((deal.meetingDate || "").slice(0, 10))) {
    return "Укажите дату встречи";
  }
  return null;
}

export type BoardTask = Pick<Task, "dealNumber" | "kind" | "status" | "assigneeRole" | "store" | "metadata" | "completedAt">;

/** Открытая заявка с истёкшим календарным сроком. Сегодня ещё не просрочка. */
export function isDealOverdue(deal: BoardDeal, today: string, tasks: readonly BoardTask[] = []): boolean {
  if (["Успех", "Провал", "Не слив"].includes(deal.stage)) return false;
  if (deal.moneyCancellation || (deal.kind === "rental" && (deal.rentalReturnedAt || ["returned", "closed"].includes(deal.rentalStatus ?? "")))) return false;
  const deadline = deal.stage === "Дано обещание" ? deal.actualUntil
    : deal.stage === "Товар отложен" ? (deal.reservedUntil || deal.deferredUntil)
    : isHoldStage(deal.stage) ? undefined
    : deal.kind === "rental" ? deal.rentalTo
    : deal.validUntil;
  if (!deadline || deadline.slice(0, 10) >= today) return false;
  if (deal.stage !== "Товар отложен" || deal.paid !== 0) return true;

  // Снятие относится к конкретному сроку. Повторная отложка в тот же день
  // остаётся открытой, пока сотрудник снова не вернёт товар на полку.
  let releasedAt = 0;
  let reservedAt = 0;
  for (const task of tasks) {
    if (task.dealNumber !== deal.number || task.metadata?.reservedUntil !== deadline || task.status === "cancelled") continue;
    if (task.kind !== "unreserve" && task.kind !== "reserve") continue;
    if (task.status === "pending") return true;
    const completedAt = Date.parse(task.completedAt ?? "");
    if (!Number.isFinite(completedAt)) continue;
    if (task.kind === "unreserve") releasedAt = Math.max(releasedAt, completedAt);
    else reservedAt = Math.max(reservedAt, completedAt);
  }
  return releasedAt <= reservedAt;
}

/** Ответственный в заявке или в незакрытой задаче; руководители видят всё. */
export function isDealRelevantToUser(deal: BoardDeal, user: User | null, tasks: readonly BoardTask[]): boolean {
  if (!user) return false;
  if (user.role === "admin" || user.role === "rop") return true;
  const sameName = (value?: string) => !!value?.trim() && value.trim().toLowerCase() === user.name.trim().toLowerCase();
  if (sameName(deal.consultant) || sameName(deal.callManager)) return true;
  const role = user.role === "seller" ? "consultant" : user.role;
  return tasks.some((task) => {
    if (task.dealNumber !== deal.number || task.status !== "pending") return false;
    // Обещание видит тот, на кого оно поставлено, а не вся очередь магазина.
    if (task.kind === "defect_sticker") return task.metadata?.assigneeUserId === user.id;
    if (task.kind === "promise_follow") {
      const assigned = typeof task.metadata?.assigneeName === "string" ? task.metadata.assigneeName : "";
      return sameName(assigned);
    }
    return task.assigneeRole === role
      && (role !== "consultant" || (!!user.store && task.store === user.store));
  });
}

/**
 * Формула задачи (созвон 05.08.2026, п.7–9): откуда появляется задача → кому
 * прилетает → что внутри → куда переходит заявка после выполнения.
 *
 * Этот реестр — единственный источник правды. По нему работает движок задач на
 * бэкенде (`services/taskFlow.ts`), подписи в очередях на фронте и документ
 * «ФОРМУЛА_ЗАДАЧ.md» для владельца. Добавляя вид задачи, правь только здесь.
 */

export type TaskTriggerSource =
  /** Заявку создали (этап роли не важен). */
  | "deal_created"
  /** Заявка встала на конкретный этап. */
  | "stage"
  /** Вышел срок в заявке (например «Резерв до»). */
  | "overdue"
  /** Предыдущая задача цепочки закрыта. */
  | "task_done"
  /** Только руками из карточки заявки или экрана очередей. */
  | "manual";

export interface TaskFlowRule {
  kind: TaskKind;
  /** Название задачи в очереди и в документе. */
  label: string;
  /** Подпись кнопки завершения («Готово», «Отправлено», «Принял»). */
  actionLabel: string;
  trigger: {
    source: TaskTriggerSource;
    /** Виды заявок, из которых задача рождается. Пусто — любой вид. */
    dealKinds?: DealKind[];
    /** Этап заявки для `source: "stage"`. */
    stage?: string;
    /** Поле заявки с датой, по просрочке которой рождается задача. */
    overdueField?: "reservedUntil" | "deferredUntil";
    /** Задача-предшественник для `source: "task_done"`. */
    afterKind?: TaskKind;
    /** Человеческая формулировка «откуда» — идёт в UI и документ. */
    description: string;
  };
  /**
   * Кому прилетает. `source_warehouse` — логисту, если товар едет с центрального
   * склада, иначе консультанту магазина-источника (ответственность на источнике).
   */
  assignee: TaskAssigneeRole | "source_warehouse" | "target_warehouse";
  /** Этап, на который заявка встаёт автоматически после выполнения задачи. */
  nextStage?: string;
  /** Задача, которая рождается следом. */
  followUp?: TaskKind;
  /** Что консультант делает внутри задачи. */
  inside?: string;
  note?: string;
}

const IN_STORE_STAGE = "Товар в магазине";
/** После «Отправлено»: товар едет, у получателя задача «Принять товар». */
export const IN_TRANSIT_STAGE = "Товар в пути";
/** Только распознавание старых записей. С 17.11.2026 новый переход идёт Собран → Отправлен. */
export const COURIER_STAGE = "Вызван курьер";

export const DEFECT_STICKER_REASONS: Partial<Record<DealKind, string>> = {
  defect: "брак",
  drycleaning: "химчистка",
  resew: "перешив",
  wrong_size: "перепутан размер",
  wrong_label: "некорректная бирка",
};

export const TASK_FLOW: TaskFlowRule[] = [
  {
    kind: "defect_sticker",
    label: "Отвесить костюм",
    actionLabel: "Костюм отвешен",
    trigger: {
      source: "deal_created",
      dealKinds: Object.keys(DEFECT_STICKER_REASONS) as DealKind[],
      description: "Консультант сохранил заявку из раздела «Дефекты»",
    },
    assignee: "consultant",
  },
  {
    kind: "movement",
    label: "Сделать перемещение",
    actionLabel: "Товар в пути",
    trigger: {
      source: "stage",
      stage: "Ждет товар",
      // Продажа, компания и аренда сохраняют вид; старые виды поддерживаются.
      dealKinds: HOLD_DEAL_KINDS,
      description: "Отложка или обещание встала на этап «Ждет товар» / создано перемещение",
    },
    assignee: "source_warehouse",
    nextStage: IN_TRANSIT_STAGE,
    followUp: "movement_accept",
    inside: "Откуда и куда везём + позиции заявки; «Отправлено» → этап «Товар в пути» и задача приёмки у получателя",
    note: "При создании перемещения вид сохраняется, этап → «Ждет товар»",
  },
  {
    kind: "movement_accept",
    label: "Принять товар",
    actionLabel: "Товар принят",
    trigger: {
      source: "task_done",
      afterKind: "movement",
      description: "Отправитель отметил «Товар в пути»",
    },
    assignee: "target_warehouse",
    nextStage: IN_STORE_STAGE,
    inside: "Приёмка: документ в МойСклад → «Товар в магазине» → задача «Сделать отложку»",
  },
  {
    kind: "reserve",
    label: "Сделать отложку",
    actionLabel: "Отложил",
    trigger: {
      source: "stage",
      stage: IN_STORE_STAGE,
      // Отложка/обещание: товар уже на точке (без перемещения или после приёмки).
      dealKinds: HOLD_DEAL_KINDS,
      description: "Отложка/обещание на этапе «Товар в магазине» — отложить сейчас",
    },
    assignee: "consultant",
    nextStage: "Товар отложен",
    inside: "Скан позиций для перепроверки, затем «Отложил»; этап → «Товар отложен»",
  },
  {
    kind: "reserve_call",
    label: "Связаться по отложке",
    actionLabel: "Связался",
    trigger: {
      source: "overdue",
      stage: "Товар отложен",
      overdueField: "reservedUntil",
      description: "Срок отложки вышел",
    },
    assignee: "crm",
    followUp: "unreserve",
    inside: "Позвонить клиенту: продлеваем отложку или снимаем",
    note: "Продлил срок в заявке — задача снимается и отложка не разбирается",
  },
  {
    kind: "unreserve",
    label: "Убрать отложку",
    actionLabel: "Отложка убрана",
    trigger: {
      source: "overdue",
      stage: "Товар отложен",
      overdueField: "reservedUntil",
      description: "Крайняя дата отложки вышла — на следующий день в 10:00 по Москве",
    },
    assignee: "consultant",
    inside: "Разобрать отложку и вернуть комплект в зал магазина заявки",
    note: "Консультанту магазина заявки. Этап автоматически не меняем — решение за колл-менеджером",
  },
  {
    kind: "promise_follow",
    label: "Обещание",
    actionLabel: "Готово",
    trigger: {
      source: "stage",
      stage: "Дано обещание",
      dealKinds: HOLD_DEAL_KINDS,
      description: "Заявку поставили на этап «Дано обещание»",
    },
    assignee: "consultant",
    inside: "Связаться по обещанию. Текст задачи — комментарий заявки, срок — «Актуально до»",
    note: "Задача падает сотруднику, который сохранил этап. Закрытие задачи этап заявки не меняет",
  },
  {
    kind: "assemble_cdek",
    label: "Собрать для СДЭКа",
    actionLabel: "Заказ собран",
    trigger: {
      source: "stage",
      stage: "Передан на сборку",
      dealKinds: ["delivery"],
      description: "Доставку передали на сборку / этап сменили на «Передан на сборку»",
    },
    assignee: "consultant",
    nextStage: "Собран",
    inside: "Собрать заказ: скан позиций для перепроверки, затем «Заказ собран»",
  },
  {
    kind: "call_courier",
    label: "Вызвать курьера",
    actionLabel: "Вызвал",
    trigger: {
      source: "stage",
      stage: "Собран",
      dealKinds: ["delivery"],
      description: "Консультант собрал заказ",
    },
    assignee: "crm",
    followUp: "take_to_cdek",
    inside: "Организовать отправку заказа в СДЭК. Этап остаётся «Собран» до передачи заказа",
  },
  {
    kind: "take_to_cdek",
    label: "Отнести в СДЭК",
    actionLabel: "Заказ отправлен",
    trigger: {
      source: "task_done",
      afterKind: "call_courier",
      dealKinds: ["delivery"],
      description: "Отправка согласована, заказ нужно передать в СДЭК",
    },
    assignee: "consultant",
    nextStage: "Отправлен",
    inside: "Сдать посылку в пункт СДЭК; затем «Заказ отправлен» — этап «Отправлен», позиции в расположение «СДЭК»",
  },
  {
    kind: "pickup_from_cdek",
    label: "Забрать с СДЭКа",
    actionLabel: "Забрал",
    trigger: {
      source: "stage",
      stage: "Не выкуплен",
      dealKinds: ["delivery"],
      description: "Клиент не выкупил заказ — этап «Не выкуплен»",
    },
    // Очередь консультанта магазина заявки (store = deal.store), не логист.
    assignee: "consultant",
    inside: "Забрать возврат из пункта СДЭК; позиции остаются в расположении «СДЭК» до приёмки в магазин",
  },
  {
    kind: "sary_send",
    label: "Перевести сарафан",
    actionLabel: "Перевел",
    trigger: {
      source: "deal_created",
      description:
        "Источник «Сарафан», указан телефон друга, бонус 1000 ₽ не списан в чеке — заявка в «Успех»",
    },
    assignee: "crm",
    inside: "Перевести 1000 ₽ на телефон из задачи и отметить «Перевел»",
  },
  {
    kind: "barcode",
    label: "Проштрихкодировать",
    actionLabel: "Готово",
    trigger: {
      source: "deal_created",
      description: "В заявке есть позиции без штрихкода",
    },
    assignee: "consultant",
    inside: "Наклеить штрихкод и сверить позицию с МойСклад",
  },
  {
    kind: "manual_check",
    label: "Проверить позицию вручную",
    actionLabel: "Проверил",
    trigger: {
      source: "deal_created",
      dealKinds: ["refund", "exchange"],
      description: "Возврат или обмен, где позицию не удалось найти по штрихкоду",
    },
    assignee: "consultant",
    inside: "Найти позицию в МойСклад и подтвердить возврат",
  },
];

const FLOW_BY_KIND = new Map<TaskKind, TaskFlowRule>(TASK_FLOW.map((rule) => [rule.kind, rule]));

export function taskFlowOf(kind: string): TaskFlowRule | undefined {
  return FLOW_BY_KIND.get(kind as TaskKind);
}

export function taskKindLabel(kind: string): string {
  return taskFlowOf(kind)?.label ?? kind;
}

/**
 * Единый формат названия задачи в любой очереди: «Действие (№ заявки)»
 * (правки владельца 10.08.2026, пп.4, 7–9). Без номера — только действие.
 */
export function taskTitle(kind: string, dealNumber?: number, suffix?: string): string {
  const base = taskKindLabel(kind);
  const withNumber = dealNumber ? `${base} (№${dealNumber})` : base;
  return suffix ? `${withNumber} · ${suffix}` : withNumber;
}

/** Подпись кнопки завершения задачи. */
export function taskActionLabel(kind: string): string {
  return taskFlowOf(kind)?.actionLabel ?? "Готово";
}

/** Правила, которые срабатывают при постановке заявки на этап. */
export function flowsForStage(stage: string, dealKind: DealKind): TaskFlowRule[] {
  return TASK_FLOW.filter(
    (rule) =>
      rule.trigger.source === "stage" &&
      rule.trigger.stage === stage &&
      (!rule.trigger.dealKinds || rule.trigger.dealKinds.includes(dealKind))
  );
}

/** Порядок очередей на экране задач — от самой загруженной роли к редкой. */
export const TASK_QUEUES: Array<{ role: TaskAssigneeRole; label: string; short: string }> = [
  { role: "consultant", label: "Очередь консультанта", short: "Консультант" },
  { role: "logist", label: "Очередь логиста", short: "Логист" },
  { role: "crm", label: "Очередь колл-менеджера", short: "Колл-менеджер" },
];

/** Виды задач, которые попадают в очередь роли (для подгрупп внутри очереди). */
export function taskKindsForRole(role: TaskAssigneeRole): TaskKind[] {
  const kinds = TASK_FLOW.filter((rule) => {
    if (rule.kind === "promise_follow") return role === "consultant" || role === "crm";
    if (rule.assignee === role) return true;
    // Перемещение и приёмка ходят и к логисту, и к консультанту — по складу.
    return (
      (rule.assignee === "source_warehouse" || rule.assignee === "target_warehouse") &&
      (role === "consultant" || role === "logist")
    );
  }).map((rule) => rule.kind);
  return [...new Set(kinds)];
}

/** Только выдача товара может быть основанием возврата. У обмена возвращаются новые позиции. */
export function isReturnSource(deal: Pick<Deal, "stage" | "kind">): boolean {
  return deal.stage === "Успех" && ["sale", "company", "delivery", "exchange"].includes(deal.kind);
}

/** Учитываем возвраты и обмены, включая ссылки по номеру amoCRM. */
export function returnableItems(source: Deal, returns: Deal[]): Deal["items"] {
  const available = settledItems(source).map((item, index) => ({ ...item, lineId: item.lineId ?? `${item.productId}:${index}` }));
  for (const prior of returns) {
    if (isTestDeal(prior) !== isTestDeal(source)) continue;
    if (prior.stage !== "Успех" || !["refund", "exchange"].includes(prior.kind)) continue;
    if (prior.linkedDealNumber !== source.number && (!source.amoLeadId || prior.linkedDealNumber !== source.amoLeadId)) continue;
    for (const item of prior.items) {
      if (prior.kind === "exchange" && !item.isReturn) continue;
      let remaining = item.qty;
      const price = Math.round(cartLineTotal(item) * 100 / item.qty);
      const matching = available.filter(line => line.productId === item.productId)
        .sort((a, b) => Number(b.lineId === item.lineId) - Number(a.lineId === item.lineId)
          || Number(Math.round((b.settledUnitPrice ?? b.price) * 100) === price) - Number(Math.round((a.settledUnitPrice ?? a.price) * 100) === price));
      for (const line of matching) {
        const used = Math.min(remaining, line.qty);
        line.qty -= used;
        remaining -= used;
        if (!remaining) break;
      }
    }
  }
  return available.filter(item => item.qty > 0).map(item => ({ ...item, price: item.settledUnitPrice ?? item.price, discountPct: undefined, discountRub: undefined }));
}


/** Автозадача этапа больше не нужна. Ручные задачи и физические перемещения сохраняем. */
export function isObsoleteStageTask(deal: Deal, task: Pick<Task, "kind" | "idempotencyKey" | "metadata">): boolean {
  const key = task.idempotencyKey ?? "";
  const automatic = key === `${task.kind}:${deal.id}` ||
    (task.kind === "promise_follow" && key.startsWith(`promise:${deal.id}:`)) ||
    (task.kind === "reserve_call" && key.startsWith(`reserve-call:${deal.id}:`)) ||
    (task.kind === "movement" && key === `movement-setup:${deal.id}`);
  if (!automatic) return false;
  if (task.kind === "unreserve" && task.metadata?.confirmedByRole) return false;
  if (task.kind === "movement" && !task.metadata?.needsSetup) return false;
  if (["movement_accept", "sary_send", "barcode", "manual_check", "defect_sticker"].includes(task.kind)) return false;
  if (["Успех", "Провал", "Не слив"].includes(deal.stage)) return true;
  if (task.kind === "promise_follow") return deal.stage !== "Дано обещание";
  if (task.kind === "reserve_call" || task.kind === "unreserve") {
    const deadline = deal.reservedUntil ?? deal.deferredUntil;
    const taskDeadline = task.metadata?.reservedUntil;
    return deal.stage !== "Товар отложен" || (typeof taskDeadline === "string" && taskDeadline !== deadline);
  }
  if (task.kind === "take_to_cdek") return !["Собран", "Вызван курьер"].includes(deal.stage);
  const flow = taskFlowOf(task.kind);
  return flow?.trigger.source === "stage" && !flowsForStage(deal.stage, deal.kind).some(rule => rule.kind === task.kind);
}
