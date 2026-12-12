import { useEffect, useRef, useState } from "react";
import {
  ShoppingBag, Building2, Ticket, Shirt, XCircle, Send,
  Mail, AlertTriangle, Droplets, Scissors, Replace, Undo2, RefreshCw, Tag,
} from "lucide-react";
import type { Deal, DealKind, FunnelType } from "../data/types";
import { FUNNEL_LABEL, KIND_LABEL } from "../lib/labels";
import { useStore } from "../store";
import { api, USE_MOCK } from "../api/client";
import { SaleForm } from "./forms/SaleForm";
import { CompanyForm } from "./forms/CompanyForm";
import { CertificateForm } from "./forms/CertificateForm";
import { RentalForm } from "./forms/RentalForm";
import { SlivForm } from "./forms/SlivForm";
import { NoSlivForm } from "./forms/NoSlivForm";
import { DeliveryForm } from "./forms/DeliveryForm";
import { DefectForm } from "./forms/DefectForm";
import { RefundForm } from "./forms/RefundForm";
import { ExchangeForm } from "./forms/ExchangeForm";
import { Hint } from "../lib/hints";

const KINDS: Record<FunnelType, { kind: DealKind; icon: typeof ShoppingBag }[]> = {
  offline: [
    { kind: "sale", icon: ShoppingBag },
    { kind: "company", icon: Building2 },
    { kind: "cert_plastic", icon: Ticket },
    { kind: "rental", icon: Shirt },
    { kind: "no_sliv", icon: XCircle },
    { kind: "sliv", icon: Send },
  ],
  online: [
    { kind: "cert_digital", icon: Mail },
    { kind: "delivery", icon: ShoppingBag },
  ],
  defects: [
    { kind: "defect", icon: AlertTriangle },
    { kind: "drycleaning", icon: Droplets },
    { kind: "resew", icon: Scissors },
    { kind: "wrong_size", icon: Replace },
    { kind: "wrong_label", icon: Tag },
  ],
  return: [
    { kind: "refund", icon: Undo2 },
    { kind: "exchange", icon: RefreshCw },
  ],
};

function funnelFor(kind: DealKind | null | undefined): FunnelType {
  if (!kind) return "offline";
  const match = (Object.entries(KINDS) as [FunnelType, { kind: DealKind }[]][]).find(([, items]) =>
    items.some((item) => item.kind === kind)
  );
  return match?.[0] ?? "offline";
}

export function NewDeal({
  onClose,
  initialKind,
  sourceDealNumber,
}: {
  onClose: () => void;
  initialKind?: DealKind | null;
  sourceDealNumber?: number | null;
}) {
  const { deals } = useStore();
  const [funnel, setFunnel] = useState<FunnelType>(() => funnelFor(initialKind));
  const [kind, setKind] = useState<DealKind | null>(initialKind ?? null);
  const [fetchedSource, setFetchedSource] = useState<Deal | null>(null);
  const skipHashSync = useRef(true);

  // Смена хеша (#new/вид ↔ #new) открывает форму или возвращает к выбору.
  // Первый прогон пропускаем: вид, выбранный кликом, в хеш не пишется.
  useEffect(() => {
    if (skipHashSync.current) {
      skipHashSync.current = false;
      return;
    }
    setKind(initialKind ?? null);
    if (initialKind) setFunnel(funnelFor(initialKind));
  }, [initialKind]);

  function backToPicker() {
    if (kind) setFunnel(funnelFor(kind));
    setKind(null);
    if (window.location.hash !== "#new") window.location.hash = "new";
  }

  const sourceDeal =
    sourceDealNumber != null
      ? deals.find((d) => d.number === sourceDealNumber) ?? (fetchedSource?.number === sourceDealNumber ? fetchedSource : null)
      : null;

  // Исходная заявка могла не быть в локальном списке — подтягиваем по номеру.
  useEffect(() => {
    if (sourceDealNumber == null || USE_MOCK) return;
    if (deals.some((d) => d.number === sourceDealNumber)) return;
    let cancelled = false;
    void api
      .get<Deal>(`/deals/${sourceDealNumber}`)
      .then((row) => {
        if (!cancelled && row) setFetchedSource(row);
      })
      .catch(() => {
        if (!cancelled) setFetchedSource(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sourceDealNumber, deals]);

  if (kind === "sale") return <SaleForm onDone={onClose} onBack={backToPicker} />;
  if (kind === "company") return <CompanyForm onDone={onClose} onBack={backToPicker} />;
  if (kind === "cert_plastic") return <CertificateForm onDone={onClose} onBack={backToPicker} />;
  if (kind === "cert_digital") return <CertificateForm onDone={onClose} onBack={backToPicker} digital />;
  if (kind === "rental") return <RentalForm onDone={onClose} onBack={backToPicker} />;
  if (kind === "sliv") return <SlivForm onDone={onClose} onBack={backToPicker} />;
  if (kind === "deferred" || kind === "promise") return <SaleForm onDone={onClose} onBack={backToPicker} />;
  if (kind === "no_sliv") return <NoSlivForm onDone={onClose} onBack={backToPicker} />;
  if (kind === "delivery") return <DeliveryForm onDone={onClose} onBack={backToPicker} />;
  if (
    kind === "defect" ||
    kind === "drycleaning" ||
    kind === "resew" ||
    kind === "wrong_size" ||
    kind === "wrong_label"
  )
    return <DefectForm kind={kind} onDone={onClose} onBack={backToPicker} />;
  if (kind === "refund") return <RefundForm onDone={onClose} onBack={backToPicker} sourceDeal={sourceDeal} />;
  if (kind === "exchange") return <ExchangeForm onDone={onClose} onBack={backToPicker} sourceDeal={sourceDeal} />;

  return (
    <div className="max-w-4xl mx-auto">
      <h1 className="text-2xl font-extrabold text-white mb-1">Новая заявка</h1>
      <Hint>
        Выберите воронку и вид заявки. Оффлайн — продажа, компания, сертификат, аренда, не слив и слив.
        Обещание и отложка выбираются этапом заявки. Онлайн — онлайн-продажа с доставкой СДЭК и электронный сертификат. Дефекты и
        возврат — отдельные воронки.
      </Hint>

      <div className="inline-flex rounded-lg border border-ink-700 overflow-hidden mb-6 flex-wrap">
        {(["offline", "online", "defects", "return"] as FunnelType[]).map((f) => (
          <button
            key={f}
            onClick={() => setFunnel(f)}
            className={`px-4 py-2.5 text-[14px] font-semibold ${
              funnel === f ? "bg-gold text-ink-950" : "text-mute hover:bg-ink-800"
            }`}
          >
            {FUNNEL_LABEL[f]}
          </button>
        ))}
      </div>

      <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {KINDS[funnel].map(({ kind: k, icon: Icon }) => (
          <button
            key={k}
            onClick={() => setKind(k)}
            className="card p-5 text-left hover:border-gold/50 hover:shadow-glow transition group relative"
          >
            <div className="w-11 h-11 rounded-xl bg-ink-800 group-hover:bg-gold/15 grid place-items-center mb-3 transition">
              <Icon size={22} className="text-gold" />
            </div>
            <div className="text-white font-bold">{KIND_LABEL[k]}</div>
            <div className="text-[12px] text-mute mt-0.5">{k === "delivery" ? "Сборка и доставка СДЭК" : FUNNEL_LABEL[funnel]}</div>
          </button>
        ))}
      </div>
    </div>
  );
}
