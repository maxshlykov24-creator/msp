import { useState } from "react";
import { ExternalLink } from "lucide-react";
import { Button, Select } from "../components/ui";

type PaymentIssue = {
  number: number; reason: string; cash_kopecks: number; ledger_entries: number;
  ledger_kopecks: number; order_paid_kopecks: number | null;
};
type Sale = { source: "crm" | "kassa" | "demand" | "retaildemand"; at: string; lead?: number; number?: number; document?: string; net?: number; match?: "lead" | "contact" | "phone" };
export type PersonResult = { name?: string; contact_id?: number; sales?: Sale[]; person_sales?: Sale[]; person_reply?: string };
type Row = PersonResult & {
  id: number; state: string; outcome?: string; pipeline?: string; created?: string;
  sent_at: string | null; reply: string | null; category?: string; flags: string[];
  related: number[]; issues: PaymentIssue[]; reason: string; copies?: number;
};
export type FridaySnapshot = {
  friday_rows: Row[]; pipelines: { view: string; name: string; count: number }[];
  stats: Record<string, number | null>; source_at: string; purchase_at: string;
  purchase_rule: string; stale: boolean; paid_buyers?: number;
};

const labels: Record<string, string> = {
  all: "Рабочие заявки", won: "Успех в CRM", received: "Доставлено или прочитано",
  sent: "Отправлено", sent_only: "Только отправлено", failed: "Отправка не подтверждена",
  before_launch: "До запуска отправки", after_end: "После окончания акции", missing: "Нет задания",
  pending: "В обработке", open: "В работе", lost: "Провал", buyer: "Купили после сообщения",
  reply: "Ответили", interest: "Заинтересовались", refusal: "Отказались", unsubscribe: "Отписались",
  review: "Ответы на разбор", delivery_issue: "Проблемы отправки", duplicate: "Повторные отправки",
  repeat_request: "Повторные заявки", payment_issue: "Расхождения оплаты", tests: "Тестовые заявки",
  history: "Отправки вне списка формы", outside_form: "Вне списка действующих заявок формы",
  attention: "Все случаи для проверки", deleted: "Сделка удалена из amoCRM", uncertain: "Исход отправки неизвестен",
};
const reasons: Record<string,string> = {
  all_channels_exhausted: "Исчерпаны доступные каналы", provider_confirmation_timeout: "Нет подтверждения провайдера",
  ambiguous_crm_contacts: "Несколько контактов в amoCRM", promotion_ended: "Акция завершена",
};
const issueNames: Record<string,string> = {
  missing_order: "Отгрузка без связанного заказа", missing_shipment: "Нет связанной отгрузки",
  shipment_unposted: "Отгрузка не проведена", order_payment: "Расхождение с оплатой заказа",
};
const attention = ["attention", "review", "delivery_issue", "duplicate", "payment_issue"];
const results = ["all", "won", "open", "lost", "sent", "received", "sent_only", "failed", "uncertain", "missing", "before_launch",
  "after_end", "pending", "reply", "interest", "refusal", "unsubscribe", "buyer", "repeat_request", "tests", "history"];
const money = (n: number) => (n / 100).toLocaleString("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 2 });
const date = (s: string) => new Date(s).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const percent = (a: number, b: number) => b ? (a / b).toLocaleString("ru-RU", { style: "percent", maximumFractionDigits: 1 }) : "—";
const dealUrl = (id: number) => "https://mansband.amocrm.ru/leads/detail/" + id;
const size = 50;

export function MailingPerson({ row }: { row: PersonResult }) {
  const name = row.name?.trim();
  if (row.contact_id) return <a href={"https://mansband.amocrm.ru/contacts/detail/" + row.contact_id} target="_blank" rel="noreferrer">
    {name || "Контакт №" + row.contact_id} <ExternalLink size={13} aria-hidden="true" /></a>;
  return name ? <strong>{name}</strong> : null;
}

export function MailingSales({ row }: { row: PersonResult }) {
  const sales = row.sales?.length ? row.sales : row.person_sales;
  if (!sales?.length) return null;
  return <ul>{sales.map(s => {
    const crm = s.source === "crm";
    const label = crm ? "Успешная продажа в amoCRM" : s.source === "kassa" ? "Оплата в кассе" :
      s.source === "demand" ? "Оплаченная отгрузка в МоёмСкладе" : "Розничный чек в МоёмСкладе";
    const href = crm ? dealUrl(s.lead!) : s.source === "kassa" ? "#board/all/all/" + s.number :
      "https://online.moysklad.ru/app/#" + s.source + "/edit?id=" + encodeURIComponent(s.document!);
    return <li key={s.source + ":" + (s.document || s.lead)}>
      <a href={href} target="_blank" rel="noreferrer">{label}{crm ? " №" + s.lead : s.source === "kassa" ? " №" + s.number : ""} <ExternalLink size={12} /></a>
      {" · "}{date(s.at)}{s.net != null && " · " + money(s.net)}
      {s.match && " · " + ({lead: "по заявке", contact: "по контакту", phone: "по телефону получателя"}[s.match])}
    </li>;
  })}</ul>;
}

export function FridayReport({ report: latest }: { report: FridaySnapshot }) {
  const [pinned, setPinned] = useState<FridaySnapshot | null>(null);
  const report = pinned ?? latest;
  const [tab, setTab] = useState<"overview" | "list" | "attention">("overview");
  const [view, setView] = useState("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const titles = { ...labels, ...Object.fromEntries(report.pipelines.map(p => [p.view, "Успех · " + p.name])) };
  const count = (key: string) => report.stats[key] ?? 0;
  const go = (key: string, next: typeof tab = "list") => {
    setPinned(next === "overview" ? null : report);
    setTab(next); setView(key); setSearch(""); setPage(1);
  };
  const filtered = report.friday_rows.filter(row => row.flags.includes(view) && (!search || String(row.id) === search));
  const numPages = Math.max(1, Math.ceil(filtered.length / size));
  const current = Math.min(page, numPages);
  const choices = tab === "attention" ? attention : [...results, ...report.pipelines.map(p => p.view)];
  const group = (keys: string[], next: typeof tab = "list") => keys.map(key =>
    <button className="mail-result" type="button" key={key} onClick={() => go(key, next)}>
      <span>{titles[key]}</span><strong>{count(key)}</strong>
    </button>);
  return <>
    <nav className="mail-tabs" aria-label="Отчёт по рассылке">
      <button aria-current={tab === "overview" ? "page" : undefined} onClick={() => go("all", "overview")}>Обзор</button>
      <button aria-current={tab === "list" ? "page" : undefined} onClick={() => go("all")}>Заявки</button>
      <button aria-current={tab === "attention" ? "page" : undefined} onClick={() => go("attention", "attention")}>Требуют внимания <span>{count("attention")}</span></button>
    </nav>
    {report.stale && <p className="mail-feedback" role="status">Обновление задержано. Показан проверенный срез за {date(report.source_at)} МСК.</p>}
    {tab === "overview" ? <div className="mail-content">
      <div className="mail-metrics" aria-label="Результаты FRIDAY">
        <button className="mail-metric" onClick={() => go("won")}><span>Успех в CRM</span>
          <strong>{percent(count("won"), count("all"))}</strong><small>{count("won")} из {count("all")} рабочих заявок</small></button>
        {["received", "reply", "buyer"].map(key => <button className="mail-metric" key={key} onClick={() => go(key)}>
          <span>{titles[key]}</span><strong>{key === "reply" && count(key) > 0 ? "≥ " : ""}{count(key)}</strong>
          <small>{key === "reply" ? "получателей с ответом" : key === "buyer" ? (report.paid_buyers == null ? "по документам" : "С подтверждённой оплатой: " + report.paid_buyers) : "по данным Wazzup"}</small>
        </button>)}
      </div>
      <section className="mail-panel"><h3>Успех по воронкам</h3>
        {report.pipelines.length ? group(report.pipelines.map(p => p.view)) : <p>Успешных сделок пока нет.</p>}</section>
      <section className="mail-panel"><h3>Доставка промокода</h3>{group(["received", "sent_only", "failed", "uncertain", "missing", "pending", "before_launch", "after_end"].filter(k => count(k) > 0))}</section>
      <section className="mail-panel"><h3>Требуют внимания</h3>{group(attention.slice(1), "attention")}</section>
      <details className="mail-note"><summary>Как считаются показатели</summary><div>
        <p>Одна заявка формы — одна сделка. Успех считается от всех рабочих заявок по текущему этапу в любой воронке.</p>
        <p>Ответы подтверждены только для доступных бесед. Покупка показывает результат после сообщения. Применение кода в чеке отдельно не подтверждено.</p>
        <p>{report.purchase_rule}</p>
      </div></details>
    </div> : <div className="mail-content">
      <div className="mail-list-filters"><label>{tab === "attention" ? "Причина проверки" : "Показатель"}
        <Select ariaLabel={tab === "attention" ? "Причина проверки" : "Показатель"} value={view}
          options={choices.map(k => ({ value: k, label: titles[k] + " · " + count(k) }))}
          onChange={s => {setView(s); setPage(1);}} /></label>
        <label>Номер сделки<input className="input" inputMode="numeric" value={search} onChange={e => {
          setSearch(e.target.value.replace(/\D/g, "")); setPage(1);
        }} /></label></div>
      <section className="mail-panel mail-recipients"><h3>{titles[view]} <span>{filtered.length}</span></h3>
        {filtered.slice((current - 1) * size, current * size).map(row => <div className="mail-recipient" key={row.id}>
          <div><MailingPerson row={row} /><a href={dealUrl(row.id)} target="_blank" rel="noreferrer">Заявка №{row.id}<ExternalLink size={13} /></a>
            {row.pipeline && <span>{row.pipeline} · {row.outcome === "won" ? "Успех" : titles[row.outcome ?? ""]}</span>}</div>
          <ul><li>{titles[row.state] ?? row.state}</li>{row.created && <li>Заявка {date(row.created)}</li>}
            {row.sent_at && <li>Отправлено {date(row.sent_at)}</li>}{row.reply && <li>Ответ {date(row.reply)}</li>}
            {!row.reply && row.person_reply && <li>Ответ в другой заявке {date(row.person_reply)}</li>}
            {reasons[row.reason] && <li>{reasons[row.reason]}</li>}
            {(row.copies ?? 0) > 1 && <li>Подтверждённых сообщений в сделке: {row.copies}</li>}
          </ul>
          <MailingSales row={row} />
          {!!row.related.length && <div><span>Заявки того же контакта</span>{row.related.map(id =>
            <a key={id} href={dealUrl(id)} target="_blank" rel="noreferrer">№{id}<ExternalLink size={12} /></a>)}</div>}
          {row.issues.map((issue, i) => <ul key={i}><li>Касса №{issue.number} · {issueNames[issue.reason]}</li>
            <li>В заявке {money(issue.cash_kopecks)}</li><li>{issue.ledger_entries ? "В журнале оплат " + money(issue.ledger_kopecks) : "В журнале оплат нет записи"}</li>
            {issue.order_paid_kopecks != null && <li>По заказу МойСклад {money(issue.order_paid_kopecks)}</li>}</ul>)}
        </div>)}
        {!filtered.length && <p className="mail-feedback">По выбранным условиям заявок нет.</p>}
        {numPages > 1 && <div className="mail-pages"><Button variant="outline" disabled={current === 1} onClick={() => setPage(current - 1)}>Назад</Button>
          <span>{current} из {numPages}</span><Button variant="outline" disabled={current === numPages} onClick={() => setPage(current + 1)}>Далее</Button></div>}
      </section></div>}
    <p className="mail-updated">Срез {date(report.source_at)} МСК · Сверка покупок {date(report.purchase_at)} МСК</p>
  </>;
}
