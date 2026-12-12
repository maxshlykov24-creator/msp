import { DatePicker } from "../components/DatePicker";
import { useEffect, useMemo, useRef, useState } from "react";
import { Send, Check, ArrowLeftRight, Banknote, Coins, ReceiptText, Plus, Trash2, Undo2, Wallet } from "lucide-react";
import { useStore } from "../store";
import { money, timeOf, shortDate } from "../lib/format";
import { Button, Modal, Select, opts } from "../components/ui";
import { api, USE_MOCK } from "../api/client";
import { EDWIN_CASH_METHOD, EDWIN_EXPENSE_CATEGORIES, paymentMethodLabel } from "@kassa/shared";
import { DEFAULT_PAYOUT_METHOD_ID, PaymentMethodSelect } from "../components/PaymentMethodSelect";

const EXPENSE_METHOD_PLACEHOLDER = "— выбрать —";
const EXPENSE_EXTRA_METHODS = [EDWIN_CASH_METHOD];
import { useAuth } from "../auth/AuthContext";
import { canSeeFinanceQueues } from "../auth/roles";
import type { Deal } from "../data/types";
import { DealWorkspace } from "./DealWorkspace";
import { Hint } from "../lib/hints";
import { inPeriod, periodStart, QueuePeriodBar, type QueuePeriod } from "../components/QueuePeriod";

type ExtendedQueueItem = Omit<ReturnType<typeof useStore>["queue"][number], "kind"> & {
  kind:
    | "change"
    | "refund"
    | "tips"
    | "invoice"
    | "invoice_check"
    | "documents"
    | "documents_hand"
    | "atelier"
    | "salary";
  issueMethod?: string;
};

/** Строка ведомости ЗП в metadata позиции очереди (см. api/services/payroll.ts). */
interface SalaryRow {
  consultant: string;
  basePay: number;
  /** Выручка за период — база премий и штрафов в процентах (созвон 04.09). */
  periodRevenue?: number;
  conversionPct: number | null;
  conversionBonusPct?: number;
  conversionBonus: number;
  upt: number | null;
  uptBonusPct?: number;
  uptBonus: number;
  conversionPenaltyPct?: number;
  conversionPenalty?: number;
  uptPenaltyPct?: number;
  uptPenalty?: number;
  total: number;
  days: Array<{ date: string; revenue: number; pctAmount: number; payout: number; floorApplied: boolean }>;
}

/** Подпись премии/штрафа: «5% от 120 000 ₽» — видно, откуда сумма. */
function pctHint(pct: number | undefined, revenue: number | undefined): string {
  if (!pct) return "";
  return revenue != null ? ` · ${pct}% от ${money(revenue)}` : ` · ${pct}%`;
}

const KIND_LABEL: Record<string, string> = {
  change: "Сдача",
  refund: "Сделать возврат",
  tips: "Чаевые",
  invoice: "Выставить счет",
  invoice_check: "Проверить оплату",
  documents: "Подготовить документы",
  documents_hand: "Передать документы",
  atelier: "Оплатить ателье",
  salary: "Выдать зарплату",
};

const EDWIN_KIND_CHIPS = [
  { id: "change", label: "Сдача" },
  { id: "tips", label: "Чаевые" },
  { id: "refund", label: "Возвраты" },
  { id: "invoice", label: "Выставить счет" },
  { id: "invoice_check", label: "Проверить оплату" },
  { id: "salary", label: "Зарплата" },
] as const;

function FilterChip({
  active,
  onClick,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count?: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`px-3 py-1.5 rounded-lg text-[13px] font-medium ${
        active
          ? "bg-gold/15 text-gold-soft border border-gold/40"
          : "text-mute hover:bg-ink-800 border border-transparent"
      }`}
    >
      {label}
      {count != null && count > 0 && <span className="ml-1.5 opacity-70">{count}</span>}
    </button>
  );
}

/** Счёт компании: номер и дата — не выдача наличных. */
function isCompanyInvoiceTask(kind: string): boolean {
  return kind === "invoice" || kind === "invoice_check";
}

/** Позиции очереди Миши в очереди Эдвина не показываем — у них свой экран. */
const MISHA_KINDS = new Set(["documents", "documents_hand", "atelier"]);

function todayYmd(): string {
  return new Date().toISOString().slice(0, 10);
}

interface ExpenseSplitRow {
  id: string;
  methodId: string;
  amount: string;
}

export function EdwinQueue() {
  const { queue, issueQueueItem, reopenQueueItem, deals } = useStore();
  const { user } = useAuth();
  const allowed = canSeeFinanceQueues(user?.role);
  const rows = queue as unknown as ExtendedQueueItem[];
  const [kind, setKind] = useState("all");
  const [status, setStatus] = useState("pending");
  const [period, setPeriod] = useState<QueuePeriod>("all");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [reopening, setReopening] = useState<string | null>(null);
  const [issueError, setIssueError] = useState("");
  const [issueBusy, setIssueBusy] = useState(false);
  const [issuing, setIssuing] = useState<ExtendedQueueItem | null>(null);
  const [issueMethod, setIssueMethod] = useState(DEFAULT_PAYOUT_METHOD_ID);
  const [issueAmount, setIssueAmount] = useState("");
  const [balances, setBalances] = useState<Array<{ account: string; balance: number }>>([]);
  const [invoiceItem, setInvoiceItem] = useState<ExtendedQueueItem | null>(null);
  const [invoiceNo, setInvoiceNo] = useState("");
  const [invoiceDate, setInvoiceDate] = useState(todayYmd());
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  const [salaryItem, setSalaryItem] = useState<ExtendedQueueItem | null>(null);
  const [salaryExpanded, setSalaryExpanded] = useState<string | null>(null);
  const [openDeal, setOpenDeal] = useState<Deal | null>(null);
  const [dealLoading, setDealLoading] = useState(false);
  const [dealError, setDealError] = useState<string | null>(null);

  const expenseLock = useRef(false);
  const [expenseBusy, setExpenseBusy] = useState(false);
  const [expenseNotice, setExpenseNotice] = useState("");
  const expenseSlot = "kassa:expense:" + user?.id;
  const [expenseOpen, setExpenseOpen] = useState(false);
  const [expenseCategory, setExpenseCategory] = useState<string>(EDWIN_EXPENSE_CATEGORIES[0]);
  const [expenseAmount, setExpenseAmount] = useState("");
  const [expenseMethod, setExpenseMethod] = useState("");
  const [expenseComment, setExpenseComment] = useState("");
  const [expenseDate, setExpenseDate] = useState(todayYmd());
  const [expenseSplits, setExpenseSplits] = useState<ExpenseSplitRow[]>([]);
  const [expenseError, setExpenseError] = useState<string | null>(null);

  const edwinRows = rows.filter((q) => !MISHA_KINDS.has(q.kind));
  const pending = edwinRows.filter((q) => q.status === "pending" || q.metadata?.financialSyncError);
  const issued = edwinRows.filter((q) => q.status === "issued");
  const pendingSum = pending.reduce((s, q) => s + (q.amount - (q.issuedAmount ?? 0)), 0);
  const periodFromDay = periodStart(period);
  const issuedInPeriod = edwinRows.filter(
    (q) => q.status === "issued" && inPeriod(q.issuedAt ?? q.createdAt, periodFromDay)
  );
  const issuedSum = issuedInPeriod.reduce((s, q) => s + (q.issuedAmount || q.amount), 0);
  const filtered = useMemo(() => {
    const kindOrder = EDWIN_KIND_CHIPS.map((k) => k.id);
    return rows
      .filter((q) => {
        const day = q.createdAt.slice(0, 10);
        if (MISHA_KINDS.has(q.kind)) return false;
        return (
          (kind === "all" || q.kind === kind) &&
          (status === "all" || q.status === status || (status === "pending" && q.metadata?.financialSyncError)) &&
          (!dateFrom || day >= dateFrom) &&
          (!dateTo || day <= dateTo)
        );
      })
      .sort((a, b) => {
        const ka = kindOrder.indexOf(a.kind as (typeof kindOrder)[number]);
        const kb = kindOrder.indexOf(b.kind as (typeof kindOrder)[number]);
        if (ka !== kb) return (ka === -1 ? 99 : ka) - (kb === -1 ? 99 : kb);
        return b.createdAt.localeCompare(a.createdAt);
      });
  }, [rows, kind, status, dateFrom, dateTo]);

  const kindCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const q of edwinRows) {
      const day = q.createdAt.slice(0, 10);
      if (status !== "all" && q.status !== status && !(status === "pending" && q.metadata?.financialSyncError)) continue;
      if (dateFrom && day < dateFrom) continue;
      if (dateTo && day > dateTo) continue;
      counts[q.kind] = (counts[q.kind] ?? 0) + 1;
    }
    return counts;
  }, [edwinRows, status, dateFrom, dateTo]);

  const issuedToday = issued.filter((q) => (q.issuedAt ?? q.createdAt).slice(0, 10) === todayYmd()).length;

  function loadBalances() {
    if (USE_MOCK || !allowed) return;
    api.get<Array<{ account: string; balance: number }>>("/balances").then(setBalances).catch(() => {});
  }

  useEffect(() => {
    loadBalances();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed]);

  const issuingRemainder = issuing ? issuing.amount - (issuing.issuedAmount ?? 0) : 0;

  async function openDealByNumber(dealNumber: number) {
    setDealError(null);
    setOpenDeal(null);
    const cached = deals.find((d) => d.number === dealNumber);
    if (cached) {
      setOpenDeal(cached);
      return;
    }
    if (USE_MOCK) {
      setDealError(`Заявка #${dealNumber} не найдена в списке`);
      return;
    }
    setDealLoading(true);
    try {
      const deal = await api.get<Deal | null>(`/deals/${dealNumber}`);
      if (!deal || typeof deal !== "object" || !("number" in deal)) {
        setDealError(`Заявка #${dealNumber} не найдена`);
        return;
      }
      setOpenDeal(deal);
    } catch (err) {
      setDealError(err instanceof Error ? err.message : `Заявка #${dealNumber} не найдена`);
    } finally {
      setDealLoading(false);
    }
  }

  function openIssue(item: ExtendedQueueItem) {
    setIssuing(item);
    setIssueMethod(DEFAULT_PAYOUT_METHOD_ID);
    setIssueAmount(String(Math.round(item.amount - (item.issuedAmount ?? 0))));
  }

  function openInvoice(item: ExtendedQueueItem) {
    setInvoiceItem(item);
    const metaNo = item.metadata?.invoiceNo as string | undefined;
    setInvoiceNo(String(metaNo || item.destination || ""));
    setInvoiceDate(String((item.metadata?.invoiceDate as string | undefined) || todayYmd()));
    setInvoiceError(null);
  }

  /**
   * «Счёт выставлен» → сразу задача «Проверить оплату»;
   * «Счёт оплачен» → цепочка Миши.
   */
  async function saveInvoice(markPaid: boolean) {
    if (!invoiceItem) return;
    setInvoiceError(null);
    if (!USE_MOCK) {
      try {
        await api.patch(`/deals/${invoiceItem.dealNumber}/company`, {
          invoiceNo: invoiceNo.trim(),
          invoiceDate,
          invoiceStatus: markPaid ? "paid" : "awaiting_payment",
        });
      } catch (err) {
        setInvoiceError(err instanceof Error ? err.message : "Не удалось обновить счёт");
        return;
      }
    }
    setInvoiceItem(null);
  }

  function companyMeta(q: ExtendedQueueItem) {
    const m = q.metadata ?? {};
    const invoiceNoMeta =
      (typeof m.invoiceNo === "string" && m.invoiceNo.trim()) ||
      (q.kind === "invoice_check" ? String(q.destination || "").trim() : "");
    const company =
      (typeof m.companyName === "string" && m.companyName.trim()) ||
      q.client ||
      "";
    const buyer =
      typeof m.buyerName === "string" && m.buyerName.trim() ? m.buyerName.trim() : "";
    return { invoiceNoMeta, company, buyer };
  }

  async function confirmIssue() {
    if (!issuing || issueBusy) return;
    setIssueBusy(true); setIssueError("");
    const requested = Number(issueAmount) || issuingRemainder;
    const amount = Math.min(Math.max(1, requested), issuingRemainder);
    try { await issueQueueItem(issuing.id, issueMethod, amount); }
    catch (error) { setIssueError(error instanceof Error ? error.message : "Не удалось записать выплату"); return; }
    finally { setIssueBusy(false); }
    setIssuing(null);
    window.setTimeout(loadBalances, 300);
  }

  async function reopenItem(item: ExtendedQueueItem) {
    if (!confirm(`Вернуть «${KIND_LABEL[item.kind] ?? item.kind}» #${item.dealNumber} в работу?`)) {
      return;
    }
    setReopening(item.id);
    try {
      await reopenQueueItem(item.id);
      window.setTimeout(loadBalances, 300);
    } catch {
      // store уже откатил через reloadQueue
    } finally {
      setReopening(null);
    }
  }

  // Разбивка расхода: пока строк нет — весь расход идёт одним способом.
  const splitsTotal = expenseSplits.reduce((s, row) => s + (Number(row.amount) || 0), 0);

  function addSplit() {
    setExpenseSplits((prev) => {
      // Первый клик: сразу два способа — текущий «Способ оплаты» + вторая строка.
      // Иначе пришлось бы жать кнопку дважды, чтобы разбить оплату.
      if (prev.length === 0) {
        return [
          { id: crypto.randomUUID(), methodId: expenseMethod, amount: "" },
          { id: crypto.randomUUID(), methodId: "", amount: "" },
        ];
      }
      const currentTotal = prev.reduce((s, row) => s + (Number(row.amount) || 0), 0);
      const rest = Math.max(0, (Number(expenseAmount) || 0) - currentTotal);
      return [
        ...prev,
        { id: crypto.randomUUID(), methodId: "", amount: rest ? String(rest) : "" },
      ];
    });
  }

  function resetExpense() {
    setExpenseAmount("");
    setExpenseMethod("");
    setExpenseComment("");
    setExpenseSplits([]);
    setExpenseDate(todayYmd());
    setExpenseError(null);
  }

  function confirmedExpense() {
    sessionStorage.removeItem(expenseSlot);
    setExpenseOpen(false);
    resetExpense();
    loadBalances();
  }

  async function openExpense() {
    if (expenseLock.current) return;
    setExpenseNotice("");
    const pending = sessionStorage.getItem(expenseSlot);
    if (pending && !USE_MOCK) {
      expenseLock.current = true;
      setExpenseBusy(true);
      try {
        const { expense } = await api.get<{ expense: { amount: number } | null }>("/expenses/saved/" + pending);
        if (expense) {
          confirmedExpense();
          setExpenseNotice("Расход сохранён · " + money(expense.amount));
          return;
        }
      } catch {
        setExpenseNotice("Не удалось проверить предыдущий расход. Повторите проверку.");
        return;
      } finally {
        expenseLock.current = false;
        setExpenseBusy(false);
      }
    }
    setExpenseOpen(true);
  }

  async function saveExpense() {
    if (expenseLock.current) return;
    const amount = Number(expenseAmount);
    if (!amount || !expenseDate) return;
    if (expenseSplits.length === 0 && !expenseMethod) {
      setExpenseError("Выберите способ оплаты");
      return;
    }
    if (expenseSplits.some((row) => !row.methodId)) {
      setExpenseError("Выберите способ оплаты во всех строках");
      return;
    }
    if (expenseSplits.length > 0 && Math.abs(splitsTotal - amount) > 0.01) {
      setExpenseError("Разбивка по способам не сходится с суммой расхода");
      return;
    }
    setExpenseError(null);
    if (!USE_MOCK) {
      try {
        expenseLock.current = true;
        setExpenseBusy(true);
        const operationId = sessionStorage.getItem(expenseSlot) ?? crypto.randomUUID();
        sessionStorage.setItem(expenseSlot, operationId);
        await api.post("/expenses", {
          operationId,
          category: expenseCategory,
          amount,
          account: expenseSplits[0]?.methodId ?? expenseMethod,
          splits: expenseSplits.length
            ? expenseSplits.map((row) => ({ methodId: row.methodId, amount: Number(row.amount) || 0 }))
            : undefined,
          description: expenseComment.trim() || undefined,
          spentAt: new Date(`${expenseDate}T12:00:00`).toISOString(),
        });
      } catch (error) {
        const pending = sessionStorage.getItem(expenseSlot);
        const receipt = pending && await api.get<{ expense: { amount: number } | null }>("/expenses/saved/" + pending).catch(() => null);
        if (receipt && receipt.expense) {
          setExpenseNotice("Расход сохранён · " + money(receipt.expense.amount));
        } else {
          setExpenseError(error instanceof Error ? error.message : "Не удалось подтвердить расход");
          return;
        }
      } finally {
        expenseLock.current = false;
        setExpenseBusy(false);
      }
    }
    confirmedExpense();
  }

  if (!allowed) {
    return (
      <div className="max-w-2xl mx-auto card py-10 text-center text-mute">
        Очередь Эдвина доступна только финансам, РОПу и администратору. Сдачу и чаевые, которые
        выдали сами, отмечайте в карточке заявки.
      </div>
    );
  }

  function whoCell(q: ExtendedQueueItem): { title: string; sub: string } {
    if (q.kind === "salary") {
      return { title: q.destination || "Ведомость", sub: "консультанты" };
    }
    if (isCompanyInvoiceTask(q.kind)) {
      const { invoiceNoMeta, company, buyer } = companyMeta(q);
      return {
        title: company || q.client || "—",
        sub: [buyer && buyer !== company ? buyer : null, invoiceNoMeta ? `счёт ${invoiceNoMeta}` : null]
          .filter(Boolean)
          .join(" · "),
      };
    }
    return { title: q.client || "—", sub: q.destination || "" };
  }

  function KindIcon({ kind }: { kind: string }) {
    if (kind === "salary") return <Wallet size={15} />;
    if (kind === "refund") return <ArrowLeftRight size={15} />;
    if (kind === "tips") return <Coins size={15} />;
    if (isCompanyInvoiceTask(kind)) return <ReceiptText size={15} />;
    return <Banknote size={15} />;
  }

  return (
    <div className="max-w-7xl mx-auto">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-1">
        <div className="flex items-center gap-2">
          <Send className="text-gold" size={22} />
          <h1 className="text-2xl font-extrabold text-white">Очередь Эдвина</h1>
        </div>
        {expenseNotice && <span role="status" className="text-sm">{expenseNotice}</span>}
        <Button disabled={expenseBusy} onClick={() => void openExpense()}>
          <Plus size={16} /> Расход
        </Button>
      </div>
      <Hint>
        Сдача, чаевые, возвраты, счета и зарплата. В работе — что ещё не выдано. Кто, когда и каким
        способом выдал, видно в закрытых. Расход пишется на выбранный счёт.
      </Hint>

      <QueuePeriodBar
        period={period}
        onChange={setPeriod}
        tiles={[
          { label: "В работе", value: String(pending.length), sub: money(pendingSum), tone: "amber" },
          { label: "Сделано", value: String(issuedInPeriod.length), tone: "green" },
          { label: "Выдано", value: money(issuedSum), tone: "gold" },
        ]}
      />

      <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="inline-flex border border-ink-700 rounded-lg overflow-hidden">
          {(
            [
              ["pending", "К выдаче", pending.length],
              ["issued", "Выдано", issued.length],
              ["all", "Все", edwinRows.length],
            ] as const
          ).map(([id, label, count]) => (
            <button
              key={id}
              type="button"
              className={`px-4 py-2 text-sm ${
                status === id ? "bg-gold text-ink-950 font-semibold" : "text-mute hover:text-white"
              }`}
              onClick={() => setStatus(id)}
            >
              {label}
              {count > 0 && <span className="ml-2 opacity-80">{count}</span>}
            </button>
          ))}
        </div>
        <span className="text-[12px] text-mute">
          {status === "pending" && pendingSum > 0 ? `к выдаче ${money(pendingSum)}` : `${filtered.length}`}
          {issuedToday > 0 ? ` · сегодня выдано ${issuedToday}` : ""}
        </span>
      </div>

      {balances.length > 0 && (
        <div className="card px-4 py-3 mb-4 flex flex-wrap gap-x-5 gap-y-1 text-sm">
          {balances.map((row) => (
            <span key={row.account} className="text-mute">
              {paymentMethodLabel(row.account)}:{" "}
              <strong className="text-white">{money(row.balance)}</strong>
            </span>
          ))}
        </div>
      )}

      <div className="card filter-bar p-4 mb-3 flex flex-wrap items-center gap-2.5">
        <label className="text-[12px] text-mute flex items-center gap-2">
          с
          <DatePicker
            className="input py-2 text-sm min-w-[150px]"
            aria-label="Период с"
            value={dateFrom}
            onChange={setDateFrom}
          />
        </label>
        <label className="text-[12px] text-mute flex items-center gap-2">
          по
          <DatePicker
            className="input py-2 text-sm min-w-[150px]"
            aria-label="Период по"
            value={dateTo}
            min={dateFrom || undefined}
            onChange={setDateTo}
          />
        </label>
      </div>

      <div className="flex flex-wrap gap-1.5 mb-4">
        <FilterChip active={kind === "all"} onClick={() => setKind("all")} label="Все виды" />
        {EDWIN_KIND_CHIPS.map((opt) => (
          <FilterChip
            key={opt.id}
            active={kind === opt.id}
            onClick={() => setKind(opt.id)}
            label={opt.label}
            count={kindCounts[opt.id] ?? 0}
          />
        ))}
      </div>

      <div className="card p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[920px]">
            <thead className="text-[11px] uppercase tracking-wider text-mute border-b border-ink-800">
              <tr>
                <th className="text-left px-3 py-2.5 font-medium">Вид</th>
                <th className="text-left px-3 py-2.5 font-medium">Кому</th>
                <th className="text-left px-3 py-2.5 font-medium">Заявка</th>
                <th className="text-left px-3 py-2.5 font-medium">Сумма</th>
                <th className="text-left px-3 py-2.5 font-medium">Когда</th>
                <th className="px-3 py-2.5 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-800">
              {filtered.map((q) => {
                const already = q.issuedAmount ?? 0;
                const remainder = Math.max(0, q.amount - already);
                const who = whoCell(q);
                const when = q.status === "issued" ? q.issuedAt ?? q.createdAt : q.createdAt;
                return (
                  <tr
                    key={q.id}
                    className="hover:bg-ink-800/40 cursor-pointer transition"
                    onClick={() => {
                      if (q.kind === "salary") {
                        setSalaryItem(q);
                        setSalaryExpanded(null);
                      } else {
                        void openDealByNumber(q.dealNumber);
                      }
                    }}
                  >
                    <td className="px-3 py-3 align-top">
                      <div className="flex items-center gap-2">
                        <span className="w-8 h-8 rounded-lg grid place-items-center bg-white/10 text-white shrink-0">
                          <KindIcon kind={q.kind} />
                        </span>
                        <span className="text-white font-medium text-[13px] whitespace-nowrap">
                          {KIND_LABEL[q.kind] ?? q.kind}
                        </span>
                      </div>
                    </td>
                    <td className="px-3 py-3 align-top min-w-0">
                      <div className="text-white text-[13px] leading-snug line-clamp-2">{who.title}</div>
                      {who.sub && <div className="text-[12px] text-mute mt-0.5 truncate">{who.sub}</div>}
                      {q.status === "pending" && already > 0 && !isCompanyInvoiceTask(q.kind) && (
                        <div className="text-[11px] text-amber-300/90 mt-0.5">
                          выдано {money(already)} · осталось {money(remainder)}
                        </div>
                      )}
                      {q.metadata?.source === "money_cancellation" && <div className="text-[11px] text-mute mt-1">Отмена · {String(q.metadata.approvedBy??"")} · {String(q.metadata.reason??"")}</div>}
                      {Boolean(q.metadata?.financialSyncError) && <div className="text-[11px] text-amber-300 mt-1">
                        Выдача записана. Документ МойСклад не подтверждён. Повторно деньги не выдавайте.
                        <button className="underline ml-2" onClick={async(e)=>{e.stopPropagation();try{await api.post(`/queue/${q.id}/sync`,{});window.location.reload();}catch(error){window.alert(error instanceof Error?error.message:"Не удалось сверить");}}}>Сверить документ</button>
                      </div>}
                      {(q.payouts ?? []).length > 0 && (
                        <div className="text-[11px] text-mute mt-0.5">
                          {(q.payouts ?? [])
                            .map((p) => `${money(p.amount)} · ${paymentMethodLabel(p.methodId)}`)
                            .join(" · ")}
                        </div>
                      )}
                      {q.status === "issued" && q.issuedBy && (
                        <div className="text-[11px] text-mute mt-0.5">
                          {q.issuedBy}
                          {q.issueMethod ? ` · ${paymentMethodLabel(q.issueMethod)}` : ""}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-3 align-top text-[13px] text-white whitespace-nowrap">
                      {q.kind === "salary" ? "—" : `#${q.dealNumber}`}
                    </td>
                    <td className="px-3 py-3 align-top text-[13px] text-white font-semibold tabular-nums whitespace-nowrap">
                      {q.amount > 0 ? money(q.status === "pending" ? remainder || q.amount : q.amount) : "—"}
                    </td>
                    <td className="px-3 py-3 align-top text-[12px] text-mute tabular-nums whitespace-nowrap">
                      <div>{shortDate(when)}</div>
                      <div className="text-[11px] text-mute/80">{timeOf(when)}</div>
                    </td>
                    <td className="px-3 py-3 align-top text-right" onClick={(e) => e.stopPropagation()}>
                      {q.status === "pending" && isCompanyInvoiceTask(q.kind) && (
                        <Button
                          variant="subtle"
                          className="py-1.5 px-2.5 text-[12px]"
                          onClick={() => openInvoice(q)}
                        >
                          <ReceiptText size={14} />
                          {q.kind === "invoice" ? "Выставить счет" : "Проверить оплату"}
                        </Button>
                      )}
                      {q.status === "pending" && !isCompanyInvoiceTask(q.kind) && q.kind !== "atelier" && (
                        <Button
                          variant="subtle"
                          className="py-1.5 px-2.5 text-[12px]"
                          onClick={() => openIssue(q)}
                        >
                          <Check size={14} /> Выдать
                        </Button>
                      )}
                      {q.status === "issued" && q.metadata?.source !== "money_cancellation" && (
                        <Button
                          variant="subtle"
                          className="py-1.5 px-2.5 text-[12px]"
                          disabled={reopening === q.id}
                          onClick={() => void reopenItem(q)}
                        >
                          <Undo2 size={14} /> Вернуть
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {filtered.length === 0 && (
          <div className="py-10 text-center text-mute">По фильтру операций нет</div>
        )}
      </div>

      <Modal
        open={!!issuing}
        onClose={() => setIssuing(null)}
        title={`Выдать ${issuing ? money(issuingRemainder) : ""}`}
      >
        <div className="space-y-4">
          <div>
            <div className="field-label">
              Способ выдачи{" "}
              {issuing?.kind === "tips"
                ? "чаевых"
                : issuing?.kind === "refund"
                  ? "возврата"
                  : issuing?.kind === "salary"
                    ? "зарплаты"
                    : "сдачи"}
            </div>
            <PaymentMethodSelect value={issueMethod} onChange={setIssueMethod} withCertificate={false} />
          </div>
          <div>
            <div className="field-label flex items-center justify-between gap-2">
              <span>Сумма выдачи</span>
              <button
                type="button"
                className="text-[11px] text-gold-soft hover:text-white normal-case tracking-normal font-semibold"
                onClick={() => setIssueAmount(String(Math.round(issuingRemainder)))}
              >
                вся сумма
              </button>
            </div>
            <input
              className="input"
              inputMode="numeric"
              value={issueAmount}
              onChange={(e) => setIssueAmount(e.target.value.replace(/\D/g, ""))}
            />
            <div className="text-[12px] text-mute mt-1">
              {issueError && <span role="alert" className="text-red-400">{issueError}</span>}
              Можно выдать частями: остаток {money(Math.max(0, issuingRemainder - (Number(issueAmount) || 0)))} останется в очереди.
            </div>
          </div>
          <div className="flex justify-end">
            <Button disabled={issueBusy || !Number(issueAmount)} onClick={confirmIssue}>
              <Check size={15} /> Подтвердить выдачу
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={!!salaryItem}
        onClose={() => setSalaryItem(null)}
        title={salaryItem ? `Ведомость · ${salaryItem.destination}` : "Ведомость"}
      >
        {salaryItem && (() => {
          const rows = ((salaryItem.metadata?.rows as SalaryRow[] | undefined) ?? []);
          return (
            <div className="space-y-3">
              {rows.length === 0 && (
                <div className="text-mute text-sm py-4 text-center">Ведомость пуста</div>
              )}
              {rows.map((r) => (
                <div key={r.consultant} className="rounded-lg border border-ink-700 bg-ink-900/50">
                  <button
                    type="button"
                    className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-left"
                    onClick={() =>
                      setSalaryExpanded((prev) => (prev === r.consultant ? null : r.consultant))
                    }
                  >
                    <span className="text-white font-medium">{r.consultant}</span>
                    <span className="text-white font-semibold">{money(r.total)}</span>
                  </button>
                  {salaryExpanded === r.consultant && (
                    <div className="px-3 pb-3 text-[13px] space-y-1.5">
                      {r.days.map((d) => (
                        <div key={d.date} className="flex justify-between text-mute">
                          <span>
                            {shortDate(d.date)} · выручка {money(d.revenue)}
                            {d.floorApplied ? " · ставка" : " · %"}
                          </span>
                          <span className="text-white">{money(d.payout)}</span>
                        </div>
                      ))}
                      <div className="flex justify-between text-mute pt-1 border-t border-ink-700">
                        <span>База за дни</span>
                        <span className="text-white">{money(r.basePay)}</span>
                      </div>
                      <div className="flex justify-between text-mute">
                        <span>
                          Премия за конверсию
                          {r.conversionPct != null ? ` (${r.conversionPct.toFixed(1)}%)` : ""}
                          {pctHint(r.conversionBonusPct, r.periodRevenue)}
                        </span>
                        <span className="text-white">{money(r.conversionBonus)}</span>
                      </div>
                      <div className="flex justify-between text-mute">
                        <span>
                          Премия за UPT{r.upt != null ? ` (${r.upt.toFixed(2)})` : ""}
                          {pctHint(r.uptBonusPct, r.periodRevenue)}
                        </span>
                        <span className="text-white">{money(r.uptBonus)}</span>
                      </div>
                      {/* Штрафы за период — вычитаются из итога (созвон 04.09). */}
                      {!!r.conversionPenalty && (
                        <div className="flex justify-between text-mute">
                          <span>
                            Штраф за конверсию
                            {pctHint(r.conversionPenaltyPct, r.periodRevenue)}
                          </span>
                          <span className="text-red-300">−{money(r.conversionPenalty)}</span>
                        </div>
                      )}
                      {!!r.uptPenalty && (
                        <div className="flex justify-between text-mute">
                          <span>Штраф за UPT{pctHint(r.uptPenaltyPct, r.periodRevenue)}</span>
                          <span className="text-red-300">−{money(r.uptPenalty)}</span>
                        </div>
                      )}
                      <div className="flex justify-between pt-1 border-t border-ink-700">
                        <span className="text-mute">К выплате</span>
                        <span className="text-white font-semibold">{money(r.total)}</span>
                      </div>
                    </div>
                  )}
                </div>
              ))}
              <div className="flex items-center justify-between pt-1">
                <div className="text-mute text-sm">
                  Итого {money(salaryItem.amount)} · выдача частями пишется расходом «Зарплата»
                </div>
                {salaryItem.status === "pending" && (
                  <Button
                    onClick={() => {
                      const item = salaryItem;
                      setSalaryItem(null);
                      openIssue(item);
                    }}
                  >
                    <Check size={15} /> Выдать
                  </Button>
                )}
              </div>
            </div>
          );
        })()}
      </Modal>

      <Modal
        open={!!invoiceItem}
        onClose={() => setInvoiceItem(null)}
        title={
          invoiceItem
            ? invoiceItem.kind === "invoice_check"
              ? `Проверить оплату · #${invoiceItem.dealNumber}`
              : `Выставить счет · #${invoiceItem.dealNumber}`
            : "Счёт"
        }
      >
        <div className="space-y-4">
          {invoiceItem &&
            (() => {
              const { company, buyer } = companyMeta(invoiceItem);
              return (
                <div className="rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-[13px]">
                  <div className="text-white font-medium">{company || "Компания"}</div>
                  <div className="text-mute mt-0.5">
                    {[
                      buyer && buyer !== company ? buyer : null,
                      invoiceItem.amount > 0 ? `к оплате ${money(invoiceItem.amount)}` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
              );
            })()}
          <div className="grid sm:grid-cols-2 gap-3">
            <label>
              <div className="field-label">Номер счёта</div>
              <input
                className="input"
                value={invoiceNo}
                onChange={(e) => setInvoiceNo(e.target.value)}
                placeholder="СЧ-2026-…"
              />
            </label>
            <label>
              <div className="field-label">Дата счёта</div>
              <DatePicker
                className="input"
                aria-label="Дата счёта"
                value={invoiceDate}
                onChange={setInvoiceDate}
              />
            </label>
          </div>
          {invoiceItem?.kind === "invoice" && (
            <div className="text-[12px] text-mute">
              После «Счёт выставлен» сразу появится задача «Проверить оплату» по этой заявке.
            </div>
          )}
          {invoiceError && (
            <div className="text-[13px] text-red-300 bg-red-400/10 border border-red-400/30 rounded-lg px-3 py-2">
              {invoiceError}
            </div>
          )}
          <div className="flex justify-end gap-2">
            {invoiceItem && (
              <Button variant="subtle" onClick={() => void openDealByNumber(invoiceItem.dealNumber)}>
                Заявка #{invoiceItem.dealNumber}
              </Button>
            )}
            {invoiceItem?.kind === "invoice" ? (
              <Button disabled={!invoiceNo.trim() || !invoiceDate} onClick={() => void saveInvoice(false)}>
                <Check size={15} /> Счёт выставлен
              </Button>
            ) : (
              <Button disabled={!invoiceNo.trim() || !invoiceDate} onClick={() => void saveInvoice(true)}>
                <Check size={15} /> Счёт оплачен
              </Button>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        open={!!openDeal || dealLoading || !!dealError}
        onClose={() => {
          setOpenDeal(null);
          setDealError(null);
        }}
        title={openDeal ? undefined : dealLoading ? "Загрузка…" : "Заявка"}
        closeOnly={!!openDeal}
        xl
      >
        {dealLoading && !openDeal && (
          <div className="py-10 text-center text-mute text-sm">Загружаем заявку…</div>
        )}
        {dealError && !openDeal && (
          <div className="py-6 text-center text-amber-300/90 text-sm">{dealError}</div>
        )}
        {openDeal && (
          <DealWorkspace
            deal={openDeal}
            hideBack
            onClose={() => {
              setOpenDeal(null);
              setDealError(null);
            }}
          />
        )}
      </Modal>

      <Modal open={expenseOpen} onClose={() => { if (!expenseLock.current) setExpenseOpen(false); }} title="Новый расход">
        <div className="space-y-4">
          <label className="block">
            <div className="field-label">Статья расхода</div>
            <Select
              value={expenseCategory}
              onChange={setExpenseCategory}
              options={opts(...EDWIN_EXPENSE_CATEGORIES)}
            />
          </label>
          <div className="grid sm:grid-cols-2 gap-3">
            <label>
              <div className="field-label">Сумма</div>
              <input className="input" inputMode="numeric" value={expenseAmount} onChange={(e) => setExpenseAmount(e.target.value.replace(/\D/g, ""))} />
            </label>
            <label>
              <div className="field-label">Дата расхода</div>
              <DatePicker aria-label="Дата расхода" className="input" value={expenseDate} onChange={setExpenseDate} />
            </label>
          </div>

          {expenseSplits.length === 0 ? (
            <label className="block">
              <div className="field-label">Способ оплаты</div>
              <PaymentMethodSelect
                value={expenseMethod}
                onChange={setExpenseMethod}
                withCertificate={false}
                placeholder={EXPENSE_METHOD_PLACEHOLDER}
                extraMethods={EXPENSE_EXTRA_METHODS}
              />
            </label>
          ) : (
            <div className="space-y-2">
              <div className="field-label">Способ оплаты — по частям</div>
              {expenseSplits.map((row) => (
                <div key={row.id} className="flex gap-2 items-center">
                  <PaymentMethodSelect
                    value={row.methodId}
                    withCertificate={false}
                    className="flex-1"
                    placeholder={EXPENSE_METHOD_PLACEHOLDER}
                    extraMethods={EXPENSE_EXTRA_METHODS}
                    onChange={(methodId) =>
                      setExpenseSplits((prev) => prev.map((r) => (r.id === row.id ? { ...r, methodId } : r)))
                    }
                  />
                  <input
                    className="input w-[120px]"
                    inputMode="numeric"
                    placeholder="0"
                    value={row.amount}
                    onChange={(e) =>
                      setExpenseSplits((prev) =>
                        prev.map((r) => (r.id === row.id ? { ...r, amount: e.target.value.replace(/\D/g, "") } : r))
                      )
                    }
                  />
                  <button
                    type="button"
                    className="text-mute hover:text-white"
                    onClick={() => setExpenseSplits((prev) => prev.filter((r) => r.id !== row.id))}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              ))}
              <div className="text-[12px] text-mute">
                Разбито {money(splitsTotal)} из {money(Number(expenseAmount) || 0)}
              </div>
            </div>
          )}
          <button
            type="button"
            onClick={addSplit}
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-gold-soft hover:text-white"
          >
            <Plus size={15} /> Добавить способ оплаты
          </button>

          <label className="block">
            <div className="field-label">Комментарий</div>
            <input className="input" value={expenseComment} onChange={(e) => setExpenseComment(e.target.value)} />
          </label>
          {expenseError && (
            <div className="text-[13px] text-red-300 bg-red-400/10 border border-red-400/30 rounded-lg px-3 py-2">
              {expenseError}
            </div>
          )}
          <div className="flex justify-end">
            <Button
              disabled={
                expenseBusy || !Number(expenseAmount) || !expenseDate ||
                (expenseSplits.length === 0 ? !expenseMethod : expenseSplits.some((r) => !r.methodId))
              }
              onClick={() => void saveExpense()}
            >
              Сохранить расход
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
