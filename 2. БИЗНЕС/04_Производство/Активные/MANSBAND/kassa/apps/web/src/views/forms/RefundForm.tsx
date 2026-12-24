import { useEffect, useState } from "react";
import { useStore } from "../../store";
import { Card } from "../../components/ui";
import { ProductPicker, cartTotal } from "../../components/ProductPicker";
import { ReturnItemsSelector } from "../../components/ReturnItemsSelector";
import { SourceDealSearch } from "../../components/SourceDealSearch";
import {
  CommentField,
  ConsultantFields,
  FormShell,
  ReturnBlock,
  SectionTitle,
  StageActions,
  returnDealFields,
  returnPayoutMissing,
  useSaved,
  type ConsultantData,
  type ReturnInfo,
} from "./common";
import { STORE_ADDRESS } from "../../data/mock";
import { money } from "../../lib/format";
import type { CartItem, Deal } from "../../data/types";
import { api, USE_MOCK } from "../../api/client";

export function RefundForm({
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
  const [items, setItems] = useState<CartItem[]>([]);

  const [returnInfo, setReturnInfo] = useState<ReturnInfo>({ status: "issued", destination: "" });
  const [manualCheck, setManualCheck] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const [stage, setStage] = useState("Успех");

  // Исходная подтянулась асинхронно (NewDeal fetch) — подставляем.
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

  const refundAmount = cartTotal(items);
  const phoneDigits = clientPhone.replace(/\D/g, "");

  const missingRequired = [
    sourceLoading && "Проверка исходной продажи",
    sourceError,
    !source && !unlinked && "Исходная заявка",
    unlinked && !declined && !clientName.trim() && "Имя клиента",
    unlinked && !declined && phoneDigits.length < 10 && "Телефон клиента",
    items.length === 0 && "Позиции к возврату",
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
        kind: "refund",
        consultant: consultants.consultant,
        clientName: source?.clientName ?? clientName.trim(),
        clientPhone: source?.clientPhone ?? clientPhone,
        contactDeclined: declined,
        store: activeStore,
        storeAddress: STORE_ADDRESS[activeStore],
        channel: source?.channel,
        purpose: source?.purpose,
        linkedDealNumber: source?.number,
        items: items.map((it) => ({
          ...it,
          price: -Math.abs(it.price),
          isReturn: true,
        })),
        payments: [],
        stage: s,
        comment,
        ...returnDealFields(refundAmount, returnInfo),
        total: -refundAmount,
        paid: 0,
      });
      if (USE_MOCK && returnInfo.status === "pending") {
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
      title="Возврат"
      subtitle={source ? "Новая заявка" : "Возврат"}
      meta={meta}
      storeAddress={STORE_ADDRESS[activeStore]}
      missingRequired={missingRequired}
      embedded={embedded}
      footer={
        <StageActions
          stages={["Успех", "Провал"]}
          stage={stage === "Взято в работу" ? "Успех" : stage}
          onStageChange={setStage}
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
            setItems([]);
          }}
          onUnlinked={(phone, name) => {
            setSource(null);
            setContactDeclined(false);
            setUnlinked(true);
            setClientPhone(phone);
            setClientName(name);
            setItems([]);
          }}
          onClear={() => {
            setSource(null);
            setContactDeclined(false);
            setUnlinked(false);
            setItems([]);
          }}
        />
      </Card>

      {(source || unlinked) && (
        <Card>
          <SectionTitle>Позиции к возврату</SectionTitle>
          {source ? (
          <ReturnItemsSelector
            original={source.items.filter((item) => !item.isReturn && item.price >= 0)}
            selected={items}
            onChange={setItems}
            onManualWithoutBarcode={setManualCheck}
          />
          ) : (
            <ProductPicker items={items} onChange={setItems} allowAccessories />
          )}
          {manualCheck.length > 0 && (
            <div className="mt-3 text-[12px] text-mute">
              Без штрихкода: {manualCheck.length} поз. — выбраны вручную.
            </div>
          )}
          <div className="mt-4 flex items-center justify-between rounded-lg bg-ink-900 border border-ink-700 px-4 py-3">
            <span className="text-mute text-sm">Сумма к возврату</span>
            <span className="text-white font-bold text-lg">{money(refundAmount)}</span>
          </div>
          <div className="mt-4">
            <ReturnBlock amount={refundAmount} info={returnInfo} onChange={setReturnInfo} />
          </div>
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
