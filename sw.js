self.addEventListener('install',event=>{self.skipWaiting()});
self.addEventListener('activate',event=>{event.waitUntil(self.clients.claim())});
self.addEventListener('push',event=>{
 let payload={};
 try{payload=event.data?event.data.json():{}}catch(_){payload={body:event.data?.text()||'Новое сообщение в Nevie'}}
 const title=payload.title||'Nevie';
 const options={
  body:payload.body||'У тебя новое сообщение',
  icon:'./icon-192.png',
  badge:'./icon-192.png',
  tag:payload.tag||'nevie-message',
  renotify:true,
  data:{url:payload.url||''}
 };
 event.waitUntil(self.registration.showNotification(title,options));
});
self.addEventListener('notificationclick',event=>{
 event.notification.close();
 event.waitUntil((async()=>{
  const scopeUrl=new URL(self.registration.scope);
  const target=new URL(scopeUrl.href);
  const dataUrl=event.notification.data?.url;
  if(dataUrl){
   const parsed=new URL(dataUrl,self.location.origin);
   target.search=parsed.search;
   target.hash=parsed.hash;
  }
  const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
  for(const client of windows){
   if(new URL(client.url).origin===target.origin){
    await client.navigate(target.href);
    return client.focus();
   }
  }
  return self.clients.openWindow(target.href);
 })());
});
