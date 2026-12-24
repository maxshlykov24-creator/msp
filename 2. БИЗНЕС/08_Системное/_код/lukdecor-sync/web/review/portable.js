// The offline file has a separate, encrypted ledger in the local browser.
(() => {
  'use strict';
  const encrypted='__ENVELOPE__';
  const enc=new TextEncoder(), dec=new TextDecoder();
  const bytes=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
  const failClosed='Не удалось открыть журнал. Используй обычное окно Chrome с доступным хранилищем.';
  const stale='Заказ изменился в другом окне. Обнови страницу и проверь проведённые документы.';
  let key, db, sample;
  function connect() {
    return new Promise((resolve,reject)=>{
      const job=indexedDB.open('lukdecor-check-'+encrypted.slice(0,16),1);
      job.onupgradeneeded=()=>job.result.createObjectStore('review');
      job.onsuccess=()=>resolve(job.result);
      job.onerror=job.onblocked=()=>reject(new Error(failClosed));
    });
  }
  function transact(next,version) {
    return new Promise((resolve,reject)=>{
      const tx=db.transaction('review',next?'readwrite':'readonly');
      const store=tx.objectStore('review');
      const req=store.get('ledger');
      let row, conflict=false;
      req.onsuccess=()=>{
        row=req.result || {version:0};
        if (!next) return;
        if (row.version!==version) { conflict=true;tx.abort();return; }
        store.put(next,'ledger');
      };
      tx.oncomplete=()=>resolve(row);
      tx.onabort=()=>reject(new Error(conflict ? stale : failClosed));
    });
  }
  async function read(row) {
    if (!row.version) return [];
    const params={name:'AES-GCM',iv:row.iv,additionalData:enc.encode('lukdecor-docs-v1:'+row.version)};
    const value=await crypto.subtle.decrypt(params,key,row.sealed);
    return JSON.parse(dec.decode(value));
  }
  function record(body,saved) {
    const o=orders.get(body.order);
    if (!o || saved.filter(d=>d.order===body.order).length!==body.revision) throw new Error(stale);
    if (!body.items.length) throw new Error('Добавь позицию приёмки');
    const left=new Map(o.lines.map(l=>[l.id,l.qty]));
    const stock={...sample.balances};
    for (const d of [...saved].reverse()) {
      for (const i of d.items) {
        stock[i.product]=i.after;
        if(d.order===o.id) left.set(i.line,left.get(i.line)-i.qty);
      }
      if(d.order===o.id) for (const id of Object.keys(d.shortages)) left.set(id,0);
    }
    const items=body.items.map(i=>{
      const l=o.lines.find(l=>l.id===i.line), slot=slots.get(i.slot);
      if (!l || !products.get(l.product).barcodes.includes(i.barcode)) throw new Error('Проверь штрихкод');
      if(!slot || slot.store!==o.store || slot.name!==i.address) throw new Error('Проверь ячейку');
      if (!i.batch.trim() || !Number.isInteger(i.qty) || i.qty<1 || i.qty>left.get(i.line)) throw new Error('Проверь партию и количество');
      left.set(i.line,left.get(i.line)-i.qty);
      const before=stock[l.product] ?? null;
      const after=before===null ? null : before+i.qty;
      stock[l.product]=after;
      return {...i,product:l.product,before,after};
    });
    const shortages={};
    for(const id of body.shortages) {
      if(!(left.get(id)>0)) throw new Error('Проверь недовоз');
      shortages[id]=left.get(id);
    }
    const created=new Date().toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'}).replace(',','');
    return {id:saved.length+1,order:o.id,request:body.request,payload:JSON.stringify(body),items,shortages,created};
  }
  window.portableRequest=async(path,data)=>{
    if(path==='source') return sample;
    if(path!=='receipts') throw new Error('Этот раздел не входит в проверку');
    const current=await transact();
    const saved=await read(current);
    if(!data) return saved;
    const existing=saved.find(d=>d.request===data.request);
    if (existing) {
      if (existing.payload!==JSON.stringify(data)) throw new Error(stale);
      return {id:existing.id,docs:saved};
    }
    const d=record(data,saved);
    saved.unshift(d);
    const version=current.version+1, iv=crypto.getRandomValues(new Uint8Array(12));
    const params={name:'AES-GCM',iv,additionalData:enc.encode('lukdecor-docs-v1:'+version)};
    const sealed=await crypto.subtle.encrypt(params,key,enc.encode(JSON.stringify(saved)));
    await transact({version,iv,sealed},current.version);
    return {id:d.id,docs:saved};
  };
  window.portableStart=boot=>{
    const lock=document.createElement('section');
    lock.style.cssText='position:fixed;inset:0;z-index:8;background:#f6f7f9;display:grid;place-items:center;overflow:auto;padding:16px';
    lock.innerHTML='<form class="panel form" style="width:min(398px,100%);padding:28px">'+
     '<h3 style="color:var(--wine);letter-spacing:.09em;margin-bottom:22px">ЛУКДЕКОР</h3><h1>Первая проверка</h1>'+
     '<p style="margin:10px 0 24px">Справочники и приёмка товара в тестовой базе. Документы остаются в этом браузере.</p>'+
     '<label for="pass">Код доступа</label><input type="password" id="pass" required autocomplete="off" spellcheck="false" placeholder="Вставь код из сообщения">'+
     '<div role="alert" style="color:#9e302e"></div><button class="primary wide">Открыть склад</button>'+
     '<small style="margin-top:15px">Открой скачанный файл в обычном окне Chrome. Интернет для работы не нужен.</small></form>';
    document.body.append(lock);
    const form=lock.querySelector('form'), input=lock.querySelector('input'), msg=lock.querySelector('[role=alert]');
    input.focus();
    form.onsubmit=async e=>{
      e.preventDefault();
      const button=form.querySelector('button');
      if(button.disabled) return;
      button.disabled=true;
      msg.textContent='';
      try {
        if(!window.crypto?.subtle || !window.indexedDB) throw new Error(failClosed);
        const raw=await crypto.subtle.digest('SHA-256',enc.encode(input.value.trim()));
        key=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['decrypt','encrypt']);
        const buffer=bytes(encrypted);
        const params={name:'AES-GCM',iv:buffer.slice(0,12),additionalData:enc.encode('lukdecor-source-v1')};
        const content=await crypto.subtle.decrypt(params,key,buffer.slice(12));
        sample=JSON.parse(dec.decode(content));
        input.value='';
        db=await connect();
        await read(await transact());
        lock.remove();
        boot();
      } catch (err) {
        msg.textContent=sample || err.message===failClosed ? failClosed : 'Код не подошёл. Скопируй его полностью.';
        input.select();
        button.disabled=false;
      }
    };
  };
})();
