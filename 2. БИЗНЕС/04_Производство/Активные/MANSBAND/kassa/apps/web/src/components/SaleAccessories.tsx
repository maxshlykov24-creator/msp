import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Minus, Plus, ShoppingBasket } from "lucide-react";
import { SALE_ACCESSORY_DEFAULTS, type CartItem, type SaleAccessory } from "@kassa/shared";
import { api, USE_MOCK } from "../api/client";
import { money } from "../lib/format";
import { MOCK_SALE_ACCESSORIES } from "../data/mock";

const initialRows = SALE_ACCESSORY_DEFAULTS.map(({ id, label }) => ({ id, label, product: null }));
let cached: { rows: SaleAccessory[]; expiresAt: number } | undefined;
let pending: Promise<SaleAccessory[]> | undefined;

function currentCatalog() {
  if (USE_MOCK) return MOCK_SALE_ACCESSORIES;
  if (cached && Date.now() < cached.expiresAt) return cached.rows;
}

function fetchCatalog() {
  pending ??= api.get<SaleAccessory[]>("/catalog/accessories").then(rows => {
    cached = { rows, expiresAt: Date.now() + 60_000 };
    return rows;
  }).finally(() => { pending = undefined; });
  return pending;
}

export function SaleAccessories({ items, onChange }: { items: CartItem[]; onChange: (items: CartItem[]) => void }) {
  const panelId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<SaleAccessory[] | undefined>(currentCatalog);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [quantities, setQuantities] = useState<Record<string, string>>({});

  useEffect(() => {
    const fresh = currentCatalog();
    setCatalog(fresh);
    setFailed(false);
    if (fresh) return;
    let active = true;
    fetchCatalog().then(
      rows => { if (active) setCatalog(rows); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [open, retry]);

  const rows = catalog?.map(({ label, product }) => ({ id: product?.id, label, product })) ?? initialRows;
  const selected = rows.flatMap(({ product }) =>
    product && quantities[product.id] !== undefined ? [{ product, qty: Number(quantities[product.id]) }] : []
  );
  const valid = selected.length > 0 && selected.every(({ qty }) => Number.isSafeInteger(qty) && qty > 0);
  const total = selected.reduce((sum, { product, qty }) => sum + product.price * qty, 0);

  function setQty(id: string, value: string | null) {
    setQuantities(previous => {
      const next = { ...previous };
      if (value === null) delete next[id];
      else next[id] = value;
      return next;
    });
  }

  function add() {
    if (!valid) return;
    const next = [...items];
    for (const { product, qty } of selected) {
      const index = next.findIndex(it => it.productId === product.id && it.price === product.price
        && !it.isGift && !it.discountPct && !it.discountRub && !it.noPrice && !it.isReturn && it.settledUnitPrice == null);
      if (index >= 0) {
        next[index] = { ...next[index]!, qty: next[index]!.qty + qty };
      } else {
        const duplicate = next.some(it => it.productId === product.id);
        next.push({ productId: product.id, name: product.name, category: product.category,
          price: product.price, qty, barcode: product.barcode, itemStatus: "in_store",
          ...(duplicate ? { lineId: crypto.randomUUID() } : {}) });
      }
    }
    onChange(next);
    setQuantities({});
    setOpen(false);
    toggle.current?.focus({ preventScroll: true });
  }

  return (
    <div className="rounded-lg border border-ink-700">
      <button ref={toggle} type="button" className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-white hover:bg-ink-800"
        aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(value => !value)}>
        <ShoppingBasket size={16} className="text-mute" /> Аксессуары
        <ChevronDown size={16} aria-hidden="true" className={`ml-auto text-mute transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && <div id={panelId} className="border-t border-ink-700 px-3">
        <ul className="divide-y divide-ink-700">
          {rows.map(({ id, label, product }) => {
            const value = id ? quantities[id] : undefined;
            const checked = value !== undefined;
            const qty = Number(value) || 0;
            return <li key={id ?? label} className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 py-1">
              <label className="flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 text-sm text-white">
                <input type="checkbox" className="h-4 w-4 shrink-0 accent-gold" checked={checked} disabled={!id}
                  onChange={e => id && setQty(id, e.target.checked ? "1" : null)} />
                {label}
              </label>
              {checked && id && <div className="flex items-center rounded-md border border-ink-700 text-sm">
                <button type="button" aria-label={`Уменьшить количество: ${label}`} className="grid h-8 w-8 place-items-center disabled:opacity-30"
                  disabled={qty <= 1} onClick={() => setQty(id, String(qty - 1))}><Minus size={13} /></button>
                <input aria-label={`Количество: ${label}`} inputMode="numeric" pattern="[0-9]*" value={value}
                  className="w-8 bg-transparent text-center tabular-nums text-white" onFocus={e => e.target.select()}
                  onChange={e => { if (/^\d*$/.test(e.target.value)) setQty(id, e.target.value); }} />
                <button type="button" aria-label={`Увеличить количество: ${label}`} className="grid h-8 w-8 place-items-center"
                  onClick={() => setQty(id, String(qty + 1))}><Plus size={13} /></button>
              </div>}
              <span className="text-right text-xs tabular-nums text-mute">{product ? money(product.price) : catalog ? "Недоступно" : "—"}</span>
            </li>;
          })}
        </ul>
        {failed && <div role="alert" className="flex items-center justify-between gap-2 py-2 text-sm text-mute">
          Не удалось загрузить цены<button type="button" className="text-gold-soft" onClick={() => setRetry(n => n + 1)}>Повторить</button>
        </div>}
        {Object.keys(quantities).length > 0 && <div className="flex items-center justify-between gap-2 border-t border-ink-700 py-2">
          <span className="text-sm font-semibold tabular-nums text-white">{catalog ? money(total) : "—"}</span>
          <button type="button" disabled={!valid} className="rounded-lg bg-ink-700 px-3 py-2 text-sm font-semibold text-white hover:bg-ink-600 disabled:opacity-50"
            onClick={add}>Добавить в товары</button>
        </div>}
      </div>}
    </div>
  );
}
