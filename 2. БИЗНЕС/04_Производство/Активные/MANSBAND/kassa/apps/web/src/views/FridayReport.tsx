import { useMemo, useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { Button, Select } from "../components/ui";

type PaymentIssue = {
  number: number; reason: string; cash_kopecks: number; ledger_entries: number;
  ledger_kopecks: number; order_paid_kopecks: number | null;
};
type Sale = { source: "crm" | "kassa" | "demand" | "retaildemand"; at: string; lead?: number; pipeline_name?: string; number?: number; document?: string; net?: number; match?: "lead" | "contact" | "phone" };
export type PersonResult = {
  name?: string; contact_id?: number; sales?: Sale[]; person_sales?: Sale[]; person_reply?: string;
  paid_sales?: Sale[]; person_paid_sales?: Sale[]; paid_buyer?: boolean;
  reply_proof?: { lead?: number; source: "crm" | "wazzup"; match: "lead" | "contact" | "phone" };
};
type MailingRow = PersonResult & {
  id: number;
  lead_id?: number;
  state: string;
  sent_at: string | null;
  reply: string | null;
  reason: string;
  category?: string | null;
  buyer?: boolean | null;
  needs_review?: boolean;
  confirmations?: number;
  created?: string;
  outcome?: string;
  pipeline?: string;
  flags?: string[];
  related?: number[];
  issues?: PaymentIssue[];
  copies?: number;
};
type Row = MailingRow & { flags: string[] };
export type FridaySnapshot = {
  friday_rows: Row[]; pipelines: { view: string; name: string; count: number }[];
  stats: Record<string, number | null>; source_at: string; purchase_at: string;
  purchase_rule: string; stale: boolean; payment_at?: string | null; sent_people?: number;
};

const mailingStates: Record<string, string> = {
  queued: "В очереди", sales: "В продажах", ready: "Готово к отправке", prepared: "Готово к отправке",
  inflight: "Отправляется", pending: "В обработке", failed: "Отправка не подтверждена", blocked: "Заблокировано",
  attention: "Нужна проверка", complete: "Отправлено", delivered: "Доставлено", received: "Доставлено или прочитано",
  sent: "Отправлено", sent_only: "Отправлено, доставка не подтверждена",
  expired: "Истёк срок", duplicate: "Дубликат", unreachable: "Адресат недоступен", excluded: "Исключён",
  photo_ready: "Ожидает фото", reply_handoff: "Передано менеджеру", uncertain: "Исход отправки неизвестен",
  before_launch: "До запуска", promo_pause: "Заявки во время паузы", after_end: "После окончания акции", missing: "Нет задания",
  cancelled: "Отменено", deleted: "Сделка удалена из amoCRM", outside_form: "Вне списка действующих заявок формы",
};
const labels: Record<string, string> = {
  ...mailingStates,
  all: "Рабочие заявки", won: "Заявки формы в «Успехе»", open: "В работе", lost: "Провал",
  buyer: "Успех в CRM", paid_buyer: "Оплатили по данным кассы", reply: "Ответили", delivery_issue: "Проблемы отправки",
  duplicate: "Повторные отправки", repeat_request: "Повторные заявки", payment_issue: "Проверить оплату в кассе",
  tests: "Тестовые заявки", history: "Отправки вне списка формы", attention: "Все случаи для проверки",
};
const reasons: Record<string, string> = {
  all_channels_exhausted: "Исчерпаны доступные каналы", channel_not_active: "Канал недоступен",
  provider_confirmation_timeout: "Нет подтверждения провайдера", ambiguous_crm_contacts: "Несколько контактов в amoCRM",
  photo_delay_exceeded: "Истекло время отправки фото", promotion_ended: "Акция завершена",
  provider_bad_contact: "Провайдер отклонил контакт", interrupted_or_unknown_send: "Отправка прервана или её исход неизвестен",
  network_result_unknown: "Исход отправки неизвестен",
};
const categories: Record<string, string> = {
  review: "Ответ на разбор", unclassified: "Ответ на разбор", refusal: "Отказ", unsubscribe: "Отписка", interest: "Интерес",
};
const attention = ["attention", "delivery_issue", "duplicate", "payment_issue"];
const results = ["all", "won", "open", "lost", "sent", "received", "sent_only", "failed", "uncertain", "missing", "before_launch",
  "promo_pause", "after_end", "pending", "reply", "buyer", "paid_buyer", "repeat_request", "tests", "history"];
const money = (n: number) => (n / 100).toLocaleString("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 2 });
const date = (s: string) => new Date(s).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const percent = (a: number, b: number) => b ? (a / b).toLocaleString("ru-RU", { style: "percent", maximumFractionDigits: 1 }) : "—";
const dealUrl = (id: number) => "https://mansband.amocrm.ru/leads/detail/" + id;
const size = 50;

function MailingPerson({ row }: { row: PersonResult }) {
  const name = row.name?.trim();
  if (row.contact_id) return <a href={"https://mansband.amocrm.ru/contacts/detail/" + row.contact_id} target="_blank" rel="noreferrer">
    {name || "Контакт №" + row.contact_id} <ExternalLink size={13} aria-hidden="true" /></a>;
  return name ? <strong>{name}</strong> : null;
}

function MailingSales({ row }: { row: PersonResult }) {
  const sales = [...(row.sales?.length ? row.sales : row.person_sales ?? []),
    ...(row.paid_sales?.length ? row.paid_sales : row.person_paid_sales ?? []).filter(s => s.source === "kassa")];
  if (!sales?.length) return null;
  return <ul>{sales.map(s => {
    const crm = s.source === "crm";
    const label = crm ? "Успех в amoCRM" : "Оплата в кассе";
    const href = crm ? dealUrl(s.lead!) : "#board/all/all/" + s.number;
    return <li key={s.source + ":" + (s.document || s.lead)}>
      <a href={href} target="_blank" rel="noreferrer">{label}{crm ? " №" + s.lead : s.source === "kassa" ? " №" + s.number : ""} <ExternalLink size={12} /></a>
      {" · "}{date(s.at)}{s.pipeline_name && " · " + s.pipeline_name}{s.net != null && " · " + money(s.net)}
      {s.match && " · " + ({lead: "по заявке", contact: "по контакту", phone: "по телефону получателя"}[s.match])}
    </li>;
  })}</ul>;
}

function reviewReasons(row: MailingRow) {
  const values: string[] = [];
  if (row.flags?.includes("delivery_issue")) values.push(reasons[row.reason] ?? mailingStates[row.state] ?? "Проблема отправки");
  if (row.flags?.includes("duplicate") || (row.confirmations ?? 0) > 1) {
    values.push((row.copies ?? 0) > 1 ? `Повторная отправка · ${row.copies} сообщения` : "Повторная отправка");
  }
  if (row.issues?.length) values.push("Проверить строки оплаты в кассе");
  if (row.needs_review && !row.flags) {
    const reason = reasons[row.reason];
    if (reason) values.push(reason);
    else if (!row.sent_at && ["sent", "delivered"].includes(row.state)) values.push("В журнале нет подтверждения отправки");
    if (row.category === "review" || row.category === "unclassified") values.push("Ответ на разбор");
  }
  return values.length ? values : row.needs_review ? ["Нужна проверка"] : [];
}

function PaymentDetails({ issues }: { issues: PaymentIssue[] }) {
  return <details className="mail-payment"><summary>Сверка оплаты</summary>
    {issues.map((issue, i) => <ul key={i}>
      <li><a href={"#board/all/all/" + issue.number}>Касса №{issue.number}</a></li>
      <li>Указано в заявке {money(issue.cash_kopecks)}</li>
      <li>{issue.ledger_entries ? "Сумма строк оплаты " + money(issue.ledger_kopecks) : "Нет строк оплаты"}</li>
      <li>Проверь сумму, дату и способ оплаты.</li>
    </ul>)}
  </details>;
}

const recipientColumns = [
  ["person", "Получатель"], ["deal", "Сделка"], ["status", "Статус отправки"], ["sent", "Отправлено"],
  ["reply", "Ответ"], ["review", "Причина проверки"], ["purchase", "Покупка"], ["related", "Связанные сделки"],
] as const;
type RecipientColumn = (typeof recipientColumns)[number][0];

export function MailingRecipients({ rows, total, attention, friday = false, children }: {
  rows: MailingRow[]; total: number; attention: boolean; friday?: boolean; children?: ReactNode;
}) {
  const columns = friday ? recipientColumns : recipientColumns.filter(([key]) => key !== "related");
  return <section className="mail-panel mail-recipients">
    <h3>{attention ? "Требуют внимания" : "Получатели"} <span>{total.toLocaleString("ru-RU")}</span></h3>
    {rows.length ? <table className="mail-table" role="table">
      <thead role="rowgroup"><tr role="row">{columns.map(([key, title]) =>
        <th key={key} scope="col" role="columnheader" className={`mail-col-${key}`}>{title}</th>
      )}</tr></thead>
      <tbody role="rowgroup">{rows.map(row => {
        const leadId = row.lead_id ?? (friday ? row.id : 0);
        const reply = row.reply ?? row.person_reply;
        const review = reviewReasons(row);
        const sales = row.sales?.length || row.person_sales?.length || row.paid_sales?.length || row.person_paid_sales?.length;
        const replyLead = row.reply_proof?.lead;
        const cells: Record<RecipientColumn, ReactNode> = {
          person: row.name?.trim() || row.contact_id ? <MailingPerson row={row} /> : leadId ? null : `№${row.id}`,
          deal: leadId > 0 ? <>
            <a href={dealUrl(leadId)} target="_blank" rel="noreferrer" aria-label={`Сделка №${leadId}`}>№{leadId}<ExternalLink size={12} aria-hidden="true" /></a>
            {row.pipeline && <small>{row.pipeline}{row.outcome && " · " + (row.outcome === "won" ? "Успех" : labels[row.outcome])}</small>}
            {row.created && <small>Создана <time dateTime={row.created}>{date(row.created)}</time></small>}
          </> : null,
          status: mailingStates[row.state] ?? "Статус неизвестен",
          sent: row.sent_at && <time dateTime={row.sent_at}>{date(row.sent_at)}</time>,
          reply: reply ? <><time dateTime={reply}>{date(reply)}</time>
            {!!replyLead && replyLead !== leadId && <small>
              <a href={dealUrl(replyLead)} target="_blank" rel="noreferrer">Ответ в сделке №{replyLead} <ExternalLink size={12} aria-hidden="true" /></a>
            </small>}
            {!replyLead && !row.reply && row.person_reply && <small>В другой заявке</small>}
            {row.category && categories[row.category] && <small>{categories[row.category]}</small>}
          </> : null,
          review: review.length || row.issues?.length ? <>
            {review.length > 0 && <ul>{review.map(reason => <li key={reason}>{reason}</li>)}</ul>}
            {!!row.issues?.length && <PaymentDetails issues={row.issues} />}
          </> : null,
          purchase: sales ? <MailingSales row={row} /> : row.buyer ? "Сделка закрыта в «Успех»" : null,
          related: row.related?.length ? <div className="mail-related">{row.related.map(id =>
            <a key={id} href={dealUrl(id)} target="_blank" rel="noreferrer">№{id}<ExternalLink size={12} aria-hidden="true" /></a>
          )}</div> : null,
        };
        return <tr key={row.id} role="row" className="mail-recipient">{columns.map(([key, title]) =>
          <td key={key} role="cell" className={`mail-col-${key}`} data-empty={cells[key] == null || undefined}>
            <span className="mail-cell-label" aria-hidden="true">{title}</span>
            <div className="mail-cell">{cells[key] ?? "—"}</div>
          </td>
        )}</tr>;
      })}</tbody>
    </table> : <p className="mail-feedback">По выбранным условиям записей нет.</p>}
    {children}
  </section>;
}

// The API reports missing jobs for the entire form. Only the documented
// interval between FRIDAY expiry and publication of NEW27 was intentional.
const pauseStart = Date.parse("2026-12-16T00:00:00+03:00");
const resumed = Date.parse("2026-12-19T12:15:20.089+03:00");

function promoSnapshot(snapshot: FridaySnapshot): FridaySnapshot {
  const rows = snapshot.friday_rows.map(row => {
    if (row.state !== "missing" || !row.flags.includes("missing") || !row.created || row.sent_at) return row;
    const created = Date.parse(row.created);
    if (!(created >= pauseStart && created < resumed)) return row;
    const needsReview = row.flags.includes("duplicate") || row.flags.includes("payment_issue");
    const flags = row.flags.filter(f => f !== "missing" && f !== "delivery_issue" && (f !== "attention" || needsReview));
    return { ...row, state: "promo_pause", flags: [...flags, "promo_pause"], needs_review: needsReview };
  });
  const stats = { ...snapshot.stats };
  for (const key of ["missing", "promo_pause", "delivery_issue", "attention"]) {
    stats[key] = rows.filter(row => row.flags.includes(key)).length;
  }
  return { ...snapshot, friday_rows: rows, stats };
}

export function FridayReport({ report: snapshot }: { report: FridaySnapshot }) {
  const latest = useMemo(() => promoSnapshot(snapshot), [snapshot]);
  const [pinned, setPinned] = useState<FridaySnapshot | null>(null);
  const report = pinned ?? latest;
  const [tab, setTab] = useState<"overview" | "list" | "attention">("overview");
  const [view, setView] = useState("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const titles = { ...labels, ...Object.fromEntries(report.pipelines.map(p => [p.view, "Успех · " + p.name])) };
  const count = (key: string) => report.stats[key] ?? 0;
  const recipientShare = (key: string) => {
    const value = report.stats[key];
    return value != null && report.sent_people ? percent(value, report.sent_people) + " получателей" : "";
  };
  const go = (key: string, next: typeof tab = "list") => {
    setPinned(next === "overview" ? null : report);
    setTab(next); setView(key); setSearch(""); setPage(1);
  };
  const filtered = report.friday_rows.filter(row => row.flags.includes(view) && (!search || String(row.id) === search));
  const numPages = Math.max(1, Math.ceil(filtered.length / size));
  const current = Math.min(page, numPages);
  const choices = tab === "attention" ? attention : [...results.filter(k => k !== "paid_buyer" || report.stats[k] != null), ...report.pipelines.map(p => p.view)];
  const group = (keys: string[], next: typeof tab = "list") => keys.map(key =>
    <button className="mail-result" type="button" key={key} onClick={() => go(key, next)}>
      <span>{titles[key]}</span><strong>{count(key)}</strong>
    </button>);
  return <>
    <nav className="mail-tabs" aria-label="Отчёт по рассылке">
      <button aria-current={tab === "overview" ? "page" : undefined} onClick={() => go("all", "overview")}>Обзор</button>
      <button aria-current={tab === "list" ? "page" : undefined} onClick={() => go("all")}>Получатели</button>
      <button aria-current={tab === "attention" ? "page" : undefined} onClick={() => go("attention", "attention")}>Требуют внимания <span>{count("attention")}</span></button>
    </nav>
    {pinned && latest.source_at !== pinned.source_at && <p className="mail-feedback" role="status">
      Список за {date(pinned.source_at)} МСК.{" "}
      <button type="button" className="mail-text-button" onClick={() => { setPinned(latest); setPage(1); }}>
        Показать данные за {date(latest.source_at)} МСК
      </button>
    </p>}
    {latest.stale && latest.source_at === report.source_at && <p className="mail-feedback" role="status">Обновление задержано. Показан проверенный срез за {date(report.source_at)} МСК.</p>}
    {tab === "overview" ? <div className="mail-content">
      <div className="mail-metrics mail-promo-metrics" aria-label="Результаты рассылки промокодов">
        <div className="mail-metric"><span>Уникальные получатели</span>
          <strong>{report.sent_people ?? "—"}</strong><small>С подтверждённой отправкой, без повторов за оба периода</small></div>
        {["reply", "buyer", "paid_buyer"].map(key => <button className="mail-metric" key={key} disabled={report.stats[key] == null} onClick={() => go(key)}>
          <span>{titles[key]}</span><strong>{report.stats[key] ?? "—"}</strong>
          <small>{key === "buyer" ? [recipientShare(key), "«Успех» в любой воронке"].filter(Boolean).join(" · ") :
            report.stats[key] == null ? "Нет свежих данных" : recipientShare(key)}</small>
        </button>)}
      </div>
      <section className="mail-panel"><h3>{titles.won}</h3>
        <p>Текущий этап в amoCRM независимо от отправки. Всего заявок формы: {count("all")}.</p>
        <button className="mail-result" onClick={() => go("won")}><span>Всего в «Успехе»</span><strong>{count("won")}</strong></button>
        {group(report.pipelines.map(p => p.view))}</section>
      <section className="mail-panel"><h3>Доставка промокода</h3>
        <p>Статусы по заявкам формы. С 16 декабря до 12:15 МСК 19 декабря рассылка была на паузе.</p>
        {group(["received", "sent_only", "failed", "uncertain", "missing", "pending", "before_launch", "promo_pause", "after_end"].filter(k => count(k) > 0))}</section>
      <section className="mail-panel"><h3>Требуют внимания</h3>{group(attention.slice(1).filter(k => k !== "payment_issue" || count(k) > 0), "attention")}</section>
    </div> : <div className="mail-content">
      <div className="mail-list-filters"><label>{tab === "attention" ? "Причина проверки" : "Показатель"}
        <Select ariaLabel={tab === "attention" ? "Причина проверки" : "Показатель"} value={view}
          options={choices.map(k => ({ value: k, label: titles[k] + " · " + count(k) }))}
          onChange={s => {setView(s); setPage(1);}} /></label>
        <label>Номер сделки<input className="input" inputMode="numeric" value={search} onChange={e => {
          setSearch(e.target.value.replace(/\D/g, "")); setPage(1);
        }} /></label></div>
      <MailingRecipients rows={filtered.slice((current - 1) * size, current * size)}
        total={filtered.length} attention={tab === "attention"} friday>
        {numPages > 1 && <div className="mail-pages"><Button variant="outline" disabled={current === 1} onClick={() => setPage(current - 1)}>Назад</Button>
          <span>{current} из {numPages}</span><Button variant="outline" disabled={current === numPages} onClick={() => setPage(current + 1)}>Далее</Button></div>}
      </MailingRecipients></div>}
    <p className="mail-updated">CRM {date(report.source_at)} МСК · {report.payment_at ? "Касса " + date(report.payment_at) + " МСК" : "Нет свежих данных кассы"}</p>
  </>;
}
