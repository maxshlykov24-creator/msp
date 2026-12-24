import { onlySaleAccessories } from "@kassa/shared";
import { acceptsSuitSurcharge, isDealOverdue, recalculateDealTotals } from "@kassa/shared";
import { DatePicker } from "../components/DatePicker";
import { canCancelMoney, holdPaymentError, isPaidHold, amoOtlozhka, AUTOMATIC_HOLD_STAGES, HOLD_DEAL_KINDS, RESERVE_UNTIL_KINDS, isApproxDateStage, isHoldStage, isPartialPayment, defaultPromiseUntil, defaultHoldUntil, holdStageError, reserveUntilForSave, stageDateError } from "@kassa/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Store } from "lucide-react";
import type { CartItem, Deal, Payment } from "../data/types";
import { useStore, useFormGuard, confirmFormLeave } from "../store";
import { useAuth } from "../auth/AuthContext";
import { FUNNEL_LABEL, KIND_LABEL } from "../lib/labels";
import { Button, Card, Field, Modal, StageBadge } from "../components/ui";
import { ProductPicker } from "../components/ProductPicker";
import { CatalogPhoto } from "../components/CatalogPhoto";
import { PaymentBlock, PaymentLines } from "../components/PaymentBlock";
import { DealActionsBar } from "../components/DealActionsBar";
import { ConvertKindForm, type ConvertKindPayload } from "../components/ConvertKindForm";
import { RefundForm } from "./forms/RefundForm";
import { ExchangeForm } from "./forms/ExchangeForm";
import { HIDDEN_STAGES, STAGES_BY_KIND } from "../data/mock";
import { api, USE_MOCK } from "../api/client";
import { dateRu, formatPhone, money } from "../lib/format";
import { Hint } from "../lib/hints";
import {
  ClientFields,
  CommentField,
  ConsultantFields,
  ReturnBlock,
  SectionTitle,
  SourceFields,
  SummaryBar,
  movementRequiredGap,
  returnDealFields,
  returnPayoutMissing,
  sourceMissingForSuccess,
  type ClientData,
  type ConsultantData,
  type ReturnInfo,
  SuitSurchargeField,
  useSuitSurcharge,
} from "./forms/common";

function isClosed(deal: Deal): boolean {
  return deal.stage === "Успех" || deal.stage === "Провал" || deal.stage === "Не слив";
}

function formatHistoryAction(action: string): string {
  return action
    .replace(/^Этап изменён:\s*/i, "Этап: ")
    .replace(/^Комментарий:\s*/i, "")
    .replace(/^Задача:\s*/i, "Задача · ")
    .replace(/^Перемещение\s*/i, "Перемещение · ")
    .replace(/^Выдача клиенту\s*[—-]\s*/i, "Выдача · ")
    .replace(/^Продажа компании\s*[—-]\s*/i, "Компания · ")
    .replace(/^Заявка обновлена\s*/i, "Обновление");
}

/** Снимок полей карточки. Совпадает у только что открытой сделки и у формы без правок. */
function formFromDeal(live: Deal): {
  consultants: ConsultantData;
  client: ClientData;
  items: CartItem[];
  payments: Deal["payments"];
  comment: string;
  stage: string;
  stageReason: string;
  companyName: string;
  managerName: string;
  managerPhone: string;
  atelier: string;
  deliveryAmount: string;
  suitSurcharge: string;
  issued: boolean;
  rentalFrom: string;
  rentalTo: string;
  actualUntil: string;
  reservedUntil: string;
  meetingDate: string;
  approxMeetingDate: string;
  returnInfo: ReturnInfo;
} {
  return {
    consultants: { consultant: live.consultant, referredBy: live.referredBy || "" },
    client: {
      name: live.clientName,
      phone: live.clientPhone,
      contactDeclined: !!live.contactDeclined,
      channel: live.channel || "",
      purpose: live.purpose || "",
      saryPhone: live.saryPhone,
      saryClient: live.saryClient,
      saryBonus: live.saryBonus,
    },
    items: live.items.map((it) => ({ ...it, itemStatus: it.itemStatus ?? "waiting" })),
    payments: live.payments,
    comment: live.comment || "",
    stage: live.stage,
    stageReason: "",
    companyName: live.companyName || "",
    managerName: live.managerName || "",
    managerPhone: live.managerPhone || "",
    atelier: live.atelierAmount ? String(live.atelierAmount) : "",
    suitSurcharge: live.suitSurcharge == null ? "" : String(live.suitSurcharge),
    deliveryAmount: live.deliveryAmount ? String(live.deliveryAmount) : "",
    issued: Boolean(live.issued),
    rentalFrom: live.rentalFrom || "",
    rentalTo: live.rentalTo || "",
    actualUntil: live.actualUntil || "",
    reservedUntil: live.reservedUntil || live.deferredUntil || "",
    meetingDate: (live.meetingDate || "").slice(0, 10),
    approxMeetingDate: (live.approxMeetingDate || "").slice(0, 10),
    returnInfo: {
      status: live.returnStatus ?? "issued",
      destination: live.returnDestination ?? "",
      payouts: live.returnPayouts,
    } satisfies ReturnInfo,
  };
}

function formSnapshot(form: ReturnType<typeof formFromDeal>): string {
  return JSON.stringify({
    ...form,
    items: form.items.map((item) => {
      const rest = { ...item };
      delete rest.suitGroupId;
      delete rest.suitSize;
      delete rest.suitPriceApplied;
      delete rest.suitOriginalPrice;
      return rest;
    }),
  });
}

/**
 * Открытая заявка в том же каркасе, что и создание новой:
 * статус справа сверху, действия, консультант/клиент, товары, оплаты.
 */
export function DealWorkspace({
  deal,
  onClose,
  backLabel = "К заявкам",
  hideBack = false,
  /** Шапка окна с номером заявки: туда уезжает статус, чтобы стоять на той же строке. */
  onDisplayStage,
}: {
  deal: Deal;
  onClose: () => void;
  onReturnExchange?: (kind: "refund" | "exchange", dealNumber: number) => void;
  /** Подпись кнопки назад — из задач: «К задачам». */
  backLabel?: string;
  /** В модалке крестик уже есть — кнопку «назад» не дублируем. */
  hideBack?: boolean;
  onDisplayStage?: (stage: string) => void;
}) {
  const { deals, queue, updateDeal, replaceDeal, addDealComment, activeConsultant } = useStore();
  const live = deals.find((d) => d.id === deal.id || d.number === deal.number) ?? deal;

  const closed = isClosed(live);
  const { user } = useAuth();
  const readOnly = user?.role === "logist";
  const canEdit = !readOnly && !live.moneyCancellation && (!closed || ["rop", "admin"].includes(user?.role ?? ""));
  const [cancelAmount,setCancelAmount]=useState("");
  const [cancelReason,setCancelReason]=useState("");
  const [cancelDestination,setCancelDestination]=useState("");
  const [cancelError,setCancelError]=useState("");
  const [cancelBusy,setCancelBusy]=useState(false);
  const cancelEligible = canCancelMoney(live);
  const refund = live.moneyCancellation && queue.find(q=>q.id===live.moneyCancellation!.queueId);
  const [quote,setQuote]=useState<{amount:number;reason?:string}|null>(null);
  useEffect(()=>{
    let active=true;
    setQuote(null);
    if(cancelEligible && !live.moneyCancellation && ["rop","admin"].includes(user?.role??"") && !USE_MOCK){
      api.get<{amount:number;reason?:string}>(`/deals/${live.number}/money-cancellation`)
        .then(value=>{if(active)setQuote(value);})
        .catch(()=>{if(active)setQuote({amount:0,reason:"Не удалось проверить доступную сумму"});});
    }
    return ()=>{active=false;};
  },[cancelEligible,live.number,live.paid,live.moneyCancellation,user?.role]);
  async function submitCancellation(receive=false){
    setCancelBusy(true);setCancelError("");
    try{if(USE_MOCK)throw new Error("Подтверждение доступно в рабочей кассе");
      const updated=await api.post<Deal>(`/deals/${live.number}/${receive?"cancelled-rental-received":"money-cancellation"}`,receive?{}:{amount:Number(cancelAmount),reason:cancelReason,destination:cancelDestination});replaceDeal(updated);
    }catch(e){setCancelError(e instanceof Error?e.message:"Не удалось сохранить");}finally{setCancelBusy(false);}
  }

  const [consultants, setConsultants] = useState<ConsultantData>({
    consultant: live.consultant,
    referredBy: live.referredBy || "",
  });
  const [client, setClient] = useState<ClientData>({
    name: live.clientName,
    phone: live.clientPhone,
    contactDeclined: !!live.contactDeclined,
    channel: live.channel || "",
    purpose: live.purpose || "",
    saryPhone: live.saryPhone,
    saryClient: live.saryClient,
    saryBonus: live.saryBonus,
  });
  const [items, setItems] = useState<CartItem[]>(
    live.items.map((it) => ({ ...it, itemStatus: it.itemStatus ?? "waiting" }))
  );
  const posted = !!(live.localPostedAt || live.msOrderId || live.msDemandId);
  const fee = useSuitSurcharge(items, live.suitSurcharge, acceptsSuitSurcharge(live.kind) && (!(posted || closed) || live.suitSurcharge != null));
  const feePatch = fee.amount !== undefined ? fee.amount : live.suitSurcharge != null ? null : undefined;
  const sourceDeal = useRef(live);
  const [resetForm, setResetForm] = useState(0);
  const [versionConflict, setVersionConflict] = useState(false);
  const sourceItems = useRef(live.items);
  const latestItems = useRef(items);
  latestItems.current = items;
  const replaceCurrent = useRef(replaceDeal);
  replaceCurrent.current = replaceDeal;
  const [changedOrder, setChangedOrder] = useState<Deal | null>(null);
  function acceptWarehouseItems(fresh: Deal) {
    sourceItems.current = fresh.items;
    sourceDeal.current = {...sourceDeal.current, items:fresh.items};
    const freshForm = formFromDeal(fresh);
    setItems(freshForm.items);
    setBaseline(previous => {
      const snapshot = JSON.parse(previous);
      return JSON.stringify({ ...snapshot, items: JSON.parse(formSnapshot(freshForm)).items });
    });
    replaceCurrent.current(fresh);
    setChangedOrder(null);
  }
  const [payments, setPayments] = useState<Payment[]>(live.payments);
  const [comment, setComment] = useState(live.comment || "");
  const [stage, setStage] = useState(live.stage);
  const [actualUntil, setActualUntil] = useState(live.actualUntil || "");
  const [movementCreated, setMovementCreated] = useState(false);
  const [reservedUntil, setReservedUntil] = useState(live.reservedUntil || live.deferredUntil || "");
  const reserveTracked = useRef({ manual: false, wasPartial: false, seenPaid: null as number | null });
  const [meetingDate, setMeetingDate] = useState((live.meetingDate || "").slice(0, 10));
  const [approxMeetingDate, setApproxMeetingDate] = useState((live.approxMeetingDate || "").slice(0, 10));
  useEffect(() => {
    const leadId = live.amoLeadId;
    if (readOnly || USE_MOCK || leadId == null || leadId <= 0) return;
    void api.post("/deals/kassa-link", { amoLeadId: leadId }).catch(() => {});
  }, [live.amoLeadId, readOnly]);
  useEffect(() => {
    if (hideBack) onDisplayStage?.(stage);
  }, [hideBack, onDisplayStage, stage]);
  const [stageReason, setStageReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [convertOpen, setConvertOpen] = useState(false);
  const [returnMode, setReturnMode] = useState<null | "refund" | "exchange">(null);
  const [converting, setConverting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [companyName, setCompanyName] = useState(live.companyName || "");
  const [managerName, setManagerName] = useState(live.managerName || "");
  const [managerPhone, setManagerPhone] = useState(live.managerPhone || "");
  const [atelier, setAtelier] = useState(live.atelierAmount ? String(live.atelierAmount) : "");
  const [deliveryAmount, setDeliveryAmount] = useState(
    live.deliveryAmount ? String(live.deliveryAmount) : ""
  );
  const [issued, setIssued] = useState(Boolean(live.issued));
  const [rentalFrom, setRentalFrom] = useState(live.rentalFrom || "");
  const [rentalTo, setRentalTo] = useState(live.rentalTo || "");
  const [returnInfo, setReturnInfo] = useState<ReturnInfo>({
    status: live.returnStatus ?? "issued",
    destination: live.returnDestination ?? "",
    payouts: live.returnPayouts,
  });
  const [baseline, setBaseline] = useState(() => formSnapshot(formFromDeal(live)));

  // Расположение позиций (П3, созвон 20.08): где физически лежит каждая позиция.
  const [itemStates, setItemStates] = useState<
    Array<{ itemId: string; state: string; location: string | null }>
  >([]);
  useEffect(() => {
    if (USE_MOCK || !live.number) return;
    let alive = true;
    api
      .get<Array<{ itemId: string; state: string; location: string | null }>>(
        `/deals/${live.number}/item-state`
      )
      .then((rows) => {
        if (alive) setItemStates(rows);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [live.number]);

  useEffect(() => {
    const form = formFromDeal(live);
    setConsultants(form.consultants);
    setClient(form.client);
    sourceItems.current = live.items;
    sourceDeal.current = live;
    setVersionConflict(false);
    setChangedOrder(null);
    setItems(form.items);
    setPayments(form.payments);
    setComment(form.comment);
    setStage(form.stage);
    setStageReason(form.stageReason);
    setCompanyName(form.companyName);
    setManagerName(form.managerName);
    setManagerPhone(form.managerPhone);
    setAtelier(form.atelier);
    setDeliveryAmount(form.deliveryAmount);
    fee.setRaw(form.suitSurcharge);
    setIssued(form.issued);
    setRentalFrom(form.rentalFrom);
    setRentalTo(form.rentalTo);
    setActualUntil(form.actualUntil || (form.stage === "Дано обещание" ? defaultPromiseUntil() : ""));
    setMovementCreated(false);
    setReservedUntil(form.reservedUntil);
    reserveTracked.current = { manual: false, wasPartial: false, seenPaid: null };
    setMeetingDate(form.meetingDate);
    setApproxMeetingDate(form.approxMeetingDate);
    setReturnInfo(form.returnInfo);
    setBaseline(formSnapshot(form));
  }, [live.id, live.number, live.kind, resetForm]);

  useEffect(() => {
    if (USE_MOCK || !live.amoLeadId || saving) return;
    let active = true;
    let pending = false;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const fresh = await api.get<Deal>(`/deals/${live.number}`);
        if (!active || fresh.id !== live.id || !fresh.amoLeadId) return;
        if (JSON.stringify(fresh.items) === JSON.stringify(sourceItems.current)) {
          setChangedOrder(null);
          return;
        }
        const original = sourceItems.current.map(i => ({ ...i, itemStatus: i.itemStatus ?? "waiting" }));
        if (JSON.stringify(latestItems.current) === JSON.stringify(original)) acceptWarehouseItems(fresh);
        else setChangedOrder(fresh);
      } catch { /* The next refresh retries without changing the open form. */ }
      finally { pending = false; }
    }
    const timer = window.setInterval(() => void refresh(), 30000);
    window.addEventListener("focus", refresh);
    void refresh();
    return () => { active = false; window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [live.id, live.number, live.amoLeadId, saving]);

  const dirty =
    formSnapshot({
      consultants,
      client,
      items,
      payments,
      comment,
      stage,
      stageReason,
      companyName,
      managerName,
      managerPhone,
      atelier,
      suitSurcharge: fee.raw,
      deliveryAmount,
      issued,
      rentalFrom,
      rentalTo,
      actualUntil,
      reservedUntil,
      meetingDate,
      approxMeetingDate,
      returnInfo,
    }) !== baseline;

  useFormGuard(dirty);
  const { total, paid } = useMemo(() => recalculateDealTotals(live, {
    ...(feePatch !== undefined ? { suitSurcharge: feePatch } : {}),
    items,
    payments,
    ...(live.kind === "company" ? { atelierAmount: Number(atelier) || 0, deliveryAmount: Number(deliveryAmount) || 0 } : {}),
  }), [live, items, payments, atelier, deliveryAmount, feePatch]);
  const orderTotal = total;
  const partialPay = isPartialPayment(paid, orderTotal);
  useEffect(() => {
    if (!RESERVE_UNTIL_KINDS.includes(live.kind) || stage === "Успех") return;
    const track = reserveTracked.current;
    if (partialPay || stage === "Товар отложен") {
      track.wasPartial = true;
      const paidChanged = track.seenPaid !== null && track.seenPaid !== paid;
      track.seenPaid = paid;
      if (track.manual) return;
      if (!reservedUntil || paidChanged) setReservedUntil(defaultHoldUntil(paid));
      return;
    }
    if (track.wasPartial) track.manual = false;
    track.seenPaid = paid;
  }, [partialPay, paid, stage, live.kind, reservedUntil]);
  /** Сумма к возврату клиенту: чистый возврат или обмен «мы должны». */
  const refundAmount = useMemo(() => {
    if (live.kind === "refund") return Math.max(0, Math.abs(live.total || total || 0));
    if (live.kind === "exchange" && (live.total || 0) < 0) return Math.abs(live.total);
    return 0;
  }, [live.kind, live.total, total]);
  const holdKind = live.kind === "deferred" || live.kind === "promise";
  const stages = (STAGES_BY_KIND[live.kind] ?? [])
    .filter((s) => !HIDDEN_STAGES.has(s))
    .filter((s) => !HOLD_DEAL_KINDS.includes(live.kind) || !AUTOMATIC_HOLD_STAGES.includes(s))
    .filter((s) => !(holdKind && s === "Успех"))
    .filter((s) => !(live.kind === "sliv" && !live.meetingDate && s !== "Провал"));
  const stageOptions = stages.includes(stage) || HIDDEN_STAGES.has(stage) ? stages : [stage, ...stages];
  const history = [...(live.history ?? [])].reverse();
  const closedNeedsReason = closed && canEdit;
  const showSuccess = !readOnly && !live.moneyCancellation && !holdKind && (live.kind === "sale" || live.kind === "company" || live.kind === "rental");
  const stageChoices = showSuccess ? stageOptions.filter((item) => item !== "Успех") : stageOptions;
  const tracksCart = live.kind === "sale" || live.kind === "company" || live.kind === "rental" || holdKind;
  const movementSatisfied =
    movementCreated || live.stage === "Ждет товар" || live.stage === "Товар в пути";
  const phone = (client.phone ?? "").trim();
  const clientName = (client.name ?? "").trim();
  const needsContacts = !client.contactDeclined && (tracksCart || !!live.contactDeclined);
  const fieldGaps = [
    fee.missing && "Доплата",
    needsContacts && !phone && "Телефон клиента",
    needsContacts && !clientName && "Имя клиента",
    stage === "Дано обещание" && !comment.trim() && "Комментарий к обещанию",
    stage === "Дано обещание" && !actualUntil && "Актуально до",
    isApproxDateStage(stage) && !approxMeetingDate && "Примерная дата встречи или заказа",
    stage === "Встреча назначена" && !meetingDate && "Дата встречи",
    stage === "Товар отложен" && !reservedUntil && "Отложка до",
    live.kind === "company" && !companyName.trim() && "Наименование компании",
    live.kind === "company" && !isHoldStage(stage) && !managerPhone.trim() && "Телефон руководителя",
    live.kind === "company" && !isHoldStage(stage) && !managerName.trim() && "Имя руководителя",
    live.kind === "company" && items.length === 0 && "Товары",
    live.kind === "rental" && stage !== "Дано обещание" && items.length === 0 && "Комплект",
    (live.kind === "sale" || holdKind) && stage !== "Дано обещание" && items.length === 0 && "Товары",
    closedNeedsReason && !stageReason.trim() && "Причина изменения",
  ].filter(Boolean) as string[];
  const missingRequired = [
    ...fieldGaps,
    tracksCart && !onlySaleAccessories(items) ? movementRequiredGap(stage, movementSatisfied) : false,
  ].filter(Boolean) as string[];
  const baseFilled = missingRequired.length === 0;
  const due = total;
  const successGaps = [
    fee.missing && "Доплата",
    !client.contactDeclined && !phone && "Телефон клиента",
    !client.contactDeclined && !clientName && "Имя клиента",
    items.length === 0 && (live.kind === "rental" ? "Комплект" : "Товары"),
    paid < due && "Оплата",
    ...sourceMissingForSuccess(client),
    live.kind === "company" && !companyName.trim() && "Наименование компании",
    live.kind === "company" && !managerPhone.trim() && "Телефон руководителя",
    live.kind === "company" && !managerName.trim() && "Имя руководителя",
    live.kind === "company" && !issued && "Фактическая выдача",
    live.kind === "rental" && !rentalFrom && "Дата начала аренды",
    live.kind === "rental" && !rentalTo && "Дата конца аренды",
  ].filter(Boolean) as string[];
  const canSuccess = showSuccess && !closed && successGaps.length === 0;

  async function saveAll(targetStage?: string) {
    if (fee.missing) { setError("Укажите доплату за разные размеры костюма. Можно ввести 0."); return; }
    const nextStage = targetStage ?? stage;
    const holdError = holdStageError({ ...live, stage: nextStage, comment, companyName, items, actualUntil, reservedUntil, paid });
    if (holdError) { setError(holdError); return; }
    const dateError = stageDateError({ stage: nextStage, meetingDate, approxMeetingDate });
    if (dateError) { setError(dateError); return; }
    if (!canEdit) { setError("Завершённую заявку может изменить только РОП или администратор"); return; }
    if (closed && !stageReason.trim()) {
      setError("Укажите причину изменения завершённой заявки");
      return;
    }
    if (holdKind && nextStage === "Успех" && live.stage !== "Успех") {
      setError("Отложку и обещание нельзя закрыть в Успех. Сначала смените тип заявки сверху.");
      return;
    }
    if (nextStage === "Успех" && live.stage !== "Успех" && (live.kind === "sale" || live.kind === "company" || live.kind === "rental")) {
      const due = total;
      const gaps = [
        paid < due && `оплата, остаток ${(due - paid).toLocaleString("ru-RU")} ₽`,
        ...sourceMissingForSuccess(client),
        live.kind === "company" && !issued && "фактическая выдача",
        live.kind === "rental" && !rentalFrom && "дата начала аренды",
        live.kind === "rental" && !rentalTo && "дата конца аренды",
      ].filter(Boolean) as string[];
      if (gaps.length) {
        setError(`Для Успех не хватает: ${gaps.join(", ")}`);
        return;
      }
    }
    if (refundAmount > 0) {
      const missing = returnPayoutMissing(refundAmount, returnInfo);
      if (missing.length) {
        setError(missing[0] ?? "Укажите способ возврата");
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await updateDeal(live.id, {
        ...(feePatch !== undefined ? { suitSurcharge: feePatch } : {}),
        consultant: consultants.consultant,
        referredBy: consultants.referredBy || undefined,
        clientName: client.name,
        clientPhone: client.phone,
        ...(live.contactDeclined || client.contactDeclined ? { contactDeclined: !!client.contactDeclined } : {}),
        channel: client.channel || undefined,
        purpose: client.purpose || undefined,
        saryPhone: client.saryPhone,
        saryClient: client.saryClient,
        saryBonus: client.saryBonus,
        ...(posted ? {} : { items }),
        payments,
        comment: comment || undefined,
        stage: nextStage,
        actualUntil,
        reservedUntil: (() => {
          if (!RESERVE_UNTIL_KINDS.includes(live.kind)) return reservedUntil || undefined;
          const track = reserveTracked.current;
          return reserveUntilForSave({
            paid,
            total: orderTotal,
            stage: nextStage,
            chosen: partialPay ? reservedUntil : paid <= 0 && track.wasPartial && !track.manual ? "" : reservedUntil,
          });
        })(),
        meetingDate: live.meetingDate || meetingDate ? meetingDate : undefined,
        approxMeetingDate: live.approxMeetingDate || approxMeetingDate ? approxMeetingDate : undefined,
        reason: stageReason.trim() || undefined,
        total,
        paid,
        ...(live.kind === "company"
          ? {
              companyName: companyName.trim() || undefined,
              managerName: managerName.trim() || undefined,
              managerPhone: managerPhone.trim() || undefined,
              atelierAmount: Number(atelier) || 0,
              deliveryAmount: Number(deliveryAmount) || 0,
              issued,
            }
          : {}),
        ...(live.kind === "rental"
          ? {
              rentalFrom: live.rentalFrom || rentalFrom ? rentalFrom : undefined,
              rentalTo: live.rentalTo || rentalTo ? rentalTo : undefined,
            }
          : {}),
        ...(refundAmount > 0 ? returnDealFields(refundAmount, returnInfo) : {}),
      }, sourceItems.current, sourceDeal.current);
      if (!saved) {
        setError("Не удалось сохранить — проверьте права или сеть");
        return;
      }
      sourceItems.current = saved.items;
      sourceDeal.current = saved;
      setBaseline(
        formSnapshot({
          consultants,
          client,
          items,
          payments,
          comment,
          stage: nextStage,
          stageReason,
          companyName,
          managerName,
          managerPhone,
          atelier,
          suitSurcharge: fee.raw,
          deliveryAmount,
          issued,
          rentalFrom,
          rentalTo,
          actualUntil,
          reservedUntil,
          meetingDate,
          approxMeetingDate,
          returnInfo,
        })
      );
      setStage(nextStage);
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 1500);
    } catch (failure) {
      setVersionConflict(failure instanceof Error && failure.message.startsWith("Заявка изменилась."));
      setError(failure instanceof Error ? failure.message : "Не удалось сохранить заявку");
    } finally {
      setSaving(false);
    }
  }

  const canReturnExchange = !readOnly && live.stage === "Успех" && ["sale", "company", "delivery", "exchange"].includes(live.kind);
  const [loadedReturns, setLoadedReturns] = useState<Deal[]>([]);
  useEffect(() => {
    setLoadedReturns([]);
    if (USE_MOCK || live.stage !== "Успех") return;
    const controller = new AbortController();
    api.get<Deal[]>("/deals/" + live.number + "/linked-returns", controller.signal)
      .then(rows => { if (!controller.signal.aborted) setLoadedReturns(rows); }).catch(() => {});
    return () => controller.abort();
  }, [live.number, live.stage]);
  const linkedReturns = [...new Map([...loadedReturns, ...deals].map(d => [d.number,d])).values()].filter(
    (d) => d.linkedDealNumber === live.number && (d.kind === "refund" || d.kind === "exchange")
  );

  // Отложку/обещание проводят как продажу, компанию или аренду: тот же номер
  // заявки и все данные (правки владельца 10.08.2026, п.1.1).
  const canConvert =
    !readOnly && !closed && !live.moneyCancellation &&
    (live.kind === "deferred" || live.kind === "promise" || live.kind === "sale");

  function changeStage(next: string) {
    if (next === "Дано обещание" && stage !== next) {
      setActualUntil((value) => value || defaultPromiseUntil());
    }
    setStage(next);
  }

  async function convertKind(payload: ConvertKindPayload) {
    setConverting(true);
    setError(null);
    try {
      if (USE_MOCK) {
        const saved = await updateDeal(live.id, {
        ...(feePatch !== undefined ? { suitSurcharge: feePatch } : {}), ...payload, ...(payload.kind === "delivery" ? { funnel: "online", stage: "Передан на сборку", recipientName: live.clientName, recipientPhone: live.clientPhone } : {}) } as Partial<Deal>);
        if (saved) replaceDeal(saved);
      } else {
        const updated = await api.patch<Deal>(`/deals/${live.number}/kind`, payload);
        if (updated) replaceDeal(updated);
      }
      setConvertOpen(false);
      // Уходим из «Отложка»/«Обещания» в раздел нового типа, карточка остаётся открытой.
      const next = `board/${payload.kind}/all/${live.number}`;
      if (window.location.hash.replace(/^#/, "") !== next) {
        window.location.hash = next;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось сменить тип заявки");
      throw err;
    } finally {
      setConverting(false);
    }
  }

  return (
    <div
      className={`${hideBack ? "" : "max-w-3xl mx-auto"} md:pb-36`}
    >
      {!hideBack && (
        <button
          type="button"
          onClick={() => { if (confirmFormLeave()) onClose(); }}
          className="inline-flex items-center gap-1.5 text-mute hover:text-white text-sm mb-4"
        >
          <ArrowLeft size={16} /> {backLabel}
        </button>
      )}

      <div className="mb-4 flex flex-col items-start gap-2 md:mb-5 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-2xl font-extrabold text-white">{KIND_LABEL[live.kind] ?? live.kind}</h1>
            <span className="chip bg-white/10 text-white font-mono text-[15px] font-semibold tracking-wide">
              Заявка №{live.number}
            </span>
            {live.createdAt && (
              <span className="chip bg-white/10 text-white/90 font-mono">{dateRu(live.createdAt)}</span>
            )}
          </div>
          <div className="mt-2 flex min-w-0 flex-wrap items-center">
            <span className="chip rounded-full border border-white/10 bg-white/[0.035] text-mute-soft">
              {FUNNEL_LABEL[live.funnel] ?? live.funnel}
            </span>
            {live.store && (
              <span className="chip ml-3 shrink-0 border border-white/10 bg-white/[0.07] text-mute-soft">
                <Store size={13} aria-hidden="true" />
                {live.store}
              </span>
            )}
          </div>
        </div>
        <StageBadge stage={stage} options={stageChoices.filter((s) => !HOLD_DEAL_KINDS.includes(live.kind) || !AUTOMATIC_HOLD_STAGES.includes(s))} onChange={readOnly || live.moneyCancellation ? undefined : changeStage} className="text-[16px] px-3.5 py-2 font-semibold" />
      </div>
      {!readOnly && <Hint>
        Этап меняется в цветной плашке. Перемещение сохраняет вид заявки.
      </Hint>}

      {live.kind === "rental" && live.stage !== "Товар отложен" && isDealOverdue(live, new Intl.DateTimeFormat("en-CA", {timeZone:"Europe/Moscow"}).format(new Date())) && (
        <p className="my-2 font-semibold text-red-400">Просрочена аренда{live.rentalTo && " · срок до " + dateRu(live.rentalTo)}</p>
      )}
      {live.crmState==="review" && <p role="status" className="my-2 text-amber-300">Заявка сохранена. Нужна сверка с amoCRM. Повторять оплату не нужно.</p>}
      {live.syncStatus === "pending" && <p role="status" className="my-2 text-amber-300">Заявка №{live.number} сохранена в кассе. Идёт синхронизация.</p>}
      {live.syncStatus === "failed" && <div role="alert" className="my-2 text-red-300">
        Заявка №{live.number} сохранена. Ошибка синхронизации: {live.syncError}
        {!live.amoEditOutbox && ["rop","admin"].includes(user?.role??"") && <Button variant="subtle" disabled={saving} onClick={async()=>{
          setSaving(true);
          setError(null);
          try {replaceDeal(await api.post<Deal>(`/deals/${live.number}/sync`,{}));}
          catch(e){setError((e as Error).message);}finally{setSaving(false);}
        }}>Повторить синхронизацию</Button>}
      </div>}
      {cancelEligible && (!readOnly || live.moneyCancellation) && <Card className="my-5">
        <h2 className="font-bold mb-2">Отмена и возврат денег</h2>
        {live.moneyCancellation ? <>
          <p>Подтверждено: {money(live.moneyCancellation.amount)} · {live.moneyCancellation.approvedBy}</p>
          <p>{live.moneyCancellation.reason}</p><p>Получатель: {live.moneyCancellation.destination}</p>
          <p className="text-mute text-sm mt-2">{refund ? `Возврат · ${refund.status==="issued" ? "выплачен" : (refund.issuedAmount??0)>0 ? "выплачен частично" : "ожидает выплаты"}. Выдано ${money(refund.issuedAmount??0)} из ${money(refund.amount)}.` : "Выплата учтена в финансовой очереди, раздел «Возвраты»."}</p>
          {live.kind==="rental" && <div className="mt-3">{live.rentalReturnedAt ? <p>Вещи приняты: {dateRu(live.rentalReturnedAt)}</p> : (live.rentalIssuedAt||live.rentalStatus==="issued") ? (
            readOnly ? <p>Ожидается приём вещей.</p> : <Button disabled={cancelBusy} onClick={()=>void submitCancellation(true)}>Подтвердить, что вещи приняты</Button>
          ) : <p>Выдача вещей не подтверждена.</p>}</div>}
        </> : ["rop","admin"].includes(user?.role??"") ? <>
          <p className="text-mute text-sm mb-3">Руководитель подтверждает сумму и причину. Выплата попадёт в финансовую очередь. При отмене сертификат блокируется; возврат арендованных вещей отмечается отдельно.</p>
          <p role="status">{quote?.reason ?? (quote ? "Доступно к возврату "+money(quote.amount) : "Проверяем поступления…")}</p>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Сумма возврата, ₽"><input className="input" type="number" min="0.01" step="0.01" value={cancelAmount} onChange={e=>setCancelAmount(e.target.value)}/></Field>
            <Field label="Причина отмены"><input className="input" value={cancelReason} onChange={e=>setCancelReason(e.target.value)}/></Field>
            <Field label="Получатель и реквизиты"><input className="input" value={cancelDestination} onChange={e=>setCancelDestination(e.target.value)}/></Field>
          </div>
          <Button className="mt-3" disabled={cancelBusy||!quote||Number(cancelAmount)>quote.amount||Number(cancelAmount)<=0||!cancelAmount||cancelReason.trim().length<3||cancelDestination.trim().length<2} onClick={()=>void submitCancellation()}>Подтвердить отмену и поставить возврат в очередь</Button>
        </> : <p className="text-mute">Сумму и причину возврата подтверждает руководитель в этой карточке.</p>}
        {cancelError&&<p className="text-red-400 mt-2">{cancelError}</p>}
      </Card>}
      <div className="space-y-5">
        {stage === "Дано обещание" && <Card><Field label="Актуально до" required><DatePicker className="input" value={actualUntil} onChange={(value) => setActualUntil(value)} disabled={readOnly} /></Field></Card>}
        {isApproxDateStage(stage) && <Card><Field label="Примерная дата встречи или заказа" required><DatePicker className="input" value={approxMeetingDate} onChange={(value) => setApproxMeetingDate(value)} disabled={readOnly} /></Field></Card>}
        {stage === "Встреча назначена" && <Card><Field label="Дата встречи" required><DatePicker className="input" value={meetingDate} onChange={(value) => setMeetingDate(value)} disabled={readOnly} /></Field></Card>}
        {(stage === "Товар отложен" || (partialPay && RESERVE_UNTIL_KINDS.includes(live.kind) && stage !== "Успех")) && (
          <Card>
            {stage === "Товар отложен" && (
              <Field label="Тип отложки" hint="Определяется автоматически по внесённой оплате">
                <input className="input mb-4" readOnly value={amoOtlozhka({ paid, total: orderTotal, stage }).kind || "Недостаточно оплаты"} />
              </Field>
            )}
            <Field
              label="Отложка до"
              required={stage === "Товар отложен"}
              hint={holdPaymentError(paid) || (isPaidHold(paid) ? "Платная отложка — до 7 дней" : "Бесплатная отложка — 1 день")}
            >
              <DatePicker
                className="input"
                value={reservedUntil}
                disabled={readOnly}
                onChange={(value) => {
                  reserveTracked.current.manual = true;
                  setReservedUntil(value);
                }}
              />
            </Field>
          </Card>
        )}
        {live.store === "Не определён" && <p role="status" className="text-sm text-amber-200">
          Уточните магазин в amoCRM и обновите заявку, чтобы оформить отложку или перемещение.
          {live.amoLeadId && <a className="ml-2 underline" target="_blank" rel="noreferrer"
            href={"https://mansband.amocrm.ru/leads/detail/" + live.amoLeadId}>Открыть сделку</a>}
        </p>}
        <DealActionsBar
          tasks={live.store === "Не определён" ? undefined : {
            dealNumber: live.number,
            store: live.store,
            onCreated: readOnly ? undefined : (task) => {
              addDealComment(
                live.id,
                `Задача: ${task.title} → ${task.assigneeName || task.assigneeRole}`,
                activeConsultant
              );
            },
          }}
          amoLeadId={live.amoLeadId}
          onConvert={canConvert ? () => setConvertOpen(true) : undefined}
          onHistory={() => setHistoryOpen(true)}
          historyCount={history.length}
        />

        <Card>
          <SectionTitle>Консультант и клиент</SectionTitle>
          <fieldset disabled={readOnly} className="space-y-4 disabled:opacity-80">
            <ConsultantFields data={consultants} onChange={setConsultants} />
            <ClientFields data={client} onChange={setClient} allowDecline={live.kind !== "delivery"} />
            {live.kind === "cert_digital" && (
              <Field label="Почта клиента">
                <input className="input" type="email" value={live.email || ""} readOnly placeholder="Не указана" />
              </Field>
            )}
          </fieldset>
        </Card>

        {live.kind === "company" && (
          <Card>
            <SectionTitle>Компания</SectionTitle>
            <fieldset disabled={readOnly} className="grid sm:grid-cols-2 gap-3 disabled:opacity-80">
              <Field label="Телефон руководителя" required={!isHoldStage(stage)}>
                <input
                  className="input"
                  inputMode="tel"
                  value={managerPhone}
                  onChange={(e) => setManagerPhone(formatPhone(e.target.value))}
                />
              </Field>
              <Field label="Имя руководителя" required={!isHoldStage(stage)}>
                <input
                  className="input"
                  value={managerName}
                  onChange={(e) => setManagerName(e.target.value.replace(/[0-9]/g, ""))}
                />
              </Field>
              <div className="sm:col-span-2">
                <Field label="Наименование компании" required>
                  <input
                    className="input"
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                  />
                </Field>
              </div>
              <Field label="Ателье, ₽">
                <input
                  className="input"
                  inputMode="numeric"
                  value={atelier}
                  onChange={(e) => setAtelier(e.target.value.replace(/\D/g, ""))}
                />
              </Field>
              <div>
                <SuitSurchargeField fee={fee} disabled={!canEdit || posted} />
                <Field label="Доставка, ₽">
                  <input
                    className="input"
                    inputMode="numeric"
                    value={deliveryAmount}
                    onChange={(e) => setDeliveryAmount(e.target.value.replace(/\D/g, ""))}
                  />
                </Field>
              </div>
              <label className="flex items-center gap-2 text-sm text-mute-soft sm:col-span-2">
                <input type="checkbox" checked={issued} onChange={(e) => setIssued(e.target.checked)} />
                Товар фактически выдан
              </label>
              <Field label="Номер счёта">
                <input className="input" value={live.invoiceNo || ""} readOnly placeholder="Эдвин ещё не выставил" />
              </Field>
              <Field label="Дата счёта">
                <input className="input" value={live.invoiceDate ? live.invoiceDate.split("-").reverse().join(".") : ""} readOnly placeholder="—" />
              </Field>
              <div className="text-[12px] text-mute sm:col-span-2">
                {live.invoiceStatus === "paid"
                  ? "Счёт оплачен"
                  : live.invoiceNo
                    ? "Счёт выставлен, оплата проверяется"
                    : "Счёт ещё не выставлен"}
              </div>
            </fieldset>
          </Card>
        )}

        {live.kind === "rental" && (
          <Card>
            <SectionTitle>Сроки аренды</SectionTitle>
            <fieldset disabled={readOnly} className="grid sm:grid-cols-2 gap-3 disabled:opacity-80">
              <Field label="Начало аренды">
                <DatePicker
                  className="input"
                  value={rentalFrom}
                  onChange={(value) => setRentalFrom(value)}
                />
              </Field>
              <Field label="Конец аренды">
                <DatePicker
                  className="input"
                  value={rentalTo}
                  onChange={(value) => setRentalTo(value)}
                />
              </Field>
            </fieldset>
          </Card>
        )}

        <Card>
          <SectionTitle>{stage === "Дано обещание" ? "Интересующие товары" : "Товары"}</SectionTitle>
          <ProductPicker
            items={items}
            onChange={setItems}
            readOnly={readOnly || posted}
            noPrice={live.kind === "rental"}
            dealNumber={live.number}
            allowAccessories={canEdit && ["sale", "company", "delivery", "deferred", "promise", "cert_plastic", "cert_digital", "exchange"].includes(live.kind)}
            dealKind={live.kind}
            showMovement={live.store !== "Не определён"}
            movementStore={live.store}
            onMovementCreated={(summary) => {
              setMovementCreated(true);
              void (async () => {
                addDealComment(live.id, `Перемещение ${summary}`, activeConsultant);
                setStage("Ждет товар");
                if (USE_MOCK) {
                  await updateDeal(live.id, { stage: "Ждет товар" } as Partial<Deal>);
                  return;
                }
                try {
                  const updated = await api.get<Deal>(`/deals/${live.number}`);
                  if (updated) {
                    replaceDeal(updated);
                    setStage(updated.stage || "Ждет товар");
                  }
                } catch {
                  // этап уже выставил API при создании задачи
                }
              })();
            }}
          />
          {live.kind !== "company" && <SuitSurchargeField fee={fee} disabled={!canEdit || posted} />}
          {itemStates.length > 0 && (
            <div className="mt-3 border-t border-ink-800 pt-3">
              <div className="field-label mb-1.5">Расположение позиций</div>
              <div className="space-y-1">
                {items.map((it) => {
                  const st = itemStates.find((s) => s.itemId === it.productId);
                  if (!st) return null;
                  return (
                    <div key={it.productId} className="flex items-center gap-2 text-[13px]">
                      <CatalogPhoto name={it.name} />
                      <span className="text-mute-soft flex-1 min-w-0 truncate">{it.name}</span>
                      <span className="chip bg-ink-700 text-white shrink-0">
                        {st.location || (st.state === "in_transit" ? "В пути" : "—")}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </Card>

        <Card>
          <SectionTitle>Оплата</SectionTitle>
          {readOnly
            ? <PaymentLines payments={payments} />
            : <PaymentBlock total={total} payments={payments} onChange={setPayments} savedPayments={live.payments} />}
        </Card>

        <Card>
          <SectionTitle>Источник и цель</SectionTitle>
          <fieldset disabled={readOnly} className="disabled:opacity-80">
            <SourceFields
              data={client}
              onChange={setClient}
              items={items}
              checkTotal={total + (client.saryBonus ?? 0)}
              withPurpose={
                live.kind === "promise" || live.kind === "cert_plastic" || live.kind === "cert_digital"
                  ? Boolean(live.purpose)
                  : true
              }
            />
          </fieldset>
        </Card>

        {refundAmount > 0 && (
          <Card>
            <SectionTitle>Возврат средств клиенту</SectionTitle>
            <fieldset disabled={readOnly} className="disabled:opacity-80">
              <ReturnBlock amount={refundAmount} info={returnInfo} onChange={setReturnInfo} />
            </fieldset>
          </Card>
        )}

        <Card>
          <SectionTitle>Комментарий</SectionTitle>
          <fieldset disabled={readOnly} className="disabled:opacity-80">
            <CommentField value={comment} onChange={setComment} required={stage === "Дано обещание"} />
          </fieldset>
        </Card>

        {((!readOnly && (holdKind || closed || canReturnExchange)) || linkedReturns.length > 0) && <Card>
          <SectionTitle>Дополнительные действия</SectionTitle>
          {closed && !canEdit && !readOnly && <p className="text-[12px] text-mute">{live.moneyCancellation ? "Заявка заблокирована после подтверждения отмены." : "Завершённую заявку может изменить только РОП или администратор."}</p>}
          {holdKind && !readOnly && <p className="text-[12px] text-mute">Это заявка старого вида. Перед завершением выберите продажу, онлайн-продажу, компанию или аренду через «Сменить тип».</p>}
          {closedNeedsReason && (
            <label className="block mt-3">
              <span className="field-label">Причина изменения</span>
              <input
                className="input"
                value={stageReason}
                onChange={(e) => setStageReason(e.target.value)}
                placeholder="Зачем меняем закрытую заявку"
              />
            </label>
          )}
          {canReturnExchange && (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="subtle" onClick={() => setReturnMode("refund")}>
                Возврат
              </Button>
              <Button variant="subtle" onClick={() => setReturnMode("exchange")}>
                Обмен
              </Button>
            </div>
          )}
          {linkedReturns.length > 0 && (
            <div className="mt-3 space-y-1.5">
              {linkedReturns.map((d) => (
                <div key={d.id} className="flex items-center justify-between gap-3 text-[13px]">
                  <span className="text-white">
                    {KIND_LABEL[d.kind]} · заявка №{d.number}
                    <span className="text-mute"> · {d.stage}</span>
                  </span>
                  <span className="text-white font-semibold shrink-0">{money(d.total)}</span>
                </div>
              ))}
            </div>
          )}
        </Card>}

        {!readOnly && missingRequired.length > 0 && (
          <div className="rounded-lg border border-amber-400/25 bg-amber-400/10 px-4 py-3 text-[13px] text-amber-100/95">
            <div className="font-semibold text-amber-200 mb-1">Не заполнены обязательные поля</div>
            <ul className="list-disc pl-4 space-y-0.5 text-amber-100/80">
              {missingRequired.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        {versionConflict && <Button variant="subtle" onClick={async () => {
          if (!window.confirm("Загрузить текущую заявку и заменить введённые в этой карточке изменения?")) return;
          try { replaceDeal(await api.get<Deal>("/deals/" + live.number)); setResetForm(n => n + 1); setError(null); }
          catch (e) { setError(e instanceof Error ? e.message : "Не удалось загрузить заявку"); }
        }}>Загрузить изменения коллеги</Button>}
        {changedOrder && <div role="status" className="space-y-2 text-sm text-amber-200">
          Состав заказа изменился, пока ты редактировал товары.
          <Button variant="subtle" onClick={() => { acceptWarehouseItems(changedOrder); setError(null); }}>Загрузить актуальные товары</Button>
        </div>}
        {error && (
          <div className="rounded-lg border border-red-400/30 bg-red-400/10 px-4 py-3 text-sm text-red-200">
            {error}
          </div>
        )}
      </div>

      <div className={`kassa-action-dock kassa-flow-dock ${hideBack ? "" : "kassa-viewport-dock"} fixed inset-x-0 z-40 border-t border-ink-700 bg-ink-950/95 backdrop-blur md:pb-[var(--safe-bottom)]`}>
        <div className="max-w-3xl mx-auto px-3 sm:px-4 pt-2.5 pb-2.5 space-y-2">
          <SummaryBar total={live.total || total} paid={paid} />
          {showSuccess && successGaps.length > 0 && baseFilled && (
            <div className="text-[12px] text-amber-300/90">Для Успех: {successGaps.join(", ")}</div>
          )}
          <div className="flex items-center justify-end gap-2 flex-wrap">
            <StageBadge
              stage={stage}
              options={stageChoices}
              onChange={readOnly || live.moneyCancellation ? undefined : changeStage}
              compact
              className="text-[13px]"
            />
            {!readOnly && <Button variant="subtle" disabled={!canEdit || !baseFilled || saving || !dirty} onClick={() => void saveAll()}>
              {savedFlash ? "Сохранено" : saving ? "Сохраняем…" : "Сохранить"}
            </Button>}
            <Button variant="subtle" onClick={() => { if (confirmFormLeave()) onClose(); }}>
              Закрыть
            </Button>
            {showSuccess && (
              <Button disabled={!canSuccess || saving} onClick={() => void saveAll("Успех")}>
                Успех
              </Button>
            )}
          </div>
        </div>
      </div>

      <Modal
        open={convertOpen}
        onClose={() => !converting && setConvertOpen(false)}
        title={`Сменить тип заявки №${live.number}`}
      >
        <ConvertKindForm
          deal={live}
          busy={converting}
          onCancel={() => setConvertOpen(false)}
          onSubmit={async (payload) => {
            try {
              await convertKind(payload);
            } catch {
              // ошибка уже в setError
            }
          }}
        />
      </Modal>

      <Modal
        open={returnMode != null}
        onClose={() => setReturnMode(null)}
        title={returnMode === "exchange" ? "Обмен" : "Возврат"}
        xl
      >
        {returnMode === "refund" && (
          <RefundForm embedded sourceDeal={live} onDone={() => setReturnMode(null)} />
        )}
        {returnMode === "exchange" && (
          <ExchangeForm embedded sourceDeal={live} onDone={() => setReturnMode(null)} />
        )}
      </Modal>

      <Modal open={historyOpen} onClose={() => setHistoryOpen(false)} title={`История · #${live.number}`}>
        {history.length === 0 ? (
          <div className="py-8 text-center text-mute text-sm">Пока пусто</div>
        ) : (
          <div className="space-y-2 max-h-[60vh] overflow-y-auto">
            {history.map((h, i) => (
              <div key={`${h.at}-${i}`} className="rounded-lg border border-ink-700 px-3 py-2.5 text-[13px]">
                <div className="text-white leading-snug">{formatHistoryAction(h.action)}</div>
                <div className="text-[11px] text-mute mt-1">
                  {h.who} ·{" "}
                  {new Date(h.at).toLocaleString("ru-RU", {
                    day: "2-digit",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>

    </div>
  );
}
