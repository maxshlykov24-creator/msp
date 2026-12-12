import { DatePicker } from "../components/DatePicker";
import { useState, useMemo, useEffect } from "react";
import { Ticket, Wallet, Search, Filter, RefreshCw, Loader2 } from "lucide-react";
import { useAuth } from "../auth/AuthContext";
import { useStore } from "../store";
import { money, dateRu, moneyWithKopecks } from "../lib/format";
import { Badge, Button, Modal, Field, StageBadge, StatTile, Select, opts } from "../components/ui";
import type { Certificate } from "../data/types";
import { canonicalCertificateNumber, certificateSpendingError, moscowTodayYmd } from "@kassa/shared";
import { api, USE_MOCK } from "../api/client";

interface ImportPreview {
  valid: number;
  conflicts: string[];
  errors: Array<{ line: number; message: string }>;
  imported: number;
  dryRun: boolean;
}

const statusTone = { active: "green", used: "gray", expired: "red", cancelled:"gray" } as const;
const statusLabel = { active: "Активен", used: "Использован", expired: "Просрочен", cancelled:"Аннулирован" } as const;

interface CertificateUsage {
  dealNumber: number;
  createdAt: string;
  paidAt: string | null;
  clientName: string;
  store: string;
  consultant: string;
  stage: string;
  amount: number;
}

interface ReviewRow {
  number: string; note: string; state: string; nominal?: number | null; nominalDocument?: string | null; amoLeadId?: string | null;
}
const reviewActions = {
  comment: "Добавить сведения", confirm: "Подтвердить остаток", used: "Подтвердить полное погашение",
  refunded: "Подтвердить полный возврат", archive: "Перенести в архив", reopen: "Вернуть на сверку",
};
type Decision = keyof typeof reviewActions;
const archivedReview = (row: ReviewRow) => row.state === "review_used" || row.state === "review_refunded" || row.state === "review_archived";

function ReviewDialog({row, admin, close, saved}: {
  row: ReviewRow; admin: boolean; close: () => void; saved: () => Promise<void>;
}) {
  const [action,setAction] = useState<Decision>(archivedReview(row) ? "reopen" : "comment");
  const [evidence,setEvidence] = useState("");
  const [nominal,setNominal] = useState(row.nominal == null ? "" : String(row.nominal));
  const [balance,setBalance] = useState("");
  const [type,setType] = useState("");
  const [issuedAt,setIssuedAt] = useState("");
  const [validFrom,setValidFrom] = useState("");
  const [validUntil,setValidUntil] = useState("");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const canSave = admin || !archivedReview(row);
  const options: Decision[] = archivedReview(row) ? ["reopen"] : admin && row.state === "reserved"
    ? ["comment","confirm","used","refunded","archive"] : ["comment"];
  const confirmation = action === "confirm";
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !canSave) return;
    setBusy(true); setError("");
    try {
      await api.post("/certificates/" + encodeURIComponent(row.number) + "/review", {
        decision:action, evidence:evidence.trim(), expectedNote:row.note, expectedState:row.state,
        ...(confirmation ? {certificate:{type,nominal:Number(nominal.replace(",",".")),balance:Number(balance.replace(",",".")),issuedAt,validFrom,validUntil}} : {}),
      });
      await saved();
      close();
    } catch (e) {setError(e instanceof Error ? e.message : "Не удалось сохранить результат");}
    finally {setBusy(false);}
  }
  return <Modal open title={"Сверка сертификата №" + row.number} onClose={() => {if (!busy) close();}}>
    <form className="space-y-4" onSubmit={submit}>
      <div>Номинал по документу · {row.nominal == null ? "не указан" : moneyWithKopecks(row.nominal)}
        {row.nominalDocument && <div className="text-sm text-mute">{row.nominalDocument}</div>}
      </div>
      <div className="rounded-lg border border-ink-700 p-3 whitespace-pre-line">{row.note.split("Сверка по источникам: ").at(-1) || "Сведений пока нет"}</div>
      {/архив MANSBAND/i.test(row.note) && <a className="block underline" target="_blank" rel="noreferrer" href="https://docs.google.com/spreadsheets/d/1ix1fGpVxhn1TEaemM5xJIh9JEI7Wn0xynVPDeCMHzwg/edit">Открыть архив MANSBAND · лист «Сертификаты»</a>}
      {row.state === "reserved_new" && <p>Номер закреплён за незавершённым выпуском. Проверь номинал и оплату в исходной заявке.
        {row.amoLeadId && <a className="ml-2 underline" target="_blank" rel="noreferrer" href={"https://mansband.amocrm.ru/leads/detail/" + row.amoLeadId}>Открыть сделку</a>}</p>}
      {canSave && <>
        <Field label="Результат сверки"><select aria-label="Результат сверки" className="input" value={action} onChange={e=>setAction(e.target.value as Decision)}>
          {options.map(key=><option key={key} value={key}>{reviewActions[key]}</option>)}</select></Field>
        {confirmation && <div className="grid grid-cols-2 gap-3">
          <Field label="Номинал, ₽"><input aria-label="Номинал" className="input" type="number" step="0.01" min="0.01" required value={nominal} onChange={e=>setNominal(e.target.value)}/></Field>
          <Field label="Подтверждённый остаток, ₽"><input aria-label="Подтверждённый остаток" className="input" type="number" step="0.01" min="0.01" max={nominal || undefined} required value={balance} onChange={e=>setBalance(e.target.value)}/></Field>
          <Field label="Тип"><select aria-label="Тип сертификата" className="input" required value={type} onChange={e=>setType(e.target.value)}><option value="">Выбери тип</option><option value="plastic">Пластиковый</option><option value="digital">Электронный</option></select></Field>
          <Field label="Дата выдачи"><DatePicker className="input" aria-label="Дата выдачи" value={issuedAt} onChange={setIssuedAt}/></Field>
          <Field label="Действует с"><DatePicker className="input" aria-label="Действует с" value={validFrom} onChange={setValidFrom}/></Field>
          <Field label="Действует до"><DatePicker className="input" aria-label="Действует до" value={validUntil} onChange={setValidUntil} min={validFrom}/></Field>
        </div>}
        <Field label={action === "comment" ? "Что удалось выяснить" : "Документ, подтверждающий решение"}>
          <textarea className="input" aria-label="Основание сверки" required minLength={3} maxLength={800} value={evidence} onChange={e=>setEvidence(e.target.value)} placeholder="Например, номер и дата документа"/>
        </Field>
        {!admin && <p className="text-sm text-mute">Сведения сохранятся для администратора, который подтверждает остаток или закрывает сверку.</p>}
        {error && <p role="alert" className="text-red-300">{error}</p>}
        <Button type="submit" disabled={busy || evidence.trim().length < 3 || (confirmation && !(issuedAt && validFrom && validUntil && type && nominal && balance))}>{busy ? "Сохранение…" : "Сохранить результат"}</Button>
      </>}
    </form>
  </Modal>;
}

function wasSpent(c: Certificate): boolean {
  return c.status === "used" || c.balance < c.nominal;
}

export function Certificates() {
  const {user}=useAuth();
  const [cancelCert,setCancelCert]=useState<Certificate|null>(null);
  const [cancelReason,setCancelReason]=useState("");
  const [cancelError,setCancelError]=useState("");
  const [cancelling,setCancelling]=useState(false);
  const { certificates, redeemCertificate } = useStore();
  const [redeemError, setRedeemError] = useState("");
  const [redeemBusy, setRedeemBusy] = useState(false);
  const [redeem, setRedeem] = useState<Certificate | null>(null);
  const [usageCert, setUsageCert] = useState<Certificate | null>(null);
  const [usages, setUsages] = useState<CertificateUsage[]>([]);
  const [usagesLoading, setUsagesLoading] = useState(false);
  const [usagesError, setUsagesError] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const amountRub = Number(amount.replace(",", "."));
  const [q, setQ] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveQuery, setArchiveQuery] = useState("");
  const [validFrom, setValidFrom] = useState("");
  const [validTo, setValidTo] = useState("");
  const [status, setStatus] = useState("all");
  const [type, setType] = useState("all");
  const [refreshing, setRefreshing] = useState(false);
  const [reserved, setReserved] = useState<ReviewRow[]>([]);
  const [review,setReview] = useState<ReviewRow | null>(null);
  const [savedMessage,setSavedMessage] = useState("");
  const [reservedError, setReservedError] = useState("");
  const [list, setList] = useState<Certificate[]>(certificates);
  const [importOpen, setImportOpen] = useState(false);
  const [csv, setCsv] = useState("");
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    setList(certificates);
  }, [certificates]);

  async function openUsages(cert: Certificate) {
    setUsageCert(cert);
    setUsages([]);
    setUsagesError(null);
    if (USE_MOCK) return;
    setUsagesLoading(true);
    try {
      const rows = await api.get<CertificateUsage[]>(
        `/certificates/${encodeURIComponent(cert.number)}/usages`
      );
      setUsages(Array.isArray(rows) ? rows : []);
    } catch (err) {
      setUsagesError(err instanceof Error ? err.message : "Не удалось загрузить заявки");
    } finally {
      setUsagesLoading(false);
    }
  }

  async function refresh() {
    if (USE_MOCK) return;
    setRefreshing(true);
    try {
      const rows = await api.get<Certificate[]>("/certificates");
      setList(rows);
      setReserved(await api.get("/certificates/reserved?includeReviewed=1"));
      setReservedError("");
    } catch {
      setReservedError("Не удалось обновить реестр. Повторите проверку.");
    } finally {
      setRefreshing(false);
    }
  }

  async function runImport(dryRun: boolean) {
    if (!csv.trim() || USE_MOCK) return;
    setImporting(true);
    try {
      const result = await api.post<ImportPreview>("/certificates/import", { csv, dryRun });
      setImportPreview(result);
      if (!dryRun) await refresh();
    } finally {
      setImporting(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  const hasDateFilter = !!(validFrom || validTo);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return list.filter((c) => {
      if (validFrom && c.validUntil < validFrom) return false;
      if (validTo && c.validUntil > validTo) return false;
      if (status !== "all" && c.status !== status) return false;
      if (type !== "all" && c.type !== type) return false;
      if (!needle) return true;
      const haystack = [
        c.number,
        c.guestName ?? "",
        c.buyerDealNumber != null ? String(c.buyerDealNumber) : "",
        c.type === "plastic" ? "пластик" : "электронный",
        statusLabel[c.status],
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle) || c.number.toLowerCase() === canonicalCertificateNumber(q).toLowerCase();
    });
  }, [list, q, validFrom, validTo, status, type]);

  const numberQuery = canonicalCertificateNumber(q).toLowerCase();
  const matchesNumber = reserved.filter(row => row.number.toLowerCase().includes(numberQuery));
  const matchingReserved = matchesNumber.filter(row => !archivedReview(row));
  const archiveNumber = canonicalCertificateNumber(archiveQuery).toLowerCase();
  const reviewed = reserved.filter(row => archivedReview(row) && row.number.toLowerCase().includes(archiveNumber));
  const foundReserved = !!numberQuery && matchingReserved.length > 0;
  const active = list.filter((c) => c.status === "active");
  const issuedSum = list.reduce((s, c) => s + c.nominal, 0);
  const liability = list.reduce((s, c) => s + c.balance, 0);

  const reviewDialog = review && <ReviewDialog key={review.number} row={review} admin={user?.role === "admin"} close={()=>setReview(null)} saved={async()=>{
        setSavedMessage("Результат сверки №" + review.number + " сохранён"); await refresh();
      }}/>;
  if (archiveOpen) return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-extrabold text-white">Архив сертификатов</h1>
        <Button variant="subtle" onClick={() => setArchiveOpen(false)}>В реестр</Button>
      </div>
      <input className="input max-w-md" aria-label="Поиск в архиве по номеру" placeholder="Поиск по номеру" value={archiveQuery} onChange={e => setArchiveQuery(e.target.value)} />
      {reservedError && <p role="alert">{reservedError} <button className="underline" onClick={() => void refresh()}>Повторить</button></p>}
      {savedMessage && <p role="status">{savedMessage}</p>}
      <ul className="flex flex-wrap gap-2">{reviewed.map(row => (
        <li key={row.number}><button type="button" className="rounded-lg border border-ink-600 px-3 py-2 underline" onClick={() => setReview(row)}>
          {row.number} · {row.state === "review_used" ? "Погашен" : row.state === "review_refunded" ? "Возврат" : "В архиве"}
        </button></li>
      ))}</ul>
      {!reviewed.length && !reservedError && <p className="text-mute">{refreshing ? "Загрузка…" : archiveQuery ? "Номер в архиве не найден" : "Архив пуст"}</p>}
      {reviewDialog}
    </div>
  );

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-1">
        <div>
          <h1 className="text-2xl font-extrabold text-white mb-1">Реестр сертификатов</h1>
        </div>
        <div className="flex gap-2">
          <Button variant="subtle" onClick={() => {setArchiveQuery(""); setSavedMessage(""); setArchiveOpen(true);}}>Архив</Button>
          <Button variant="subtle" className="py-2 px-3" onClick={() => void refresh()} disabled={refreshing}>
            <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
            Обновить
          </Button>
        </div>
      </div>
      {savedMessage && <p role="status" className="my-2 text-emerald-300">{savedMessage}</p>}
      {reviewDialog}
      {reservedError && <p role="alert" className="my-2 text-amber-300">{reservedError}</p>}
      {matchingReserved.length > 0 && (
        <details key={foundReserved ? "search" : "all"} open={foundReserved} className="card my-4 p-4">
          <summary className="cursor-pointer font-semibold">Требуют сверки · {matchingReserved.length}</summary>
          <p className="my-3 text-sm text-mute">Выбери номер, чтобы посмотреть документы и сохранить результат проверки.</p>
          <ul className="flex flex-wrap gap-2">
            {matchingReserved.map(row => (
              <li key={row.number}><button type="button" onClick={()=>setReview(row)}
                className="rounded-lg border border-ink-600 px-3 py-2 hover:border-gold underline underline-offset-4" aria-label={"Сверить №" + row.number}>{row.number}</button></li>
            ))}
          </ul>
        </details>
      )}
      <div className="grid sm:grid-cols-3 gap-3 mb-4 mt-4">
        <StatTile label="Активных" value={String(active.length)} tone="green" />
        <StatTile label="Продано на сумму" value={money(issuedSum)} tone="gold" />
        <StatTile label="Не погашено" value={money(liability)} tone="amber" sub="остатки на балансах" />
      </div>

      <div className="card filter-bar p-4 mb-4 flex flex-wrap items-end gap-2.5">
        <div className="relative flex-1 min-w-[200px] max-w-md">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-mute" />
          <input
            className="input pl-9"
            placeholder="Поиск по №, гостю, № заявки…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <div className="min-w-[150px]">
          <div className="text-[11px] uppercase tracking-wider text-mute mb-1">Статус</div>
          <Select
            value={status}
            onChange={setStatus}
            options={opts(
              ["all", "Все статусы"],
              ["active", "Активные"],
              ["used", "Использованные"],
              ["expired", "Просроченные"],
              ["cancelled", "Аннулированные"]
            )}
          />
        </div>
        <div className="min-w-[150px]">
          <div className="text-[11px] uppercase tracking-wider text-mute mb-1">Тип</div>
          <Select
            value={type}
            onChange={setType}
            options={opts(["all", "Все типы"], ["plastic", "Пластик"], ["digital", "Электронный"])}
          />
        </div>
        <div className="min-w-[140px]">
          <div className="text-[11px] uppercase tracking-wider text-mute mb-1">Действует до · с</div>
          <DatePicker
            className="input"
            aria-label="Действует до, начало периода"
            value={validFrom}
            onChange={setValidFrom}
          />
        </div>
        <div className="min-w-[140px]">
          <div className="text-[11px] uppercase tracking-wider text-mute mb-1">по</div>
          <DatePicker
            className="input"
            aria-label="Действует до, конец периода"
            value={validTo}
            min={validFrom || undefined}
            onChange={setValidTo}
          />
        </div>
        {hasDateFilter && (
          <Button
            variant="subtle"
            className="py-2 px-3"
            onClick={() => {
              setValidFrom("");
              setValidTo("");
            }}
          >
            Сбросить даты
          </Button>
        )}
      </div>

      <div className="card p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left min-w-[640px]">
            <thead className="text-[12px] uppercase tracking-wider text-mute border-b border-ink-700">
              <tr>
                <th className="px-4 py-3">№</th>
                <th className="px-4 py-3">Гость</th>
                <th className="px-4 py-3 hidden md:table-cell">Тип</th>
                <th className="px-4 py-3">Номинал</th>
                <th className="px-4 py-3">Остаток</th>
                <th className="px-4 py-3">Действует до</th>
                <th className="px-4 py-3">Статус</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-800">
              {filtered.map((c) => (
                <tr
                  key={c.number}
                  className={`hover:bg-ink-800/40 ${wasSpent(c) ? "cursor-pointer" : ""}`}
                  onClick={() => {
                    if (wasSpent(c)) void openUsages(c);
                  }}
                >
                  <td className="px-4 py-3 font-mono text-gold-soft">№{c.number}<div className="mt-1 font-sans text-xs text-mute">{c.buyerDealNumber && <span>Заявка №{c.buyerDealNumber} </span>}{c.amoLeadId && <a className="underline" href={`https://mansband.amocrm.ru/leads/detail/${c.amoLeadId}`} target="_blank" rel="noreferrer" onClick={e=>e.stopPropagation()}>Сделка CRM</a>}</div></td>
                  <td className="px-4 py-3 text-white">{c.guestName || "—"}</td>
                  <td className="px-4 py-3 hidden md:table-cell text-mute text-sm">
                    {c.type === "plastic" ? "Пластик" : "Электронный"}
                  </td>
                  <td className="px-4 py-3 text-mute-soft">{money(c.nominal)}</td>
                  <td className="px-4 py-3">
                    <div className="font-semibold text-emerald-300">{money(c.balance)}</div>
                    <div className="h-1.5 mt-1 w-24 bg-ink-700 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-gold"
                        style={{ width: `${c.nominal > 0 ? (c.balance / c.nominal) * 100 : 0}%` }}
                      />
                    </div>
                  </td>
                  <td className="px-4 py-3 text-mute text-[13px] whitespace-nowrap">{dateRu(c.validUntil)}</td>
                  <td className="px-4 py-3">
                    <Badge tone={statusTone[c.status]}>{c.status==="active" && c.validFrom && c.validFrom>moscowTodayYmd() ? `Действует с ${dateRu(c.validFrom)}` : statusLabel[c.status]}</Badge>
                  </td>
                  <td className="px-4 py-3">
                    {user?.role==="admin" && c.status==="active" && c.balance===c.nominal && <Button variant="ghost" className="mb-1 text-xs" onClick={e=>{e.stopPropagation();setCancelCert(c);setCancelReason("");setCancelError("");}}>Аннулировать</Button>}
                    {!certificateSpendingError(c) && (
                      <Button
                        variant="subtle"
                        className="py-1.5 px-3 text-[13px]"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRedeem(c);
                          setAmount("");
                          setRedeemError("");
                        }}
                      >
                        <Wallet size={14} /> Списать
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
              {filtered.length === 0 && !foundReserved && (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-mute">
                    <Filter size={20} className="mx-auto mb-2 opacity-50" />
                    {q.trim() || hasDateFilter ? "По фильтру ничего не найдено" : "Сертификатов пока нет"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Modal open={Boolean(cancelCert)} onClose={()=>{if(!cancelling)setCancelCert(null);}} title={`Аннулировать сертификат ${cancelCert?.number??""}`}>
        <p className="mb-3 text-sm text-mute">Только после подтверждённого возврата или ошибочного выпуска. Списания будут запрещены, номер и история сохранятся. Возврат денег оформляется отдельно.</p>
        <textarea className="input min-h-24" maxLength={500} value={cancelReason} placeholder="Причина аннулирования" onChange={e=>setCancelReason(e.target.value)} />
        {cancelError && <p role="alert" className="mt-3 text-sm text-red-300">{cancelError}</p>}
        <div className="mt-4 flex justify-end gap-2"><Button variant="outline" disabled={cancelling} onClick={()=>setCancelCert(null)}>Отмена</Button><Button disabled={cancelling||cancelReason.trim().length<3} onClick={async()=>{if(!cancelCert)return;setCancelling(true);try{await api.post(`/certificates/${encodeURIComponent(cancelCert.number)}/cancel`,{reason:cancelReason});setCancelCert(null);await refresh();}catch(e){setCancelError(e instanceof Error?e.message:"Не удалось аннулировать");}finally{setCancelling(false);}}}>Подтвердить аннулирование</Button></div>
      </Modal>
      <Modal
        open={!!usageCert}
        onClose={() => setUsageCert(null)}
        title={usageCert ? `Сертификат №${usageCert.number} · где использован` : "Сертификат"}
        wide
      >
        {usageCert && (
          <div className="space-y-3">
            <div className="text-[13px] text-mute">
              Номинал {money(usageCert.nominal)}
              {" · "}остаток {money(usageCert.balance)}
              {usageCert.guestName ? ` · ${usageCert.guestName}` : ""}
            </div>
            {usagesLoading && (
              <div className="flex items-center justify-center gap-2 text-mute text-sm py-8">
                <Loader2 size={16} className="animate-spin" /> Загрузка заявок…
              </div>
            )}
            {usagesError && <div className="text-amber-300/90 text-sm py-4 text-center">{usagesError}</div>}
            {!usagesLoading && !usagesError && usages.length === 0 && (
              <div className="text-mute text-sm py-8 text-center">В заявках этот сертификат ещё не списывали</div>
            )}
            {!usagesLoading && !usagesError && usages.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm min-w-[640px]">
                  <thead>
                    <tr className="text-left text-mute border-b border-ink-700">
                      <th className="pb-2 pr-3 font-medium">№ заявки</th>
                      <th className="pb-2 pr-3 font-medium">Дата</th>
                      <th className="pb-2 pr-3 font-medium">Клиент</th>
                      <th className="pb-2 pr-3 font-medium">Магазин</th>
                      <th className="pb-2 pr-3 font-medium">Консультант</th>
                      <th className="pb-2 pr-3 font-medium text-right">Списано</th>
                      <th className="pb-2 font-medium">Этап</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ink-800">
                    {usages.map((row) => (
                      <tr key={row.dealNumber}>
                        <td className="py-2.5 pr-3 font-mono text-gold-soft whitespace-nowrap">№{row.dealNumber}</td>
                        <td className="py-2.5 pr-3 text-mute whitespace-nowrap">
                          {dateRu(row.paidAt || row.createdAt)}
                        </td>
                        <td className="py-2.5 pr-3 text-white">{row.clientName || "—"}</td>
                        <td className="py-2.5 pr-3 text-mute">{row.store || "—"}</td>
                        <td className="py-2.5 pr-3 text-mute">{row.consultant || "—"}</td>
                        <td className="py-2.5 pr-3 text-right font-semibold text-white whitespace-nowrap">
                          {money(row.amount)}
                        </td>
                        <td className="py-2.5">
                          {row.stage ? <StageBadge stage={row.stage} /> : <span className="text-mute">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal open={!!redeem} onClose={() => setRedeem(null)} title={`Списание с сертификата №${redeem?.number}`}>
        {redeem && (
          <div className="space-y-4">
            <div className="flex items-center gap-3 rounded-lg bg-ink-900 border border-ink-700 p-3">
              <Ticket className="text-gold" size={20} />
              <div className="flex-1">
                <div className="text-white font-semibold">Остаток: {moneyWithKopecks(redeem.balance)}</div>
                <div className="text-mute text-sm">Гость: {redeem.guestName || "—"}</div>
              </div>
            </div>
            {redeemError && <p role="alert" className="text-red-400">{redeemError}</p>}
            <Field label="Сумма списания">
              <input
                className="input"
                inputMode="decimal"
                placeholder="0"
                value={amount}
                onChange={(e) => {
                  const value = e.target.value.replace(/\s/g, "");
                  if (/^\d*(?:[.,]\d{0,2})?$/.test(value)) setAmount(value);
                }}
              />
            </Field>
            {amountRub > 0 && (
              <div className="text-[13px] text-emerald-300">
                После списания останется: {moneyWithKopecks(Math.max(0, redeem.balance - amountRub))}
              </div>
            )}
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setAmount(String(redeem.balance))}>
                Весь баланс
              </Button>
              <div className="flex-1" />
              <Button
                disabled={redeemBusy || !Number.isFinite(amountRub) || amountRub <= 0 || amountRub > redeem.balance || Boolean(certificateSpendingError(redeem))}
                onClick={async () => {
                  if (redeemBusy) return;
                  setRedeemBusy(true);setRedeemError("");
                  try {
                    const updated = await redeemCertificate(redeem.number, amountRub, redeem.balance);
                    setList(prev => prev.map(c => c.number === updated.number ? { ...c, ...updated } : c));
                    setRedeem(null);
                  } catch (error) {
                    setRedeemError(error instanceof Error ? error.message : "Списание не подтверждено");
                    if (!USE_MOCK) {
                      const current = await api.get<Certificate>(`/certificates/${encodeURIComponent(redeem.number)}`).catch(() => null);
                      if (current) {
                        setRedeem(prev => prev?.number === current.number ? current : prev);
                        setList(prev => prev.map(c => c.number === current.number ? { ...c, ...current } : c));
                      }
                    }
                  }
                  finally {setRedeemBusy(false);}
                }}
              >
                Списать {amountRub > 0 ? moneyWithKopecks(amountRub) : ""}
              </Button>
            </div>
            <p className="hint-only text-[12px] text-mute">
              Если после списания остаток = 0 — статус «Использован». Обычно списание идёт из продажи
              (оплата способом «Сертификат»).
            </p>
          </div>
        )}
      </Modal>
      <Modal open={importOpen} onClose={() => setImportOpen(false)} title="Импорт сертификатов и номиналов">
        <div className="space-y-4">
          <p className="text-sm text-mute">Колонки: номер, номинал, остаток, тип, получатель, дата выдачи, действителен с, действителен до. Даты — ГГГГ-ММ-ДД. Неизвестные суммы и сроки не подставляй.</p>
          <Field label="CSV-файл" hint="Поддерживаются запятая или точка с запятой; сначала обязателен dry-run">
            <input
              type="file"
              accept=".csv,text/csv"
              className="input"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (!file) return;
                file.text().then((text) => {
                  setCsv(text);
                  setImportPreview(null);
                });
              }}
            />
          </Field>
          {importPreview && (
            <div className="rounded-lg border border-ink-700 p-3 text-sm text-mute">
              Валидных строк: <strong className="text-white">{importPreview.valid}</strong>
              {" · "}дублей в реестре: <strong className="text-white">{importPreview.conflicts.length}</strong>
              {" · "}ошибок: <strong className={importPreview.errors.length ? "text-amber-300" : "text-white"}>{importPreview.errors.length}</strong>
              {importPreview.imported > 0 && <>{" · "}импортировано: <strong className="text-emerald-300">{importPreview.imported}</strong></>}
              {importPreview.errors.slice(0, 5).map((error) => <div key={`${error.line}:${error.message}`} className="mt-1 text-amber-300">Строка {error.line}: {error.message}</div>)}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="subtle" disabled={!csv || importing} onClick={() => void runImport(true)}>Проверить</Button>
            <Button
              disabled={!importPreview?.dryRun || importPreview.errors.length > 0 || importing}
              onClick={() => void runImport(false)}
            >
              Импортировать
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
