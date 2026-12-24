import { useMemo, useState } from "react";
import { Button, Field } from "../components/ui";
import { usePanel, Dialog, Row, Empty, PeriodPicker, SearchBox, Account, type View } from "./common";
import { sum, norm, money, date, check, cents, expense, type Product, type State } from "./model";
import { Sales } from "./finance";

const physical = (w: string) => w === "Центральный" || w.startsWith("На ");
const mapStore = (w: string) => w.replace("Новокузнецкой", "Пятницкой");
const quantity = (p: Product, i: number, s: State, wh: number[]) => {
  const bins = p.bins.filter(([id]) => wh.includes(id));
  const local = s.receipts.filter((r) => r.product === i && wh.includes(r.wh));
  const used = sum(
    s.orders.filter((o) => o.issued && o.wh != null && wh.includes(o.wh)),
    (o) => sum(o.items, (l) => (l.product === i ? l.qty : 0)),
  );
  return !bins.length && !local.length ? undefined : sum(bins, (b) => b[1]) + sum(local, (r) => r.qty) - used;
};
export function Goods() {
  const { s, d, period, open } = usePanel();
  const [q, set] = useState(""),
    [wh, select] = useState(-1),
    [group, filter] = useState(""),
    [limit, show] = useState(35);
  const [view, pick] = useState("Все товары");
  const stores = useMemo(() => d.wh.map((w, i) => (physical(w) ? i : -1)).filter((i) => i !== -1), [d]);
  const groups = useMemo(() => [...new Set(d.products.map((p) => p.group))].sort(), [d]);
  const list = useMemo(() => {
    const stats = new Map<number, { sold: number; back: number; net: number }>();
    for (const sale of d.sales) {
      if (
        sale.day < period.from ||
        sale.day > period.to ||
        (wh !== -1 && mapStore(sale.store) !== mapStore(d.wh[wh]))
      )
        continue;
      for (const l of sale.items) {
        const t = stats.get(l.product) || { sold: 0, back: 0, net: 0 };
        if (l.qty > 0) t.sold += l.qty;
        else t.back -= l.qty;
        t.net += l.amount;
        stats.set(l.product, t);
      }
    }
    const search = q.trim().split(/\s+/).map(norm);
    return d.products
      .flatMap((p, id) => {
        if ((group && p.group !== group) || p.service !== (view === "Услуги")) return [];
        if (q) {
          const name = norm([p.name, p.article, p.model, p.size, p.height, p.color].join(" "));
          if (!search.every((t) => name.includes(t))) return [];
        }
        const t = stats.get(id) || { sold: 0, back: 0, net: 0 };
        const qty = quantity(p, id, s, wh < 0 ? stores : [wh]);
        const minus = p.bins.some(([w]) => (wh === -1 || wh === w) && (quantity(p, id, s, [w]) ?? 0) < 0);
        if (
          (view === "В наличии" && !(qty! > 0)) ||
          (view === "С продажами" && !t.sold && !t.back) ||
          (view === "Отрицательные" && !minus)
        )
          return [];
        return [{ p, id, qty, minus, ...t }];
      })
      .sort(
        (a, b) =>
          b.sold + b.back - a.sold - a.back ||
          (b.qty || 0) - (a.qty || 0) ||
          a.p.name.localeCompare(b.p.name, "ru"),
      );
  }, [d, s, period, group, wh, view, q, stores]);
  const canSell = wh === -1 || d.wh[wh].startsWith("На ");
  return (
    <>
      <div className="wp-head">
        <h1>Товары</h1>
        <PeriodPicker />
      </div>
      <div className="wp-tools">
        <SearchBox
          label="Артикул, модель, размер"
          q={q}
          set={(v) => {
            set(v);
            show(35);
          }}
        />
        <select
          className="input"
          value={wh}
          aria-label="Склад"
          onChange={(e) => {
            select(+e.target.value);
            show(35);
          }}
        >
          <option value={-1}>Магазины и центральный</option>
          {d.wh.map((w, i) => (
            <option key={w} value={i}>
              {w}
            </option>
          ))}
        </select>
        <select
          className="input"
          value={group}
          aria-label="Группа"
          onChange={(e) => {
            filter(e.target.value);
            show(35);
          }}
        >
          <option value="">Все группы</option>
          {groups.map((g) => (
            <option key={g}>{g}</option>
          ))}
        </select>
      </div>
      <div className="wp-filters">
        {["Все товары", "В наличии", "С продажами", "Отрицательные", "Услуги"].map((t) => (
          <button
            key={t}
            aria-pressed={t === view}
            onClick={() => {
              pick(t);
              show(35);
            }}
          >
            {t}
            {view === t && <span>{list.length}</span>}
          </button>
        ))}
      </div>
      <div className="card wp-table">
        <table>
          <thead>
            <tr>
              <th>Наименование</th>
              <th className="num">Остаток</th>
              <th className="num">Продано</th>
              <th className="num">Возврат</th>
              <th className="num">Выручка</th>
            </tr>
          </thead>
          <tbody>
            {list.slice(0, limit).map((r) => (
              <tr key={r.id} onClick={() => open({ kind: "product", id: r.id })}>
                <td>
                  <button className="wp-link">{r.p.name}</button>
                  {r.p.article && <small>{r.p.article}</small>}
                </td>
                <td className={r.minus ? "num wp-due" : "num"} data-label="Остаток">
                  {r.qty ?? "—"}
                </td>
                <td className="num" data-label="Продано">
                  {canSell ? r.sold : "—"}
                </td>
                <td className="num" data-label="Возврат">
                  {canSell ? r.back : "—"}
                </td>
                <td className="num" data-label="Выручка">
                  {canSell ? money(r.net) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!list.length && <Empty>Ничего не найдено</Empty>}
      </div>
      {list.length > limit && (
        <Button variant="outline" onClick={() => show(limit + 35)}>
          Показать ещё
        </Button>
      )}
    </>
  );
}
function ProductDetail({ id }: { id: number }) {
  const { d, s, open, inPeriod } = usePanel();
  const p = d.products[id];
  const sales = d.sales.filter((t) => inPeriod(t.day) && t.items.some((l) => l.product === id)).reverse();
  const parts =
    p.part && p.model
      ? d.products.flatMap((x, i) =>
          x.part && x.model === p.model && x.size === p.size && x.height === p.height && x.color === p.color
            ? [i]
            : [],
        )
      : [];
  const receipts = s.receipts.filter((r) => r.product === id);
  return (
    <Dialog title={p.name}>
      <Row label={p.article || p.model || p.group}>{p.price ? money(p.price) : "—"}</Row>
      {!p.service && (
        <>
          <h3>Остатки</h3>
          {d.wh.map((w, i) => {
            const qty = quantity(p, id, s, [i]);
            const counts = ["jacket", "trousers", "vest"].map((key) =>
              parts.filter((n) => d.products[n].part === key).map((n) => quantity(d.products[n], n, s, [i])),
            );
            const complete =
              counts[0].length === 1 &&
              counts[1].length === 1 &&
              counts.slice(0, 2).every((a) => a[0] != null) &&
              counts[2].length <= 1;
            const pair = complete ? Math.max(0, Math.min(counts[0][0]!, counts[1][0]!)) : null;
            return (
              <Row
                key={i}
                label={
                  <>
                    {w}
                    <small>
                      {date(
                        s.receipts.findLast((r) => r.wh === i && r.product === id)?.day ||
                          p.bins.find((b) => b[0] === i)?.[2],
                      )}
                    </small>
                  </>
                }
              >
                <b className={qty != null && qty < 0 ? "wp-due" : ""}>{qty ?? "—"}</b>
                {physical(w) && pair != null && (
                  <small>
                    Двоек {pair}
                    {counts[2][0] != null && " · Троек " + Math.max(0, Math.min(pair, counts[2][0]))}
                  </small>
                )}
              </Row>
            );
          })}
          <Row label="Себестоимость по приёмкам">
            {receipts.length
              ? money(Math.round(sum(receipts, (r) => r.qty * r.cost) / sum(receipts, (r) => r.qty)))
              : "—"}
          </Row>
          {receipts.map((r, i) => (
            <Row key={i} label={"№ " + r.no + " · " + date(r.day) + " · " + d.wh[r.wh]}>
              {r.qty} × {money(r.cost)}
            </Row>
          ))}
          <Button variant="outline" onClick={() => open({ kind: "receipt", id })}>
            Принять товар
          </Button>
        </>
      )}
      <h3>Операции</h3>
      <Sales rows={sales} />
    </Dialog>
  );
}
function Receipt({ id }: { id: number }) {
  const { s, d, commit, today } = usePanel();
  const [no, num] = useState(""),
    [wh, store] = useState(d.wh.indexOf("Центральный")),
    [qty, count] = useState("1"),
    [unit, cost] = useState("");
  const [paid, toggle] = useState(false),
    [account, set] = useState(""),
    [day, change] = useState(today);
  const product = d.products[id],
    amount = cents(unit) * Number(qty);
  return (
    <Dialog title="Приёмка">
      <b>{product.name}</b>
      <div className="wp-grid">
        <Field label="Номер накладной">
          <input className="input" value={no} onChange={(e) => num(e.target.value)} />
        </Field>
        <Field label="Склад">
          <select className="input" value={wh} onChange={(e) => store(+e.target.value)}>
            {d.wh.map(
              (w, i) =>
                physical(w) && (
                  <option key={w} value={i}>
                    {w}
                  </option>
                ),
            )}
          </select>
        </Field>
        <Field label="Количество">
          <input inputMode="numeric" className="input" value={qty} onChange={(e) => count(e.target.value)} />
        </Field>
        <Field label="Себестоимость за штуку, ₽">
          <input className="input" inputMode="decimal" value={unit} onChange={(e) => cost(e.target.value)} />
        </Field>
      </div>
      <Row label="Итого">{money(Number.isFinite(amount) ? amount : undefined)}</Row>
      <label>
        <input type="checkbox" checked={paid} onChange={(e) => toggle(e.target.checked)} /> Записать оплату
      </label>
      {paid && (
        <div className="wp-grid">
          <Field label="Счёт">
            <Account value={account} onChange={set} />
          </Field>
          <Field label="Дата оплаты">
            <input
              type="date"
              className="input"
              value={day}
              max={today}
              onChange={(e) => change(e.target.value)}
            />
          </Field>
        </div>
      )}
      <Button
        onClick={() =>
          commit(
            (next) => {
              check(
                norm(no) &&
                  /^[1-9]\d*$/.test(qty) &&
                  cents(unit) > 0 &&
                  Number.isSafeInteger(amount) &&
                  physical(d.wh[wh]),
                "Проверьте накладную, количество и цену",
              );
              check(
                !s.receipts.some((r) => norm(r.no) === norm(no) && r.product === id),
                "Позиция уже принята",
              );
              next.receipts.push({
                product: id,
                no: no.trim(),
                wh,
                qty: Number(qty),
                cost: cents(unit),
                day: today,
              });
              if (paid)
                expense(
                  next,
                  [{ account, amount }],
                  "Закупка товара",
                  day,
                  "№ " + no.trim() + " · " + product.name,
                  undefined,
                  undefined,
                  id,
                );
            },
            { kind: "product", id },
          )
        }
      >
        Принять
      </Button>
    </Dialog>
  );
}
export function GoodsDialog({ view }: { view: View }) {
  if (view.kind === "product") return <ProductDetail id={view.id} />;
  if (view.kind === "receipt") return <Receipt id={view.id} />;
  return null;
}
