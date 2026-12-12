import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Store as StoreIcon } from "lucide-react";
import { moscowTodayYmd, type Store } from "@kassa/shared";
import { api, USE_MOCK } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { Button } from "./ui";

type Showroom = Exclude<Store, "Онлайн-магазин">;
const names: Record<Showroom, string> = { "На Бауманской": "Бауманская", "На Пятницкой": "Новокузнецкая" };
const shops = Object.keys(names) as Showroom[];
const ownPath = "/users/me/day-store";
type Assignment = { day: string; store: Showroom | null; validForMs: number };
type Staff = { id: string; name: string; login: string; store: Showroom | null };
type Directory = { day: string; staff: Staff[] };

const Context = createContext<{ day: string; store: Showroom; change: () => void; refresh: () => Promise<void> } | null>(null);
export function useDayStore() {
  const value = useContext(Context);
  if (!value) throw new Error("Сначала выберите магазин");
  return value;
}

function Dialog({ children, onCancel }: { children: ReactNode; onCancel?: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} aria-labelledby="day-store-title" className="card m-auto w-[calc(100%_-_2rem)] max-w-sm p-5 text-white backdrop:bg-black/65"
    onCancel={event => { event.preventDefault(); onCancel?.(); }}>{children}</dialog>;
}

function StoreChoice({ current, person, onSave, onCancel, onLogout }: {
  current: Showroom | null; person?: string; onSave: (store: Showroom) => Promise<void>;
  onCancel?: () => void; onLogout?: () => void;
}) {
  const [picked, setPicked] = useState<Showroom | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    if (!picked || busy) return;
    setBusy(true);
    setError("");
    try { await onSave(picked); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <Dialog onCancel={busy ? undefined : onCancel}>
    <h2 id="day-store-title" className="text-xl font-bold">{picked ? `Точно выбираете магазин «${names[picked]}»?` : "Выберите магазин на сегодня"}</h2>
    <p className="mt-2 text-sm text-mute">{person && <strong>{person}. </strong>}Выбор действует до 00:00 по Москве.</p>
    <div className="mt-5 grid gap-2">
      {picked ? <>
        <Button onClick={save} disabled={busy}>{busy ? "Сохраняем…" : "Подтвердить магазин"}</Button>
        <Button variant="outline" disabled={busy} onClick={() => { setPicked(null); setError(""); }}>Вернуться к выбору</Button>
      </> : shops.map(shop => <Button key={shop} variant="outline" disabled={shop === current} onClick={() => setPicked(shop)}>{names[shop]}</Button>)}
      {onCancel && <Button variant="ghost" disabled={busy} onClick={onCancel}>Отмена</Button>}
      {onLogout && !picked && <Button variant="ghost" onClick={onLogout}>Выйти из кассы</Button>}
    </div>
    {error && <p role="alert" className="mt-3 text-sm text-red-400">{error}</p>}
  </Dialog>;
}

function demoAssignment(): Assignment {
  const day = moscowTodayYmd();
  const saved = JSON.parse(sessionStorage.getItem("kassa:demo-day-store") || "null") as Assignment | null;
  return { day, store: saved?.day === day ? saved.store : null, validForMs: Date.parse(day + "T21:00:00Z") - Date.now() };
}

export function DayStoreGate({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  const [current, setCurrent] = useState<Assignment | null>(null);
  const latest = useRef<Assignment | null>(null);
  const lastSelected = useRef<Assignment | null>(null);
  const sequence = useRef(0);
  const deadline = useRef(0);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState(false);
  const [error, setError] = useState("");
  const apply = useCallback((next: Assignment, remote: boolean, requestedAt: number) => {
    deadline.current = requestedAt + next.validForMs;
    const old = latest.current;
    if (old?.day !== next.day) { setEditing(false); setNotice(false); }
    if (remote && old?.store && old.day === next.day && old.store !== next.store) {
      setEditing(false);
      setNotice(true);
    }
    if (next.store) lastSelected.current = next;
    latest.current = next;
    setCurrent(next);
    setError("");
  }, []);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    const requestedAt = Date.now();
    if (latest.current && requestedAt >= deadline.current) {
      latest.current = null;
      setCurrent(null);
      setNotice(false);
      setEditing(false);
    }
    try {
      const next = USE_MOCK ? demoAssignment() : await api.get<Assignment>(ownPath);
      if (request === sequence.current) apply(next, true, requestedAt);
    } catch (e) {
      if (request === sequence.current) setError((e as Error).message);
    }
  }, [apply]);
  useEffect(() => {
    const visible = () => { if (!document.hidden) void refresh(); };
    void refresh();
    const interval = window.setInterval(visible, 20_000);
    window.addEventListener("focus", visible);
    window.addEventListener("pageshow", visible);
    window.addEventListener("online", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      ++sequence.current;
      window.clearInterval(interval);
      window.removeEventListener("focus", visible);
      window.removeEventListener("pageshow", visible);
      window.removeEventListener("online", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);
  useEffect(() => {
    if (!current) return;
    const expires = deadline.current;
    const timer = window.setTimeout(refresh, Math.max(50, expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [current, refresh]);

  const waiting = <div className="min-h-screen grid place-content-center gap-3 p-5 text-center" role="status">
    {error ? <>{error}<Button onClick={refresh}>Повторить</Button><Button variant="ghost" onClick={logout}>Выйти из кассы</Button></> : "Загружаем магазин на сегодня…"}
  </div>;
  async function choose(store: Showroom) {
    const requestedAt = Date.now();
    const input = { day: current!.day, previous: current!.store, store };
    try {
      if (USE_MOCK) sessionStorage.setItem("kassa:demo-day-store", JSON.stringify(input));
      const next = USE_MOCK ? demoAssignment() : await api.put<Assignment>(ownPath, input);
      ++sequence.current;
      apply(next, false, requestedAt);
      setEditing(false);
    } catch (e) { await refresh(); throw e; }
  }
  return <>
    {lastSelected.current?.store && <div hidden={!current?.store}>
      <Context.Provider value={{ day:lastSelected.current.day, store:lastSelected.current.store, change:() => setEditing(true), refresh }}>{children}</Context.Provider>
    </div>}
    {!current && waiting}
    {current && (!current.store || (editing && user?.role === "admin")) && <StoreChoice key={current.day + current.store}
      current={current.store} onSave={choose} onLogout={current.store ? undefined : logout} onCancel={current.store ? () => setEditing(false) : undefined} />}
    {current?.store && notice && <Dialog onCancel={() => setNotice(false)}>
      <h2 id="day-store-title" className="text-xl font-bold">Магазин на сегодня изменён</h2>
      <p className="my-4">Теперь ваш магазин — {names[current.store]}. Проверьте товары в открытой заявке перед сохранением.</p>
      <Button onClick={() => setNotice(false)}>Понятно</Button>
    </Dialog>}
  </>;
}

export function DayStoreBadge() {
  const { store, change } = useDayStore();
  const { user } = useAuth();
  const style = "inline-flex flex-1 items-center gap-2 rounded-lg border border-ink-700 px-3 py-2 text-sm md:flex-none";
  const label = <><StoreIcon size={15} />{names[store]}</>;
  return user?.role === "admin"
    ? <button className={style} onClick={change} aria-label={`Сменить магазин на сегодня, сейчас ${names[store]}`}>{label}<ChevronDown size={14}/></button>
    : <span className={style}>{label}</span>;
}

export function DayStoreSettings() {
  const { user } = useAuth();
  const { refresh } = useDayStore();
  const [data, setData] = useState<Directory | null>(null);
  const [target, setTarget] = useState<Staff | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const load = useCallback(async () => {
    try {
      const result = await api.get<Directory>("/users/day-stores");
      setData(result);
      setError("");
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function assign(store: Showroom) {
    if (!data || !target) return;
    try {
      await api.put(`/users/${target.id}/day-store`, { day: data.day, store, previous: target.store });
      setSaved(`${target.name} · ${names[store]}`);
      setTarget(null);
      await load();
      if (user?.id === target.id) await refresh();
    } catch (e) {
      setTarget(null);
      await load();
      setError((e as Error).message);
    }
  }
  return <section className="card p-4">
    <h2 className="font-semibold text-lg">Магазины на сегодня</h2>
    {saved && <p role="status" className="my-2 text-sm">Сохранено · {saved}</p>}
    {error && <p role="alert" className="my-2">{error} <button onClick={load}>Обновить</button></p>}
    {!data && !error && <p role="status">Загружаем сотрудников…</p>}
    {data?.staff.map(person => <div key={person.id} className="flex items-center justify-between gap-3 border-b border-ink-700 py-3 last:border-0">
      <div><div className="font-semibold">{person.name} <span className="font-normal text-sm text-mute">{person.login}</span></div>
        <div className="text-sm text-mute">{person.store ? names[person.store] : "Магазин ещё не выбран"}</div></div>
      <Button variant="outline" aria-label={`Выбрать магазин для ${person.name}`} onClick={() => { setSaved(""); setTarget(person); }}>{person.store ? "Изменить" : "Назначить"}</Button>
    </div>)}
    {target && <StoreChoice person={target.name} current={target.store} onSave={assign} onCancel={() => setTarget(null)}/>}
  </section>;
}
