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
  reply_partial: boolean; purchase_known: boolean; purchase_at: string | null; purchase_rule: string;
  page: number; size: number; total: number; items: Recipient[] };
const labels: Record<string, string> = {all:"Получатели",sent:"Отправлено",reply:"Ответили",interest:"Заинтересовались",
  buyer:"Купили после",review:"Ответ на разбор",attention:"Требуют внимания",refusal:"Отказались",unsubscribe:"Отписались"};
const states: Record<string, string> = {queued:"В очереди", ready:"Готово к отправке", prepared:"Подготовлен",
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
  const result = useRead<Report | {unavailable: string}>(admin && campaign ? endpoint+"?"+params : "",retry);
  const report = result?.data && "stats" in result.data ? result.data : null;
  const error = index?.error || result?.error;
  function reset() { setSection("overview"); setView("all"); setPage(1); setSegment("0"); setLead(""); setSearch(""); }
  function showList(filter: string, group = "0") {
    setView(filter); setSection(filter==="attention"?"attention":"recipients"); setPage(1); setSegment(group); setLead(""); setSearch("");
  }
  const metric = (key: string) => {
    const value=report?.stats[key];
    const partial=report?.reply_partial && ["reply","interest"].includes(key);
    const sent=report?.stats.sent;
    const percentage=value!=null && sent && key!=="sent" ? (100*value/sent).toLocaleString("ru-RU",{maximumFractionDigits:1})+"% от отправленных" : "";
    return <button key={key} className="card p-4 text-left disabled:opacity-70" disabled={value==null} onClick={()=>showList(key)}>
      <span className="field-label">{labels[key]}</span><strong className="block text-2xl">{value==null?"Нет данных":(partial && value>0?"≥ ":"")+number.format(value)+(partial && value===0?" подтверждено":"")}</strong>
      <small className="text-mute-soft">{key==="sent" ? "из "+number.format(report?.stats.all || 0) : value==null ? "Сверка неактуальна" : percentage || "Нет базы для конверсии"}</small>
    </button>;
  };
  return <section className="space-y-4">
    <a href="#dashboard" className="text-sm text-mute-soft underline">К статистике кассы</a>
    <div className="flex flex-wrap items-center justify-between gap-2"><h1 className="text-2xl font-bold">Аналитика рассылок</h1>
      {admin && <button className={controlButton} onClick={()=>setRetry(r=>r+1)}>Обновить</button>}</div>
    {!admin ? <p>Доступно администраторам.</p> : <>
      <div className="card grid grid-cols-2 items-end gap-3 p-4 sm:flex sm:flex-wrap">
        <label className="col-span-2">Дата<Select ariaLabel="Тип даты" value={field} options={[{value:"created",label:"Создание"},{value:"finished",label:"Завершение"}]}
          onChange={v=>{setField(v as typeof field);reset();}} /></label>
        <label>С<DatePicker aria-label="С даты" className="input" value={from} onChange={v=>{setFrom(v);reset();}} /></label>
        <label>По<DatePicker aria-label="По дату" className="input" value={to} min={from} onChange={v=>{setTo(v);reset();}} /></label>
        {(from||to) && <button className="underline" onClick={()=>{setFrom("");setTo("");reset();}}>Все даты</button>}
      </div>
      {error && <p className="card p-4" role="alert">{error}</p>}
      {!index && <p role="status">Загрузка списка рассылок…</p>}
      {index?.data && !visible.length && <p>Рассылок с указанной датой нет.</p>}
      {campaign && <>
        <div className="sm:hidden"><Select ariaLabel="Выбор рассылки" className="w-full" value={campaign.key} options={visible.map(c=>({value:c.key,label:c.name}))} onChange={key=>{setSelection(key);reset();}} /></div>
        <div className="hidden flex-wrap gap-2 sm:flex" aria-label="Выбор рассылки">{visible.map(c=><button key={c.key} type="button" aria-pressed={campaign.key===c.key}
          className={campaign.key===c.key?activeButton:controlButton} onClick={()=>{setSelection(c.key);reset();}}>{c.name}</button>)}</div>
        <div><h2 className="text-xl font-semibold">{campaign.name}</h2><p className="text-sm text-mute-soft">{campaign.status}
          {campaign.created && " · Создана "+stamp(campaign.created)}{campaign.finished && " · Завершена "+stamp(campaign.finished)}</p></div>
        {result?.data && "unavailable" in result.data && <p className="card p-4">{result.data.unavailable}</p>}
        {!result && <p role="status">Загружаем данные рассылки…</p>}
        {report && <>
          <nav className="flex flex-wrap gap-2">{[["overview","Обзор"],["recipients","Получатели"],["attention","Требуют внимания"]].map(([id,name])=>
            <button key={id} aria-pressed={section===id} className={section===id?activeButton:controlButton} onClick={()=>id==="overview"?reset():showList(id==="attention"?"attention":"all")}>{name}</button>)}</nav>
          {section==="overview" ? <>
            <p className="text-sm">{report.conditions.join(" · ")}</p>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{["sent","reply","interest","buyer"].map(metric)}</div>
            {report.reply_partial && <p className="text-sm text-mute-soft">В ответах учтены подтверждённые беседы. У части исторических ответов нет классификации интереса.</p>}
            <section className="card p-4"><h3 className="font-semibold">Ход рассылки</h3>
              {report.segments.map(s=><button key={s.id} className="flex w-full justify-between gap-2 border-b border-ink-700 py-2 text-left"
                onClick={()=>showList("all",String(s.id))}><span>{s.name}</span><span>{number.format(s.sent)} из {number.format(s.total)}</span></button>)}</section>
            <div className="card flex flex-wrap gap-4 p-4">{["attention","review","refusal","unsubscribe"].map(k=><button key={k} className="underline" onClick={()=>showList(k)}>{labels[k]} · {report.stats[k] ?? "—"}</button>)}</div>
            <section className="card p-4"><h3 className="font-semibold">Учёт покупки</h3><p>{report.purchase_rule}</p>
              <p className="text-sm text-mute-soft">Последняя сверка документов: {stamp(report.purchase_at,true)} МСК</p></section>
          </> : <section className="card space-y-3 p-4">
            <div className="flex flex-wrap items-end gap-3">
              {section!=="attention" && <Select ariaLabel="Результат" value={view} options={Object.entries(labels).filter(([k])=>k!=="attention" && (k!=="buyer" || report.purchase_known)).map(([value,label])=>({value,label}))}
                onChange={v=>{setView(v);setPage(1);}} />}
              <Select ariaLabel="Сегмент" value={segment} options={[{value:"0",label:"Все сегменты"},...report.segments.map(s=>({value:String(s.id),label:s.name}))]}
                onChange={v=>{setSegment(v);setPage(1);}} />
              <form className="flex gap-2" onSubmit={e=>{e.preventDefault();setSearch(lead);setPage(1);}}>
                <input aria-label="Номер сделки amoCRM" placeholder="Номер сделки amoCRM" inputMode="numeric" className="input min-w-0" pattern="[0-9]{0,10}" value={lead} onChange={e=>setLead(e.target.value)} />
                <button className={controlButton}>Найти</button></form>
            </div>
            <p>Найдено: {number.format(report.total)}</p>
            {report.items.map(r=><article key={r.id} className="border-t border-ink-700 py-2">
              <div className="flex flex-wrap items-center gap-x-3">{r.lead_id>0 ? <a className="underline" href={`https://mansband.amocrm.ru/leads/detail/${r.lead_id}`} target="_blank" rel="noreferrer">Сделка №{r.lead_id}</a> : <strong>Получатель №{r.id}</strong>}
                <span>{states[r.state] || r.state}</span></div>
              <p className="text-sm text-mute-soft">{[r.sent_at && "Отправлено "+stamp(r.sent_at,true),r.reply && "Ответ "+stamp(r.reply,true),categories[r.category || ""],r.buyer && "Купил после",
                r.reason && (reasons[r.reason] || r.reason)].filter(Boolean).join(" · ")}</p></article>)}
            {!report.items.length && <p>По выбранным условиям получателей нет.</p>}
            {report.total>report.size && <div className="flex items-center gap-3"><button className={controlButton} disabled={page===1} onClick={()=>setPage(p=>p-1)}>Назад</button>
              <span>{page} из {Math.ceil(report.total/report.size)}</span><button className={controlButton} disabled={page*report.size>=report.total} onClick={()=>setPage(p=>p+1)}>Далее</button></div>}
          </section>}
          <p className="text-xs text-mute-soft">Журналы Wazzup и кассы · {stamp(report.at,true)} МСК</p>
        </>}
      </>}
    </>}
  </section>;
}
