import { createContext, useContext, useState, type ReactNode } from "react";
import { Search, X, ChevronLeft } from "lucide-react";
import { Button, Modal } from "../components/ui";
import { EDWIN_CASH_METHOD, PAYMENT_METHODS, paymentMethodLabel } from "@kassa/shared";
import {
  shift,
  date,
  money,
  stamp,
  type Snapshot,
  type State,
  type Line,
  type Org,
  type Order,
} from "./model";
export type View =
  | {
      kind:
        | "order"
        | "org"
        | "edit"
        | "bill"
        | "issue"
        | "referral"
        | "referralContact"
        | "sale"
        | "payment"
        | "forward"
        | "close"
        | "handover"
        | "summary"
        | "revise"
        | "invoice"
        | "companyOrders";
      id: number;
    }
  | { kind: "packet"; ids: number[] }
  | { kind: "referralList"; ids: number[] }
  | {
      kind: "doc";
      title: string;
      ids: number[];
      copies?: Order[];
      org: Org;
      file?: File;
      requisites?: boolean;
    }
  | { kind: "expense" | "reconcile" }
  | { kind: "lines"; title: string; ids: number[] }
  | { kind: "flow"; title: string; account?: string; category?: string; filter?: "in" | "out" };
export type Action = (next: State) => void;
export type Period = { from: string; to: string };
export type Ctx = {
  d: Snapshot;
  s: State;
  open: (v: View) => void;
  back: () => void;
  close: () => void;
  commit: (fn: Action, next?: View | "back" | "stay") => void;
  period: Period;
  setPeriod: (p: Period) => void;
  inPeriod: (day: string) => boolean;
  today: string;
  accounts: string[];
  catalog: { ready: boolean; error: string; load: () => void };
};
export const Context = createContext<Ctx>(null!);
export const usePanel = () => useContext(Context);
export const now = () => stamp().slice(0, 10);
export const payAccounts = [
  ...PAYMENT_METHODS.filter((m) => m.kind !== "certificate"),
  EDWIN_CASH_METHOD,
].map((m) => m.id);
export const accountName = (a: string) => paymentMethodLabel(a);
export const shortName = (name: string) => name.replace(/\s*\(.+\)$/, "");
export function Dialog({ title, children }: { title: ReactNode; children: ReactNode }) {
  const { close } = usePanel();
  const { nest, back, error } = useContext(DialogContext);
  return (
    <Modal
      open
      title={
        <>
          {nest && (
            <button type="button" className="wp-back" aria-label="Назад" onClick={back}>
              <ChevronLeft size={20} />
            </button>
          )}
          {title}
        </>
      }
      onClose={close}
      wide
    >
      <section className="wp-dialog" role="dialog" aria-modal="true">
        {children}
        {error && (
          <p role="alert" className="wp-error">
            {error}
          </p>
        )}
      </section>
    </Modal>
  );
}
export const DialogContext = createContext({ nest: false, back: () => {}, error: "" });
export function PanelTitle({ title }: { title?: string }) {
  return (
    <div className="wp-title">
      {title && (
        <button
          type="button"
          aria-label="Назад к задачам"
          onClick={() => {
            location.hash = "workspace";
          }}
        >
          <ChevronLeft size={21} />
        </button>
      )}
      <h1>{title || "Рабочая панель"}</h1>
      <span>Прототип</span>
    </div>
  );
}
export function SearchBox({ q, set, label }: { q: string; set: (v: string) => void; label: string }) {
  return (
    <div className="wp-search">
      <Search size={16} />
      <input
        type="search"
        aria-label={label}
        value={q}
        onChange={(e) => set(e.target.value)}
        placeholder={label}
      />
      {q && (
        <button aria-label="Очистить поиск" onClick={() => set("")}>
          <X size={16} />
        </button>
      )}
    </div>
  );
}
export function Toggle({
  items,
  value,
  change,
  label,
}: {
  items: string[];
  value: string;
  change: (v: string) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="wp-toggle">
      {items.map((t) => (
        <button key={t} aria-pressed={value === t} onClick={() => change(t)}>
          {t}
        </button>
      ))}
    </div>
  );
}
export function PeriodPicker() {
  const { period, setPeriod, today } = usePanel();
  const [custom, setCustom] = useState(false);
  const options = ["Сегодня", "7 дней", "30 дней", "Всё время", "Период"];
  const dates = [today, shift(today, -6), shift(today, -29), ""];
  const active = !custom && period.to === today ? options[dates.indexOf(period.from)] || "Период" : "Период";
  return (
    <div className="wp-period">
      <select
        aria-label="Период"
        value={active}
        onChange={(e) => {
          const i = options.indexOf(e.target.value);
          setCustom(i === 4);
          if (i !== 4) setPeriod({ from: dates[i], to: today });
        }}
      >
        {options.map((o) => (
          <option key={o}>{o}</option>
        ))}
      </select>
      {active === "Период" && (
        <>
          <input
            aria-label="С"
            type="date"
            max={period.to}
            value={period.from}
            onChange={(e) => setPeriod({ ...period, from: e.target.value })}
          />
          <input
            type="date"
            aria-label="По"
            min={period.from}
            max={today}
            value={period.to}
            onChange={(e) => setPeriod({ ...period, to: e.target.value || today })}
          />
        </>
      )}
    </div>
  );
}
export function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="wp-pair">
      <span>{label}</span>
      <div>{children}</div>
    </div>
  );
}
export function Empty({ children = "Нет записей" }: { children?: ReactNode }) {
  return <div className="wp-empty">{children}</div>;
}
export function Lines({ items }: { items: Line[] }) {
  const { d } = usePanel();
  return (
    <div className="wp-lines">
      {items.map((l, i) => {
        const p = d.products[l.product];
        return (
          <Row key={i} label={p ? `${p.name} × ${Math.abs(l.qty)}` : "Без артикула"}>
            {money(l.amount)}
          </Row>
        );
      })}
    </div>
  );
}
export function Account({ value, onChange }: { value: string; onChange: (s: string) => void }) {
  const { accounts } = usePanel();
  return (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Выбрать</option>
      {accounts.map((a) => (
        <option key={a} value={a}>
          {accountName(a)}
        </option>
      ))}
    </select>
  );
}
export function SaleDetail({ id }: { id: number }) {
  const { d, s, open } = usePanel();
  const t = d.sales.find((s) => s.id === id)!;
  return (
    <Dialog
      title={`${t.kind === "refund" ? "Возврат" : t.kind === "exchange" ? "Обмен" : "Продажа"} № ${id}`}
    >
      {t.kind === "company" && s.orders.some((o) => o.id === id && o.issued) && (
        <button className="wp-link" onClick={() => open({ kind: "order", id })}>
          Заявка № {id}
        </button>
      )}
      <Row label={date(t.day)}>{t.store}</Row>
      <Row label="Источник">{t.source}</Row>
      <Lines items={t.items} />
      {t.kind === "company" && t.amount > t.items.reduce((a, l) => a + l.amount, 0) && (
        <Row label="Ателье">{money(t.amount - t.items.reduce((a, l) => a + l.amount, 0))}</Row>
      )}
      <Row label="Итого">
        <b>{money(t.amount)}</b>
      </Row>
      {d.movements
        .filter((m) => m.sale === id)
        .map((m, i) => (
          <Row key={i} label={m.category + " · " + accountName(m.account)}>
            {money(m.amount)}
          </Row>
        ))}
    </Dialog>
  );
}
export function FileField({ label, change }: { label: string; change: (f?: File) => void }) {
  return (
    <label className="block">
      <div className="field-label">{label}</div>
      <input
        className="input"
        type="file"
        accept=".pdf,application/pdf"
        onChange={(e) => change(e.target.files?.[0])}
      />
    </label>
  );
}
export function Download({ file }: { file: File }) {
  return (
    <Button
      variant="outline"
      onClick={() => {
        const url = URL.createObjectURL(file);
        const a = document.createElement("a");
        a.href = url;
        a.download = file.name;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      }}
    >
      {file.name}
    </Button>
  );
}
