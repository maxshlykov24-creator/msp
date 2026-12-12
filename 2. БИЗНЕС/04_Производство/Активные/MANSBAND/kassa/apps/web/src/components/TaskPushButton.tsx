import { useEffect, useRef, useState } from "react";
import { STORES } from "@kassa/shared";
import { useAuth } from "../auth/AuthContext";
import { isPhone } from "../api/client";
import { useStore } from "../store";
import { detachTaskPush, iosInstallNeeded, pushPreference, supportedPush, syncTaskPush } from "../lib/taskPush";
import { Button } from "./ui";

export function TaskPushButton({ inTasks }: { inTasks: boolean }) {
  const { user } = useAuth();
  const { activeStore } = useStore();
  const id = user?.id;
  const consultant = user?.role === "consultant" || user?.role === "seller";
  const chooseStore = consultant && !user?.store;
  const [store, setStore] = useState(() => user?.store || localStorage.getItem("kassa:push-store:" + id) || activeStore);
  const pushStore = chooseStore ? store : user?.store;
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const running = useRef(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!id) return;
    let active = true;
    const refresh = async () => {
      if (!active || running.current || document.visibilityState === "hidden") return;
      running.current = true;
      setBusy(true);
      try {
        const connected = await syncTaskPush(id, pushStore ?? undefined);
        if (active) { setEnabled(connected); setError(""); }
      } catch {
        if (active) { setEnabled(false); setError("Не удалось подключить уведомления. Проверь интернет и повтори."); }
      } finally {
        running.current = false;
        if (active) setBusy(false);
      }
    };
    // Defer one tick so the abandoned StrictMode mount never starts a registration.
    const timer = window.setTimeout(refresh, 0);
    window.addEventListener("online", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [id, pushStore, retry]);

  if (!id) return null;
  if (!inTasks && (!consultant || !isPhone() || enabled || busy || pushPreference(id) === "off")) return null;
  const needsInstall = iosInstallNeeded();
  const available = !needsInstall && supportedPush();
  const denied = available && Notification.permission === "denied";
  const help = needsInstall ? "На iPhone добавь кассу на экран «Домой» через «Поделиться» и открой её с иконки."
    : !available ? "Уведомления недоступны в этом браузере. На iPhone нужна iOS 16.4 или новее и касса на экране «Домой»."
    : denied ? "Разреши уведомления кассы в настройках уведомлений устройства." : "";
  async function toggle() {
    if (!id || running.current) return;
    running.current = true;
    setBusy(true); setError("");
    try {
      if (enabled) {
        await detachTaskPush(id, true);
        setEnabled(false);
      } else {
        const connected = await syncTaskPush(id, pushStore ?? undefined, true);
        setEnabled(connected);
        if (!connected && Notification.permission === "default") setError("Чтобы получать задачи, выбери «Разрешить».");
      }
    } catch {
      setEnabled(false); setError("Не удалось подключить уведомления. Проверь интернет и повтори.");
    } finally { running.current = false; setBusy(false); }
  }
  return <section aria-label="Уведомления о задачах" className="mb-3 flex flex-wrap items-center gap-2">
    {help ? <p className="text-sm text-mute">{help}</p> : <>
      {chooseStore && <label>Магазин для уведомлений <select className="input" disabled={enabled || busy} value={store} onChange={e => setStore(e.target.value)}>
        {STORES.map(name => <option key={name}>{name}</option>)}</select></label>}
      <Button variant="subtle" disabled={busy} onClick={toggle}>{busy ? "Проверяем уведомления…" : enabled ? "Отключить уведомления" : "Включить уведомления о задачах"}</Button>
    </>}
    {error && <p role="alert" className="text-sm text-amber-300">{error}</p>}
    {error && <button type="button" disabled={busy} className="underline" onClick={() => setRetry(n => n + 1)}>Проверить подключение</button>}
  </section>;
}
