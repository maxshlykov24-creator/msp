import { useEffect, useState } from "react";
import { ChevronRight, ExternalLink, RefreshCw } from "lucide-react";
import { api } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { DatePicker } from "../components/DatePicker";
import { Button, Select } from "../components/ui";

import { FridayReport, MailingPerson, MailingSales, type FridaySnapshot, type PersonResult } from "./FridayReport";

type Campaign = { key: string; name: string; created: string | null; finished: string | null; status: string };
type Recipient = PersonResult & {
  id: number; lead_id: number; segment: number; state: string; reason: string; sent_at: string | null;
  reply: string | null; category: string | null; buyer: boolean | null; needs_review: boolean;
};
type Report = Partial<FridaySnapshot> & {
  at: string;
  stats: Record<string, number | null>;
  conditions: string[];
  segments: { id: number; name: string; total: number; sent: number }[];
  source_at?: string;
  reply_partial: boolean;
  purchase_known: boolean;
  purchase_at: string | null;
  purchase_rule: string;
  size: number;
  total: number;
  items: Recipient[];
  people_rows?: Recipient[];
};

const labels = {
  all: "Все получатели", sent: "Отправлено", reply: "Ответили", interest: "Заинтересовались",
  buyer: "Купили после", review: "Ответы на разбор", refusal: "Отказались",
  unsubscribe: "Отписались", moved: "Перешли в продажи",
};
const metrics = ["sent", "reply", "interest", "buyer"] as const;
const outcomes = ["moved", "review", "refusal", "unsubscribe"] as const;
type Result = keyof typeof labels;
type Tab = "overview" | "recipients" | "attention";
const tabs: { id: Tab; title: string }[] = [
  { id: "overview", title: "Обзор" }, { id: "recipients", title: "Получатели" }, { id: "attention", title: "Требуют внимания" },
];
const states: Record<string, string> = {
  queued: "В очереди", sales: "В продажах", ready: "Готово к отправке", prepared: "Подготовлен",
  inflight: "Передаётся", pending: "Ждём подтверждения", failed: "Ошибка отправки", blocked: "Заблокировано",
  attention: "Нужна проверка", complete: "Отправлены текст и фото", delivered: "Доставлено", sent: "Отправлено",
  expired: "Истёк срок", duplicate: "Дубликат", unreachable: "Адресат недоступен", excluded: "Исключён",
  photo_ready: "Ожидает фото", reply_handoff: "Передано менеджеру", uncertain: "Исход неизвестен",
};
const reasons: Record<string, string> = {
  all_channels_exhausted: "Каналы недоступны", channel_not_active: "Канал недоступен",
  provider_confirmation_timeout: "Нет подтверждения провайдера", ambiguous_crm_contacts: "Несколько контактов в amoCRM",
  photo_delay_exceeded: "Истекло время отправки фото",
};
const categories: Record<string, string> = {
  interest: "Интерес", review: "Ответ на разбор", refusal: "Отказ", unsubscribe: "Отписка",
  unclassified: "Ответ на разбор",
};
const endpoint = "/message-templates/mailing-analytics";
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
  const shownOutcomes = outcomes.filter(key => {
    if (key === "moved") return report.stats.moved != null;
    if (key === "review" && report.stats.review === report.stats.attention) return false;
    return (report.stats[key] ?? 0) > 0;
  });
  return <div className="mail-content">
    <div className="mail-metrics" aria-label="Результаты">
      {metrics.map(key => {
        const value = report.stats[key];
        const partial = report.reply_partial && key === "reply" && !!value;
        let foot = value == null ? "Нет данных" : "";
        if (key === "sent") foot = "из " + count.format(report.stats.all ?? 0);
        else if (key === "buyer" && report.paid_buyers != null) foot = "С подтверждённой оплатой: " + report.paid_buyers;
        else if (report.reply_partial && key === "interest" && value === 0) foot = "подтверждено";
        else if (value != null && report.stats.sent) foot = (partial ? "≥ " : "") + ratio.format(value / report.stats.sent);
        return <button key={key} type="button" className="mail-metric" disabled={value == null} onClick={() => openList(key)}>
          <span>{labels[key]}</span>
          <strong>{value == null ? "—" : (partial ? "≥ " : "") + count.format(value)}</strong>
          <small>{foot}</small>
        </button>;
      })}
    </div>

    {(report.conditions.length > 0 || report.segments.length > 1) && <section className="mail-panel">
      <h3>Ход рассылки</h3>
      {report.conditions.length > 0 && <ul className="mail-conditions">{report.conditions.map(condition =>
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

    <details className="mail-note">
      <summary>Как считаются показатели</summary>
      <div>
        <p>Доля ответов, интереса и покупок считается от отправленных сообщений.</p>
        {report.reply_partial && <p>Учтены ответы в подтверждённых беседах.</p>}
        {report.stats.interest == null && <p>Интерес по этой рассылке не отмечен в источнике.</p>}
        <p>{report.purchase_rule}</p>
        {report.purchase_at && <p>Сверка покупок {formatted(report.purchase_at, times)} МСК</p>}
      </div>
    </details>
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

  const index = useRead<{ campaigns: Campaign[] }>(admin ? endpoint : "", retry);
  const campaigns = (index.data?.campaigns ?? []).filter(campaign => {
    if (!from && !to) return field === "created" || !!campaign.finished;
    const value = campaign[field];
    return value && (!from || formatted(value, day) >= from) && (!to || formatted(value, day) <= to);
  });
  const campaign = campaigns.find(item => item.key === selection) ?? campaigns[0];
  const campaignKey = campaign?.key;
  useEffect(() => {
    if (campaignKey !== "promo/friday-2026" && campaignKey !== "audience/collection-2026-11-10") return;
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
  const reportUrl = campaign ? endpoint + "?" + new URLSearchParams({ key: campaign.key }) : "";
  const overview = useRead<Report>(reportUrl, retry);
  const report = overview.data;
  const showAttention = tab === "attention";
  const peopleReport = !showAttention && tab === "recipients" && (view === "buyer" || view === "reply") ?
    (pinnedPeople?.key === campaignKey ? pinnedPeople?.report : report) : undefined;
  const people = peopleReport?.people_rows?.filter(row => (view === "buyer" ? row.buyer : row.reply) &&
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
                  campaigns.map(item => ({ value: item.key, label: item.name }))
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
                  <strong>{item.name}</strong><small>{item.status}</small>
                </button>)}
              </nav>
            </aside>

            {!campaign ? <p className="mail-feedback">Рассылок с указанной датой нет.</p> :
              <article className="mail-campaign">
                <div className="mail-campaign-head">
                  <div className="mail-campaign-title">
                    <h2>{campaign.name}</h2>
                    <span className="mail-status">{campaign.status}</span>
                  </div>
                  <div className="mail-campaign-dates">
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
                          .filter(([key]) => report.stats[key] != null).map(([value, label]) => ({ value, label }))}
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
                    {result && <section className="mail-panel mail-recipients">
                      <h3>{showAttention ? "Требуют внимания" : "Найдено"} <span>{count.format(result.total)}</span></h3>
                      {result.items.map(row => <div key={row.id} className="mail-recipient">
                        <div>
                          <MailingPerson row={row} />
                          {row.lead_id > 0 ?
                            <a href={`https://mansband.amocrm.ru/leads/detail/${row.lead_id}`} target="_blank" rel="noreferrer">
                              Сделка №{row.lead_id} <ExternalLink size={13} aria-hidden="true" />
                            </a> : <strong>Получатель №{row.id}</strong>}
                          <span>{states[row.state] ?? row.state}</span>
                        </div>
                        <ul>
                          {row.sent_at && <li>Отправлено {formatted(row.sent_at, times)}</li>}
                          {row.reply && <li>Ответ {formatted(row.reply, times)}</li>}
                          {row.category && categories[row.category] && <li>{categories[row.category]}</li>}
                          {row.buyer && !row.sales?.length && <li>Купил после сообщения</li>}
                          {row.needs_review && reasons[row.reason] && <li>{reasons[row.reason]}</li>}
                        </ul>
                        <MailingSales row={row} />
                      </div>)}
                      {!result.items.length && <p className="mail-feedback">По выбранным условиям получателей нет.</p>}
                      {result.total > result.size && <div className="mail-pages">
                        <Button variant="outline" disabled={page === 1} onClick={() => setPage(p => p - 1)}>Назад</Button>
                        <span>{page} из {Math.ceil(result.total / result.size)}</span>
                        <Button variant="outline" disabled={page * result.size >= result.total} onClick={() => setPage(p => p + 1)}>Далее</Button>
                      </div>}
                    </section>}
                  </div>)}
                {report && <p className="mail-updated">Данные на {formatted(peopleReport?.source_at || report.source_at || report.at, times)} МСК</p>}
                </>}
              </article>}
          </div>}
        </>}
      </div>
    </div>
  </section>;
}
