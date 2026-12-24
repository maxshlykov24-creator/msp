import { useEffect, useState } from "react";
import { ChevronRight, RefreshCw } from "lucide-react";
import { api } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { DatePicker } from "../components/DatePicker";
import { Button, Select } from "../components/ui";

import { FridayReport, MailingRecipients, type FridaySnapshot, type PersonResult } from "./FridayReport";

type Campaign = { key: string; name: string; created: string | null; finished: string | null; status: string };
type Recipient = PersonResult & {
  id: number; lead_id: number; segment: number; state: string; reason: string; sent_at: string | null;
  reply: string | null; reply_counted?: boolean; category: string | null; buyer: boolean | null; needs_review: boolean;
};
type Report = Partial<FridaySnapshot> & {
  at: string;
  stats: Record<string, number | null>;
  conditions: string[];
  segments: { id: number; name: string; total: number; sent: number }[];
  source_at?: string;
  reply_partial: boolean;
  item: Campaign;
  purchase_known: boolean;
  purchase_at: string | null;
  purchase_rule: string;
  size: number;
  total: number;
  items: Recipient[];
  people_rows?: Recipient[];
};

const labels = {
  all: "Все получатели", sent: "Отправлено", reply: "Ответили",
  buyer: "Купили после отправки", paid_buyer: "Оплатили по данным кассы", review: "Ответы на разбор", refusal: "Отказались",
  unsubscribe: "Отписались", moved: "Перешли в продажи",
};
const metrics = ["sent", "reply", "buyer", "paid_buyer"] as const;
const isCollection = (report: Report) => Array.isArray(report.people_rows);
const outcomes = ["moved", "review", "refusal", "unsubscribe"] as const;
type Result = keyof typeof labels;
type Tab = "overview" | "recipients" | "attention";
const tabs: { id: Tab; title: string }[] = [
  { id: "overview", title: "Обзор" }, { id: "recipients", title: "Получатели" }, { id: "attention", title: "Требуют внимания" },
];
function campaignStatus(campaign: Campaign) {
  if (campaign.finished || ["Завершена", "Очередь обработана", "Срок предложения завершён"].includes(campaign.status)) return "Завершена";
  if (campaign.status === "Статус не указан") return campaign.status;
  if (campaign.status === "На паузе" || campaign.status.startsWith("Пауза связи")) return "На паузе";
  if (/^(Остановлена|Нет связи|Остались записи|Ожидает окна)/.test(campaign.status)) return campaign.status;
  return "Идёт";
}
const promoKey = "promo/friday-2026";
const campaignName = (campaign: Campaign) => campaign.key === promoKey ? "Промокоды" : campaign.name.replace(/\s+по вебхуку(?: amoCRM)?$/i, "");
export const mailingAnalyticsEndpoint = "/message-templates/mailing-analytics";
export const collectionMailingKey = "audience/collection-2026-11-10";
const moscow = "Europe/Moscow";
const count = new Intl.NumberFormat("ru-RU");
const ratio = new Intl.NumberFormat("ru-RU", { style: "percent", maximumFractionDigits: 1 });
const day = new Intl.DateTimeFormat("en-CA", { timeZone: moscow });
const dates = new Intl.DateTimeFormat("ru-RU", { timeZone: moscow, day: "numeric", month: "long", year: "numeric" });
const times = new Intl.DateTimeFormat("ru-RU", { timeZone: moscow, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const formatted = (stamp: string, formatter = dates) => formatter.format(new Date(stamp));

function useRead<T>(url: string, retry: number) {
  const [state, setState] = useState<{ url: string; retry: number; data?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    let active = true;
    api.get<T>(url).then(data => { if (active) setState({ url, retry, data }); })
      .catch((error: Error) => { if (active) setState(previous => ({ url, retry, data: previous?.url === url ? previous.data : undefined, error: error.message || "Не удалось загрузить данные" })); });
    return () => { active = false; };
  }, [url, retry]);
  const current = state?.url === url ? state : undefined;
  return {
    data: current?.data,
    error: current?.retry === retry ? current.error : undefined,
    pending: !!url && current?.retry !== retry,
  };
}

function CampaignOverview({ report, openList }: { report: Report; openList: (result: Result, segment?: string) => void }) {
  const stopped = /^(Остановлена|Нет связи|На паузе|Пауза связи|Остались записи)/.test(report.item.status);
  const conditions = report.conditions.filter(c => !stopped || !/^(План на сегодня|Окна по Москве)/.test(c));
  const shownOutcomes = outcomes.filter(key => {
    if (key === "moved") return report.stats.moved != null;
    if (key === "review" && report.stats.review === report.stats.attention) return false;
    return (report.stats[key] ?? 0) > 0;
  });
  return <div className="mail-content">
    <div className="mail-metrics" aria-label="Результаты">
      {metrics.filter(key => key !== "paid_buyer" || isCollection(report)).map(key => {
        const value = report.stats[key];
        let foot = value == null ? "Нет данных" : "";
        if (key === "sent") foot = "из " + count.format(report.stats.all ?? 0);
        else if (value != null) {
          const basis = isCollection(report) ? report.sent_people : report.stats.sent;
          foot = basis ? ratio.format(value / basis) + " от отправленных" : "—";
        }
        if (key === "buyer" && isCollection(report) && value != null) {
          foot = report.sent_people ? ratio.format(value / report.sent_people) + " · «Успех» в любой воронке" : "«Успех» в любой воронке";
        }
        return <button key={key} type="button" className="mail-metric" disabled={value == null} onClick={() => openList(key)}>
          <span>{key === "buyer" && isCollection(report) ? "Успех в CRM" : labels[key]}</span>
          <strong>{value == null ? "—" : count.format(value)}</strong>
          <small>{foot}</small>
        </button>;
      })}
    </div>

    {(conditions.length > 0 || report.segments.length > 1) && <section className="mail-panel">
      <h3>Ход рассылки</h3>
      {stopped && <p role="status">{report.item.status}. Новые сообщения не отправляются.</p>}
      {conditions.length > 0 && <ul className="mail-conditions">{conditions.map(condition =>
        <li key={condition}>{condition}</li>,
      )}</ul>}
      {report.segments.length > 1 && <div className="mail-segments">
        {report.segments.map(({ id, name, total, sent }) => <button key={id} className="mail-segment" onClick={() => openList("all", String(id))}>
          <span>{name}<strong>{count.format(sent)} из {count.format(total)}</strong></span>
          <progress aria-label={name} max={total || 1} value={sent} />
        </button>)}
      </div>}
    </section>}

    {shownOutcomes.length > 0 && <section className="mail-panel">
      <h3>Исходы и проверка</h3>
      {shownOutcomes.map(key => <button key={key} className="mail-result" onClick={() => openList(key)}>
        <span>{labels[key]}</span> <strong>{count.format(report.stats[key] ?? 0)}</strong> <ChevronRight size={16} aria-hidden="true" />
      </button>)}
    </section>}

  </div>;
}

export function MailingAnalytics() {
  const { user } = useAuth();
  const admin = user?.role === "admin";
  const [retry, setRetry] = useState(0);
  const [field, setField] = useState<"created" | "finished">("created");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [selection, setSelection] = useState("");
  const [tab, setTab] = useState<Tab>("overview");
  const [view, setView] = useState<Result>("all");
  const [page, setPage] = useState(1);
  const [segment, setSegment] = useState("0");
  const [lead, setLead] = useState("");
  const [search, setSearch] = useState("");
  const [pinnedPeople, setPinnedPeople] = useState<{ key: string; report: Report }>();

  const index = useRead<{ campaigns: Campaign[] }>(admin ? mailingAnalyticsEndpoint : "", retry);
  const campaigns = (index.data?.campaigns ?? []).filter(campaign => {
    if (!from && !to) return field === "created" || !!campaign.finished;
    const value = campaign[field];
    return value && (!from || formatted(value, day) >= from) && (!to || formatted(value, day) <= to);
  });
  const campaign = campaigns.find(item => item.key === selection) ?? campaigns[0];
  const campaignKey = campaign?.key;
  useEffect(() => {
    if (campaignKey !== promoKey && campaignKey !== collectionMailingKey) return;
    let checked = Date.now();
    const refresh = () => {
      if (document.visibilityState === "visible" && Date.now() - checked >= 15 * 60_000) {
        checked = Date.now();
        setRetry(n => n + 1);
      }
    };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [campaignKey]);
  const reportUrl = campaign ? mailingAnalyticsEndpoint + "?" + new URLSearchParams({ key: campaign.key }) : "";
  const overview = useRead<Report>(reportUrl, retry);
  const report = overview.data;
  const showAttention = tab === "attention";
  const peopleReport = !showAttention && tab === "recipients" && (view === "buyer" || view === "paid_buyer" || view === "reply") ?
    (pinnedPeople?.key === campaignKey ? pinnedPeople?.report : report) : undefined;
  const people = peopleReport?.people_rows?.filter(row => (view === "buyer" ? row.buyer : view === "paid_buyer" ? row.paid_buyer : row.reply && row.reply_counted !== false) &&
    (segment === "0" || row.segment === Number(segment)) && (!search || row.lead_id === Number(search)));
  const defaultList = !showAttention && view === "all" && page === 1 && segment === "0" && !search;
  const listUrl = reportUrl && tab !== "overview" && !defaultList && !people
    ? reportUrl + "&" + new URLSearchParams({ view: showAttention ? "attention" : view, page: String(page), segment, lead: search || "0" })
    : "";
  const list = useRead<Report>(listUrl, retry);
  const result = people && peopleReport ? { ...peopleReport, total: people.length,
    items: people.slice((page - 1) * peopleReport.size, page * peopleReport.size) } : defaultList ? report : list.data;
  const pending = index.pending || overview.pending || list.pending;

  function changeTab(next: Tab, filter: Result = "all", group = "0") {
    setPinnedPeople(next === "recipients" && report?.people_rows && campaignKey ? { key: campaignKey, report } : undefined);
    setTab(next);
    setView(filter);
    setSegment(group);
    setPage(1);
    setLead("");
    setSearch("");
  }

  function chooseCampaign(key: string) {
    setSelection(key);
    changeTab("overview");
  }

  function clearDates() {
    setField("created");
    setFrom("");
    setTo("");
    changeTab("overview");
  }

  const hasDateFilter = !!(from || to || field === "finished");
  const error = index.error ?? overview.error ?? list.error;

  return <section className="analytics-screen">
    <div className="mail-scroll">
      <div className="mail-layout">
        <div className="mail-top">
          <h1>Рассылки</h1>
          {admin && <Button variant="outline" onClick={() => setRetry(n => n + 1)} disabled={pending}>
            <RefreshCw size={15} aria-hidden="true" />Обновить
          </Button>}
        </div>

        {!admin ? <p>Доступно администраторам.</p> : <>
          {error && <p className="mail-feedback" role="alert">{error}</p>}
          {!index.data && !error && <p className="mail-feedback" role="status">Загрузка рассылок…</p>}
          {index.data && <div className="mail-workspace">
            <aside className="mail-sidebar">
              <div className="mail-picker">
                {campaign && <Select value={campaign.key} ariaLabel="Выбор рассылки" options={
                  campaigns.map(item => ({ value: item.key, label: campaignName(item) }))
                } onChange={chooseCampaign} />}
              </div>
              <details className="mail-date-filter">
                <summary>Период{hasDateFilter && <span>{field === "created" ? "создание" : "завершение"}</span>}</summary>
                <div className="mail-dates">
                  <label className="mail-date-type">Фильтровать по
                    <Select ariaLabel="Тип даты" value={field} options={[
                      { value: "created", label: "Дате создания" }, { value: "finished", label: "Дате завершения" },
                    ]} onChange={value => { setField(value as typeof field); changeTab("overview"); }} />
                  </label>
                  <label>С<DatePicker aria-label="С даты" className="input" value={from}
                    onChange={value => { setFrom(value); changeTab("overview"); }} /></label>
                  <label>По<DatePicker aria-label="По дату" className="input" value={to} min={from}
                    onChange={value => { setTo(value); changeTab("overview"); }} /></label>
                  <button className="mail-text-button" onClick={() => {
                    const today = day.format(new Date());
                    setFrom(`${today.slice(0, 4)}-01-01`);
                    setTo(today);
                    changeTab("overview");
                  }}>Текущий год</button>
                  {hasDateFilter && <button className="mail-text-button" onClick={clearDates}>Сбросить</button>}
                </div>
              </details>
              <nav className="mail-campaigns" aria-label="Выбор рассылки">
                {campaigns.map(item => <button key={item.key} aria-pressed={item.key === campaign?.key} onClick={() => chooseCampaign(item.key)}>
                  <strong>{campaignName(item)}</strong><small title={item.status}>{campaignStatus(item)}</small>
                </button>)}
              </nav>
            </aside>

            {!campaign ? <p className="mail-feedback">Рассылок с указанной датой нет.</p> :
              <article className="mail-campaign">
                <div className="mail-campaign-head">
                  <div className="mail-campaign-title">
                    <h2>{campaignName(campaign)}</h2>
                    <span className="mail-status" title={campaign.status}>{campaignStatus(campaign)}</span>
                  </div>
                  <div className="mail-campaign-dates">
                    {campaign.key === promoKey && <span>FRIDAY до 15.12.2026 · NEW27 с 19.12 по 31.12.2026</span>}
                    {campaign.created && <span>Создана <time dateTime={campaign.created}>{formatted(campaign.created)}</time></span>}
                    {campaign.finished && <span>Завершена <time dateTime={campaign.finished}>{formatted(campaign.finished)}</time></span>}
                  </div>
                </div>
                {report?.friday_rows ? <FridayReport key={campaign.key} report={report as FridaySnapshot} /> : <>
                <nav className="mail-tabs" aria-label="Отчёт по рассылке">
                  {tabs.map(({ id, title }) => <button key={id} aria-current={tab === id ? "page" : undefined}
                    onClick={() => changeTab(id)}>
                    {title}
                    {id === "attention" && !!report?.stats.attention && <span>{count.format(report.stats.attention)}</span>}
                  </button>)}
                </nav>
                {report?.stale && <p className="mail-feedback" role="status">Сверка задержана. Показаны последние проверенные данные.</p>}
                {overview.pending && !report && <p className="mail-feedback" role="status">Загрузка данных…</p>}
                {report && (tab === "overview" ?
                  <CampaignOverview report={report} openList={(filter, group) => changeTab("recipients", filter, group)} /> :
                  <div className="mail-content">
                    <div className="mail-list-filters">
                      {!showAttention && <label>Результат
                        <Select ariaLabel="Результат" value={view} options={Object.entries(labels)
                          .filter(([key]) => report.stats[key] != null).map(([value, label]) => ({ value, label: value === "buyer" && isCollection(report) ? "Успех в CRM" : label }))}
                        onChange={value => { setView(value as Result); setPage(1); }} />
                      </label>}
                      {report.segments.length > 1 && <label>Сегмент
                        <Select ariaLabel="Сегмент" value={segment} options={[{ value: "0", label: "Все сегменты" },
                          ...report.segments.map(item => ({ value: String(item.id), label: item.name }))]}
                        onChange={value => { setSegment(value); setPage(1); }} />
                      </label>}
                      <form onSubmit={event => { event.preventDefault(); setSearch(lead); setPage(1); }}>
                        <label>Номер сделки
                          <input aria-label="Номер сделки amoCRM" inputMode="numeric" className="input" pattern="[0-9]{0,10}"
                            value={lead} onChange={event => setLead(event.target.value)} />
                        </label>
                        <Button variant="outline" type="submit">Найти</Button>
                      </form>
                    </div>
                    {list.pending && !result && <p className="mail-feedback" role="status">Загрузка списка…</p>}
                    {result && <MailingRecipients rows={result.items} total={result.total} attention={showAttention}>
                      {result.total > result.size && <div className="mail-pages">
                        <Button variant="outline" disabled={page === 1} onClick={() => setPage(p => p - 1)}>Назад</Button>
                        <span>{page} из {Math.ceil(result.total / result.size)}</span>
                        <Button variant="outline" disabled={page * result.size >= result.total} onClick={() => setPage(p => p + 1)}>Далее</Button>
                      </div>}
                    </MailingRecipients>}
                  </div>)}
                {report && <p className="mail-updated">Данные на {formatted(peopleReport?.source_at || report.source_at || report.at, times)} МСК{isCollection(report) && (report.payment_at ? " · Касса " + formatted(report.payment_at, times) + " МСК" : " · Нет свежих данных кассы")}</p>}
                </>}
              </article>}
          </div>}
        </>}
      </div>
    </div>
  </section>;
}
