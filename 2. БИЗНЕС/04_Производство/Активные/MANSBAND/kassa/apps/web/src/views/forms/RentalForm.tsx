import { DatePicker } from "../../components/DatePicker";
import { defaultPromiseUntil, isHoldStage, RENTAL_SERVICE_PRICE } from "@kassa/shared";
import { useEffect, useRef, useState } from "react";
import { UserCheck } from "lucide-react";
import { useStore } from "../../store";
import { Card, Field, StageBadge } from "../../components/ui";
import { ProductPicker } from "../../components/ProductPicker";
import {
  ClientFields,
  CommentField,
  ConsultantFields,
  FormShell,
  PaymentSection,
  PhotoField,
  SectionTitle,
  SourceFields,
  StageActions,
  SummaryBar,
  TopUpBlock,
  TotalsBlock,
  calcDiscount,
  DateFieldHint,
  emptyTopUp,
  changeDealFields,
  changeTipsMissing,
  lastPaymentDate,
  movementRequiredGap,
  tipsDealFields,
  useAutoReserveUntil,
  useSaved,
  type ChangeInfo,
  type ClientData,
  type ConsultantData,
  type DiscountState,
  type TipsInfo,
  type TopUpInfo,
} from "./common";
import { STORE_ADDRESS } from "../../data/mock";
import { api, USE_MOCK } from "../../api/client";
import { money } from "../../lib/format";
import { attachmentsToUpload, type PhotoAttachment } from "../../lib/photo";
import type { CartItem, Deal, Payment } from "../../data/types";

// При создании — только оплата и «Ждет товар». «В аренде» / возврат — позже в карточке.
const SAVE_STAGES = ["Аренда оплачена", "Дано обещание", "Ждет товар", "Товар в магазине"];

/** Прибавить дни к дате YYYY-MM-DD. */
function addDays(dateStr: string, days: number): string {
  try {
    const d = new Date(dateStr);
    d.setDate(d.getDate() + days);
    return d.toISOString().slice(0, 10);
  } catch {
    return "";
  }
}

export function RentalForm({ onDone, onBack = onDone }: { onDone: () => void; onBack?: () => void }) {
  const { activeStore, activeConsultant, addDeal, nextNumber, findSlivByPhone } = useStore();
  const { saved, setSaved, saving, runSave, toast } = useSaved();
  const [meta] = useState(() => ({ id: crypto.randomUUID(), number: nextNumber(), createdAt: new Date().toISOString() }));
  const [dealId] = useState(() => crypto.randomUUID());
  const persistedRef = useRef<number | null>(null);
  const [persistedNumber, setPersistedNumber] = useState<number | null>(null);

  // Консультант + клиент
  const [consultants, setConsultants] = useState<ConsultantData>({ consultant: activeConsultant, referredBy: "" });
  const [client, setClient] = useState<ClientData>({ name: "", phone: "", channel: "", purpose: "" });

  // Авто-слив по телефону
  const [meetingDate, setMeetingDate] = useState("");
  const [slivFound, setSlivFound] = useState<Deal | null>(null);
  useEffect(() => {
    const digits = client.phone.replace(/\D/g, "");
    if (digits.length !== 11) {
      setSlivFound(null);
      return;
    }
    let active = true;
    function apply(found: Deal | null | undefined) {
      if (!active) return;
      if (found && found.id !== slivFound?.id) {
        setSlivFound(found);
        setConsultants((prev) => (prev.referredBy ? prev : { ...prev, referredBy: found.consultant }));
        if (found.meetingDate) setMeetingDate(current => current || found.meetingDate!);
      } else if (!found) {
        setSlivFound(null);
      }
    }
    const cached = findSlivByPhone(client.phone);
    apply(cached);
    if (!USE_MOCK && !cached) void api.getQuery<{ sliv: Deal | null }>("/contacts/local", { phone: digits.slice(-10) })
      .then(row => apply(row.sliv)).catch(() => {});
    return () => { active = false; };
  }, [client.phone]);

  // Комплект без цены — контроль движения товара
  const [items, setItems] = useState<CartItem[]>([]);
  const [manualQuantity, setManualQuantity] = useState<string | null>(null);
  const [countedCart, setCountedCart] = useState<{ key: string; suits: number | null } | null>(null);
  const cartKey = JSON.stringify(items.map(({ productId, qty }) => ({ productId, qty })));
  const countedSuits = countedCart?.key === cartKey ? countedCart.suits : undefined;
  const autoCounting = manualQuantity === null && items.length > 0 && !USE_MOCK;
  const countPending = autoCounting && countedSuits === undefined;
  const countFailed = autoCounting && countedSuits === null;
  const mockSuits = USE_MOCK
    ? items.reduce((sum, item) => sum + (item.category?.startsWith("Костюмы /") ? item.qty : 0), 0)
    : 0;
  const automaticQuantity = Math.max(1, countedSuits ?? mockSuits);
  const enteredQuantity = Number(manualQuantity);
  const validManualQuantity = Number.isSafeInteger(enteredQuantity) && enteredQuantity > 0;
  const rentalQuantity = validManualQuantity ? enteredQuantity : automaticQuantity;

  useEffect(() => {
    if (!autoCounting) return;
    let cancelled = false;
    api.post<{ suits: number }>("/suits/cart-check", { store: activeStore, items: JSON.parse(cartKey) })
      .then(({ suits }) => {
        if (!cancelled) setCountedCart({ key: cartKey, suits });
      })
      .catch(() => {
        if (!cancelled) setCountedCart({ key: cartKey, suits: null });
      });
    return () => { cancelled = true; };
  }, [activeStore, autoCounting, cartKey]);

  // Сроки аренды: начало (план) → конец = авто (+2 дня, редактируемый).
  // Выдача / возврат (факт) — без дефолта.
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [issueDate, setIssueDate] = useState("");
  const [returnDate, setReturnDate] = useState("");

  function handleFrom(val: string) {
    setFrom(val);
    setTo(val ? addDays(val, 2) : "");
  }

  // Скидка + оплата
  const [disc, setDisc] = useState<DiscountState>({ discPct: "", discRub: "" });
  const subtotal = RENTAL_SERVICE_PRICE * rentalQuantity;
  const discount = calcDiscount(subtotal, disc);
  const total = Math.max(0, subtotal - discount);

  const [payments, setPayments] = useState<Payment[]>([]);
  const paid = payments.reduce((s, p) => s + p.amount, 0);
  const remainder = total - paid;
  const change = Math.max(0, paid - total);

  const [changeInfo, setChangeInfo] = useState<ChangeInfo>({ status: "issued", destination: "" });
  const [tips, setTips] = useState<TipsInfo>({ amount: 0, status: "issued", destination: "" });
  const [topUp, setTopUp] = useState<TopUpInfo>(emptyTopUp);

  // Фото паспорта (обяз.)
  const [photos, setPhotos] = useState<PhotoAttachment[]>([]);

  const [comment, setComment] = useState("");
  const [stage, setStage] = useState("Аренда оплачена");

  const topUpPaid = topUp.payments.reduce((s, p) => s + p.amount, 0);
  const totalPaid = paid + topUpPaid;
  const reserve = useAutoReserveUntil(totalPaid, total);
  const topUpChange = Math.max(0, topUpPaid - Math.max(0, remainder));
  const [actualUntil, setActualUntil] = useState(() => defaultPromiseUntil());
  const [movementCreated, setMovementCreated] = useState(false);
  const fieldGaps = [
    stage === "Дано обещание" && !comment.trim() && "Комментарий к обещанию",
    stage === "Дано обещание" && !actualUntil && "Актуально до",
    !client.contactDeclined && !client.phone && "Телефон клиента",
    !client.contactDeclined && !client.name && "Имя клиента",
    !isHoldStage(stage) && !from && "Дата начала аренды",
    !isHoldStage(stage) && !to && "Дата конца аренды",
    stage !== "Дано обещание" && items.length === 0 && "Комплект",
    countPending && "Подождите расчёта количества комплектов",
    (countFailed || (manualQuantity !== null && !validManualQuantity)) && "Укажите количество аренд целым числом от 1",
    !isHoldStage(stage) && photos.length === 0 && "Фото паспорта",
    stage === "Аренда оплачена" && totalPaid < total && "Полная оплата аренды",
    ...changeTipsMissing(paid, total, changeInfo, tips),
    ...changeTipsMissing(topUpPaid, Math.max(0, remainder), topUp.changeInfo, topUp.tips),
  ].filter(Boolean) as string[];
  const missingRequired = [...fieldGaps, movementRequiredGap(stage, movementCreated)].filter(Boolean) as string[];
  const fieldsFilled = fieldGaps.length === 0;
  const baseFilled = missingRequired.length === 0;

  function rememberDeal(number: number) {
    persistedRef.current = number;
    setPersistedNumber(number);
  }

  function buildDeal(s: string): Deal {
    const rentalStatus =
      s === "Успех" ? "closed" :
      returnDate || s === "В аренде" ? "issued" :
      totalPaid >= total ? "paid" : "reserved";
    return {
      id: dealId,
      number: persistedRef.current ?? meta.number,
      createdAt: meta.createdAt,
      funnel: "offline",
      kind: "rental",
      consultant: consultants.consultant,
      referredBy: consultants.referredBy || undefined,
      meetingDate: meetingDate || undefined,
      clientName: client.name,
      clientPhone: client.phone,
      contactDeclined: client.contactDeclined,
      store: activeStore,
      storeAddress: STORE_ADDRESS[activeStore],
      channel: client.channel,
      purpose: client.purpose,
      items: [
        { productId: "rent", name: "Аренда комплекта", price: RENTAL_SERVICE_PRICE, qty: rentalQuantity },
        ...items,
      ],
      payments: [...payments, ...topUp.payments],
      stage: s,
      actualUntil: s === "Дано обещание" ? actualUntil : undefined,
      reservedUntil: reserve.forSave(s),
      rentalFrom: from,
      rentalTo: to,
      issueDate: issueDate || undefined,
      returnDate: returnDate || undefined,
      rentalStatus,
      rentalIssuedAt: issueDate ? `${issueDate}T00:00:00.000Z` : undefined,
      rentalReturnedAt: returnDate ? `${returnDate}T00:00:00.000Z` : undefined,
      history: [
        { at: meta.createdAt, who: consultants.consultant, action: `Аренда запланирована: ${from} → ${to}` },
        ...(issueDate ? [{ at: `${issueDate}T00:00:00.000Z`, who: consultants.consultant, action: "Комплект фактически выдан" }] : []),
        ...(returnDate ? [{ at: `${returnDate}T00:00:00.000Z`, who: consultants.consultant, action: "Комплект фактически возвращён" }] : []),
      ],
      comment,
      paymentDate: lastPaymentDate([...payments, ...topUp.payments]),
      photoAttached: photos.length > 0,
      checkDiscount: discount || undefined,
      // Доплата закрывает остаток позже: сдача и чаевые берутся из того блока,
      // в котором они фактически возникли.
      ...tipsDealFields(topUp.tips.amount > 0 ? topUp.tips : tips, topUpChange > 0 ? topUpChange : change),
      ...changeDealFields(
        topUpChange > 0
          ? Math.max(0, topUpChange - (topUp.tips.amount || 0))
          : Math.max(0, change - (tips.amount || 0)),
        topUpChange > 0 ? topUp.changeInfo : changeInfo
      ),
      total,
      paid: totalPaid,
    };
  }

  function save(s: string) {
    void runSave(async () => {
      if (persistedRef.current != null) {
        return;
      }
      await addDeal(buildDeal(s), attachmentsToUpload(photos)).then((savedDeal) => rememberDeal(savedDeal.number));
    }, onDone);
  }

  async function ensureDealForMove() {
    if (persistedRef.current != null) {
      return { dealNumber: persistedRef.current, store: activeStore };
    }
    if (!fieldsFilled) {
      throw new Error(`Сначала заполните: ${fieldGaps.join(", ")}`);
    }
    const savedDeal = await addDeal(buildDeal(stage), attachmentsToUpload(photos), { strict: true });
    rememberDeal(savedDeal.number);
    setSaved(true);
    return { dealNumber: savedDeal.number, store: savedDeal.store || activeStore };
  }

  return (
    <FormShell
      onBack={onBack}
      title="Аренда"
      subtitle="Оффлайн"
      meta={meta}
      storeAddress={STORE_ADDRESS[activeStore]}
      stageBadge={<StageBadge stage={stage} options={SAVE_STAGES} onChange={setStage} className="text-[16px] px-3.5 py-2" />}
      summary={<SummaryBar total={total} paid={totalPaid} />}
      missingRequired={missingRequired}
      footer={
        <StageActions
          stages={SAVE_STAGES}
          stage={stage}
          onStageChange={setStage}
          onSave={save}
          saved={saved || saving}
          disabled={!baseFilled}
        />
      }
    >
      {/* Консультант + клиент */}
      <Card>
        <SectionTitle>Консультант и клиент</SectionTitle>
        <ConsultantFields data={consultants} onChange={setConsultants} />
        <div className="mt-4">
          <ClientFields data={client} onChange={setClient} />
        </div>
        {slivFound && (
          <div className="mt-3 flex items-center gap-2 text-[12px] text-emerald-300/90 bg-emerald-400/10 border border-emerald-400/20 rounded px-3 py-2">
            <UserCheck size={13} />
            Пришёл по сливу: заявка #{slivFound.number} · направил {slivFound.consultant}
          </div>
        )}
      </Card>

      {/* Товары, стоимость и скидка */}
      <Card>
        <SectionTitle>{stage === "Дано обещание" ? "Интересующие товары" : "Товары, стоимость и скидка"}</SectionTitle>
        <div className="rounded-lg bg-ink-900 border border-ink-700 px-4 py-3 mb-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-white text-sm">Аренда комплекта</span>
            <span className="text-gold-soft font-semibold">{money(subtotal)}</span>
          </div>
          <div className="flex flex-wrap items-end gap-3 mt-3">
            <Field label="Количество аренд">
              <input
                className="input w-24"
                type="number"
                inputMode="numeric"
                min={1}
                step={1}
                aria-invalid={manualQuantity !== null && !validManualQuantity}
                value={manualQuantity ?? automaticQuantity}
                onChange={(event) => setManualQuantity(event.target.value)}
              />
            </Field>
            {manualQuantity !== null && (
              <button
                type="button"
                className="text-sm text-mute-soft underline hover:text-white py-2"
                onClick={() => {
                  setCountedCart(null);
                  setManualQuantity(null);
                }}
              >
                По составу комплекта
              </button>
            )}
          </div>
          {countPending && <p role="status" className="mt-2 text-sm text-mute-soft">Считаем комплекты…</p>}
          {countFailed && <p role="status" className="mt-2 text-sm text-mute-soft">Не удалось посчитать комплекты. Укажи количество вручную.</p>}
        </div>
        <div className="field-label mb-2">Состав комплекта</div>
        <ProductPicker
          items={items}
          onChange={setItems}
          noPrice
          dealNumber={persistedNumber ?? undefined}
          dealKind="rental"
          ensureDeal={ensureDealForMove}
          onMovementCreated={() => {
            setMovementCreated(true);
            setSaved(true);
            setTimeout(onDone, 600);
          }}
        />
        <div className="mt-4">
          <TotalsBlock subtotal={subtotal} state={disc} onChange={setDisc} />
        </div>
      </Card>

      {/* Сроки аренды + выдача/возврат */}
      <Card>
        <SectionTitle>Сроки</SectionTitle>
        <div className="grid sm:grid-cols-2 gap-4">
          <Field label="Дата начала аренды" required={!isHoldStage(stage)}>
            <DatePicker className="input" value={from} onChange={(value) => handleFrom(value)} />
            <DateFieldHint value={from} />
          </Field>
          <Field label="Дата конца аренды" required={!isHoldStage(stage)}>
            <DatePicker className="input" value={to} onChange={(value) => setTo(value)} />
            <DateFieldHint value={to} />
          </Field>
          <Field label="Фактическая дата выдачи">
            <DatePicker className="input" value={issueDate} onChange={(value) => setIssueDate(value)} />
            <DateFieldHint value={issueDate} />
          </Field>
          <Field label="Фактическая дата возврата">
            <DatePicker className="input" value={returnDate} onChange={(value) => setReturnDate(value)} />
            <DateFieldHint value={returnDate} />
          </Field>
        </div>
      </Card>

      {/* Оплата */}
      <Card>
        <SectionTitle>Оплата</SectionTitle>
        <PaymentSection
          total={total}
          payments={payments}
          onPayments={setPayments}
          consultant={consultants.consultant}
          changeInfo={changeInfo}
          onChangeInfo={setChangeInfo}
          tips={tips}
          onTips={setTips}
          otherDraftPayments={topUp.payments}
          otherDraftPaid={topUpPaid}
        />
        <div className="mt-4">
          <TopUpBlock
            remainder={remainder}
            info={topUp}
            onChange={setTopUp}
            consultant={consultants.consultant}
            mainPayments={payments}
          />
        </div>
      </Card>

      {/* Источник + цель + комментарий */}
      <Card>
        <SectionTitle>Источник и цель</SectionTitle>
        <SourceFields data={client} onChange={setClient} />
        <div className="mt-4">
          <CommentField value={comment} onChange={setComment} required={stage === "Дано обещание"} />
        </div>
      </Card>

      {/* Фото паспорта / прав (залог) */}
      <Card>
        <SectionTitle>Фото паспорта / прав</SectionTitle>
        <PhotoField photos={photos} onChange={setPhotos} label="Фото паспорта / прав" />
      </Card>

      {stage === "Дано обещание" && <Card data-reveal-mount=""><Field label="Актуально до" required><DatePicker className="input" value={actualUntil} onChange={(value) => setActualUntil(value)} /></Field></Card>}
      {reserve.partial && stage !== "Успех" && (
        <Card data-reveal-mount="">
          <Field label="Отложка до" hint={reserve.hint}>
            <DatePicker className="input" value={reserve.until} onChange={reserve.onChange} />
          </Field>
        </Card>
      )}
      {toast}
    </FormShell>
  );
}
