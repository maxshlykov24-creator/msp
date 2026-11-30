import { useCallback, useEffect, useRef, useState } from "react";
import { MailingAnalytics } from "./MailingAnalytics";
import { DatePicker } from "../components/DatePicker";
import { api, ApiError } from "../api/client";
import { useAuth } from "../auth/AuthContext";

type ReportDate = { value: string; min?: string; max?: string };

function connectReportCalendar(html: string): string {
  // Календарь кассы живёт снаружи sandbox. В обеих версиях отчёта #anchor
  // передаёт дату штатному обработчику change внутри отчёта.
  return html.replace(/<\/body>/i, `<script>
    (() => {
      let last;
      const anchor = () => document.querySelector("input#anchor[type=date]");
      const sync = () => {
        const input = anchor();
        if (input) input.hidden = true;
        const date = input ? { value: input.value, min: input.min, max: input.max } : null;
        const key = JSON.stringify(date);
        if (key === last) return;
        last = key;
        parent.postMessage({ type: "kassa-report-date", date }, "*");
      };
      addEventListener("message", (event) => {
        const value = event.data?.value;
        const input = anchor();
        if (event.source !== parent || event.data?.type !== "kassa-report-set-date" || !input ||
            typeof value !== "string" || !/^\\d{4}-\\d{2}-\\d{2}$/.test(value)) return;
        input.value = value;
        if (input.checkValidity()) input.dispatchEvent(new Event("change", { bubbles: true }));
      });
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
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setHtml("");
    setDate(null);
    setError("");
    api.get<{ html: string }>("/stats/crm-preview").then(report => {
      if (active) setHtml(connectReportCalendar(report.html));
    }).catch((err: unknown) => {
      if (active) setError(err instanceof ApiError ? err.message : "Не удалось открыть аналитику");
    });
    return () => { active = false; };
  }, [user?.id, attempt]);

  useEffect(() => {
    function receiveReportMessage(event: MessageEvent) {
      const source = iframe.current?.contentWindow;
      if (!source || event.source !== source) return;
      if (event.data?.type === "kassa-report-mailings") {
        window.location.hash = analyticsHref("mailings");
        return;
      }
      if (event.data?.type === "kassa-report-page" && isReportPage(event.data.page)) {
        const target = analyticsHref(event.data.page);
        if (window.location.hash !== target) window.location.hash = target;
        return;
      }
      if (event.data?.type !== "kassa-report-date") return;
      const value = event.data.date;
      const validDay = (day: unknown): day is string => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day);
      setDate(value && validDay(value.value) ? {
        value: value.value,
        min: validDay(value.min) ? value.min : undefined,
        max: validDay(value.max) ? value.max : undefined,
      } : null);
    }
    window.addEventListener("message", receiveReportMessage);
    return () => window.removeEventListener("message", receiveReportMessage);
  }, []);

  const showPage = useCallback(() => {
    if (page) iframe.current?.contentWindow?.postMessage({ type: "kassa-report-set-page", page }, "*");
  }, [page]);

  useEffect(() => {
    if (html) showPage();
  }, [html, showPage]);

  const datedPage = page && page !== "home" && page !== "review";
  return <section className="analytics-screen">
    {datedPage && date && <div className="analytics-date">
      <DatePicker
        {...date}
        required
        aria-label="Дата внутри периода"
        onChange={(value) => iframe.current?.contentWindow?.postMessage({ type: "kassa-report-set-date", value }, "*")}
      />
    </div>}
    {error ? <div role="alert" className="card p-4">{error} <button className="ml-2 underline" onClick={() => setAttempt((n) => n + 1)}>Повторить</button></div>
      : html ? <iframe ref={iframe} title="Аналитика CRM и логистики" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
          srcDoc={html} onLoad={showPage} className="block w-full border-0" />
      : <p role="status">Загружаем аналитику…</p>}
  </section>;
}
