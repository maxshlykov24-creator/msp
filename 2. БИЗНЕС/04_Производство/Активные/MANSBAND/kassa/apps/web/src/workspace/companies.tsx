import { useState } from "react";
import { Plus, ChevronRight } from "lucide-react";
import { AD_SOURCES } from "@kassa/shared";
import { Button, Field, StageBadge } from "../components/ui";
import {
  usePanel,
  Dialog,
  PanelTitle,
  Lines,
  Row,
  Empty,
  PeriodPicker,
  SearchBox,
  Toggle,
  Account,
  FileField,
  Download,
  type View,
  accountName,
} from "./common";
import {
  tasks,
  dueReferral,
  referralStatus,
  money,
  date,
  shift,
  norm,
  phoneKey,
  sum,
  log,
  check,
  orgOf,
  orgTask,
  orderOf,
  billOf,
  groups,
  send,
  stamp,
  billTitle,
  total,
  cents,
  pay,
  handover,
  people,
  type Bill,
  type Order,
  type Org,
  type Task,
  remind,
  revise,
  registerBill,
} from "./model";

export function Queue() {
  const { s, d, today, open, inPeriod } = usePanel();
  const [q, search] = useState(""),
    [kind, filter] = useState("Все виды"),
    [status, show] = useState("В работе");
  const [chosen, choose] = useState<number[]>([]);
  const rows = tasks(s, today);
  const tomorrow = shift(today, 1);
  const matches = rows.filter(
    (r) => (status === "Все" || (status === "Закрытые") === !!r.done) && (!r.done || inPeriod(r.day)),
  );
  const wanted = matches.filter((t) => {
    const b = t.bill ? billOf(s, t.bill) : null;
    const labels = [
      t.title,
      t.kind,
      t.status,
      t.order,
      t.referral,
      t.referral && t.title.replace(/\D/g, ""),
      b?.no,
      b?.closing,
      ...(b?.ids || [t.order]).flatMap((id) => (id ? [id, orderOf(s, id).buyer] : [])),
    ];
    return norm(labels.join(" ")).includes(norm(q));
  });
  const visible = wanted.filter((t) => kind === "Все виды" || kind === t.kind);
  const ids = visible.filter((t) => t.kind === "Реквизиты").map((t) => t.order!);
  const selected = chosen.filter((id) => ids.includes(id));
  const ready = s.referrals.filter((r) => referralStatus(r) === "Передать Эдвину");
  const payouts = sum(s.jobs, (j) => j.amount - j.paid) +
    sum(s.referrals.filter((r) => r.details), dueReferral);
  function target(t: Task): View {
    if (t.referral) return { kind: "referral", id: t.referral };
    if (t.job) return { kind: "issue", id: t.job };
    if (t.bill) return { kind: t.kind === "Выдача" ? "order" : "bill", id: t.order || t.bill };
    return { kind: "order", id: t.order! };
  }
  return (
    <>
      <div className="wp-head">
        <PanelTitle />
        <div className="wp-actions wp-shortcuts">
          <Button
            variant="outline"
            onClick={() => {
              location.hash = "workspace/companies";
            }}
          >
            Компании
          </Button>
          <Button
            variant="outline"
            onClick={() => {
              location.hash = "workspace/finance";
            }}
          >
            Финансы
          </Button>
          <Button onClick={() => open({ kind: "expense" })}>
            <Plus size={16} />
            Расход
          </Button>
        </div>
      </div>
      <div className="wp-totals">
        <button
          onClick={() => {
            show("В работе");
            filter("Все виды");
            search("");
          }}
        >
          В работе <b>{rows.filter((t) => !t.done).length}</b>
        </button>
        <button onClick={() => open({ kind: "flow", title: "К выдаче" })}>
          К выдаче <b>{money(payouts)}</b>
        </button>
        <button
          onClick={() => {
            open({ kind: "summary", id: 0 });
          }}
        >
          Ждут оплаты{" "}
          <b>
            {money(
              sum(
                s.bills.filter((b) => b.no && !b.voided && !b.review),
                (b) => b.sum - b.paid,
              ),
            )}
          </b>
        </button>
      </div>
      <div className="wp-reconciliation">
        <button className="wp-link" onClick={() => open({ kind: "reconcile" })}>
          Сверить счета <ChevronRight size={15} />
        </button>
        <details className="wp-balances">
          <summary>Остатки по счетам</summary>
          <div className="wp-bals">
            {d.balances.map((b) => (
              <button key={b.account} onClick={() => open({ kind: "reconcile" })}>
                {accountName(b.account)}{" "}
                <b>
                  {money(
                    b.balance +
                      sum(
                        s.entries.filter((m) => m.account === b.account),
                        (m) => m.amount,
                      ),
                  )}
                </b>
              </button>
            ))}
          </div>
        </details>
      </div>
      <div className="wp-tools">
        <Toggle
          label="Статус"
          items={["В работе", "Закрытые", "Все"]}
          value={status}
          change={(v) => {
            show(v);
            choose([]);
          }}
        />
        {status !== "В работе" && <PeriodPicker />}
        <SearchBox
          q={q}
          label="Компания, заявка, счёт или телефон"
          set={(v) => {
            search(v);
            choose([]);
          }}
        />
      </div>
      <div className="wp-filters">
        {[
          "Все виды",
          "Реквизиты",
          "Счета",
          "Документы",
          "Выдача",
          "Сдача",
          "Возврат",
          "Сарафанка",
          "Чаевые",
          "Зарплата",
          "Ателье",
        ].map((v) => {
          const count = wanted.filter((r) => v === "Все виды" || r.kind === v).length;
          return (
            <button
              key={v}
              aria-pressed={kind === v}
              onClick={() => {
                filter(v);
                choose([]);
              }}
            >
              {v}
              {count > 0 && <span>{count}</span>}
            </button>
          );
        })}
      </div>
      {kind === "Сарафанка" && status !== "Закрытые" && ready.length > 0 && (
        <div className="wp-batch">
          <span>К переводу {ready.length} · {money(sum(ready, dueReferral))}</span>
          <Button onClick={() => open({ kind: "referralList", ids: ready.map((r) => r.sale) })}>
            Список Эдвину
          </Button>
        </div>
      )}
      {ids.length > 1 && kind === "Реквизиты" && (
        <label className="wp-multi">
          <input
            type="checkbox"
            checked={ids.length === selected.length}
            onChange={(e) => choose(e.target.checked ? ids : [])}
          />{" "}
          Все заявки
        </label>
      )}
      {selected.length > 0 && (
        <div className="wp-batch">
          <span>
            Выбрано {selected.length} · {money(sum(selected, (id) => total(orderOf(s, id))))}
          </span>
          <Button variant="ghost" onClick={() => choose([])}>
            Снять
          </Button>
          <Button onClick={() => open({ kind: "packet", ids: selected })}>Передать Эдвину</Button>
        </div>
      )}
      <div className="wp-table card">
        <table className="wp-queue">
          <thead>
            <tr>
              <th>
                {ids.length > 0 && (
                  <input
                    type="checkbox"
                    aria-label="Все заявки на реквизиты"
                    checked={ids.length === selected.length}
                    onChange={(e) => choose(e.target.checked ? ids : [])}
                  />
                )}
              </th>
              <th>Вид задачи</th>
              <th>Статус</th>
              <th>{status === "В работе" ? "Срок" : "Дата"}</th>
              <th>Заявка</th>
              <th>Кому</th>
              <th className="num">Сумма</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((t) => {
              const b = t.bill ? billOf(s, t.bill) : undefined;
              const o = t.order ? orderOf(s, t.order) : undefined;
              const j = t.job ? s.jobs.find((x) => x.id === t.job) : undefined;
              const when =
                !t.done && t.day === today
                  ? "Сегодня"
                  : !t.done && t.day === tomorrow
                    ? "Завтра"
                    : date(t.day);
              const overdue = !t.done && !!t.day && t.day < today;
              const checked = !!t.order && selected.includes(t.order);
              return (
                <tr
                  key={[t.kind, t.bill, t.order, t.job, t.referral].join("-")}
                  className={checked ? "chosen" : ""}
                  onClick={() => open(target(t))}
                >
                  <td onClick={t.kind === "Реквизиты" ? (e) => e.stopPropagation() : undefined}>
                    {t.kind === "Реквизиты" && (
                      <input
                        type="checkbox"
                        aria-label={`Выбрать заявку ${t.order}`}
                        checked={checked}
                        onChange={() =>
                          choose(checked ? selected.filter((n) => n !== t.order) : [...selected, t.order!])
                        }
                      />
                    )}
                  </td>
                  <td>
                    <button type="button" className="wp-open" aria-label={`Открыть · ${t.kind} · ${t.title}`}>
                      {t.kind}
                    </button>
                    {b?.no && <small>Счёт № {b.no}</small>}
                  </td>
                  <td>
                    <StageBadge stage={t.status} className="wp-status" />
                  </td>
                  <td className="wp-deadline">
                    {t.day ? (
                      <time
                        dateTime={t.day}
                        title={date(t.day)}
                        className={overdue ? "chip stage-tone stage-tone-negative" : undefined}
                      >
                        {overdue && <span className="sr-only">Просрочено </span>}
                        {when}
                      </time>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    {t.referral ? "№ " + t.referral : o
                      ? "№ " + o.id
                      : b
                        ? b.ids.map((id) => "№ " + id).join(", ")
                        : j?.sale
                          ? "№ " + j.sale
                          : j?.order
                            ? "№ " + j.order
                            : ""}
                  </td>
                  <td className="wp-recipient">
                    {t.title}
                    {o && <small>{o.buyer}</small>}
                  </td>
                  <td className="num">
                    {t.amount != null && money(t.amount)}
                    {j && j.paid > 0 && !j.finished && <small>из {money(j.amount)}</small>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!visible.length && <Empty>Нет задач</Empty>}
      </div>
    </>
  );
}
export function Companies() {
  const { s, open } = usePanel();
  const [q, set] = useState("");
  const matches = s.orgs.filter((o) =>
    norm(
      [
        o.name,
        o.inn,
        o.head,
        o.phone,
        phoneKey(o.phone),
        ...s.bills.filter((b) => b.org === o.id).flatMap((b) => [b.no, b.closing, b.details.inn]),
      ].join(" "),
    ).includes(norm(q)),
  );
  return (
    <>
      <div className="wp-head">
        <PanelTitle title="Компании" />
      </div>
      <div className="wp-tools">
        <SearchBox label="Название, ИНН, телефон или счёт" q={q} set={set} />
      </div>
      <div className="wp-table card">
        <table>
          <thead>
            <tr>
              <th>Компания</th>
              <th>Руководитель</th>
              <th className="num">Заявки</th>
              <th className="num">Выставлено</th>
              <th className="num">Оплачено</th>
              <th className="num">Долг</th>
            </tr>
          </thead>
          <tbody>
            {matches.map((o) => {
              const bills = s.bills.filter((b) => b.org === o.id && b.no && !b.voided && !b.review);
              const due = sum(bills, (b) => b.sum - b.paid);
              return (
                <tr key={o.id} onClick={() => open({ kind: "org", id: o.id })}>
                  <td>
                    <button className="wp-link">{o.name}</button>
                    <small>{o.inn && "ИНН " + o.inn}</small>
                  </td>
                  <td>
                    {o.head}
                    <small>{o.phone}</small>
                  </td>
                  <td data-label="Заявки" className="num">
                    {s.orders.filter((r) => r.org === o.id && !r.cancel).length}
                  </td>
                  <td data-label="Выставлено" className="num">
                    {money(sum(bills, (b) => b.sum))}
                  </td>
                  <td data-label="Оплачено" className="num">
                    {money(sum(bills, (b) => b.paid))}
                  </td>
                  <td data-label="Долг" className="num">
                    {money(due)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!matches.length && <Empty>Компании не найдены</Empty>}
      </div>
    </>
  );
}
function OrgInfo({ org }: { org: Org }) {
  return (
    <>
      <Row label={org.head || "Руководитель"}>{org.phone || "—"}</Row>
      <Row label="ИНН">{org.inn || "—"}</Row>
      <Row label="Реквизиты">{org.bank || "—"}</Row>
      <Row label="Источник">{org.source || "—"}</Row>
      {org.file && <Download file={org.file} />}
    </>
  );
}
function EditOrg({ id }: { id: number }) {
  const { s, commit } = usePanel();
  const [o, set] = useState({ ...orgOf(s, id) });
  return (
    <Dialog title={o.name}>
      <div className="wp-grid">
        {(
          [
            ["head", "Руководитель"],
            ["phone", "Телефон руководителя"],
            ["inn", "ИНН"],
            ["bank", "Банк и расчётный счёт"],
          ] as const
        ).map(([k, label]) => (
          <Field key={k} label={label}>
            <input className="input" value={o[k]} onChange={(e) => set({ ...o, [k]: e.target.value })} />
          </Field>
        ))}
        <Field label="Источник">
          <select value={o.source} className="input" onChange={(e) => set({ ...o, source: e.target.value })}>
            <option value="">Выбрать</option>
            {AD_SOURCES.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </Field>
        <FileField label="Реквизиты в PDF" change={(file) => set({ ...o, file })} />
      </div>
      <Button
        onClick={() =>
          commit((next) => {
            check(orgTask(o) !== "Уточнить контакт", "Проверьте контакт");
            check(/^(\d{10}|\d{12})$/.test(o.inn), "ИНН должен содержать 10 или 12 цифр");
            check(o.source && o.bank.trim(), "Укажите источник и реквизиты");
            check(!o.file || o.file.type === "application/pdf", "Прикрепите PDF");
            check(!next.orgs.some((a) => a.id !== id && a.inn === o.inn), "ИНН уже в другой карточке");
            const existing = orgOf(next, id);
            if (existing.inn && existing.inn !== o.inn)
              check(!next.bills.some((b) => b.org === id && !b.voided), "По прежнему ИНН уже есть счёт");
            Object.assign(existing, o);
            log(
              next,
              next.orders.filter((r) => r.org === id && !r.bill).map((r) => r.id),
              "Реквизиты сохранены",
            );
          }, "back")
        }
      >
        Сохранить
      </Button>
    </Dialog>
  );
}
function History({ ids }: { ids: number[] }) {
  const { s } = usePanel();
  return (
    <details>
      <summary>История</summary>
      {s.events
        .filter((e) => e.orders.some((id) => ids.includes(id)))
        .map((e, i) => (
          <Row key={i} label={e.what}>
            <span>
              {e.who} · {date(e.at)} {e.at.slice(11)}
            </span>
          </Row>
        ))}
    </details>
  );
}
function OrgDetail({ id }: { id: number }) {
  const { s, open } = usePanel();
  const org = orgOf(s, id),
    orders = s.orders.filter((o) => o.org === id);
  return (
    <Dialog title={org.name}>
      <OrgInfo org={org} />
      <button className="wp-link" onClick={() => open({ kind: "edit", id })}>
        Изменить реквизиты
      </button>
      <h3>Счета и документы</h3>
      {!s.bills.some((b) => b.org === id) && <Empty>Счетов нет</Empty>}
      {s.bills
        .filter((b) => b.org === id)
        .map((b) => (
          <div key={b.id}>
            <Row
              label={
                <button className="wp-link" onClick={() => open({ kind: "bill", id: b.id })}>
                  {billTitle(b)} от {date(b.date || b.day)}
                </button>
              }
            >
              {b.voided
                ? "Отменён"
                : b.review
                  ? "Сверить"
                  : b.paid === b.sum
                    ? "Оплачен"
                    : money(b.sum - b.paid)}
            </Row>
            <Documents b={b} />
          </div>
        ))}
      <h3>Заявки</h3>
      {orders.map((o) => (
        <OrderLink key={o.id} o={o} />
      ))}
      <History ids={orders.map((o) => o.id)} />
    </Dialog>
  );
}
function OrderLink({ o }: { o: Order }) {
  const { open } = usePanel();
  return (
    <Row
      label={
        <button className="wp-link" onClick={() => open({ kind: "order", id: o.id })}>
          № {o.id} · {o.buyer} · {date(o.day)}
        </button>
      }
    >
      {o.cancel ? "Отменена" : o.issued ? "Выдано " + date(o.issued) : money(total(o))}
    </Row>
  );
}
function Documents({ b }: { b: Bill }) {
  const { open } = usePanel();
  const doc = (title: string, file?: File, req = false) => (
    <button
      className="wp-link"
      onClick={() =>
        open({ kind: "doc", title, ids: b.ids, copies: b.copies, org: b.details, file, requisites: req })
      }
    >
      {title}
    </button>
  );
  return (
    <div className="wp-actions">
      {doc("Смета")}
      {doc("Реквизиты", b.details.file, true)}
      {b.no && doc(billTitle(b), b.pdf)}
      {b.closing && doc(b.closing, b.closingFile)}
    </div>
  );
}
function Paper({ v }: { v: Extract<View, { kind: "doc" }> }) {
  const { s } = usePanel();
  const orders = v.copies || v.ids.map((id) => orderOf(s, id));
  return (
    <Dialog title={v.title}>
      <div className="wp-paper">
        <h2>
          {v.title} · {v.org.name}
        </h2>
        <OrgInfo org={{ ...v.org, file: undefined }} />
        {!v.requisites && (
          <>
            {orders.map((o) => (
              <div key={o.id}>
                <OrderLink o={o} />
                <Lines items={o.items} />
                {o.fee > 0 && <Row label="Ателье">{money(o.fee)}</Row>}
              </div>
            ))}
            <Row label="Итого">
              <strong>{money(sum(orders, total))}</strong>
            </Row>
          </>
        )}
      </div>
      <div className="wp-actions">
        {v.file && <Download file={v.file} />}
        <Button variant="outline" onClick={() => window.print()}>
          Печать
        </Button>
      </div>
    </Dialog>
  );
}
function Packet({ ids }: { ids: number[] }) {
  const { s, open, commit } = usePanel();
  if (ids.some((id) => orderOf(s, id).bill || orderOf(s, id).cancel))
    return <Dialog title="Передача Эдвину">Состав заявок изменился</Dialog>;
  const batches = groups(s, ids);
  return (
    <Dialog title="Передача Эдвину">
      {batches.map((batch) => {
        const org = orgOf(s, batch[0].org);
        return (
          <div className="wp-block" key={org.id}>
            <Row label={<b>{org.name}</b>}>
              <b>{money(sum(batch, total))}</b>
            </Row>
            <Row label={org.head}>{org.phone}</Row>
            {batch.map((o) => (
              <OrderLink key={o.id} o={o} />
            ))}
            <div className="wp-actions">
              <button
                className="wp-link"
                onClick={() => open({ kind: "doc", ids: batch.map((o) => o.id), title: "Смета", org })}
              >
                Смета
              </button>
              <button className="wp-link" onClick={() => open({ kind: "edit", id: org.id })}>
                {org.inn ? "ИНН " + org.inn : "Внести реквизиты"}
              </button>
              {org.bank && (
                <button
                  className="wp-link"
                  onClick={() =>
                    open({
                      kind: "doc",
                      ids: batch.map((o) => o.id),
                      title: "Реквизиты",
                      org,
                      file: org.file,
                      requisites: true,
                    })
                  }
                >
                  Реквизиты
                </button>
              )}
              {!org.source && (
                <button className="wp-link" onClick={() => open({ kind: "edit", id: org.id })}>
                  Узнать источник
                </button>
              )}
            </div>
          </div>
        );
      })}
      <Button onClick={() => commit((next) => send(next, ids))}>Передать в Telegram</Button>
    </Dialog>
  );
}

function Person({ value, set, label }: { value: string; set: (v: string) => void; label: string }) {
  return (
    <Field label={label}>
      <select className="input" value={value} onChange={(e) => set(e.target.value)}>
        <option value="">Выбрать</option>
        {people.map((x) => (
          <option key={x}>{x}</option>
        ))}
      </select>
    </Field>
  );
}
function RequestForm({ id }: { id: number }) {
  const { s, d, commit, catalog } = usePanel();
  const o = orderOf(s, id);
  const [buyer, setBuyer] = useState(o.buyer),
    [seller, setSeller] = useState(o.seller),
    [q, search] = useState("");
  const [items, setItems] = useState(o.items),
    [fee, setFee] = useState(o.fee ? String(o.fee / 100) : "");
  const price = cents(fee || "0");
  const options =
    norm(q) && catalog.ready
      ? d.products
          .flatMap((p, i) =>
            p && p.price > 0 && norm(p.name + p.article + p.model).includes(norm(q)) ? [i] : [],
          )
          .slice(0, 8)
      : [];
  function change(product: number, n: number) {
    const price = d.products[product]?.price;
    if (price == null) return;
    const next = items.slice(),
      i = items.findIndex((l) => l.product === product);
    if (i < 0) next.push({ product, qty: 1, amount: price });
    else {
      const line = next[i];
      if (n < 0 && line.qty === 1) next.splice(i, 1);
      else next[i] = { ...line, qty: line.qty + n, amount: line.amount + n * price };
    }
    setItems(next);
    search("");
  }
  const prior = o?.bill ? billOf(s, o.bill) : undefined;
  return (
    <Dialog title={"Заявка № " + id}>
      <div className="wp-grid">
        <Field label="Клиент">
          <input className="input" value={buyer} onChange={(e) => setBuyer(e.target.value)} />
        </Field>
        <Person label="Продавец" value={seller} set={setSeller} />
      </div>
      <SearchBox
        q={q}
        set={(value) => {
          search(value);
          if (norm(value)) catalog.load();
        }}
        label="Товар или артикул"
      />
      {norm(q) && !catalog.ready && (
        <div role="status">
          {catalog.error || "Загружаем каталог…"}
          {catalog.error === "Не удалось загрузить каталог" && (
            <button className="wp-link ml-2" onClick={catalog.load}>
              Повторить
            </button>
          )}
        </div>
      )}
      {options.map((i) => (
        <button className="wp-link" key={i} onClick={() => change(i, 1)}>
          {d.products[i]!.name} · {money(d.products[i]!.price)}
        </button>
      ))}
      {norm(q) && catalog.ready && !options.length && <Empty>Товар не найден</Empty>}
      {items.map((l, i) => (
        <Row key={i} label={d.products[l.product]?.name ?? "Без артикула"}>
          <div className="wp-actions">
            <button className="wp-act" aria-label="Убрать" onClick={() => change(l.product, -1)}>
              −
            </button>
            {l.qty}
            <button className="wp-act" aria-label="Добавить" onClick={() => change(l.product, 1)}>
              +
            </button>
            {money(l.amount)}
          </div>
        </Row>
      ))}
      <Field label="Ателье, ₽">
        <input className="input" inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />
      </Field>
      <Row label="Итого">
        <strong>{money(sum(items, (l) => l.amount) + (price || 0))}</strong>
      </Row>
      {prior && (
        <div className="wp-due">
          {billTitle(prior)} будет отменён · {prior.ids.map((n) => "№ " + n).join(", ")}
        </div>
      )}
      <div className="wp-actions">
        <Button
          onClick={() =>
            commit(
              (next) => {
                check(
                  buyer.trim() && seller && items.length && items.every((l) => l.amount > 0) && price >= 0,
                  "Проверьте клиента, продавца и состав",
                );
                revise(next, id, { buyer: buyer.trim(), seller, items, fee: price });
              },
              { kind: "order", id },
            )
          }
        >
          Сохранить
        </Button>
        <Button variant="outline" onClick={() => commit((next) => revise(next, id))}>
          Отменить заявку
        </Button>
      </div>
    </Dialog>
  );
}
function OrderDetail({ id }: { id: number }) {
  const { d, s, open, commit } = usePanel(),
    o = orderOf(s, id),
    org = orgOf(s, o.org),
    b = o.bill ? billOf(s, o.bill) : undefined;
  const [person, select] = useState("");
  const requisites = orgTask(org);
  return (
    <Dialog title={`Заявка № ${id} · ${o.buyer}`}>
      <Row
        label={
          <button className="wp-link" onClick={() => open({ kind: "org", id: org.id })}>
            {org.name}
          </button>
        }
      >
        {date(o.day)}
      </Row>
      {o.wh != null && <Row label="Магазин">{d.wh[o.wh].replace("Новокузнецкой", "Пятницкой")}</Row>}
      <Row label="Продавец">{o.seller}</Row>
      <Row label="Отложено">{date(o.hold)}</Row>
      <Lines items={o.items} />
      {!!o.fee && <Row label="Ателье">{money(o.fee)}</Row>}
      <Row label="Итого">
        <b>{money(total(o))}</b>
      </Row>
      {b && (
        <>
          <Row
            label={
              <button className="wp-link" onClick={() => open({ kind: "bill", id: b.id })}>
                {billTitle(b)} · {date(b.date || b.day)}
              </button>
            }
          >
            {b.review
              ? "Сверить"
              : b.paid === b.sum
                ? "Оплачен"
                : b.no
                  ? "Остаток " + money(b.sum - b.paid)
                  : "Ждёт счёта"}
          </Row>
          <Documents b={b} />
          {b.ready && <Row label="Документы готовы">{date(b.ready)}</Row>}
        </>
      )}
      {o.issued ? (
        <Row label="Выдал">
          {o.by} · {date(o.issued)}
        </Row>
      ) : o.cancel ? (
        <b>Отменена</b>
      ) : (
        <>
          {!b && (
            <>
              <OrgInfo org={org} />
              <div className="wp-actions">
                {requisites === "Передать реквизиты" ? (
                  <>
                    <Button onClick={() => open({ kind: "packet", ids: [id] })}>{requisites}</Button>
                    <Button variant="outline" onClick={() => open({ kind: "edit", id: org.id })}>
                      Изменить реквизиты
                    </Button>
                  </>
                ) : (
                  <Button onClick={() => open({ kind: "edit", id: org.id })}>{requisites}</Button>
                )}
              </div>
            </>
          )}
          {!o.inStore ? (
            <Button
              variant="outline"
              onClick={() =>
                commit((next) => {
                  const n = orderOf(next, id);
                  n.hold = stamp();
                  n.inStore = true;
                  log(next, [id], "Товар отложен", n.seller);
                }, "stay")
              }
            >
              Товар отложен
            </Button>
          ) : (
            b?.ready &&
            !b.review && (
              <>
                <Person label="Кто выдаёт" value={person} set={select} />
                <Button onClick={() => commit((next) => handover(next, billOf(next, b.id), person, id))}>
                  Выдать товар
                </Button>
              </>
            )
          )}
          {!b?.paid && (
            <button className="wp-link" onClick={() => open({ kind: "revise", id })}>
              Изменить или отменить заявку
            </button>
          )}
        </>
      )}
      <History ids={[id]} />
    </Dialog>
  );
}

function PendingBills() {
  const { s, open } = usePanel();
  const bills = s.bills.filter((b) => b.no && !b.voided && !b.review && b.paid < b.sum);
  return (
    <Dialog title="Ждут оплаты">
      {bills.map((b) => (
        <Row
          key={b.id}
          label={
            <button className="wp-link" onClick={() => open({ kind: "bill", id: b.id })}>
              {b.details.name} · {billTitle(b)} · {date(b.date)}
            </button>
          }
        >
          {money(b.sum - b.paid)}
        </Row>
      ))}
      {!bills.length && <Empty />}
    </Dialog>
  );
}
function BillDetail({ id, actor }: { id: number; actor: string }) {
  const { s, today, commit, open } = usePanel(),
    b = billOf(s, id);
  const [person, set] = useState("");
  const active = !b.voided && !b.review,
    due = b.date && shift(b.date, 5);
  const entries = s.entries.filter((m) => m.bill === id);
  const issued = b.ids.some((n) => orderOf(s, n).issued);
  return (
    <Dialog title={billTitle(b) + " · " + b.details.name}>
      <Row
        label={
          <button className="wp-link" onClick={() => open({ kind: "org", id: b.org })}>
            {b.details.head} · {b.details.phone}
          </button>
        }
      >
        {date(b.date || b.day)}
      </Row>
      {(b.voided && b.copies ? b.copies : b.ids.map((n) => orderOf(s, n))).map((o) => (
        <OrderLink key={o.id} o={o} />
      ))}
      <Documents b={b} />
      <Row label={b.paid === b.sum ? "Оплачен" : "Итого"}>
        <b>{money(b.sum)}</b>
      </Row>
      {entries.map((m, i) => (
        <Row key={i} label={date(m.day) + " · " + accountName(m.account)}>
          {money(m.amount)}
        </Row>
      ))}
      {b.no && active && b.paid > 0 && b.paid < b.sum && (
        <Row label="Остаток">
          <b>{money(b.sum - b.paid)}</b>
        </Row>
      )}
      {b.voided ? (
        <b>Отменён</b>
      ) : b.review ? (
        <Button
          onClick={() =>
            commit((next) => {
              const x = billOf(next, id);
              check(
                x.ids.every((n) => orderOf(next, n).bill === id) &&
                  sum(x.ids, (n) => total(orderOf(next, n))) === x.sum &&
                  x.paid <= x.sum,
                "Суммы не совпадают",
              );
              x.review = false;
              log(next, x.ids, "Смета сверена", actor);
            }, "stay")
          }
        >
          Смета верна
        </Button>
      ) : !b.no ? (
        <Button onClick={() => open({ kind: "invoice", id })}>Внести счёт</Button>
      ) : !b.forwarded ? (
        <Button
          onClick={() =>
            commit((next) => {
              billOf(next, id).forwarded = stamp();
              log(next, b.ids, "Счёт передан руководителю", actor);
            }, "stay")
          }
        >
          Счёт передан руководителю
        </Button>
      ) : b.paid < b.sum ? (
        <div className="wp-actions">
          <Button onClick={() => open({ kind: "payment", id })}>Внести оплату</Button>
          <StageBadge
            stage={b.paid > 0 ? "Частично оплачен" : "Ждёт оплаты"}
            className="px-3.5 py-2 text-[16px] font-semibold"
          />
          {b.reminded ? (
            <span>Напомнили {date(b.reminded)}</span>
          ) : due && today >= due ? (
            <Button
              variant="outline"
              onClick={() => commit((next) => remind(next, billOf(next, id), today), "stay")}
            >
              Напомнил
            </Button>
          ) : (
            <span>Напомнить {date(due)}</span>
          )}
        </div>
      ) : !b.ready ? (
        <Button onClick={() => open({ kind: "close", id })}>Подготовить документы</Button>
      ) : b.handed ? (
        <Row label="Документы переданы">{date(b.handed)}</Row>
      ) : (
        <>
          <Person label="Кто передаёт документы" value={person} set={set} />
          <Button onClick={() => commit((next) => handover(next, billOf(next, id), person))}>
            Документы переданы
          </Button>
        </>
      )}
      {active && !issued && !b.handed && (
        <div className="wp-actions">
          {(!b.paid || b.ready || (b.reminded && b.paid < b.sum)) && (
            <button
              className="wp-link"
              onClick={() =>
                commit((next) => {
                  const x = billOf(next, id);
                  if (x.ready) {
                    x.ready = undefined;
                    x.closing = undefined;
                    x.closingFile = undefined;
                  } else if (x.reminded) x.reminded = undefined;
                  else if (!x.paid && x.forwarded) x.forwarded = undefined;
                  else if (!x.paid && x.no) {
                    x.no = undefined;
                    x.pdf = undefined;
                    x.date = undefined;
                  } else if (!x.paid) {
                    x.voided = true;
                    for (const n of x.ids) orderOf(next, n).bill = undefined;
                  }
                  log(next, x.ids, "Этап возвращён в работу", actor);
                })
              }
            >
              {b.ready
                ? "Вернуть на подготовку"
                : b.reminded
                  ? "Вернуть напоминание"
                  : b.forwarded
                    ? "Вернуть на передачу"
                    : b.no
                      ? "Вернуть на выставление"
                      : "Вернуть заявки в работу"}
            </button>
          )}
          <button
            className="wp-link"
            onClick={() =>
              commit((next) => {
                billOf(next, id).review = true;
                log(next, b.ids, "На сверке", actor);
              })
            }
          >
            На сверку
          </button>
        </div>
      )}
      <History ids={b.ids} />
    </Dialog>
  );
}
function RecordStep({ id, kind, actor }: { id: number; kind: string; actor: string }) {
  const { s, today, commit } = usePanel(),
    b = billOf(s, id);
  const payment = kind === "payment",
    invoice = kind === "invoice";
  const [value, set] = useState(payment ? String((b.sum - b.paid) / 100) : ""),
    [day, change] = useState(today);
  const [again, confirm] = useState("");
  const [file, attach] = useState<File>(),
    [account, select] = useState("rs_pyatnitskaya");
  const key = [account, day, cents(value)].join("|");
  const same =
    payment &&
    s.entries.some(
      (m) => m.bill === id && m.account === account && m.day === day && m.amount === cents(value),
    );
  return (
    <Dialog
      title={
        b.details.name +
        " · " +
        (payment ? "Оплата" : invoice ? "Выставление счёта" : "Закрывающие документы")
      }
    >
      <Row label={billTitle(b)}>{money(payment ? b.sum - b.paid : b.sum)}</Row>
      <div className="wp-grid">
        <Field label={payment ? "Сумма, ₽" : invoice ? "Номер счёта" : "Номер закрывающего документа"}>
          <input
            className="input"
            inputMode={payment ? "decimal" : "text"}
            value={value}
            onChange={(e) => set(e.target.value)}
          />
        </Field>
        {(invoice || payment) && (
          <Field label={invoice ? "Дата счёта" : "Дата оплаты"}>
            <input
              className="input"
              type="date"
              min={b.date || b.day}
              max={today}
              value={day}
              onChange={(e) => change(e.target.value)}
            />
          </Field>
        )}
        {payment ? (
          <Field label="Счёт зачисления">
            <Account value={account} onChange={select} />
          </Field>
        ) : (
          <FileField label={invoice ? "Счёт в PDF" : "Документ в PDF"} change={attach} />
        )}
      </div>
      {same && (
        <label>
          <input
            type="checkbox"
            checked={again === key}
            onChange={(e) => confirm(e.target.checked ? key : "")}
          />{" "}
          Ещё один платёж на ту же сумму
        </label>
      )}
      <Button
        onClick={() =>
          commit(
            (next) => {
              const x = billOf(next, id),
                no = value.trim();
              check(!x.voided && !x.review, "Сверьте счёт");
              if (payment) {
                check(!same || again === key, "Такая оплата уже есть");
                pay(next, x, cents(value), account, day);
              } else if (invoice) registerBill(next, x, no, day, file);
              else {
                check(
                  x.paid === x.sum && norm(no) && file?.type === "application/pdf" && !x.ready,
                  "Укажите номер и приложите PDF",
                );
                check(
                  !next.bills.some(
                    (other) =>
                      other.closing &&
                      norm(other.closing) === norm(no) &&
                      other.ready?.slice(0, 4) === today.slice(0, 4),
                  ),
                  "Документ уже есть",
                );
                x.closing = no;
                x.closingFile = file;
                x.ready = stamp();
                log(next, x.ids, "Документы готовы · " + no, actor);
              }
            },
            { kind: "bill", id },
          )
        }
      >
        {payment ? "Внести оплату" : invoice ? "Сохранить" : "Документы подготовлены"}
      </Button>
    </Dialog>
  );
}
export function CompanyDialog({ view: v, actor }: { view: View; actor: string }) {
  if (v.kind === "summary") return <PendingBills />;
  if (v.kind === "doc") return <Paper v={v} />;
  if (v.kind === "packet") return <Packet ids={v.ids} />;
  if (!("id" in v)) return null;
  if (v.kind === "org") return <OrgDetail id={v.id} />;
  if (v.kind === "edit") return <EditOrg id={v.id} />;
  if (v.kind === "order") return <OrderDetail id={v.id} />;
  if (v.kind === "revise") return <RequestForm id={v.id} />;
  if (v.kind === "bill") return <BillDetail id={v.id} actor={actor} />;
  return <RecordStep id={v.id} kind={v.kind} actor={actor} />;
}
