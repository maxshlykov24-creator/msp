import { useState } from "react";
import { Plus, X } from "lucide-react";
import { AD_SOURCES, EDWIN_EXPENSE_CATEGORIES } from "@kassa/shared";
import { Button, Field, StageBadge } from "../components/ui";
import {
  usePanel,
  Dialog,
  PanelTitle,
  Row,
  Empty,
  PeriodPicker,
  Account,
  Download,
  type View,
  accountName,
} from "./common";
import {
  sum,
  date,
  money,
  cents,
  expense,
  check,
  stamp,
  payoutMovements,
  verifyPayout,
  referralOf,
  referralStatus,
  dueReferral,
  verifyReferral,
  confirmReferral,
  forwardReferrals,
  settleReferral,
  type Referral,
  type Job,
  type Movement,
  type Sale,
} from "./model";

function useFlows() {
  const { d, s, inPeriod } = usePanel();
  return [...d.movements, ...s.entries]
    .filter((m) => inPeriod(m.day))
    .reverse()
    .sort((a, b) => b.day.localeCompare(a.day));
}
function Movements({ rows }: { rows: Movement[] }) {
  const { open } = usePanel();
  return (
    <>
      {rows.length === 0 && <Empty />}
      {rows.map((m, i) => {
        const to: View | null = m.bill
          ? { kind: "bill", id: m.bill }
          : m.job
            ? { kind: "issue", id: m.job }
            : m.sale
              ? { kind: "sale", id: m.sale }
              : null;
        const label = m.category + (m.sale ? " · № " + m.sale : "") + (m.source ? " · " + m.source : "");
        return (
          <Row
            key={i}
            label={
              <>
                {to ? (
                  <button className="wp-link" onClick={() => open(to)}>
                    {label}
                  </button>
                ) : (
                  label
                )}
                <small>
                  {date(m.day)} · {accountName(m.account)}
                  {m.note && " · " + m.note}
                </small>
              </>
            }
          >
            {money(m.amount)}
          </Row>
        );
      })}
    </>
  );
}
export function Sales({ rows }: { rows: Sale[] }) {
  const { open } = usePanel();
  return (
    <>
      {!rows.length && <Empty />}
      {rows.map((t) => (
        <Row
          key={t.id}
          label={
            <button className="wp-link" onClick={() => open({ kind: "sale", id: t.id })}>
              {t.kind === "refund" ? "Возврат" : t.kind === "exchange" ? "Обмен" : "Продажа"} № {t.id} ·{" "}
              {date(t.day)} · {t.store}
            </button>
          }
        >
          {money(t.amount)}
        </Row>
      ))}
    </>
  );
}
function byAmount(rows: Movement[]) {
  return sum(rows, (m) => m.amount);
}
export function Finance() {
  const { d, open, inPeriod } = usePanel();
  const flows = useFlows(),
    receipts = flows.filter((m) => m.amount > 0),
    debited = flows.filter((m) => m.amount < 0),
    sales = d.sales.filter((t) => inPeriod(t.day));
  const sources = [
    ...new Set([...sales.map((t) => t.source), ...debited.flatMap((m) => (m.source ? [m.source] : []))]),
  ]
    .map((name) => {
      const rows = sales.filter((t) => t.source === name),
        ads = debited.filter((m) => m.source === name);
      return { name, rows, ads, net: sum(rows, (t) => t.amount) };
    })
    .sort((a, b) => b.net - a.net);
  return (
    <>
      <div className="wp-head">
        <PanelTitle title="Финансы" />
        <div className="wp-actions">
          <PeriodPicker />
          <Button onClick={() => open({ kind: "expense" })}>
            <Plus size={16} />
            Расход
          </Button>
        </div>
      </div>
      <div className="wp-totals">
        <button onClick={() => open({ kind: "lines", title: "Выручка", ids: sales.map((t) => t.id) })}>
          Выручка <b>{money(sum(sales, (t) => t.amount))}</b>
        </button>
        <button onClick={() => open({ kind: "flow", title: "Поступления", filter: "in" })}>
          Поступления <b>{money(byAmount(receipts))}</b>
        </button>
        <button onClick={() => open({ kind: "flow", title: "Списания", filter: "out" })}>
          Списания <b>{money(-byAmount(debited))}</b>
        </button>
        <button onClick={() => open({ kind: "flow", title: "Движение денег" })}>
          Изменение <b>{money(byAmount(flows))}</b>
        </button>
      </div>
      <div className="wp-grid">
        <section className="card wp-box">
          <h2>Расходы</h2>
          {[...new Set(debited.map((m) => m.category))].map((category) => (
            <Row
              key={category}
              label={
                <button
                  className="wp-link"
                  onClick={() => open({ kind: "flow", title: category, category, filter: "out" })}
                >
                  {category}
                </button>
              }
            >
              {money(-byAmount(debited.filter((m) => m.category === category)))}
            </Row>
          ))}
          {!debited.length && <Empty />}
        </section>
        <section className="card wp-box">
          <div className="wp-head">
            <h2>Счета</h2>
            <button className="wp-link" onClick={() => open({ kind: "reconcile" })}>
              Сверить остатки
            </button>
          </div>
          {[...new Set(flows.map((m) => m.account))].map((a) => (
            <Row
              key={a}
              label={
                <button
                  className="wp-link"
                  onClick={() => open({ kind: "flow", title: accountName(a), account: a })}
                >
                  {accountName(a)}
                </button>
              }
            >
              {money(byAmount(flows.filter((m) => m.account === a)))}
            </Row>
          ))}
          {!flows.length && <Empty />}
        </section>
      </div>
      <h2>Источники</h2>
      <div className="card wp-table">
        <table>
          <thead>
            <tr>
              <th>Источник</th>
              <th className="num">Продажи</th>
              <th className="num">Возвраты</th>
              <th className="num">Выручка</th>
              <th className="num">Реклама</th>
              <th className="num">Прибыль</th>
            </tr>
          </thead>
          <tbody>
            {sources.map(({ name, rows, ads, net }) => (
              <tr key={name} onClick={() => open({ kind: "lines", title: name, ids: rows.map((t) => t.id) })}>
                <td>
                  <button className="wp-link">{name}</button>
                </td>
                <td data-label="Продажи" className="num">
                  {
                    rows.filter((t) => t.kind === "sale" || t.kind === "delivery" || t.kind === "company")
                      .length
                  }
                </td>
                <td data-label="Возвраты" className="num">
                  {money(
                    -sum(rows, (t) =>
                      sum(
                        t.items.filter((l) => l.qty < 0),
                        (l) => l.amount,
                      ),
                    ),
                  )}
                </td>
                <td data-label="Выручка" className="num">
                  <b>{money(net)}</b>
                </td>
                <td data-label="Реклама" className="num">
                  {ads.length ? money(-byAmount(ads)) : "—"}
                </td>
                <td data-label="Прибыль" className="num">
                  —
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!sources.length && <Empty />}
      </div>
      <section className="card wp-box">
        <div className="wp-head">
          <h2>Движение денег</h2>
          <button className="wp-link" onClick={() => open({ kind: "flow", title: "Движение денег" })}>
            Все операции
          </button>
        </div>
        <Movements rows={flows.slice(0, 6)} />
      </section>
    </>
  );
}
function Reconcile() {
  const { s, d, accounts, commit } = usePanel();
  const [actual, set] = useState<Record<string, string>>(() =>
    Object.fromEntries(accounts.map((a) => [a, s.checks[a] ? String(s.checks[a].value / 100) : ""])),
  );
  return (
    <Dialog title="Сверка счетов">
      <div className="wp-compare">
        <b>Счёт</b>
        <b>В кассе</b>
        <b>У Эдвина</b>
        <b>Разница</b>
      </div>
      {accounts.map((a) => {
        const balance = d.balances.find((b) => b.account === a),
          change = byAmount(s.entries.filter((m) => m.account === a));
        const value = balance ? balance.balance + change : undefined;
        const delta =
          Number.isFinite(cents(actual[a])) && value != null ? cents(actual[a]) - value : undefined;
        return (
          <div key={a} className="wp-compare">
            <span>
              {accountName(a)}
              <small>{balance && date(balance.day)}</small>
            </span>
            <span>{money(value)}</span>
            <label>
              <input
                aria-label={accountName(a)}
                className="input"
                inputMode="decimal"
                value={actual[a]}
                onChange={(e) => set({ ...actual, [a]: e.target.value })}
              />
              {s.checks[a] && <small>{date(s.checks[a].at)}</small>}
            </label>
            <span className={delta ? "wp-due" : ""}>{money(delta)}</span>
          </div>
        );
      })}
      <Button
        onClick={() =>
          commit((next) => {
            for (const a of accounts) {
              if (!actual[a].trim()) {
                delete next.checks[a];
                continue;
              }
              const value = cents(actual[a]);
              check(Number.isFinite(value), "Проверьте сумму · " + accountName(a));
              if (next.checks[a]?.value !== value) next.checks[a] = { value, at: stamp() };
            }
          })
        }
      >
        Сохранить
      </Button>
    </Dialog>
  );
}
function PaymentForm({ job, actor }: { job?: Job; actor: string }) {
  const { d, s, open, today, commit } = usePanel();
  const [cat, category] = useState(job?.category || ""),
    [note, comment] = useState(""),
    [day, change] = useState(today),
    [source, attribute] = useState("");
  const [parts, set] = useState([{ account: "", value: job ? String((job.amount - job.paid) / 100) : "" }]);
  const [confirmedDuplicate, setConfirmedDuplicate] = useState("");
  const payroll = job?.category === "Зарплата";
  const needsPayrollCheck = payroll && !job.payrollChecked && !job.finished;
  const amount = sum(parts, (p) => cents(p.value) || 0);
  const actions = job ? payoutMovements(s, job) : [];
  const duplicate = actions.some(
    (m) => m.day === day && parts.some((p) => m.account === p.account && m.amount === -cents(p.value)),
  );
  const payoutKey = JSON.stringify([day, parts]);
  return (
    <Dialog title={job ? job.category + " · " + job.title : "Новый расход"}>
      {job ? (
        <>
          <Row label="Сумма выдачи">
            <strong>{money(job.amount)}</strong>
          </Row>
          {job.sale && (
            <button className="wp-link" onClick={() => open({ kind: "sale", id: job.sale! })}>
              Заявка № {job.sale}
            </button>
          )}
          {job.order && (
            <button className="wp-link" onClick={() => open({ kind: "order", id: job.order! })}>
              Заявка № {job.order}
            </button>
          )}
          {payroll && (
            <>
              {d.payroll.rows.map((r, i) => (
                <details key={i}>
                  <summary>
                    Консультант {i + 1} · {money(r.total)}
                  </summary>
                  {r.days.map((day, k) => (
                    <Row key={k} label={date(day.date) + " · " + money(day.revenue)}>
                      {money(day.amount)}
                    </Row>
                  ))}
                  <Row label="База за дни">{money(r.base)}</Row>
                  <Row label="Бонусы">{money(r.bonus)}</Row>
                  <Row label="Штрафы">{money(r.penalty)}</Row>
                </details>
              ))}
              {needsPayrollCheck ? (
                <Button
                  onClick={() =>
                    commit((next) => {
                      next.jobs.find((j) => j.id === job.id)!.payrollChecked = true;
                    }, "stay")
                  }
                >
                  Подтвердить ведомость
                </Button>
              ) : (
                job.payrollChecked && (
                  <div>
                    <StageBadge stage="Ведомость сверена" />
                  </div>
                )
              )}
            </>
          )}
          {!!actions.length && (
            <>
              {actions.map((m, i) => (
                <Row key={i} label={`${date(m.day)} · ${accountName(m.account)}`}>
                  {money(-m.amount)}
                  {m.note && <small>{m.note}</small>}
                </Row>
              ))}
              {!job.finished && (
                <Row label="Остаток">
                  <b>{money(job.amount - job.paid)}</b>
                </Row>
              )}
            </>
          )}
        </>
      ) : (
        <Field label="Статья расхода">
          <select value={cat} className="input" onChange={(e) => category(e.target.value)}>
            <option value="">Выбрать</option>
            {EDWIN_EXPENSE_CATEGORIES.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </Field>
      )}
      {cat === "Таргет" && (
        <Field label="Источник">
          <select className="input" value={source} onChange={(e) => attribute(e.target.value)}>
            <option value="">Выбрать</option>
            {AD_SOURCES.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </Field>
      )}
      {job?.verified ? (
        <Row label={<StageBadge stage="Выплата сверена" />}>
          {job.verified.by} · {date(job.verified.at)}
        </Row>
      ) : job?.finished ? (
        <Button
          onClick={() =>
            commit((next) => verifyPayout(next, next.jobs.find((j) => j.id === job.id)!, actor), "stay")
          }
        >
          Подтвердить корректность выплаты
        </Button>
      ) : (
        !needsPayrollCheck && (
          <>
            <Field label={job ? "Дата выплаты" : "Дата расхода"}>
              <input
                type="date"
                className="input"
                value={day}
                max={today}
                min={job?.day}
                onChange={(e) => change(e.target.value)}
              />
            </Field>
            {parts.map((p, i) => (
              <div key={i} className="wp-split">
                <Field label="Счёт">
                  <Account
                    value={p.account}
                    onChange={(account) => set(parts.map((x, j) => (i === j ? { ...x, account } : x)))}
                  />
                </Field>
                <Field label="Сумма, ₽">
                  <input
                    className="input"
                    inputMode="decimal"
                    value={p.value}
                    onChange={(e) =>
                      set(parts.map((x, j) => (i === j ? { ...x, value: e.target.value } : x)))
                    }
                  />
                </Field>
                {parts.length > 1 && (
                  <button aria-label="Убрать счёт" onClick={() => set(parts.filter((_, j) => i !== j))}>
                    <X size={18} />
                  </button>
                )}
              </div>
            ))}
            <button className="wp-link" onClick={() => set([...parts, { value: "", account: "" }])}>
              Добавить счёт
            </button>
            <Field label="Комментарий">
              <input className="input" value={note} onChange={(e) => comment(e.target.value)} />
            </Field>
            <Row label="Итого">
              <strong>{money(amount)}</strong>
            </Row>
            {duplicate && (
              <label>
                <input
                  type="checkbox"
                  checked={confirmedDuplicate === payoutKey}
                  onChange={(e) => setConfirmedDuplicate(e.target.checked ? payoutKey : "")}
                />{" "}
                Это отдельная выплата
              </label>
            )}
            <Button
              onClick={() =>
                commit(
                  (next) => {
                    check(cat && (cat !== "Таргет" || source), "Выберите статью и источник");
                    check(
                      !duplicate || confirmedDuplicate === payoutKey,
                      "Такая выплата уже есть. Подтвердите повторную выплату",
                    );
                    expense(
                      next,
                      parts.map((p) => ({ account: p.account, amount: cents(p.value) })),
                      cat,
                      day,
                      note.trim(),
                      job ? next.jobs.find((j) => j.id === job.id) : undefined,
                      cat === "Таргет" ? source : undefined,
                    );
                  },
                  job ? "stay" : undefined,
                )
              }
            >
              {job ? "Отметить выплату" : "Добавить расход"}
            </Button>
          </>
        )
      )}
    </Dialog>
  );
}
export function FinanceDialog({ view: v, actor }: { view: View; actor: string }) {
  const { s, d, open } = usePanel();
  const flows = useFlows();
  if (v.kind === "referral") return <ReferralDialog row={referralOf(s, v.id)} />;
  if (v.kind === "referralContact") return <ReferralContact row={referralOf(s, v.id)} />;
  if (v.kind === "referralList") return <ReferralList ids={v.ids} />;
  if (v.kind === "reconcile") return <Reconcile />;
  if (v.kind === "issue") {
    const job = s.jobs.find((j) => j.id === v.id);
    return job ? (
      <PaymentForm key={job.paid} job={job} actor={actor} />
    ) : (
      <Dialog title="Выплата">Выплата не найдена</Dialog>
    );
  }
  if (v.kind === "lines")
    return (
      <Dialog title={v.title}>
        <Sales rows={d.sales.filter((t) => v.ids.includes(t.id)).reverse()} />
        {flows.some((m) => m.source === v.title) && (
          <Movements rows={flows.filter((m) => m.source === v.title)} />
        )}
      </Dialog>
    );
  if (v.kind === "flow") {
    if (v.title === "К выдаче")
      return (
        <Dialog title={v.title}>
          {s.jobs
            .filter((j) => j.paid < j.amount)
            .map((j) => (
              <Row
                key={j.id}
                label={
                  <button className="wp-link" onClick={() => open({ kind: "issue", id: j.id })}>
                    {j.category} · {j.title}
                  </button>
                }
              >
                {money(j.amount - j.paid)}
              </Row>
            ))}
          {s.referrals.filter((r) => r.details && dueReferral(r)).map((r) => (
            <Row key={r.sale} label={
              <button className="wp-link" onClick={() => open({ kind: "referral", id: r.sale })}>
                Сарафанка · {r.phone}
              </button>
            }>
              {money(dueReferral(r))}
            </Row>
          ))}
          {s.jobs.every((j) => j.paid >= j.amount) && !s.referrals.some((r) => r.details && dueReferral(r)) && <Empty />}
        </Dialog>
      );
    const rows = flows.filter(
      (m) =>
        (!v.account || m.account === v.account) &&
        (!v.category || m.category === v.category) &&
        (!v.filter || m.amount > 0 === (v.filter === "in")),
    );
    return (
      <Dialog title={v.title}>
        <Row label="Итого">
          <b>{money(byAmount(rows))}</b>
        </Row>
        <Movements rows={rows} />
      </Dialog>
    );
  }
  return <PaymentForm actor={actor} />;
}

function ReferralContact({ row }: { row: Referral }) {
  const { commit } = usePanel();
  const [phone, setPhone] = useState(row.details?.phone || row.phone);
  const [bank, setBank] = useState(row.details?.bank || row.reply || "");
  return (
    <Dialog title={`amoCRM · Сарафанка № ${row.sale}`}>
      <Row label="Кто рекомендовал">{row.phone}</Row>
      {row.reply && <Row label="Ответ клиента">{row.reply} · {row.phone}</Row>}
      <Field label="Телефон для перевода">
        <input className="input" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
      </Field>
      <Field label="Банк">
        <input className="input" value={bank} maxLength={60} onChange={(e) => setBank(e.target.value)} />
      </Field>
      <Button onClick={() => commit((next) => verifyReferral(referralOf(next, row.sale), bank, phone), "back")}>
        Подтвердить реквизиты
      </Button>
    </Dialog>
  );
}

function ReferralList({ ids }: { ids: number[] }) {
  const { s, commit, today } = usePanel();
  const [selected, select] = useState(ids);
  const [destination, setDestination] = useState("Эдвин");
  const rows = ids.map((id) => referralOf(s, id));
  const included = rows.filter((r) => selected.includes(r.sale));
  return (
    <Dialog title={`Сарафанка · ${date(today)}`}>
      <Field label="Telegram">
        <select className="input" value={destination} onChange={(e) => setDestination(e.target.value)}>
          <option>Эдвин</option>
          <option>Группа с Эдвином</option>
        </select>
      </Field>
      {rows.map((r) => (
        <Row key={r.sale} label={
          <label className="inline-flex items-center gap-2">
            <input type="checkbox" checked={selected.includes(r.sale)}
              onChange={(e) => select(e.target.checked ? [...selected, r.sale] : selected.filter((id) => id !== r.sale))} />
            <span>{r.details?.phone}<small>{r.details?.bank} · № {r.sale}</small></span>
          </label>
        }>
          {money(dueReferral(r))}
        </Row>
      ))}
      <Row label="Итого"><b>{money(sum(included, dueReferral))}</b></Row>
      <Button disabled={!included.length} onClick={() => commit((next) => forwardReferrals(next, selected, destination))}>
        Передать в Telegram
      </Button>
    </Dialog>
  );
}

function TransferReceipt({ row }: { row: Referral }) {
  const { commit } = usePanel();
  const [account, choose] = useState("");
  const [file, attach] = useState<File>();
  const [error, fail] = useState("");
  const [busy, pending] = useState(false);
  async function submit() {
    if (!file || busy) return;
    fail("");
    pending(true);
    try {
      if (!file.size || file.size > 10 * 1024 * 1024) throw Error("Прикрепите непустой чек до 10 МБ");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const signature = Array.from(bytes.slice(0, 8), (v) => v.toString(16).padStart(2, "0")).join("");
      const formats: Record<string, string> = {
        "application/pdf": "255044462d",
        "image/jpeg": "ffd8ff",
        "image/png": "89504e470d0a1a0a",
      };
      if (!formats[file.type] || !signature.startsWith(formats[file.type])) throw Error("Нужен чек в PDF, JPG или PNG");
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const hash = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, "0")).join("");
      commit((next) => settleReferral(next, row.sale, account, file, hash), "stay");
    } catch (e) {
      fail(e instanceof Error ? e.message : "Не удалось прочитать чек");
    } finally {
      pending(false);
    }
  }
  return (
    <>
      <Field label="Счёт"><Account value={account} onChange={choose} /></Field>
      <label className="wp-act cursor-pointer focus-within:ring-1">
        {file ? file.name : "Прикрепить чек перевода"}
        <input className="sr-only" type="file" aria-label="Чек перевода"
          accept="application/pdf,image/png,image/jpeg" disabled={busy}
          onChange={(e) => { attach(e.target.files?.[0]); fail(""); }} />
      </label>
      {error && <div role="alert" className="wp-error">{error}</div>}
      <Button disabled={!account || !file || busy} onClick={submit}>Отправлено</Button>
    </>
  );
}

function ReferralDialog({ row }: { row: Referral }) {
  const { s, today, commit, open } = usePanel();
  const status = referralStatus(row);
  const amount = dueReferral(row);
  const ready = s.referrals.filter((r) => referralStatus(r) === "Передать Эдвину");
  const contact = () => open({ kind: "referralContact", id: row.sale });
  return (
    <Dialog title={`Сарафанка · № ${row.sale}`}>
      <Row label={row.phone}><StageBadge stage={status} /></Row>
      <Row label={<button className="wp-link" onClick={() => open({ kind: "sale", id: row.sale })}>
        Продажа № {row.sale} · {date(row.day)}
      </button>}>
        {row.suits ? `Костюмов · ${row.suits}` : "Без костюма"}
      </Row>
      {row.credited > 0 && <Row label="Учтено в чеке">{money(row.credited)}</Row>}
      {row.paid > 0 && <Row label="Переведено">{money(row.paid)}</Row>}
      {amount > 0 && <Row label="К переводу"><b>{money(amount)}</b></Row>}
      {row.self && <Row label="Без начисления">Номер покупателя</Row>}
      {status === "Сверить начисление" && (
        <>
          {row.blocked ? <p>Сумма или получатель требуют сверки в кассе</p> :
            <Row label="Ведомость">Начисление не найдено</Row>}
          {!row.blocked && <Button onClick={() => commit((next) =>
            confirmReferral(referralOf(next, row.sale), today), "stay")}>Подтвердить начисление</Button>}
          <button className="wp-link" onClick={() => commit((next) => {
            const r = referralOf(next, row.sale);
            r.resolved = today;
          }, "stay")}>Уже учтено</button>
        </>
      )}
      {row.request && <Row label={row.request.template}>{date(row.request.day)}</Row>}
      {row.details ? (
        <Row label={row.details.bank}>{row.details.phone}</Row>
      ) : row.request && (
        <>
          {row.reply && <Row label="Ответ клиента">{row.reply} · {row.phone}</Row>}
          <div className="wp-actions">
            {row.reply && <Button onClick={() => commit((next) =>
              verifyReferral(referralOf(next, row.sale), row.reply!, row.phone), "stay")}>
              Подтвердить реквизиты
            </Button>}
            <button className="wp-link" onClick={contact}>Проверить в amoCRM</button>
          </div>
        </>
      )}
      {row.details && !row.batch && (
        <div className="wp-actions">
          <Button onClick={() => open({ kind: "referralList", ids: ready.map((r) => r.sale) })}>
            Список Эдвину
          </Button>
          <button className="wp-link" onClick={contact}>Изменить реквизиты</button>
        </div>
      )}
      {row.batch && <Row label="Telegram">{row.batch.destination} · {new Date(row.batch.at).toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow" })}</Row>}
      {status === "У Эдвина" && <TransferReceipt row={row} />}
      {row.receipt && (
        <>
          <Row label={accountName(row.receipt.account)}>{date(row.receipt.at)}</Row>
          <Row label={row.receipt.template}><Download file={row.receipt.file} /></Row>
        </>
      )}
    </Dialog>
  );
}
