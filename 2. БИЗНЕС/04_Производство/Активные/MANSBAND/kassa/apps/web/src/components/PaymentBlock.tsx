import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2, Banknote, CreditCard, Landmark, Gift } from "lucide-react";
import { canonicalCertificateNumber, certificateSpendingError, moscowTodayYmd } from "@kassa/shared";
import type { Certificate, Payment } from "../data/types";
import { api, ApiError, USE_MOCK } from "../api/client";
import { findPaymentMethod } from "../data/mock";
import { PaymentMethodSelect } from "./PaymentMethodSelect";
import { dateCompact, money, moneyWithKopecks } from "../lib/format";
import { useStore } from "../store";
import { useReveal } from "../lib/reveal";

function methodIcon(kind: string) {
  if (kind === "cash") return <Banknote size={15} />;
  if (kind === "card") return <CreditCard size={15} />;
  if (kind === "account") return <Landmark size={15} />;
  return <Gift size={15} />;
}

function paymentCertificate(payment: Payment): string {
  return canonicalCertificateNumber(payment.certificateNumber ?? "");
}

/** Сколько уже списано с сертификата в текущей форме (ещё не сохранено). */
function spentOnCertInForm(payments: Payment[], certNumber: string): number {
  return payments
    .filter(p => paymentCertificate(p) === certNumber)
    .reduce((s, p) => s + Math.round(p.amount * 100), 0) / 100;
}

/** Строки оплат — один вид и в форме продажи, и в карточке заявки. */
export function PaymentLines({
  payments,
  onRemove,
  certRemainders,
  savedPaymentIds,
}: {
  payments: Payment[];
  onRemove?: (id: string) => void;
  /** Остаток по сертификату после этой строки оплаты (по номеру). */
  certRemainders?: Record<string, number>;
  savedPaymentIds?: ReadonlySet<string>;
}) {
  if (payments.length === 0) return null;
  return (
    <div className="rounded-lg border border-ink-700 divide-y divide-ink-700 overflow-hidden">
      {payments.map((p) => {
        const m = findPaymentMethod(p.methodId);
        const when = p.paidAt ? dateCompact(p.paidAt) : null;
        const certNo = p.certificateNumber?.trim();
        const rem = certNo && certRemainders ? certRemainders[p.id] : undefined;
        return (
          <div key={p.id} data-payment-id={p.id} className="flex items-center gap-3 px-3 py-2.5 bg-ink-900/50">
            <span className="text-gold shrink-0">{methodIcon(m?.kind ?? "card")}</span>
            <div className="flex-1 min-w-0">
              <div className="text-[14px] text-white truncate">
                {certNo ? `Сертификат №${certNo}` : m?.label ?? p.methodId}
              </div>
              <div className="text-[11px] text-mute mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5">
                {when && <span>{when}</span>}
                {typeof rem === "number" && (
                  <span className="text-emerald-300/90">
                    после списания {moneyWithKopecks(rem)}
                  </span>
                )}
              </div>
            </div>
            <span className="font-semibold text-white shrink-0">{moneyWithKopecks(p.amount)}</span>
            {onRemove && !savedPaymentIds?.has(p.id) && (
              <button onClick={() => onRemove(p.id)} className="text-mute hover:text-white shrink-0" type="button" aria-label="Удалить оплату">
                <Trash2 size={15} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function PaymentBlock({
  total,
  payments,
  onChange,
  savedPayments,
  otherDraftPayments,
  otherDraftPaid = 0,
}: {
  total: number;
  payments: Payment[];
  onChange: (p: Payment[]) => void;
  savedPayments?: Payment[];
  otherDraftPayments?: Payment[];
  otherDraftPaid?: number;
}) {
  const { certificates } = useStore();
  const [methodId, setMethodId] = useState("");
  const [amount, setAmount] = useState("");
  const [certNo, setCertNo] = useState("");
  const numberInput = useRef<HTMLInputElement>(null);
  // Только для подсказок в чеке. Новое списание требует проверки номера.
  const [draftBalances, setDraftBalances] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [certError, setCertError] = useState<string | null>(null);
  const [lookup, setLookup] = useState<{ number: string; cert?: Certificate; error?: string }>();
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const entryRef = useRef<HTMLDivElement>(null);
  const certRef = useRef<HTMLDivElement>(null);
  const pendingId = useRef<string | null>(null);
  const wasCert = useRef(false);
  const reveal = useReveal();

  const paid = payments.reduce((s, p) => s + p.amount, 0);
  const remainder = total - paid;

  const selected = methodId ? findPaymentMethod(methodId) : undefined;
  const isCert = selected?.kind === "certificate";
  const number = canonicalCertificateNumber(certNo);
  const result = lookup?.number === number ? lookup : undefined;
  const savedPaymentIds = useMemo(() => new Set(savedPayments?.map(p => p.id)), [savedPayments]);
  const savedCertificatePayments = savedPayments?.filter(p => paymentCertificate(p) === number).map(p => p.id).join(",") ?? "";

  useEffect(() => {
    if (USE_MOCK || !isCert || !number) return;
    let current = true;
    setLookup(undefined);
    const timer = setTimeout(() => {
      api.get<Certificate>(`/certificates/${encodeURIComponent(number)}`)
        .then(cert => { if (current) setLookup({ number, cert }); })
        .catch(async error => {
          if (!current) return;
          let message = "Не удалось проверить сертификат";
          if (error instanceof ApiError && error.status === 404) {
            try {
              const reserved = await api.get<Array<{ number: string; state: string }>>("/certificates/reserved?includeReviewed=1");
              const row = reserved.find(item => item.number === number);
              message = row?.state === "review_used" ? "Сертификат полностью погашен"
                 : row?.state === "review_archived" ? "Номер в архиве. Основание указано в разделе «Сертификаты»."
                : row?.state === "review_refunded" ? "Деньги за сертификат возвращены" : row
                ? "Номер есть в реестре. Для оплаты нужно подтвердить остаток и срок действия в разделе «Сертификаты»."
                : "Сертификат не найден";
            } catch {
              message = "Не удалось проверить реестр номеров. Повторите проверку.";
            }
          }
          if (current) setLookup({ number, error: message });
        });
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [isCert, number, savedCertificatePayments, lookupAttempt]);

  const cert = USE_MOCK ? certificates.find(c => c.number === number) : result?.cert;
  const problem = cert ? certificateSpendingError(cert) : result?.error ?? (USE_MOCK ? "Сертификат не найден" : null);
  const draftPayments = payments.filter(p => !savedPaymentIds.has(p.id));
  const spentInForm = cert ? spentOnCertInForm([...draftPayments, ...(otherDraftPayments ?? [])], cert.number) : 0;
  const available = cert && !problem ? Math.max(0, Math.round((cert.balance - spentInForm) * 100)) / 100 : 0;
  const chargeLimit = Math.min(available, Math.max(0, Math.round((remainder - otherDraftPaid) * 100)) / 100);

  const amountNum = Number(amount.replace(",", ".")) || 0;
  const chargePreview = Math.min(Math.max(0, amountNum), chargeLimit);
  const remainAfterPreview = Math.max(0, Math.round((available - chargePreview) * 100)) / 100;
  const fillValue = Math.max(0, remainder);
  const changeIfAdded = !isCert && amountNum > 0 ? Math.max(0, paid + amountNum - total) : 0;

  /** Для каждой строки оплаты сертификатом — остаток после неё (нарастающим итогом). */
  const certRemainders = useMemo(() => {
    const running = new Map<string, number>();
    const out: Record<string, number> = {};
    for (const p of payments) {
      const n = paymentCertificate(p);
      if (!n || savedPaymentIds.has(p.id)) continue;
      if (!running.has(n)) {
        const current = cert?.number === n ? cert : certificates.find(x => x.number === n);
        if (current && certificateSpendingError(current)) continue;
        const balance = current?.balance ?? draftBalances.get(n);
        if (balance == null) continue;
        const elsewhere = spentOnCertInForm(otherDraftPayments ?? [], n);
        running.set(n, Math.round((balance - elsewhere) * 100));
      }
      const left = Math.max(0, running.get(n)! - Math.round(p.amount * 100));
      running.set(n, left);
      out[p.id] = left / 100;
    }
    return out;
  }, [payments, certificates, cert, savedPaymentIds, draftBalances, otherDraftPayments]);

  function changeNumber(next: string) {
    if (canonicalCertificateNumber(next) !== number) {
      setAmount("");
      setLookup(undefined);
    }
    setCertNo(next);
    setCertError(null);
  }

  function add() {
    const a = amountNum;
    if (!methodId || !Number.isSafeInteger(Math.round(a * 100)) || a <= 0) return;
    const m = findPaymentMethod(methodId);
    if (!m) return;
    if (m.kind === "certificate") {
      if (!cert || problem || chargeLimit <= 0) return;
      if (a > chargeLimit) {
        setCertError(`Максимальная сумма списания в этом чеке: ${moneyWithKopecks(chargeLimit)}`);
        return;
      }
      setDraftBalances(prev => new Map(prev).set(cert.number, cert.balance));
      setCertError(null);
    }
    const id = crypto.randomUUID();
    pendingId.current = id;
    onChange([
      ...payments,
      {
        id,
        methodId,
        amount: a,
        certificateNumber: m.kind === "certificate" ? cert?.number : undefined,
        paidAt: moscowTodayYmd(),
      },
    ]);
    setAmount("");
    // Номер серт. оставляем — удобно видеть остаток и добить ещё списанием
  }

  const methodMissing = !methodId;
  const certBlocked = isCert && chargeLimit <= 0;
  const addBlocked = methodMissing || certBlocked;

  useLayoutEffect(() => {
    const id = pendingId.current;
    if (!id) return;
    pendingId.current = null;
    if (!reveal) return;
    const row = entryRef.current?.parentElement?.querySelector<HTMLElement>(`[data-payment-id="${CSS.escape(id)}"]`);
    if (!row) return;
    const form = entryRef.current?.closest("[data-reveal-root]");
    reveal.reveal({
      keep: row,
      show: form?.querySelector<HTMLElement>("[data-reveal-change]") ?? null,
      companion: entryRef.current,
    });
  }, [payments, reveal]);

  useLayoutEffect(() => {
    if (isCert && !wasCert.current && reveal && entryRef.current && certRef.current) {
      reveal.reveal({ keep: entryRef.current, show: certRef.current });
    }
    wasCert.current = isCert;
  }, [isCert, reveal]);

  return (
    <div className="space-y-3">
      <div ref={entryRef} data-reveal-companion="pay" className="flex flex-wrap gap-2 items-end">
        <div className="flex-1 min-w-[180px]">
          <div className="field-label">Способ оплаты</div>
          <PaymentMethodSelect
            value={methodId}
            placeholder="— выбрать —"
            onChange={(next) => {
              if (next !== methodId && (isCert || findPaymentMethod(next)?.kind === "certificate")) setAmount("");
              setMethodId(next);
              setCertError(null);
            }}
          />
        </div>
        <div className="w-[150px]">
          <div className="field-label flex items-center justify-between gap-2">
            <span>Сумма</span>
            {isCert && chargeLimit > 0 && (
              <button
                type="button"
                onClick={() => setAmount(String(chargeLimit))}
                className="text-[11px] text-gold-soft hover:text-white normal-case tracking-normal font-semibold whitespace-nowrap"
                title="Подставить доступную сумму к оплате сертификатом"
              >
                оплатить остаток
              </button>
            )}
            {!isCert && fillValue > 0 && !addBlocked && (
              <button
                type="button"
                onClick={() => setAmount(String(Math.round(fillValue)))}
                className="text-[11px] text-gold-soft hover:text-white normal-case tracking-normal font-semibold whitespace-nowrap"
                title="Подставить сумму остатка"
              >
                внести остаток
              </button>
            )}
          </div>
          <input
            className="input"
            inputMode={isCert ? "decimal" : "numeric"}
            placeholder="0"
            value={amount}
            onChange={(e) => {
              const value = e.target.value.replace(/\s/g, "");
              if (!isCert || /^\d*(?:[.,]\d{0,2})?$/.test(value)) {
                setAmount(isCert ? value : value.replace(/[^\d]/g, ""));
                setCertError(null);
              }
            }}
            onKeyDown={(e) => e.key === "Enter" && !addBlocked && add()}
          />
        </div>
        <button
          type="button"
          onClick={add}
          disabled={addBlocked}
          title={
            methodMissing
              ? "Выберите способ оплаты"
              : certBlocked
                ? problem ?? "Сначала укажите действующий сертификат и проверьте остаток к оплате"
                : undefined
          }
          className={`inline-flex items-center gap-1.5 rounded-lg font-semibold px-3 py-2.5 ${
            addBlocked
              ? "bg-ink-800 text-mute cursor-not-allowed"
              : "bg-ink-700 hover:bg-ink-600 text-white"
          }`}
        >
          <Plus size={16} /> Добавить
        </button>
      </div>

      {isCert && (
        <div ref={certRef} className="rounded-lg border border-ink-700 bg-ink-900/40 p-3 space-y-3">
          <div className="grid sm:grid-cols-[minmax(140px,180px)_1fr] gap-3 items-end">
            <div>
              <div className="field-label">№ сертификата</div>
              <input
                ref={numberInput}
                className={`input ${number && problem ? "border-red-400/60" : ""}`}
                aria-label="Номер сертификата"
                placeholder=""
                value={certNo}
                onChange={(e) => changeNumber(e.target.value)}
              />
            </div>
            <div className="min-w-0">
              {!number ? (
                <p className="hint-only text-[13px] text-mute">Введите номер — покажем баланс и остаток после списания</p>
              ) : problem ? (
                <div role="status" className="text-[13px] text-red-300">
                  {problem}
                  {result?.error && !cert && (
                    <button type="button" className="ml-2 underline" onClick={() => setLookupAttempt(attempt => attempt + 1)}>Проверить снова</button>
                  )}
                </div>
              ) : !cert ? (
                <p role="status" className="text-[13px] text-mute">Проверяем сертификат…</p>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[13px]">
                  <div className="rounded-md bg-ink-800/70 px-2.5 py-2">
                    <div className="text-[11px] text-mute uppercase tracking-wide">На серт.</div>
                    <div className="text-white font-semibold whitespace-nowrap">{moneyWithKopecks(cert.balance)}</div>
                    <div className="text-[11px] text-mute whitespace-nowrap">из {moneyWithKopecks(cert.nominal)}</div>
                  </div>
                  <div className="rounded-md bg-ink-800/70 px-2.5 py-2">
                    <div className="text-[11px] text-mute uppercase tracking-wide">Доступно</div>
                    <div className="text-emerald-300 font-semibold whitespace-nowrap">{moneyWithKopecks(available)}</div>
                    {spentInForm > 0 && (
                      <div className="text-[11px] text-mute whitespace-nowrap">−{moneyWithKopecks(spentInForm)} в чеке</div>
                    )}
                  </div>
                  <div className="rounded-md bg-ink-800/70 px-2.5 py-2 col-span-2 sm:col-span-1">
                    <div className="text-[11px] text-mute uppercase tracking-wide">Останется</div>
                    <div
                      className={`font-semibold whitespace-nowrap ${
                        amountNum > 0 ? "text-gold-soft" : "text-white"
                      }`}
                    >
                      {moneyWithKopecks(amountNum > 0 ? remainAfterPreview : available)}
                    </div>
                    {amountNum > 0 && chargePreview > 0 && (
                      <div className="text-[11px] text-mute whitespace-nowrap">
                        после −{moneyWithKopecks(chargePreview)}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
          {remainder > otherDraftPaid && payments.some(p => paymentCertificate(p)) && (
            <div className="flex flex-wrap items-center gap-3 text-[13px]">
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-lg bg-ink-700 hover:bg-ink-600 px-3 py-2 font-semibold text-white"
                onClick={() => { changeNumber(""); numberInput.current?.focus(); }}
              >
                <Plus size={15} /> Ещё сертификат
              </button>
              <span className="text-mute">К доплате {moneyWithKopecks(remainder - otherDraftPaid)}</span>
            </div>
          )}
        </div>
      )}

      {certError && (
        <div className="text-[13px] text-red-300 bg-red-400/10 border border-red-400/30 rounded-lg px-3 py-2">
          {certError}
        </div>
      )}

      {changeIfAdded > 0 && (
        <div className="hint-only text-[13px] text-amber-100/95 bg-amber-400/10 border border-amber-400/35 rounded-lg px-3 py-2">
          Сдача {money(changeIfAdded)} — после «Добавить» ниже появятся чаевые и как выдать сдачу клиенту.
        </div>
      )}

      <PaymentLines
        payments={payments}
        certRemainders={certRemainders}
        savedPaymentIds={savedPaymentIds}
        onRemove={(id) => onChange(payments.filter((x) => x.id !== id))}
      />
    </div>
  );
}
