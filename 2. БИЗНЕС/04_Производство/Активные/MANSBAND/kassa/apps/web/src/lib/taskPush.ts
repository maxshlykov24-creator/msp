import {api, getToken, isPhone, tokenExpiry} from "../api/client";
export const supportedPush=()=> "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const cacheName="kassa-push-device";
const ownerPath="/__push_owner__";
export async function pushOwner() {
  if(!("caches" in window)) return "";
  return (await (await caches.open(cacheName)).match(ownerPath))?.text() ?? "";
}
export async function disableTaskPush() {
  if(!supportedPush()) return;
  const cache=await caches.open(cacheName);
  await cache.delete(ownerPath);
  const reg=await navigator.serviceWorker.getRegistration();
  const subscription=await reg?.pushManager.getSubscription();
  if(!subscription) return;
  const unregister=api.post("/push/unsubscribe",{endpoint:subscription.endpoint}).catch(()=>{});
  await subscription.unsubscribe();await unregister;
}
export async function enableTaskPush(userId:string,store?:string) {
  if(!supportedPush()) throw Error("Для уведомлений на iPhone добавьте кассу на экран Домой и откройте её оттуда.");
  if(await Notification.requestPermission()!=="granted") throw Error("Разрешите уведомления кассы в настройках устройства.");
  const reg=await navigator.serviceWorker.ready;
  const {key}=await api.get<{key:string}>("/push/key");
  const bytes=Uint8Array.from(atob(key.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0));
  const sub=await reg.pushManager.getSubscription() ?? await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
  await api.post("/push/subscribe",{...sub.toJSON(),store});
  if(store) localStorage.setItem("kassa:push-store:"+userId,store);
  const headers = isPhone() ? undefined : { "X-Kassa-Expires": String(tokenExpiry(getToken() ?? "")) };
  await (await caches.open(cacheName)).put(ownerPath, new Response(userId, { headers }));
}
