self.addEventListener("install",event=>event.waitUntil(self.skipWaiting()));
self.addEventListener("activate",event=>event.waitUntil((async()=>{
  for(const name of await caches.keys()) if(name.startsWith("kassa-shell")) await caches.delete(name);
  await self.clients.claim();
})()));
// Навигация и ресурсы всегда обслуживаются сетью.
async function currentOwner() {
  const phone = /iPhone|iPod|Android.+Mobile|Windows Phone/i.test(self.navigator.userAgent);
  const binding = await new Promise((resolve, reject) => {
    const open = indexedDB.open("kassa-push-device", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("device");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("device", "readonly");
      const read = tx.objectStore("device").get("binding");
      tx.oncomplete = () => { db.close(); resolve(read.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
  if (binding) return phone || binding.expires > Date.now() ? binding.user : "";
  const stored = await (await caches.open("kassa-push-device")).match("/__push_owner__");
  if (!stored) return "";
  if (!phone && Number(stored.headers.get("X-Kassa-Expires")) <= Date.now()) return "";
  return stored.text();
}
self.addEventListener("push",event=>event.waitUntil((async()=>{
  if(!event.data) return;
  const data=event.data.json();
  if(await currentOwner() !== data.user) return;
  if(!/^#tasks\/(consultant|logist|crm)\/all\/[0-9a-f-]{36}$/.test(data.link)) return;
  await self.registration.showNotification(data.title,{body:data.body,tag:data.tag,icon:"/logo-mansband.png",data:{link:data.link,user:data.user}});
})()));
self.addEventListener("notificationclick",event=>event.waitUntil((async()=>{
  event.notification.close();
  const {link,user}=event.notification.data;
  if(await currentOwner() !== user) return;
  const url=new URL("/"+link,self.location.origin).href;
  const windows=await self.clients.matchAll({type:"window",includeUncontrolled:true});
  if(windows.length){const client=await windows[0].navigate(url);if(client) await client.focus();}
  else await self.clients.openWindow(url);
})()));
