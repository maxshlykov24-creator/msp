self.addEventListener("install",event=>event.waitUntil(self.skipWaiting()));
self.addEventListener("activate",event=>event.waitUntil((async()=>{
  for(const name of await caches.keys()) if(name.startsWith("kassa-shell")) await caches.delete(name);
  await self.clients.claim();
})()));
// Навигация и ресурсы всегда обслуживаются сетью.
self.addEventListener("push",event=>event.waitUntil((async()=>{
  if(!event.data) return;
  const data=event.data.json();
  const owner=await (await caches.open("kassa-push-device")).match("/__push_owner__");
  if(!owner || await owner.text()!==data.user) return;
  if(!/^#tasks\/(consultant|logist|crm)\/all\/[0-9a-f-]{36}$/.test(data.link)) return;
  await self.registration.showNotification(data.title,{body:data.body,tag:data.tag,icon:"/logo-mansband.png",data:{link:data.link,user:data.user}});
})()));
self.addEventListener("notificationclick",event=>event.waitUntil((async()=>{
  event.notification.close();
  const {link,user}=event.notification.data;
  const owner=await (await caches.open("kassa-push-device")).match("/__push_owner__");
  if(!owner || await owner.text()!==user) return;
  const url=new URL("/"+link,self.location.origin).href;
  const windows=await self.clients.matchAll({type:"window",includeUncontrolled:true});
  if(windows.length){const client=await windows[0].navigate(url);if(client) await client.focus();}
  else await self.clients.openWindow(url);
})()));
