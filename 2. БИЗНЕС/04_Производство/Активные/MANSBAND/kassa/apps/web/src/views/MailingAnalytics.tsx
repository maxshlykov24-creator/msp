import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { DatePicker } from "../components/DatePicker";
import { Select } from "../components/Select";

type Campaign = { key: string; name: string; created: string | null; finished: string | null; status: string };
type Recipient = { id: number; lead_id: number; segment: number; state: string; reason: string; sent_at: string | null;
  reply: string | null; category: string | null; buyer: boolean | null; needs_review: boolean };
type Report = { item: Campaign; at: string; stats: Record<string, number | null>; conditions: string[];
  segments: { id: number; name: string; total: number; sent: number }[];
  source_at?: string; reply_partial: boolean; purchase_known: boolean; purchase_at: string | null; purchase_rule: string;
  page: number; size: number; total: number; items: Recipient[] };
const labels: Record<string, string> = {all:"Получатели",sent:"Отправлено",reply:"Ответили",interest:"Заинтересовались",
  buyer:"Купили после",review:"Ответ на разбор",attention:"Требуют внимания",refusal:"Отказались",unsubscribe:"Отписались",moved:"Перешли в продажи"};
const states: Record<string, string> = {queued:"В очереди", sales:"В продажах", ready:"Готово к отправке", prepared:"Подготовлен",
  inflight:"Передаётся",pending:"Ждём подтверждения",failed:"Ошибка отправки", blocked:"Заблокировано",
  attention:"Нужна проверка", complete:"Отправлены текст и фото",delivered:"Доставлено",sent:"Отправлено",
  expired:"Истёк срок",duplicate:"Дубликат",unreachable:"Адресат недоступен",excluded:"Исключён",
  photo_ready:"Ожидает фото",reply_handoff:"Передано менеджеру",uncertain:"Исход неизвестен"};
const reasons: Record<string,string> = {all_channels_exhausted:"Каналы недоступны",channel_not_active:"Канал недоступен",
  provider_confirmation_timeout:"Нет подтверждения провайдера", ambiguous_crm_contacts:"Несколько контактов в amoCRM",
  confirmed_outgoing_copy:"Подтверждено исходящим сообщением", photo_delay_exceeded:"Истекло время отправки фото"};
const categories: Record<string,string> = {interest:"Интерес",review:"Ответ на разбор",refusal:"Отказ",unsubscribe:"Отписка",unclassified:"Ответ без классификации"};
const controlButton = "inline-flex min-h-10 items-center justify-center rounded-lg border border-ink-600 px-3 py-2 text-sm font-medium hover:border-gold/50 disabled:opacity-40";
const activeButton = controlButton + " bg-ink-800 border-gold text-white";
const endpoint = "/message-templates/mailing-analytics";
const number = new Intl.NumberFormat("ru-RU");
const stamp = (s: string | null, time = false) => s ? new Date(s).toLocaleString("ru-RU", {
  timeZone:"Europe/Moscow", day:"2-digit", month:"2-digit", year:"numeric", ...(time ? {hour:"2-digit",minute:"2-digit"} : {})}) : "—";
const day = (s: string) => new Intl.DateTimeFormat("en-CA",{ timeZone:"Europe/Moscow" }).format(new Date(s));

function useRead<T>(url: string, retry: number) {
  const [state, set] = useState<{url: string; retry: number; data?: T; error?: string}>();
  useEffect(() => {
    if (!url) return;
    let active = true;
    api.get<T>(url).then(data => { if (active) set({url,retry,data}); })
      .catch((e: Error) => { if (active) set({url,retry,error:e.message || "Не удалось загрузить данные"}); });
    return () => { active = false; };
  }, [url,retry]);
  return state?.url === url && state.retry === retry ? state : undefined;
}

export function MailingAnalytics() {
  const {user} = useAuth();
  const [retry, setRetry] = useState(0);
  const [field, setField] = useState<"created" | "finished">("created");
  const [from,setFrom] = useState(""), [to,setTo] = useState("");
  const [selection,setSelection] = useState("");
  const [view,setView] = useState("all"), [section,setSection] = useState("overview");
  const [page,setPage] = useState(1), [segment,setSegment] = useState("0");
  const [lead,setLead] = useState(""), [search,setSearch] = useState("");
  const admin = user?.role === "admin";
  const index = useRead<{campaigns: Campaign[]}>(admin ? endpoint : "",retry);
  const visible = (index?.data?.campaigns || []).filter(c => {
    if (!from && !to) return field !== "finished" || !!c.finished;
    const value = c[field];
    return value && (!from || day(value)>=from) && (!to || day(value)<=to);
  });
  const campaign = visible.find(c => c.key===selection) || visible[0];
  const params = new URLSearchParams({key:campaign?.key || "",view:section==="attention"?"attention":view,
    page:String(page),segment,lead:search || "0"});
  const result = useRead<Report>(admin && campaign ? endpoint+"?"+params : "",retry);
  const report = result?.data;
  const error = index?.error || result?.error;
  function reset() { setSection("overview"); setView("all"); setPage(1); setSegment("0"); setLead(""); setSearch(""); }
  function showList(filter: string, group = "0") {
    setView(filter); setSection(filter==="attention"?"attention":"recipients"); setPage(1); setSegment(group); setLead(""); setSearch("");
  }
  const metric = (key: string) => {
    const value=report?.stats[key];
    const partial=report?.reply_partial && key==="reply";
    const sent=report?.stats.sent;
    const percentage=value!=null && sent && key!=="sent" ? (100*value/sent).toLocaleString("ru-RU",{maximumFractionDigits:1})+"%" : "";
    return <button key={key} className="mail-kpi" disabled={value==null} onClick={()=>showList(key)}>
      <span>{labels[key]}</span><strong>{value==null?"—":(partial && value>0?"≥ ":"")+number.format(value)}</strong>
      <small>{key==="sent" ? "из "+number.format(report?.stats.all ?? 0) : (report?.reply_partial && key==="interest" && value===0 ? "подтверждено" : percentage || "")}</small>
    </button>;
  };
  return <section className="mail-report">
    <div className="flex items-center gap-3"><h1 className="text-2xl font-semibold">Рассылки</h1>
      {admin && <button className="text-sm text-mute-soft underline" onClick={()=>setRetry(r=>r+1)}>Обновить</button>}</div>
    {!admin ? <p>Доступно администраторам.</p> : <>
      <details className="mail-filters"><summary>{from||to||field==="finished"?"Фильтр по дате включён":"Фильтр по дате"}</summary>
        <div className="flex flex-wrap items-end gap-3 pt-2">
          <label>Дата<Select ariaLabel="Тип даты" value={field} options={[{value:"created",label:"Создание"},{value:"finished",label:"Завершение"}]}
            onChange={v=>{setField(v as typeof field);reset();}} /></label>
          <label>С<DatePicker aria-label="С даты" className="input" value={from} onChange={v=>{setFrom(v);reset();}} /></label>
          <label>По<DatePicker aria-label="По дату" className="input" value={to} min={from} onChange={v=>{setTo(v);reset();}} /></label>
          {(from||to||field==="finished") && <button className="underline" onClick={()=>{setFrom("");setTo("");setField("created");reset();}}>Сбросить</button>}
        </div></details>
      {error && <p className="card p-4" role="alert">{error}</p>}
      {!index && <p role="status">Загрузка списка рассылок…</p>}
      {index?.data && !visible.length && <p>Рассылок с указанной датой нет.</p>}
      {campaign && <>
        <div className="mail-selection"><Select ariaLabel="Выбор рассылки" value={campaign.key} options={visible.map(c=>({value:c.key,label:c.name}))} onChange={key=>{setSelection(key);reset();}} />
          <span className="text-sm text-mute-soft">{campaign.status}</span></div>
        {!result && <p role="status">Загружаем данные рассылки…</p>}
        {report && <>
          <nav className="flex flex-wrap gap-2">{[["overview","Обзор"],["recipients","Получатели"],["attention","Требуют внимания"]].map(([id,name])=>
            <button key={id} aria-pressed={section===id} className={section===id?activeButton:controlButton} onClick={()=>id==="overview"?reset():showList(id==="attention"?"attention":"all")}>{name}{id==="attention" && !!report.stats.attention && <span className="ml-1 tabular-nums">{number.format(report.stats.attention)}</span>}</button>)}</nav>
          {section==="overview" ? <>
            <div className="mail-metrics">{["sent","reply","interest","buyer"].map(metric)}</div>
            {report.conditions.length>0 && <p className="text-sm text-mute-soft">{report.conditions.join(" · ")}</p>}
            {report.segments.length>1 && <section><h2 className="mb-1 font-semibold">Сегменты</h2>
              {report.segments.map(s=><button key={s.id} className="mail-row" onClick={()=>showList("all",String(s.id))}><span>{s.name}</span><strong>{number.format(s.sent)} из {number.format(s.total)}</strong></button>)}</section>}
            <div>{["moved","review","refusal","unsubscribe"].filter(k=>k==="moved" ? report.stats[k]!=null : (report.stats[k] ?? 0)>0 && (k!=="review" || report.stats.review!==report.stats.attention)).map(k=>
              <button key={k} className="mail-row" onClick={()=>showList(k)}><span>{labels[k]}</span><strong>{number.format(report.stats[k] ?? 0)}</strong></button>)}</div>
            <details className="mail-filters"><summary>Условия и даты</summary><div className="space-y-2 pt-2 text-sm text-mute-soft">
              {campaign.created && <p>Создана {stamp(campaign.created)}</p>}{campaign.finished && <p>Завершена {stamp(campaign.finished)}</p>}
              <p>{report.purchase_rule}</p><p>Сверка покупок · {stamp(report.purchase_at,true)} МСК</p>
              {report.reply_partial && <p>Для части отправок FRIDAY беседа не установлена. Ответы показаны по подтверждённым беседам.</p>}
              {report.stats.interest==null && <p>В amoCRM нет отдельной отметки интереса для этой кампании.</p>}
            </div></details>
          </> : <section className="card space-y-3 p-4">
            <div className="flex flex-wrap items-end gap-3">
              {section!=="attention" && <Select ariaLabel="Результат" value={view} options={Object.entries(labels).filter(([k])=>k!=="attention" && report.stats[k]!=null).map(([value,label])=>({value,label}))}
                onChange={v=>{setView(v);setPage(1);}} />}
              {report.segments.length>1 && <Select ariaLabel="Сегмент" value={segment} options={[{value:"0",label:"Все сегменты"},...report.segments.map(s=>({value:String(s.id),label:s.name}))]}
                onChange={v=>{setSegment(v);setPage(1);}} />}
              <form className="flex gap-2" onSubmit={e=>{e.preventDefault();setSearch(lead);setPage(1);}}>
                <input aria-label="Номер сделки amoCRM" placeholder="Номер сделки amoCRM" inputMode="numeric" className="input min-w-0" pattern="[0-9]{0,10}" value={lead} onChange={e=>setLead(e.target.value)} />
                <button className={controlButton}>Найти</button></form>
            </div>
            <p>Найдено: {number.format(report.total)}</p>
            {report.items.map(r=><article key={r.id} className="border-t border-ink-700 py-2">
              <div className="flex flex-wrap items-center gap-x-3">{r.lead_id>0 ? <a className="underline" href={`https://mansband.amocrm.ru/leads/detail/${r.lead_id}`} target="_blank" rel="noreferrer">Сделка №{r.lead_id}</a> : <strong>Получатель №{r.id}</strong>}
                <span>{states[r.state] || r.state}</span></div>
              <p className="text-sm text-mute-soft">{[r.sent_at && "Отправлено "+stamp(r.sent_at,true),r.reply && "Ответ "+stamp(r.reply,true),categories[r.category || ""],r.buyer && "Купил после",
                r.needs_review && reasons[r.reason]].filter(Boolean).join(" · ")}</p></article>)}
            {!report.items.length && <p>По выбранным условиям получателей нет.</p>}
            {report.total>report.size && <div className="flex items-center gap-3"><button className={controlButton} disabled={page===1} onClick={()=>setPage(p=>p-1)}>Назад</button>
              <span>{page} из {Math.ceil(report.total/report.size)}</span><button className={controlButton} disabled={page*report.size>=report.total} onClick={()=>setPage(p=>p+1)}>Далее</button></div>}
          </section>}
          <p className="text-xs text-mute-soft">Обновлено {stamp(report.source_at || report.at,true)} МСК</p>
        </>}
      </>}
    </>}
  </section>;
}
