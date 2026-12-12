import { api, getToken, isPhone, tokenExpiry } from "../api/client";

const cacheName = "kassa-push-device";
const legacyOwnerPath = "/__push_owner__";
const preferenceKey = (user: string) => "kassa:task-push:" + user;
export const pushPreference = (user: string) => localStorage.getItem(preferenceKey(user));
export const supportedPush = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
export const iosInstallNeeded = () => /iPhone|iPad|iPod/.test(navigator.userAgent) &&
  !window.matchMedia("(display-mode: standalone)").matches && !(navigator as Navigator & { standalone?: boolean }).standalone;

type Binding = {user: string; expires: number};
function deviceBinding(update?: Binding): Promise<Binding | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(cacheName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("device");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("device", update ? "readwrite" : "readonly");
      const store = tx.objectStore("device");
      const read = update ? undefined : store.get("binding");
      if (update) store.put(update, "binding");
      tx.oncomplete = () => { db.close(); resolve(read?.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

export async function pushOwner() {
  const binding = await deviceBinding();
  if (binding) return binding.user;
  if (!("caches" in window)) return "";
  return (await (await caches.open(cacheName)).match(legacyOwnerPath))?.text() ?? "";
}

let lastOperation: Promise<unknown> = Promise.resolve();
function serialized<T>(operation: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request(cacheName, operation);
  const next = lastOperation.then(operation, operation);
  lastOperation = next;
  return next;
}

function currentUser() {
  try {
    const payload = getToken()?.split(".")[1] ?? "";
    return JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).sub;
  } catch { return undefined; }
}

// Keep the browser subscription across sign-outs. The worker only displays notifications
// for the cached owner, which we clear before unbinding this account on the server.
export function detachTaskPush(user: string, explicit = false) {
  const token = getToken();
  if (explicit) localStorage.setItem(preferenceKey(user), "off");
  return serialized(async () => {
    if (!supportedPush()) return;
    const owner = await pushOwner();
    if (owner && owner !== user) return;
    if (owner && pushPreference(user) === null) localStorage.setItem(preferenceKey(user), "on");
    await deviceBinding({user: "", expires: 0});
    if ("caches" in window) await (await caches.open(cacheName)).delete(legacyOwnerPath);
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    const visible = await reg?.getNotifications?.().catch(() => []);
    for (const n of visible ?? []) if (n.data?.user === user) n.close();
    if (sub && token) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      try {
        await fetch("/api/push/unsubscribe", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ endpoint: sub.endpoint }), signal: ctrl.signal });
      } catch { /* The cleared owner also suppresses delivery offline. */ }
      finally { clearTimeout(timer); }
    }
    if (explicit && sub) await sub.unsubscribe();
  });
}

async function readyRegistration() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([navigator.serviceWorker.ready, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Служба уведомлений пока недоступна. Открой кассу ещё раз.")), 8000);
    })]);
  } finally { clearTimeout(timer); }
}

export async function syncTaskPush(user: string, store?: string, enable = false) {
  if (iosInstallNeeded() || !supportedPush()) return false;
  // iOS requires the first permission request to run directly from the tap.
  if (enable && Notification.permission === "default") await Notification.requestPermission();
  if (Notification.permission !== "granted") return false;
  if (enable && currentUser() === user) localStorage.setItem(preferenceKey(user), "on");
  return serialized(async () => {
    if (currentUser() !== user) return false;
    const pref = pushPreference(user);
    if (pref !== "on" && (pref === "off" || await pushOwner() !== user)) return false;
    localStorage.setItem(preferenceKey(user), "on"); // Includes devices enabled before preferences existed.
    const reg = await readyRegistration();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const {key} = await api.get<{key:string}>("/push/key");
      const bytes = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
      sub = await reg.pushManager.subscribe({userVisibleOnly:true, applicationServerKey:bytes});
    }
    if (currentUser() !== user || pushPreference(user) !== "on") return false;
    await api.post("/push/subscribe", {...sub.toJSON(), store});
    if (currentUser() !== user || pushPreference(user) !== "on") return false;
    if (store) localStorage.setItem("kassa:push-store:" + user, store);
    await deviceBinding({user, expires: isPhone() ? 0 : tokenExpiry(getToken() ?? "")});
    if (await pushOwner() !== user) throw new Error("Устройству не удалось сохранить подписку");
    return true;
  });
}
