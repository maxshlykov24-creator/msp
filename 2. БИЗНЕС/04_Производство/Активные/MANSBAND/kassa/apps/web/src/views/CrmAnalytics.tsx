import { useCallback, useEffect, useRef, useState } from "react";
import { MailingAnalytics } from "./MailingAnalytics";
import { DatePicker } from "../components/DatePicker";
import { api, ApiError } from "../api/client";
import { useAuth } from "../auth/AuthContext";

type DateField = "from" | "to" | "anchor";
type ReportDate = { field: DateField; value: string; min?: string; max?: string; left: number; top: number; bottom: number };
const validDay = (day: unknown): day is string => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day);
const dateField = (field: unknown): field is DateField => field === "from" || field === "to" || field === "anchor";

function connectReportCalendar(html: string): string {
  return html.replace(/<\/body>/i, String.raw`<script>
    (() => {
      const selector = "input#anchor[type=date],#report-range input[type=date]";
      const key = input => input.id === "anchor" ? "anchor" : input.name;
      const find = field => Array.from(document.querySelectorAll(selector)).find(input => key(input) === field);
      const button = input => input?.nextElementSibling?.matches(".report-date-trigger") ? input.nextElementSibling : null;
      let active = null;
      function dismiss(notify) {
        if (!active) return;
        active.setAttribute("aria-expanded", "false");
        active = null;
        if (notify) parent.postMessage({ type: "kassa-report-close-date" }, "*");
      }
      function sync() {
        if (active && !active.isConnected) dismiss(true);
        for (const input of document.querySelectorAll(selector)) {
          let trigger = button(input);
          if (!trigger) {
            trigger = document.createElement("button");
            trigger.type = "button";
            trigger.className = "date report-date-trigger";
            trigger.setAttribute("aria-label", ({ from: "Дата от", to: "Дата до", anchor: "Дата внутри периода" })[key(input)]);
            trigger.setAttribute("aria-haspopup", "dialog");
            trigger.setAttribute("aria-expanded", "false");
            trigger.innerHTML = '<span></span><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2v4m8-4v4M3 10h18"/><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M8 14h.01m3.99 0h.01m3.99 0h.01M8 18h.01m3.99 0h.01m3.99 0h.01"/></svg>';
            input.after(trigger);
            input.hidden = true;
            trigger.addEventListener("click", () => {
              if (active === trigger) { dismiss(true); return; }
              dismiss(false);
              active = trigger;
              trigger.setAttribute("aria-expanded", "true");
              const { left, top, bottom } = trigger.getBoundingClientRect();
              parent.postMessage({ type: "kassa-report-open-date", date: {
                field: key(input), value: input.value, min: input.min, max: input.max, left, top, bottom,
              } }, "*");
            });
          }
          const label = input.value ? input.value.split("-").reverse().join(".") : "Выбрать дату";
          if (trigger.firstElementChild.textContent !== label) {
            trigger.firstElementChild.textContent = label;
            trigger.setAttribute("aria-description", label);
          }
        }
      }
      addEventListener("message", event => {
        if (event.source !== parent) return;
        const { type, field, value, restoreFocus } = event.data ?? {};
        if (type !== "kassa-report-set-date" && type !== "kassa-report-dismiss-date") return;
        const input = find(field);
        if (!input) return;
        if (type === "kassa-report-set-date" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
          const previous = input.value;
          input.value = value;
          if (!input.checkValidity()) { input.value = previous; return; }
          if (value !== previous) {
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));
          }
          sync();
        }
        if (type === "kassa-report-dismiss-date") {
          dismiss(false);
          if (restoreFocus) button(input)?.focus({ preventScroll: true });
        }
      });
      document.addEventListener("pointerdown", event => {
        if (!event.target.closest(".report-date-trigger")) dismiss(true);
      });
      document.addEventListener("keydown", event => { if (event.key === "Escape") dismiss(true); });
      addEventListener("scroll", () => dismiss(true), true);
      new MutationObserver(sync).observe(document.body, { childList: true, subtree: true });
      sync();
    })();
  </script></body>`);
}

const reportPages = ["home", "general", "quality", "effect", "log", "queue", "review"] as const;
type ReportPage = typeof reportPages[number];
export type AnalyticsPage = ReportPage | "mailings";
function isReportPage(value: unknown): value is ReportPage {
  return reportPages.some(page => page === value);
}
export function parseAnalyticsPage(value?: string): AnalyticsPage {
  if (value === "mailings" || isReportPage(value)) return value;
  return "home";
}
function analyticsHref(page: AnalyticsPage) {
  return page === "home" ? "#crm-analytics" : `#crm-analytics/${page}`;
}
const crmPages: ReportPage[] = ["general", "quality", "effect"];
const destinations = [
  { page: "general", title: "CRM" },
  { page: "log", title: "Логистика" },
  { page: "mailings", title: "Рассылки" },
  { page: "queue", title: "Очередь" },
] satisfies { page: AnalyticsPage; title: string }[];

export function CrmAnalytics({ page }: { page: AnalyticsPage }) {
  const { user } = useAuth();
  const [openedReport, setOpenedReport] = useState(page !== "mailings");
  const [openedMailings, setOpenedMailings] = useState(page === "mailings");
  const mailings = page === "mailings";
  useEffect(() => {
    if (mailings) setOpenedMailings(true);
    else setOpenedReport(true);
  }, [mailings]);

  if (user?.role !== "admin") return <section className="analytics-screen">
    <p role="status">Эта страница доступна только администраторам.</p>
    <a href="#dashboard" className="underline">Статистика по кассе</a>
  </section>;

  return <section className={`analytics-screen analytics-workspace${mailings ? " analytics-workspace-mailings" : ""}`}>
    <nav className="analytics-menu" aria-label="Разделы статистики">
      <a className="analytics-overview" href={analyticsHref("home")} aria-current={page === "home" ? "page" : undefined}>Обзор</a>
      <div className="analytics-destinations">
        {destinations.map(({ page: target, title }) => {
          const active = target === "general" ? crmPages.some(item => item === page) : target === page;
          return <a key={target} href={analyticsHref(target)} aria-current={active ? "page" : undefined}>{title}</a>;
        })}
      </div>
      <a className="analytics-cash" href="#dashboard">Статистика по кассе</a>
    </nav>
    {(openedReport || !mailings) && <div className="analytics-pane" hidden={mailings}>
      <CrmReport page={mailings ? null : page} />
    </div>}
    {(openedMailings || mailings) && <div className="analytics-pane" hidden={!mailings}>
      <MailingAnalytics />
    </div>}
  </section>;
}

function CrmReport({ page }: { page: ReportPage | null }) {
  const { user } = useAuth();
  const [attempt, setAttempt] = useState(0);
  const iframe = useRef<HTMLIFrameElement>(null);
  const [date, setDate] = useState<ReportDate | null>(null);
  const [html, setHtml] = useState("");
  const activePage = useRef(page);
  activePage.current = page;
  const [visitedDetail, setVisitedDetail] = useState(false);
  const detail = page !== null && page !== "home";
  const full = visitedDetail || detail;
  useEffect(() => { if (detail) setVisitedDetail(true); }, [detail]);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setHtml("");
    setDate(null);
    setError("");
    api.get<{ html: string }>(full ? "/stats/crm-preview" : "/stats/crm-preview?view=overview").then(report => {
      if (!active) return;
      const initial = activePage.current ?? "home";
      setHtml(connectReportCalendar(report.html).replace("<html ", `<html data-kassa-page="${initial}" `));
    }).catch((err: unknown) => {
      if (active) setError(err instanceof ApiError ? err.message : "Не удалось открыть аналитику");
    });
    return () => { active = false; };
  }, [user?.id, attempt, full]);

  useEffect(() => {
    function receiveReportMessage(event: MessageEvent) {
      const source = iframe.current?.contentWindow;
      if (!source || event.source !== source) return;
      if (event.data?.type === "kassa-report-calls") {
        const through = Number(event.data.through) || 0;
        api.get<{ snapshot?: unknown; through: number }>(`/stats/crm-preview?view=calls&through=${through}`)
          .then(result => { if (iframe.current?.contentWindow === source) source.postMessage({ type: "kassa-report-calls-data", ...result }, "*"); })
          .catch(() => { if (iframe.current?.contentWindow === source) source.postMessage({ type: "kassa-report-calls-data", failed: true }, "*"); });
        return;
      }
      if (event.data?.type === "kassa-report-sla") {
        const day = event.data.day;
        if (day !== "" && !validDay(day)) return;
        api.get<{snapshot: unknown}>("/stats/stage-sla"+(day ? "?date="+encodeURIComponent(day) : ""))
          .then(data => { if (iframe.current?.contentWindow === source) source.postMessage({type:"kassa-report-sla-data",day,snapshot:data.snapshot},"*"); })
          .catch(() => { if (iframe.current?.contentWindow === source) source.postMessage({type:"kassa-report-sla-data",day,snapshot:null},"*"); });
        return;
      }
      if (event.data?.type === "kassa-report-mailings") {
        window.location.hash = analyticsHref("mailings");
        return;
      }
      if (event.data?.type === "kassa-report-mailing-overview") {
        const reply = (sent: number | null, stale = false) => {
          if (iframe.current?.contentWindow === source) source.postMessage({ type: "kassa-report-mailing-overview-data", sent, stale }, "*");
        };
        const query = new URLSearchParams({ key: "audience/collection-2026-11-10", view: "sent" });
        api.get<{ stats?: { sent?: number }; stale?: boolean }>(`/message-templates/mailing-analytics?${query}`)
          .then(data => {
            const sent = data.stats?.sent;
            reply(typeof sent === "number" && Number.isSafeInteger(sent) && sent >= 0 ? sent : null, data.stale === true);
          })
          .catch(() => reply(null));
        return;
      }
      if (event.data?.type === "kassa-report-page" && isReportPage(event.data.page)) {
        const target = analyticsHref(event.data.page);
        if (window.location.hash !== target) window.location.hash = target;
        return;
      }
      if (event.data?.type === "kassa-report-close-date") { setDate(null); return; }
      if (event.data?.type !== "kassa-report-open-date") return;
      const value = event.data.date;
      if (!value || !dateField(value.field) || !validDay(value.value) ||
          ![value.left, value.top, value.bottom].every(Number.isFinite)) return;
      setDate({
        field: value.field, value: value.value,
        min: validDay(value.min) ? value.min : undefined,
        max: validDay(value.max) ? value.max : undefined,
        left: value.left, top: value.top, bottom: value.bottom,
      });
    }
    window.addEventListener("message", receiveReportMessage);
    return () => window.removeEventListener("message", receiveReportMessage);
  }, []);

  const showPage = useCallback(() => {
    if (page) iframe.current?.contentWindow?.postMessage({ type: "kassa-report-set-page", page, mailingOverview: true }, "*");
  }, [page]);

  useEffect(() => {
    setDate(null);
    if (html) showPage();
  }, [html, showPage]);

  const datedPage = page && page !== "home" && page !== "review";
  return <section className="analytics-screen">
    {datedPage && date && <DatePicker
      key={date.field}
      value={date.value}
      min={date.min}
      max={date.max}
      required
      external={{
        rect: () => {
          const frame = iframe.current?.getBoundingClientRect();
          return frame && { left: frame.left + date.left, top: frame.top + date.top, bottom: frame.top + date.bottom };
        },
        onDismiss: restoreFocus => {
          iframe.current?.contentWindow?.postMessage({ type: "kassa-report-dismiss-date", field: date.field, restoreFocus }, "*");
          setDate(null);
        },
      }}
      onChange={value => iframe.current?.contentWindow?.postMessage({ type: "kassa-report-set-date", field: date.field, value }, "*")}
    />}
    {error ? <div role="alert" className="card p-4">{error} <button className="ml-2 underline" onClick={() => setAttempt((n) => n + 1)}>Повторить</button></div>
      : html ? <iframe ref={iframe} title="Аналитика CRM и логистики" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
          srcDoc={html} onLoad={showPage} className="block w-full border-0" />
      : <p role="status">Загружаем аналитику…</p>}
  </section>;
}
