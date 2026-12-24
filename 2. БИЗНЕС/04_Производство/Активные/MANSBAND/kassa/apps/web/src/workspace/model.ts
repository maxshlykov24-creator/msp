// Money inside the preview is integer kopecks. Text fields and files stay in the tab.
export type Product = {
  name: string;
  article: string;
  model: string;
  price: number;
};
export type Line = { product: number; qty: number; amount: number };
export type Sale = {
  id: number;
  day: string;
  store: string;
  source: string;
  kind: string;
  amount: number;
  items: Line[];
  shipped: boolean;
};
export type Movement = {
  day: string;
  account: string;
  amount: number;
  category: string;
  sale?: number;
  bill?: number;
  note?: string;
  job?: number;
  operation?: number;
  source?: string;
};
export type Snapshot = {
  referrals?: ReferralSource[];
  version: number;
  today: string;
  wh: string[];
  products: (Product | null)[];
  revision: string;
  sales: Sale[];
  movements: Movement[];
  balances: { account: string; balance: number; day: string }[];
  payroll: {
    from: string;
    to: string;
    confirmed: boolean;
    rows: {
      base: number;
      bonus: number;
      penalty: number;
      total: number;
      days: { date: string; revenue: number; amount: number }[];
    }[];
  };
};
export type Details = { inn: string; bank: string; source: string; file?: File };
export type Org = Details & { id: number; name: string; head: string; phone: string };
export type Order = {
  id: number;
  org: number;
  wh?: number;
  buyer: string;
  seller: string;
  day: string;
  hold?: string;
  items: Line[];
  fee: number;
  issued?: string;
  by?: string;
  cancel?: boolean;
  bill?: number;
  inStore: boolean;
};
export type Bill = {
  id: number;
  org: number;
  ids: number[];
  sum: number;
  details: Org;
  day: string;
  no?: string;
  date?: string;
  pdf?: File;
  forwarded?: string;
  paid: number;
  reminded?: string;
  closing?: string;
  closingFile?: File;
  ready?: string;
  handed?: string;
  copies?: Order[];
  voided?: boolean;
  review?: boolean;
};
export type Job = {
  id: number;
  category: string;
  title: string;
  amount: number;
  day: string;
  paid: number;
  order?: number;
  sale?: number;
  finished?: string;
  recorded?: Movement;
  payrollChecked?: boolean;
  verified?: { at: string; by: string };
};
export type Activity = { at: string; who: string; what: string; orders: number[] };
type ReferralSource = {
  sale: number;
  recipient: number;
  suits: number;
  earned: number;
  credited: number;
  paid: number;
  sentDay?: string;
  self: boolean;
  review: boolean;
  blocked: boolean;
};
export type Referral = ReferralSource & {
  day: string;
  reviewDay: string;
  phone: string;
  reply?: string;
  request?: { template: "Программа лояльности"; to: string; day: string };
  details?: { phone: string; bank: string; day: string };
  batch?: { at: string; destination: string };
  receipt?: {
    template: "Программа лояльности отправлено";
    to: string;
    amount: number;
    file: File;
    hash: string;
    account: string;
    at: string;
  };
  resolved?: string;
};
export type State = {
  referrals: Referral[];
  orgs: Org[];
  orders: Order[];
  bills: Bill[];
  jobs: Job[];
  events: Activity[];
  entries: Movement[];
  checks: Record<string, { value: number; at: string }>;
};
export type Task = {
  referral?: number;
  kind: string;
  title: string;
  status: string;
  day: string;
  amount?: number;
  order?: number;
  bill?: number;
  job?: number;
  done?: boolean;
  urgent?: boolean;
  waiting?: boolean;
};
export const sum = <T>(rows: T[], fn: (item: T) => number) => rows.reduce((s, r) => s + fn(r), 0);
export const total = (o: Order) => sum(o.items, (i) => i.amount) + o.fee;
export const shift = (date: string, n: number) =>
  new Date(Date.parse(date.slice(0, 10)) + n * 86400000).toISOString().slice(0, 10);
export const date = (d?: string) => (d ? d.slice(0, 10).split("-").reverse().join(".") : "—");
export const money = (n?: number) =>
  n == null ? "—" : (n / 100).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + " ₽";
export function cents(str: string) {
  const s = str.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^-?\d{1,10}(\.\d{1,2})?$/.test(s)) return NaN;
  return Math.round(Number(s) * 100);
}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
export const norm = (s: string) =>
  s
    .toLocaleLowerCase("ru")
    .replace(/ё/g, "е")
    .replace(/[\s«»"'.,-]+/g, "");
export const phoneKey = (phone: string) => phone.replace(/\D/g, "").slice(-10);
export const orgKey = (o: Org) => norm(o.name) + "|" + phoneKey(o.phone);
export const stamp = () => new Date(Date.now() + 10800000).toISOString().slice(0, 16).replace("T", " ");
export function log(s: State, orders: number[], what: string, who = "Дима", at = stamp()) {
  s.events.unshift({ orders, what, who, at });
}
export const orgOf = (s: State, id: number) => s.orgs.find((o) => o.id === id)!;
export const orderOf = (s: State, id: number) => s.orders.find((o) => o.id === id)!;
export const billOf = (s: State, id: number) => s.bills.find((b) => b.id === id)!;
export const billTitle = (b: Bill) => (b.no ? "Счёт № " + b.no : "Смета № " + b.id);
export const people = ["Николай", "Иван", "Алексей", "Григорий", "Роман"];
export function seed(d: Snapshot): State {
  const examples = d.sales
    .filter(
      (s) =>
        s.kind === "sale" &&
        s.shipped &&
        s.amount > 0 &&
        s.items.length &&
        s.items.every((i) => !!d.products[i.product] && i.qty > 0) &&
        sum(s.items, (i) => i.amount) === s.amount,
    )
    .reverse();
  check(examples.length >= 8, "Недостаточно сверенных продаж");
  const orgs = ["Торнадо", "УК Сити", "Север", "Маяк", "Клен", "Высота", "Восход"].map((name, i) => ({
    id: i + 1,
    name,
    head: ["Сергей", "Андрей", "Дмитрий", "Михаил", "Виктор", "Олег", "Марк"][i],
    phone: `+7 (000) 000-00-0${i + 1}`,
    inn: i === 1 ? "" : `000000000${i + 1}`,
    source: i === 1 ? "" : examples[i].source,
    bank: i === 1 ? "" : "Р/с •••• " + String(i + 1).padStart(4, "0"),
  }));
  const companies = [1, 1, 2, 3, 4, 5, 6, 7, 4, 5, 6];
  const daysBeforeSnapshot = [0, 0, 0, 8, 4, 5, 6, 9, 5, 4, 3];
  const buyers = [
    "Артём",
    "Максим",
    "Павел",
    "Александр",
    "Егор",
    "Анатолий",
    "Степан",
    "Юрий",
    "Андрей",
    "Олег",
    "Роман",
  ];
  const orders: Order[] = companies.slice(0, examples.length).map((org, i) => {
    const ex = examples[i],
      day = i < 3 ? ex.day : shift(d.today, -daysBeforeSnapshot[i]);
    return {
      id: 500 + ex.id,
      org,
      buyer: buyers[i],
      seller: people[i % people.length],
      day,
      hold: i === 2 ? undefined : day,
      inStore: i !== 2,
      items: ex.items,
      fee: 0,
    };
  });
  const s: State = { orgs, orders, bills: [], jobs: [], events: [], entries: [], checks: {}, referrals: [] };
  // Только обезличенные номера и примеры ответов. Суммы и зачёты из кассы.
  const saleDays = new Map(d.sales.map((sale) => [sale.id, sale.day]));
  const seen = new Set<number>();
  for (const source of d.referrals || []) {
    const day = saleDays.get(source.sale);
    check(day && !seen.has(source.sale), "Сверьте заявки сарафанки");
    seen.add(source.sale);
    const suffix = String(source.recipient).padStart(4, "0");
    const phone = `+7 (000) 000-${suffix.slice(0, 2)}-${suffix.slice(2)}`;
    const row: Referral = { ...source, day, phone, reviewDay: d.today };
    if (dueReferral(row) && !row.review) {
      requestDetails(row, day);
      if (!s.referrals.some((r) => r.reply)) row.reply = "Сбербанк";
    }
    s.referrals.push(row);
  }
  for (const [i, o] of orders.entries()) {
    log(s, [o.id], "Заявка создана", o.seller, o.day);
    if (o.hold) log(s, [o.id], "Товар отложен", o.seller, o.hold);
    if (i < 3) continue;
    const org = orgOf(s, o.org);
    const b: Bill = {
      id: i - 2,
      ids: [o.id],
      org: o.org,
      sum: total(o),
      details: { ...org },
      paid: 0,
      day: o.day,
    };
    o.bill = b.id;
    b.copies = [structuredClone(o)];
    s.bills.push(b);
    log(s, b.ids, "Реквизиты переданы Эдвину", "Дима", o.day);
    if (i === 4) continue;
    b.no = String(examples[i].id).padStart(4, "0");
    b.date = shift(o.day, 1);
    b.forwarded = b.date;
    log(s, b.ids, billTitle(b) + " выставлен", "Эдвин", b.date);
    log(s, b.ids, "Счёт передан руководителю", "Дима", b.date);
    // У этих примеров оплата ещё не поступила. Срок считается от даты счёта.
    if (i === 3 || i >= 8) continue;
    b.paid = b.sum;
    log(s, b.ids, "Оплачено " + money(b.sum), "Дима", shift(b.date, 1));
    if (i === 5) continue;
    b.ready = shift(b.date, 2);
    b.closing = "УПД-" + b.no;
    log(s, b.ids, "Документы готовы", "Дима", b.ready);
    if (i === 6) continue;
    b.handed = shift(b.date, 3);
    o.issued = b.handed;
    o.by = people[0];
    log(s, b.ids, "Документы переданы", o.by, b.handed);
    log(s, b.ids, "Товар выдан", o.by, o.issued);
  }
  const refund = d.sales.findLast((sale) => sale.kind === "refund" && sale.amount < 0);
  const change = d.movements.findLast((m) => m.category === "Сдача" && m.amount < 0);
  if (refund)
    s.jobs.push({
      id: 1,
      category: "Возврат",
      sale: refund.id,
      day: refund.day,
      title: "Денис",
      paid: 0,
      amount: -refund.amount,
    });
  if (change)
    s.jobs.push({
      id: 2,
      category: "Сдача",
      sale: change.sale,
      day: change.day,
      title: "Илья",
      paid: -change.amount,
      amount: -change.amount,
      finished: change.day,
      recorded: change,
    });
  const salary = sum(d.payroll.rows, (r) => r.total);
  if (salary > 0)
    s.jobs.push({
      id: 3,
      category: "Зарплата",
      title: date(d.payroll.from) + " – " + date(d.payroll.to),
      day: d.payroll.to,
      amount: salary,
      paid: 0,
      payrollChecked: d.payroll.confirmed,
    });
  return s;
}
export function orgTask(org: Org) {
  if (!org.head.trim() || !/^(?:[78])?\d{10}$/.test(org.phone.replace(/\D/g, ""))) return "Уточнить контакт";
  if (!org.source) return "Узнать источник";
  if (!org.inn || !org.bank.trim()) return "Внести реквизиты";
  return "Передать реквизиты";
}

export function referralOf(s: State, sale: number) {
  const row = s.referrals.find((r) => r.sale === sale);
  check(row, "Сарафанка не найдена");
  return row;
}
export function dueReferral(r: Referral) {
  return r.self || r.resolved ? 0 : Math.max(0, r.earned - r.credited - r.paid);
}
export function referralStatus(r: Referral) {
  if (r.resolved) return "Уже учтено";
  if (r.blocked || r.review) return "Сверить начисление";
  if (r.self || !r.earned) return "Без начисления";
  if (!dueReferral(r)) return r.paid ? "Отправлено" : "Учтено в чеке";
  if (r.batch) return "У Эдвина";
  if (r.details) return "Передать Эдвину";
  return r.reply ? "Проверить реквизиты" : "Ждёт реквизиты";
}
function requestDetails(r: Referral, day: string) {
  check(dueReferral(r) && !r.blocked && !r.request, "Проверьте начисление");
  r.request = { template: "Программа лояльности", to: r.phone, day };
}
export function confirmReferral(r: Referral, day: string) {
  check(r.review, "Начисление уже проверено");
  requestDetails(r, day);
  r.review = false;
}
export function verifyReferral(r: Referral, bank: string, phone: string) {
  check(r.request && !r.review && !r.blocked && !r.batch && dueReferral(r), "Сверьте начисление");
  check(/^(?:[78])?\d{10}$/.test(phone.replace(/[\s()+-]/g, "")) && bank.trim(), "Укажите телефон и банк");
  r.details = { phone: phone.trim(), bank: bank.trim(), day: stamp().slice(0, 10) };
}
export function forwardReferrals(s: State, ids: number[], destination: string) {
  check(ids.length && new Set(ids).size === ids.length && destination, "Проверьте список");
  const rows = ids.map((id) => referralOf(s, id));
  check(rows.every((r) => referralStatus(r) === "Передать Эдвину"), "Список изменился");
  const at = new Date().toISOString();
  for (const r of rows) r.batch = { at, destination };
}
export function settleReferral(s: State, id: number, account: string, file: File, hash: string) {
  const r = referralOf(s, id);
  check(r.batch && r.details && referralStatus(r) === "У Эдвина", "Проверьте статус выплаты");
  check(file?.size && hash, "Прикрепите чек");
  check(!s.referrals.some((item) => item.receipt?.hash === hash), "Чек уже прикреплён к другой выплате");
  const at = stamp();
  const amount = dueReferral(r);
  expense(s, [{ account, amount }], "Программа лояльности", at.slice(0, 10), "Сарафанка № " + id);
  r.paid += amount;
  r.sentDay = at.slice(0, 10);
  r.receipt = { template: "Программа лояльности отправлено", to: r.phone, amount, file, hash, account, at };
}

export function tasks(s: State, today: string): Task[] {
  const rows: Task[] = [];
  for (const r of s.referrals) {
    const amount = dueReferral(r);
    const done = !amount && (!r.blocked || !!r.resolved);
    const waiting = !!r.batch || (!!r.request && !r.reply && !r.details);
    const nextDay = r.review ? r.reviewDay : r.details?.day || r.request?.day || r.day;
    rows.push({
      referral: r.sale,
      kind: "Сарафанка",
      title: r.phone,
      status: referralStatus(r),
      amount: done ? r.paid : amount,
      day: done ? r.resolved || r.sentDay || r.day : waiting ? "" : nextDay,
      done,
      waiting,
    });
  }
  for (const o of s.orders)
    if (!o.bill && !o.cancel) {
      const org = orgOf(s, o.org);
      rows.push({
        kind: "Реквизиты",
        status: orgTask(org),
        title: org.name,
        day: o.day,
        amount: total(o),
        order: o.id,
      });
    }
  for (const b of s.bills) {
    if (b.voided) continue;
    const row: Task = {
      title: b.details.name,
      bill: b.id,
      kind: "Счета",
      day: b.date || b.day,
      amount: b.sum - b.paid,
      status: "Внести счёт",
    };
    if (b.review) {
      rows.push({ ...row, status: "Сверить смету", urgent: true });
      continue;
    }
    if (b.paid < b.sum) {
      if (b.no) {
        const due = shift(b.date!, 5);
        if (!b.forwarded) row.status = "Передать счёт";
        else if (today >= due && !b.reminded) {
          row.urgent = true;
          row.day = due;
          row.status = "Напомнить об оплате";
        } else {
          row.status = b.paid ? "Частично оплачен" : "Ждёт оплаты";
          // После первого напоминания нового срока по регламенту нет.
          row.day = b.reminded ? "" : due;
          row.waiting = true;
        }
      }
      rows.push(row);
      continue;
    }
    if (!b.handed)
      rows.push({
        ...row,
        kind: "Документы",
        status: b.ready ? "Передать документы" : "Подготовить документы",
        day: (
          b.ready ||
          s.events.find((e) => e.orders.includes(b.ids[0]) && e.what.startsWith("Оплачено"))?.at ||
          b.date!
        ).slice(0, 10),
        amount: undefined,
      });
    if (b.ready)
      for (const id of b.ids) {
        const o = orderOf(s, id);
        if (!o.issued && !o.cancel)
          rows.push({
            kind: "Выдача",
            status: o.inStore ? "Выдать товар" : "Ждёт товар",
            waiting: !o.inStore,
            order: id,
            bill: b.id,
            title: b.details.name,
            day: o.inStore ? [b.ready, o.hold || ""].sort().at(-1)!.slice(0, 10) : "",
          });
      }
    if (b.handed && b.ids.every((id) => orderOf(s, id).issued))
      rows.push({
        ...row,
        day: [b.handed, ...b.ids.map((id) => orderOf(s, id).issued!)].sort().at(-1)!.slice(0, 10),
        status: "Завершено",
        done: true,
        amount: b.sum,
      });
  }
  for (const j of s.jobs)
    rows.push({
      kind: j.category,
      job: j.id,
      title: j.title,
      status: j.verified
        ? "Выплата сверена"
        : j.finished
          ? "Сверить выплату"
          : j.category === "Зарплата" && !j.payrollChecked
            ? "Сверить ведомость"
            : j.paid
              ? "Частично выплачено"
              : j.category === "Ателье"
                ? "Оплатить ателье"
                : "К выплате",
      day: (j.verified?.at || j.finished || j.day).slice(0, 10),
      amount: j.finished ? j.amount : j.amount - j.paid,
      done: !!j.verified,
    });
  return rows.sort((a, b) => {
    if (!!a.done !== !!b.done) return a.done ? 1 : -1;
    if (a.done) return b.day.localeCompare(a.day);
    // Сначала открытые задачи по сроку, затем ожидание без назначенной даты.
    if (!!a.day !== !!b.day) return a.day ? -1 : 1;
    return (
      a.day.localeCompare(b.day) ||
      Number(!!b.urgent) - Number(!!a.urgent) ||
      Number(!!a.waiting) - Number(!!b.waiting)
    );
  });
}
export function groups(s: State, ids: number[]) {
  const batches = new Map<string, Order[]>();
  check(ids.length && ids.length === new Set(ids).size, "Проверьте выбор заявок");
  for (const id of ids) {
    const o = orderOf(s, id);
    check(o && !o.bill && !o.cancel, "Заявка уже обработана");
    const org = orgOf(s, o.org);
    const key = orgKey(org) + "|" + org.inn;
    const list = batches.get(key) || [];

    list.push(o);
    batches.set(key, list);
  }
  return [...batches.values()];
}
export function send(s: State, ids: number[]) {
  const batches = groups(s, ids);
  for (const batch of batches) {
    const org = orgOf(s, batch[0].org);
    check(
      batch.every((o) => o.org === org.id),
      "Сверьте карточки компаний",
    );
    check(orgTask(org) === "Передать реквизиты", "Заполните реквизиты и источник");
    check(!s.orgs.some((o) => o.id !== org.id && o.inn === org.inn), "Сверьте ИНН");
    check(sum(batch, total) > 0, "Проверьте сумму");
  }
  for (const batch of batches) {
    const org = orgOf(s, batch[0].org);
    const id = s.bills.length + 1;
    const b: Bill = {
      id,
      copies: structuredClone(batch),
      org: org.id,
      ids: batch.map((o) => o.id),
      sum: sum(batch, total),
      paid: 0,
      details: { ...org },
      day: stamp().slice(0, 10),
    };
    check(b.sum > 0, "Проверьте сумму");
    s.bills.push(b);
    for (const o of batch) o.bill = id;
    log(s, b.ids, "Смета и реквизиты переданы Эдвину");
  }
}
export function pay(s: State, b: Bill, amount: number, account: string, day: string) {
  check(
    b.no && b.forwarded && !b.review && !b.voided && day >= b.date! && day <= stamp().slice(0, 10),
    "Проверьте счёт и дату оплаты",
  );
  check(
    Number.isSafeInteger(amount) && amount > 0 && amount <= b.sum - b.paid && account,
    "Проверьте остаток и счёт",
  );
  b.paid += amount;
  s.entries.push({
    day,
    amount,
    account,
    bill: b.id,
    category: "Оплата счёта",
    note: billTitle(b) + " · " + b.details.name,
  });
  log(s, b.ids, (b.paid === b.sum ? "Оплачено " : "Частичная оплата ") + money(amount) + " от " + date(day));
}
export function handover(s: State, b: Bill, person: string, id?: number) {
  check(person && b.ready && b.paid === b.sum && !b.voided && !b.review, "Проверьте оплату и документы");
  if (id) {
    const o = orderOf(s, id);
    check(b.ids.includes(id) && !o.issued && o.inStore && !o.cancel, "Выдача недоступна");
    o.by = person;
    o.issued = stamp();
    log(s, [id], "Товар выдан", person);
    return;
  }
  check(!b.handed, "Документы уже переданы");
  b.handed = stamp();
  log(s, b.ids, "Документы переданы", person);
  for (const n of b.ids) {
    const o = orderOf(s, n);
    if (o.fee > 0)
      s.jobs.push({
        id: s.jobs.length + 10,
        category: "Ателье",
        order: n,
        title: o.buyer,
        amount: o.fee,
        paid: 0,
        day: b.handed.slice(0, 10),
      });
  }
}
export function payoutMovements(s: State, job: Job): Movement[] {
  return [...(job.recorded ? [job.recorded] : []), ...s.entries.filter((m) => m.job === job.id)];
}

export function verifyPayout(s: State, job: Job, actor: string) {
  check(!job.verified && job.finished && job.paid === job.amount, "Сначала отметьте выплату полностью");
  const movements = payoutMovements(s, job);
  check(
    movements.length &&
      movements.every((m) => m.category === job.category && m.amount < 0 && m.account) &&
      -sum(movements, (m) => m.amount) === job.amount,
    "Сумма выплаты расходится с операциями",
  );
  job.verified = { at: stamp(), by: actor };
}

export function expense(
  s: State,
  parts: { amount: number; account: string }[],
  category: string,
  day: string,
  note: string,
  job?: Job,
  source?: string,
) {
  check(
    parts.length &&
      parts.every((p) => p.account && Number.isSafeInteger(p.amount) && p.amount > 0) &&
      day &&
      day <= stamp().slice(0, 10),
    "Проверьте сумму, счёт и дату",
  );
  check(new Set(parts.map((p) => p.account)).size === parts.length, "Объедините суммы одного счёта");
  const amount = sum(parts, (p) => p.amount),
    operation = s.entries.length + 1;
  if (job) {
    check(
      !job.finished && !job.verified && category === job.category,
      "Выплата уже проведена или изменилась",
    );
    check(job.category !== "Зарплата" || job.payrollChecked, "Сверьте ведомость");
    check(amount <= job.amount - job.paid && day >= job.day, "Проверьте остаток и дату");
    job.paid += amount;
    if (job.paid === job.amount) job.finished = day;
    if (job.order) log(s, [job.order], "Ателье · " + money(amount));
  }
  for (const p of parts)
    s.entries.push({
      category,
      source,
      account: p.account,
      amount: -p.amount,
      note,
      day,
      job: job?.id,
      operation,
    });
}

export function revise(s: State, id: number, edit?: Pick<Order, "items" | "fee" | "buyer" | "seller">) {
  const o = orderOf(s, id);
  check(!o.cancel && !o.issued, "Заявка закрыта");
  if (o.bill) {
    const b = billOf(s, o.bill);
    check(!b.paid && !b.ready && !b.voided, "Сверьте оплату");
    b.voided = true;
    for (const n of b.ids) orderOf(s, n).bill = undefined;
    log(s, b.ids, billTitle(b) + " отменён");
  }
  if (edit) Object.assign(o, edit);
  else o.cancel = true;
  log(s, [id], edit ? "Заявка изменена" : "Заявка отменена");
}
export function registerBill(s: State, b: Bill, no: string, day: string, pdf?: File) {
  check(
    !b.no && !b.voided && day >= b.day && day <= stamp().slice(0, 10) && norm(no),
    "Проверьте номер и дату",
  );
  check(
    !s.bills.some((x) => x.no && norm(x.no) === norm(no) && x.date?.slice(0, 4) === day.slice(0, 4)),
    "Счёт с таким номером уже есть",
  );
  check(pdf?.type === "application/pdf", "Прикрепите счёт в PDF");
  b.no = no;
  b.date = day;
  b.pdf = pdf;
  log(s, b.ids, billTitle(b) + " от " + date(day));
}
export function remind(s: State, b: Bill, today: string) {
  check(
    b.forwarded &&
      b.date &&
      !b.review &&
      !b.voided &&
      !b.reminded &&
      b.paid < b.sum &&
      today >= shift(b.date, 5),
    "Напоминание недоступно",
  );
  b.reminded = stamp();
  log(s, b.ids, "Напомнили об оплате");
}
