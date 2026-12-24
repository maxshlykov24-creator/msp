import { useEffect, useState } from "react";
import { useStore } from "../../store";
import { Card, Field } from "../../components/ui";
import { DatePicker } from "../../components/DatePicker";
import { ProductPicker, cartTotal } from "../../components/ProductPicker";
import { ReturnItemsSelector } from "../../components/ReturnItemsSelector";
import { SourceDealSearch } from "../../components/SourceDealSearch";
import {
  CommentField,
  ConsultantFields,
  FormShell,
  PaymentSection,
  ReturnBlock,
  SectionTitle,
  StageActions,
  changeDealFields,
  changeTipsMissing,
  lastPaymentDate,
  returnDealFields,
  returnPayoutMissing,
  tipsDealFields,
  useAutoReserveUntil,
  useSaved,
  type ChangeInfo,
  type ConsultantData,
  type ReturnInfo,
  type TipsInfo,
  SuitSurchargeField,
  useSuitSurcharge,
} from "./common";
import { STORE_ADDRESS } from "../../data/mock";
import { money } from "../../lib/format";
import type { CartItem, Deal, Payment } from "../../data/types";
import { api, USE_MOCK } from "../../api/client";

export function ExchangeForm({
  onDone,
  onBack = onDone,
  sourceDeal,
  embedded = false,
}: {
  onDone: () => void;
  onBack?: () => void;
  sourceDeal?: Deal | null;
  embedded?: boolean;
}) {
  const { activeStore, activeConsultant, addDeal, addQueueItem, nextNumber, deals } = useStore();
  const { saved, saving, runSave, toast } = useSaved();
  const [meta] = useState(() => ({ id: crypto.randomUUID(), number: nextNumber(), createdAt: new Date().toISOString() }));

  const [consultants, setConsultants] = useState<ConsultantData>({
    consultant: activeConsultant,
    referredBy: "",
  });
  const [clientName, setClientName] = useState(sourceDeal?.clientName ?? "");
  const [clientPhone, setClientPhone] = useState(sourceDeal?.clientPhone ?? "");
  const [source, setSource] = useState<Deal | null>(() => sourceDeal ?? null);
  const [sourceError, setSourceError] = useState("");
  const [sourceLoading, setSourceLoading] = useState(!!sourceDeal && !USE_MOCK);
  const [contactDeclined, setContactDeclined] = useState(false);
  const declined = source ? !!source.contactDeclined : contactDeclined;
  const [unlinked, setUnlinked] = useState(false);

  const [returnItems, setReturnItems] = useState<CartItem[]>([]);
  const [newItems, setNewItems] = useState<CartItem[]>([]);
  const fee = useSuitSurcharge(newItems);

  const [payments, setPayments] = useState<Payment[]>([]);
  const [changeInfo, setChangeInfo] = useState<ChangeInfo>({ status: "issued", destination: "" });
  const [tips, setTips] = useState<TipsInfo>({ amount: 0, status: "issued", destination: "" });
  const [returnInfo, setReturnInfo] = useState<ReturnInfo>({ status: "issued", destination: "" });
  const [manualCheck, setManualCheck] = useState<string[]>([]);
  const [comment, setComment] = useState("");

  useEffect(() => {
    if (!sourceDeal) return;
    if (USE_MOCK) { setSource(sourceDeal); return; }
    let cancelled = false;
    setSourceLoading(true);
    setSourceError("");
    api.get<Deal>(`/deals/${sourceDeal.number}/return-items`)
      .then(row => { if (!cancelled) setSource(row); })
      .catch(err => { if (!cancelled) setSourceError(err instanceof Error ? err.message : "Не удалось проверить возврат"); })
      .finally(() => { if (!cancelled) setSourceLoading(false); });
    return () => { cancelled = true; };
  }, [sourceDeal]);

  const returnSum = cartTotal(returnItems);
  const newSum = cartTotal(newItems);
  const diff = newSum + (fee.amount ?? 0) - returnSum;

  const paid = payments.reduce((s, p) => s + p.amount, 0);
  const due = diff > 0 ? diff : 0;
  const reserve = useAutoReserveUntil(due > 0 ? paid : 0, due);
  const change = diff > 0 ? Math.max(0, paid - diff) : 0;
  const refundAmount = diff < 0 ? -diff : 0;

  const phoneDigits = clientPhone.replace(/\D/g, "");
  const missingRequired = [
    fee.missing && "Доплата",
    sourceLoading && "Проверка исходной продажи",
    sourceError,
    !source && !unlinked && "Исходная заявка",
    unlinked && !declined && !clientName.trim() && "Имя клиента",
    unlinked && !declined && phoneDigits.length < 10 && "Телефон клиента",
    returnItems.length === 0 && "Позиции к возврату",
    newItems.length === 0 && "Новые позиции",
    diff > 0 && paid < diff && `Доплата ещё ${money(diff - paid)}`,
    ...changeTipsMissing(paid, Math.max(0, diff), changeInfo, tips),
    ...returnPayoutMissing(refundAmount, returnInfo),
  ].filter(Boolean) as string[];
  const baseFilled = missingRequired.length === 0;

  function save(s: string) {
    void runSave(async () => {
      if (!source && !unlinked) return;
      await addDeal({
        id: meta.id,
        number: meta.number,
        createdAt: meta.createdAt,
        funnel: "return",
        kind: "exchange",
        consultant: consultants.consultant,
        clientName: source?.clientName ?? clientName.trim(),
        clientPhone: source?.clientPhone ?? clientPhone,
        contactDeclined: declined,
        store: activeStore,
        storeAddress: STORE_ADDRESS[activeStore],
        channel: source?.channel,
        purpose: source?.purpose,
        linkedDealNumber: source?.number,
        items: [
          ...returnItems.map((it) => ({
            ...it,
            price: -Math.abs(it.price),
            isReturn: true,
            name: `${it.name} (возврат)`,
          })),
          ...newItems,
        ],
        payments,
        stage: s,
        reservedUntil: reserve.forSave(s),
        comment,
        paymentDate: lastPaymentDate(payments),
        ...tipsDealFields(tips, change),
        ...changeDealFields(Math.max(0, change - (tips.amount || 0)), changeInfo),
        ...returnDealFields(refundAmount, returnInfo),
        suitSurcharge: fee.amount,
        total: diff,
        paid: diff > 0 ? paid : 0,
      });
      if (USE_MOCK && refundAmount > 0 && returnInfo.status === "pending") {
        addQueueItem({
          id: crypto.randomUUID(),
          kind: "refund",
          dealNumber: meta.number,
          client: source?.clientName || clientName.trim() || "Клиент",
          amount: refundAmount,
          destination: returnInfo.destination,
          status: "pending",
          issuedAmount: 0,
          payouts: [],
          createdAt: meta.createdAt,
        });
      }
    }, onDone);
  }

  return (
    <FormShell
      onBack={onBack}
      title="Обмен"
      subtitle={source ? "Новая заявка" : "Обмен"}
      meta={meta}
      storeAddress={STORE_ADDRESS[activeStore]}
      missingRequired={missingRequired}
      embedded={embedded}
      footer={
        <StageActions
          stages={["Успех", "Провал"]}
          stage="Успех"
          onStageChange={() => {}}
          onSave={save}
          saved={saved || saving}
          disabled={!baseFilled}
          successStage="Успех"
          successDisabled={!baseFilled}
          onSuccess={() => save("Успех")}
        />
      }
    >
      <Card>
        <SectionTitle>Консультант</SectionTitle>
        <ConsultantFields data={consultants} onChange={setConsultants} />
      </Card>

      <Card>
        <SectionTitle>Исходная заявка</SectionTitle>
        <SourceDealSearch
          deals={deals}
          source={source}
          unlinked={unlinked}
          clientName={clientName}
          onClientName={setClientName}
          contactDeclined={contactDeclined}
          onContactDeclined={setContactDeclined}
          onPhone={(phone) => {
            setClientPhone(phone);
            if (phone) setContactDeclined(false);
          }}
          onPick={(deal) => {
            setSource(deal);
            setContactDeclined(false);
            setUnlinked(false);
            setClientName(deal.clientName);
            setClientPhone(deal.clientPhone);
            setReturnItems([]);
          }}
          onUnlinked={(phone, name) => {
            setSource(null);
            setContactDeclined(false);
            setUnlinked(true);
            setClientPhone(phone);
            setClientName(name);
            setReturnItems([]);
          }}
          onClear={() => {
            setSource(null);
            setContactDeclined(false);
            setUnlinked(false);
            setReturnItems([]);
          }}
        />
      </Card>

      {(source || unlinked) && (
        <Card>
          <SectionTitle>Позиции к возврату</SectionTitle>
          {source ? (
          <ReturnItemsSelector
            original={source.items.filter((item) => !item.isReturn && item.price >= 0)}
            selected={returnItems}
            onChange={setReturnItems}
            onManualWithoutBarcode={setManualCheck}
          />
          ) : (
            <ProductPicker items={returnItems} onChange={setReturnItems} allowAccessories />
          )}
          {manualCheck.length > 0 && (
            <div className="mt-3 text-[12px] text-mute">
              Без штрихкода: {manualCheck.length} поз. — выбраны вручную.
            </div>
          )}
          <div className="mt-3 flex items-center justify-between text-sm">
            <span className="text-mute">Возврат на сумму</span>
            <span className="text-white font-semibold">{money(returnSum)}</span>
          </div>
        </Card>
      )}

      <Card>
        <SectionTitle>Новые позиции к выдаче</SectionTitle>
        <ProductPicker items={newItems} onChange={setNewItems} allowAccessories />
        <SuitSurchargeField fee={fee} />
        <div className="mt-4 grid grid-cols-2 gap-3">
          <div className="rounded-lg bg-ink-900 border border-ink-700 px-4 py-3 flex items-center justify-between">
            <span className="text-mute text-sm">Новые товары</span>
            <span className="text-white font-semibold">{money(newSum)}</span>
          </div>
          <div
            className={`rounded-lg px-4 py-3 flex items-center justify-between border ${
              diff >= 0 ? "bg-ink-900 border-ink-700" : "bg-amber-400/10 border-amber-400/40"
            }`}
          >
            <span className="text-mute text-sm">{diff >= 0 ? "К доплате" : "К возврату"}</span>
            <span className="text-white font-bold">{money(Math.abs(diff))}</span>
          </div>
        </div>
      </Card>

      {diff > 0 && (
        <Card>
          <SectionTitle>Доплата</SectionTitle>
          <PaymentSection
            total={diff}
            payments={payments}
            onPayments={setPayments}
            consultant={consultants.consultant}
            changeInfo={changeInfo}
            onChangeInfo={setChangeInfo}
            tips={tips}
            onTips={setTips}
          />
          {reserve.partial && (
            <div className="mt-4 max-w-xs" data-reveal-mount="">
              <Field label="Отложка до" hint="Частичная оплата — две недели вперёд, дату можно изменить">
                <DatePicker className="input" value={reserve.until} onChange={reserve.onChange} />
              </Field>
            </div>
          )}
        </Card>
      )}

      {refundAmount > 0 && (
        <Card>
          <SectionTitle>Возврат клиенту</SectionTitle>
          <ReturnBlock amount={refundAmount} info={returnInfo} onChange={setReturnInfo} />
        </Card>
      )}

      <Card>
        <SectionTitle>Комментарий</SectionTitle>
        <CommentField value={comment} onChange={setComment} />
      </Card>

      {toast}
    </FormShell>
  );
}
