'use strict';

// Apply the saved appearance before the first paint, including the login screen.
const themeKey='lookdecor-color-scheme';
const systemTheme=matchMedia('(prefers-color-scheme: dark)');
const savedTheme=()=>localStorage.getItem(themeKey);
const isDark=()=>document.documentElement.dataset.theme==='dark';
function applyTheme(preference){
  const dark=preference==='dark'||(preference!=='light'&&systemTheme.matches);
  document.documentElement.dataset.theme=dark?'dark':'light';
  document.querySelectorAll('[data-action="toggleTheme"]').forEach(el=>{
    el.setAttribute('aria-checked',String(dark));
    el.title=dark?'Включить светлую тему':'Включить тёмную тему';
  });
}
const reduceMotion=matchMedia('(prefers-reduced-motion: reduce)');
function toggleTheme(){
  const root=document.documentElement;
  const track=document.querySelector('.themeTrack');
  // A second click can arrive before the first frame has been captured.
  const current=savedTheme()||root.dataset.theme;
  localStorage.setItem(themeKey,current==='dark'?'light':'dark');
  const update=()=>applyTheme(savedTheme());
  if(!track||reduceMotion.matches||document.hidden||matchMedia('(forced-colors: active)').matches)
    return update();
  if(!document.startViewTransition||!CSS.supports('mask-image','radial-gradient(black, transparent)')){
    root.classList.add('themeFade');
    clearTimeout(toggleTheme.timer);
    toggleTheme.timer=setTimeout(()=>root.classList.remove('themeFade'),300);
    return update();
  }
  const box=track.getBoundingClientRect();
  const x=box.left+box.width/2, y=box.top+box.height/2;
  const radius=Math.hypot(Math.max(x,innerWidth-x),Math.max(y,innerHeight-y));
  root.style.setProperty('--theme-x',x+'px');
  root.style.setProperty('--theme-y',y+'px');
  root.style.setProperty('--theme-radius',Math.ceil(radius/.72)+'px');
  const transition=document.startViewTransition(update);
  // Interrupted transitions (a second press, a hidden tab) still apply the latest choice.
  transition.ready.catch(()=>{});
}
function themeSwitch(){
  return `<button type="button" role="switch" aria-checked="${isDark()}" aria-label="Тёмная тема"
    title="${isDark()?'Включить светлую тему':'Включить тёмную тему'}" class="themeSwitch" data-action="toggleTheme">
    <span class="themeTrack">${icon('sun')}${icon('moon')}</span></button>`;
}
applyTheme(savedTheme());
systemTheme.addEventListener('change',()=>applyTheme(savedTheme()));
window.addEventListener('storage',e=>{if(e.key===themeKey||e.key===null)applyTheme(savedTheme())});

function placeLogo(container){
  container.querySelector('.lookdecor').replaceChildren($('brandArt').content.cloneNode(true));
}

const $ = id => document.getElementById(id);
let page,dialog;
const fmt = new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 3});
const qty = n => n == null ? 'нет данных' : fmt.format(n);
const date = iso => iso.split('-').reverse().join('.');
const escapeMap = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'};
const h = v => String(v ?? '').replace(/[&<>"']/g, c => escapeMap[c]);
const norm = v => String(v ?? '').trim().toLocaleLowerCase('ru');
const indexById = rows => new Map(rows.map(row => [row.id, row]));
const total = rows => rows.reduce((sum, row) => sum + row.qty, 0);
const docNo = n => 'ПР-' + String(n).padStart(4, '0');
const icons = {
  calendar:'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM7 3v4m10-4v4M3 10h18M7 14h2m3 0h2m3 0h.1M7 17.5h2m3 0h2',
  zoom:'M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0M6 10h8m-4-4v8',
  minus:'M5 12h14',
  history:'M3 5v5h5M3 10a9 9 0 1 1 2 8M12 7v5l3 2',
  sun:'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M16.5 12a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0Z',
  moon:'M20.6 14.1A9 9 0 0 1 9.9 3.4 9 9 0 1 0 20.6 14.1Z',
  down:'M6 9l6 6 6-6',refresh:'M20 11a8 8 0 1 0-1 5M20 5v6h-6',edit:'M4 16l13-13 4 4-13 13H4v-4Zm10-10 4 4',panel:'M3 4h18v16H3zM9 4v16',sliders:'M3 7h9m4 0h5M3 17h3m4 0h11M12 5h4v4h-4zM6 15h4v4H6z',sort:'M8 19V5l-4 4M16 5v14l4-4',
  box:'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5M12 12v10M8 4.5l9 5',
  receive:'M12 2v12m-5-5 5 5 5-5M4 14v6h16v-6',
  search:'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0m-2 6 6 6',
  shelves:'M3 3v18M21 3v18M3 11h18M3 19h18M6 11V5h6v6m1 8v-5h5v5',
  building:'M2 21h20M5 21V4l10-2v19m0-13h5v13M9 8h2m-2 4h2m-2 4h2',
  warehouse:'M2 21V8l10-5 10 5v13H2zm5 0V11h10v10M7 15h10m-10 3h10',
  scan:'M3 8V3h5m8 0h5v5m0 8v5h-5m-8 0H3v-5M7 8v8m4-8v8m3-8v8m3-8v8',
  arrows:'M3 7h17l-4-4M21 17H4l4 4',
  next:'M9 5l7 7-7 7',back:'M15 5l-7 7 7 7',
  check:'M4 12l5 5L20 6', close:'M5 5l14 14M5 19 19 5',menu:'M3 6h18M3 12h18M3 18h18',
  plus:'M12 4v16M4 12h16',info:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 11v6m0-10v.5',
  file:'M5 2h9l5 5v15H5zM13 2v6h6M9 12h6m-6 4h6',print:'M7 8V3h10v5M7 17H3V8h18v9h-4M7 14h10v7H7z',
  list:'M4 5h2m4 0h10M4 12h2m4 0h10M4 19h2m4 0h10',
  layers:'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  download:'M12 3v12m-5-5 5 5 5-5M4 19v2h16v-2'
};
function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
}
function button(action, title, arg='', style='', glyph='') {
  return `<button type="button" class="${style}" data-action="${action}" data-arg="${h(arg)}">${glyph ? icon(glyph) : ''}${h(title)}</button>`;
}
const go = (key, title, style='link') => button('go', title, key, style);
function documentLink(action,arg,number,info){
  return `<button type="button" class="link relatedDocument" data-action="${action}" data-arg="${h(arg)}">
    <span>${h(number)}</span><small>${h(info)}</small>${icon('next')}</button>`;
}
const receiptLink=(d,info)=>documentLink('go','posted/'+d.id,docNo(d.id),info);
const statusTones=new Map([
  ['Ожидаем отгрузку','amber'],['В пути','blue'],['Выгружено на склад','teal'],
  ['Долг','red'],['Завершен','green'],['В дороге','blue'],
  ['Возврат','violet'],['Оприходование','green'],['Списание','orange'],
  ['Списание расходников','amber'],['Отправлено в бухгалтерию','blue'],
  ['Выдано на производство Каталогов','teal'],['Недостача','red'],['Инвентаризация','violet']
]);
const statusTone=key=>statusTones.get(key)||'neutral';
const statusBadge=key=>key?'<span class="badge" data-tone="'+statusTone(key)+'">'+h(key)+'</span>':'—';
const statusControl=el=>['docStatus','newStatus'].includes(el.id);
const badge = (title, color='') => `<span class="badge ${color}">${h(title)}</span>`;
function fail(error) {
  if ($('issue') && dialog.open) {
    $('issue').textContent = error.message;
    return;
  }
  clearTimeout(fail.timer);
  $('notice').hidden = false;
  $('notice').textContent = error.message;
  fail.timer = setTimeout(() => $('notice').hidden = true, 5500);
}
function popup(title, body) {
  closeChoices();
  dialog.innerHTML = `<div class="row"><h2>${h(title)}</h2><button aria-label="Закрыть" class="iconBtn" data-action="close">${icon('close')}</button></div>${body}<div id="issue" role="alert"></div>`;
  hidePhoto();
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}
function details(pairs) {
  return `<dl>${pairs.map(([k,v]) => `<div><dt>${h(k)}</dt><dd>${h(v || '—')}</dd></div>`).join('')}</dl>`;
}
async function api(path, data) {

  const opts = data ? {method:'POST',headers:{'Content-Type':'application/json','X-Review':'receipt'},body:JSON.stringify(data)} : {};
  if(who)opts.headers={...opts.headers,'X-Review-User':who};
  const response = await fetch('api/' + path, opts).catch(()=>{throw new Error('Нет связи. Проверь сеть и повтори действие. При повторе документ не задвоится.')});
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const err=new Error(typeof result.detail==='string'?result.detail:'Проверь обязательные поля и формат значений');
    err.status=response.status;
    if(response.status>=500&&data&&path==='operations')err.message='Сервер не подтвердил проведение. Повтори тот же запрос. Номер сохранится, движения не задвоятся.';
    if(err.status===401 && who)location.reload();
    throw err;
  }
  return response.json().catch(()=>{throw new Error('Ответ сервера прервался. Обнови данные и проверь документ.')});
}
let source, docs, products, slots, companies, stores, orders, view, draft, chosen, order;
let photoFilter='',query = '', selectedStore = '', pageIndex = 0, pageRows = [], busy = false;

const catalog = {
  products:['Номенклатура','box'],companies:['Контрагенты','building'],
  stores:['Склады','warehouse'],slots:['Ячейки','shelves']
};
const operations={
  move:['Перемещения','Перемещение','Новое перемещение','Переместить'],
  enter:['Оприходования','Оприходование','Новое оприходование','Оприходовать'],
  loss:['Списания','Списание','Новое списание','Списать']
};
const isOperation=k=>Object.hasOwn(operations,k);
let movementLog=[],movementPath='',movementProduct='',movementType='',opList=[],opIndex,stockLots=[],rights=[],reasons={},events=[],opFilter='';
const lotText=b=>b||'Партия не сверена';
const place=id=>slots.get(id)||stores.get(id);
const num=d=>d.kind?d.number:docNo(d.id);
const docPath=d=>d.kind?d.kind+'/'+d.id:'posted/'+d.id;
const signed=n=>(n>0?'+':'')+qty(n);
const docLink=(d,info)=>documentLink('go',docPath(d),num(d),info);
function originLink(id,n,p){
  const d=opIndex.get(id)||docs.find(r=>'r'+r.id===id);
  return d?docLink(d,d.created+', '+qty(n)+' '+unitName(p)):'';
}
function movementLink({d,item}){
  return docLink(d,(item.batch?'Партия '+item.batch:lotText(''))+', '+signed(item.qty));
}
function normalizeOps(state){
  stockLots=state.lots||[];rights=state.rights||[];reasons=state.reasons||{};
  const local=source.operations.map((d,index)=>{
    const lines=d.items.filter(i=>d.kind!=='move'||i.qty<0).map(i=>({...i,qty:Math.abs(i.qty),
      source:d.source?.slot,target:d.target?.slot}));
    return {...d,sequence:index+1,created:d.updated,src:d.source?.store,dst:d.target?.store,lines,posted:true};
  });
  const archived=(source.archiveDocs?.docs||[]).map(d=>({...d,historical:true,lines:d.items,
    created:date(d.created.slice(0,10))+' '+d.created.slice(11)}));
  movementLog=archived.filter(d=>d.posted).map(d=>({...d,items:d.lines.flatMap(i=>
    [['source',d.src,-1],['target',d.dst,1]].filter(([,s])=>s).map(([side,s,sign])=>({
      ...i,qty:sign*i.qty,store:s,slot:i[side]||s,address:addressOf(d,i,side),warehouse:side==='source'?fromPlace(d):toPlace(d)
    })))}));
  opList=[...local.slice().reverse(),...archived];opIndex=indexById(opList);
  events=[...docs,...local].sort((a,b)=>(b.kind?b.receipts:b.id)-(a.kind?a.receipts:a.id)||
    (b.sequence||0)-(a.sequence||0));
  movementLog=[...events,...movementLog];
}
function operationCell(i,v,d,heading){
  let html=h(v);
  if(i===0)html=button('detail',v,d.id,'link');
  if(i===2||i===3&&d.kind==='move'){
    const side=i===2&&d.src?'source':'target';
    const addresses=[...new Set(d.lines.map(line=>addressOf(d,line,side)).filter(a=>a&&a!==v))];
    if(addresses.length)html+='<small>'+h(addresses[0])+(addresses.length>1?' и ещё '+(addresses.length-1):'')+'</small>';
  }
  if(heading==='Статус'){
    html=statusBadge(d.status);
    if(!d.posted)html+='<small class="risk">Без движения</small>';
  }
  return '<td data-caption="'+h(heading)+'"><div>'+html+'</div></td>';
}

function operationRows(){
  const move=view==='move';
  const headers=['Документ','Дата',...(move?['Откуда','Куда']:['Склад']),'Количество','Статус'];
  const rows=opList.filter(d=>d.kind===view&&withinPeriod(d)&&(!selectedStore||[d.src,d.dst].includes(selectedStore))).map(d=>{
      const cells=[d.number,d.created,...[fromPlace(d),toPlace(d)].filter(Boolean),receiptAmount({items:d.lines}),
        d.status||''];
      const keys=d.lines.flatMap(i=>[i.sourceName,i.targetName,i.label,i.name,i.batch,i.barcode,...productKeys(products.get(i.product)),
        products.get(i.product).name,place(i.source)?.name,place(i.target)?.name]);
      return {id:d.id,cells,d,entry:entryFor([...cells,d.status,d.reason,d.note],[...cells,...keys])};
    });
  return [headers,rows];
}
const fromPlace=d=>d.source?.warehouse||d.srcName||stores.get(d.src)?.name;
const toPlace=d=>d.target?.warehouse||d.dstName||stores.get(d.dst)?.name;
const addressOf=(d,i,side)=>d[side]?.name||i[side+'Name']||place(i[side])?.name||'';
function exportOperations(list){
  const cols=['Номер','Дата','Учтён в движениях','Статус','Основание','Комментарий','Со склада','Адрес отбора','На склад','Адрес назначения','Товар','Артикул','Штрихкод','Партия','Количество','Ед.'];
  downloadRows(cols,list.flatMap(d=>d.lines.map(i=>{
    const p=products.get(i.product);
    return [d.number,d.created,d.posted?'Да':'Нет',d.status,d.reason,d.note,
      fromPlace(d),addressOf(d,i,'source'),toPlace(d),addressOf(d,i,'target'),i.name||p.name,
      i.article??p.article,i.barcode,i.batch,i.qty,unit(i.product)];
  })),sections[view][0]);
}
const statesFor=key=>source.context?.states[key]||[];
const stateChoices=key=>statesFor(key).map(s=>[s,s||'Без статуса']);
const photoIds=pid=>source.photos?.[pid]||[];
const imageUrl=(pid,iid,size)=>'api/photos/'+pid+'/'+iid+'/'+size;
function thumb(pid,index=0){
  const ids=photoIds(pid);
  return ids[index]?`<img data-thumbnail loading="lazy" decoding="async" alt="" width="42" height="46" src="${imageUrl(pid,ids[index],'thumb')}">`:'';
}
function photoButton(pid,index=0,all=false){
  const ids=photoIds(pid);
  if(!ids[index])return '';
  const title='Фото '+productLabel(products.get(pid))+(all?', '+(index+1)+' из '+ids.length:'');
  return `<button type="button" data-action="photo" data-arg="${pid}/${index}" class="photoBtn" aria-haspopup="dialog" aria-label="${h(title)}">
    ${thumb(pid,index)}${!all&&ids.length>1?'<span>'+ids.length+'</span>':''}</button>`;
}
function withPhoto(pid,content){
  return photoIds(pid).length?'<div class="skuPhoto">'+photoButton(pid)+'<div>'+content+'</div></div>':content;
}
function productPhotos(pid){
  const ids=photoIds(pid);
  return ids.length?'<div class="cardPhotos">'+ids.map((_,i)=>photoButton(pid,i,true)).join('')+'</div>':'';
}

let previewTimer;
function hidePhoto(){
  clearTimeout(previewTimer);
  $('photoHover')?.remove();
}
document.addEventListener('pointerover',e=>{
  const target=e.target.closest('.photoBtn');
  if(e.pointerType!=='mouse'||!target||target.contains(e.relatedTarget))return;
  hidePhoto();
  previewTimer=setTimeout(()=>{
    if(!target.isConnected||!target.matches(':hover')||$('viewer'))return;
    const [pid,n]=target.dataset.arg.split('/');
    const box=document.createElement('div'),rect=target.getBoundingClientRect();
    box.id='photoHover';box.setAttribute('aria-hidden','true');
    const width=Math.min(240,innerWidth-24),height=Math.min(286,innerHeight-24);
    const left=rect.right+width+22<innerWidth?rect.right+12:rect.left-width-12;
    box.style.cssText='width:'+width+'px;height:'+height+'px;left:'+Math.max(8,left)+'px;top:'+Math.min(innerHeight-height-10,Math.max(8,rect.top-height*.3))+'px';
    box.innerHTML='<img alt="" src="'+imageUrl(pid,photoIds(pid)[+n],'thumb')+'">';
    box.firstChild.onerror=hidePhoto;
    (target.closest('dialog')||document.body).append(box);
    previewTimer=setTimeout(()=>{
      if(!box.isConnected||!target.isConnected)return hidePhoto();
      const sharp=new Image();
      box.fullPhoto=sharp;
      sharp.alt='';
      sharp.onload=()=>{if(box.isConnected)box.replaceChildren(sharp)};
      sharp.src=imageUrl(pid,photoIds(pid)[+n],'original');
    },420);
  },180);
});
document.addEventListener('pointerout',e=>{
  const btn=e.target.closest('.photoBtn');
  if(btn&&!btn.contains(e.relatedTarget))hidePhoto();
});
document.addEventListener('scroll',hidePhoto,true);
window.addEventListener('resize',hidePhoto);
document.addEventListener('error',e=>{
  if(!e.target.matches?.('img[data-thumbnail]'))return;
  const btn=e.target.closest('.photoBtn');
  if(btn){
    btn.classList.add('missingPhoto');
    btn.title='Миниатюра не загрузилась. Открыть оригинал';
    btn.innerHTML=icon('zoom');
  }else e.target.hidden=true;
},true);

function photo(arg){
  const hovered=$('photoHover')?.fullPhoto;
  hidePhoto();
  const [pid,start]=arg.split('/'),ids=photoIds(pid),p=products.get(pid);
  if(!ids[+start]||$('viewer'))return;
  const viewer=document.createElement('dialog');
  viewer.id='viewer';viewer.setAttribute('aria-label','Фотографии товара');
  const control=(id,title,glyph)=>`<button type="button" id="${id}" aria-label="${title}" title="${title}">${icon(glyph)}</button>`;
  const label=p.article||p.code||p.name;
  viewer.innerHTML=`<div class="viewerTop"><div><strong>${h(label)}</strong>
    <small>${h([p.name!==label?p.name:'',p.barcodes[0]].filter(Boolean).join(', '))}</small></div>
    ${control('imageClose','Закрыть фото','close')}</div>
    <div class="photoStage"><img class="original" draggable="false" alt="${h(p.name)}">
      <canvas class="photoPreview" aria-hidden="true" hidden></canvas><div id="imageState" role="status"></div></div>
    <div class="viewerBar">
      ${ids.length>1?'<div>'+control('imagePrev','Предыдущее фото','back')+'<span id="imageNumber" aria-live="polite"></span>'+control('imageNext','Следующее фото','next')+'</div>':''}
      <div>${control('imageMinus','Уменьшить','minus')}<button id="imageFit" type="button" aria-label="Сбросить масштаб"></button>${control('imagePlus','Увеличить','plus')}</div>
    </div>`;
  document.body.append(viewer);
  const stage=viewer.querySelector('.photoStage'),notice=$('imageState');
  let img=viewer.querySelector('.original'),current=+start,scale=1,x=0,y=0,gesture;
  const points=new Map(),loaded=new Map(),preview=stage.querySelector('canvas');
  if(hovered?.getAttribute('src')===imageUrl(pid,ids[current],'original')&&(!hovered.complete||hovered.naturalWidth))loaded.set(current,hovered);
  function showPreview(index,node){
    const path=imageUrl(pid,ids[index],'thumb');
    const existing=document.querySelector('.photoBtn img[src="'+CSS.escape(path)+'"]');
    const draw=small=>{
      if(!viewer.open||node!==img||!node.hidden||!small.naturalWidth)return;
      preview.width=small.naturalWidth;preview.height=small.naturalHeight;
      preview.getContext('2d').drawImage(small,0,0);
      preview.hidden=false;
    };
    if(existing?.naturalWidth)return draw(existing);
    const small=new Image();
    small.onload=()=>draw(small);
    small.src=path;
  }
  function paint(){
    const limitX=Math.max(0,(img.width*scale-stage.clientWidth)/2);
    const limitY=Math.max(0,(img.height*scale-stage.clientHeight)/2);
    x=Math.max(-limitX,Math.min(limitX,x));y=Math.max(-limitY,Math.min(limitY,y));
    img.style.transform=`translate3d(${x}px,${y}px,0) scale(${scale})`;
    stage.classList.toggle('magnified',scale>1);
    $('imageFit').textContent=Math.round(scale*100)+'%';
    $('imagePlus').disabled=scale>=6;
    $('imageMinus').disabled=scale<=1;
  }
  function zoom(value,cx,cy){
    const rect=stage.getBoundingClientRect();
    const dx=cx==null?0:cx-rect.left-rect.width/2,dy=cy==null?0:cy-rect.top-rect.height/2;
    const next=Math.min(6,Math.max(1,value));
    x=dx+(x-dx)*next/scale;y=dy+(y-dy)*next/scale;scale=next;paint();
  }
  function load(index){
    current=(index+ids.length)%ids.length;
    if($('imageNumber'))$('imageNumber').textContent=(current+1)+' из '+ids.length;
    points.clear();scale=1;x=0;y=0;
    const key=current,node=loaded.get(key)||new Image();
    loaded.delete(key);loaded.set(key,node);
    if(loaded.size>2){
      const oldest=loaded.keys().next().value,old=loaded.get(oldest);
      old.onload=old.onerror=null;old.removeAttribute('src');loaded.delete(oldest);
    }
    node.alt=p.name;node.className='original';node.draggable=false;
    node.onload=()=>{
      if(node!==img||!viewer.open)return;
      preview.hidden=true;node.hidden=false;notice.textContent='';paint();
    };
    node.onerror=()=>{
      loaded.delete(key);
      if(node!==img||!viewer.open)return;
      node.hidden=true;
      notice.innerHTML='Оригинал не загрузился. <button type="button">Повторить</button>';
      notice.querySelector('button').onclick=()=>load(current);
    };
    preview.hidden=true;
    node.hidden=true;
    if(node!==img)img.replaceWith(node);
    img=node;
    if(node.complete&&node.naturalWidth){node.onload();return}
    notice.textContent='Загрузка оригинала…';
    showPreview(key,node);paint();
    if(!node.hasAttribute('src')){
      node.fetchPriority='high';
      node.src=imageUrl(pid,ids[key],'original');
    }
  }
  viewer.onkeydown=e=>{
    if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
      e.preventDefault();if(ids.length>1)load(current+(e.key==='ArrowLeft'?-1:1));
    }
    if(['+','=','-','0'].includes(e.key)&&!e.metaKey&&!e.ctrlKey){
      e.preventDefault();zoom(e.key==='0'?1:e.key==='-'?scale/1.5:scale*1.5);
    }
    e.stopPropagation();
  };
  $('imageClose').onclick=()=>viewer.close();
  $('imagePlus').onclick=()=>zoom(scale*1.5);
  $('imageMinus').onclick=()=>zoom(scale/1.5);
  $('imageFit').onclick=()=>zoom(1);
  if(ids.length>1){
    $('imagePrev').onclick=()=>load(current-1);
    $('imageNext').onclick=()=>load(current+1);
  }
  stage.onwheel=e=>{e.preventDefault();zoom(scale*Math.exp(-e.deltaY*.002),e.clientX,e.clientY)};
  function startGesture(){
    const [a,b]=points.values();
    gesture={x,y,scale,a,b,moved:false};
  }
  stage.onpointerdown=e=>{
    if(e.button!==0||e.target.closest('#imageState'))return;
    stage.setPointerCapture(e.pointerId);
    points.set(e.pointerId,e);startGesture();
  };
  stage.onpointermove=e=>{
    if(!points.has(e.pointerId))return;
    points.set(e.pointerId,e);
    const [a,b]=points.values(),g=gesture;
    const dx=a.clientX-g.a.clientX,dy=a.clientY-g.a.clientY;
    if(Math.hypot(dx,dy)>4||b)g.moved=true;
    if(b&&g.b){
      const distance=(i,j)=>Math.max(1,Math.hypot(i.clientX-j.clientX,i.clientY-j.clientY));
      zoom(g.scale*distance(a,b)/distance(g.a,g.b),(a.clientX+b.clientX)/2,(a.clientY+b.clientY)/2);
    }else if(scale>1&&g.moved){x=g.x+dx;y=g.y+dy;paint()}
  };
  stage.onpointerup=e=>{
    if(!points.delete(e.pointerId))return;
    const g=gesture;
    if(points.size){startGesture();gesture.moved=true;return}
    const dx=e.clientX-g.a.clientX;
    if(scale===1&&ids.length>1&&Math.abs(dx)>60&&Math.abs(dx)>Math.abs(e.clientY-g.a.clientY)*1.5)load(current+(dx>0?-1:1));
    else if(!g.moved)zoom(scale===1?2.5:1,e.clientX,e.clientY);
  };
  stage.onpointercancel=()=>points.clear();
  viewer.onclick=e=>{if(e.target===viewer)viewer.close()};
  const resize=new ResizeObserver(()=>{if(viewer.open)paint()});
  viewer.onclose=()=>{
    resize.disconnect();
    for(const node of loaded.values()){node.onload=node.onerror=null;node.removeAttribute('src')}
    loaded.clear();viewer.remove();
  };
  viewer.showModal();resize.observe(stage);load(current);
}

function docRecord(ref){
  const [k,id]=ref.split('/');
  return k==='purchaseorder'?orders.get(id):k==='supply'?docs.find(d=>String(d.id)===id):opIndex.get(id);
}
function docHeader(ref,label,stamp,d){
  const [day,time]=stamp.trim().split(' '), kind=ref.split('/')[0];
  const canEdit=isOperation(kind)?rights.includes(kind):['local','max','damir'].includes(who);
  const editable=canEdit&&statesFor(kind).some(Boolean);
  return `<section class="docHead">
    <div class="docTop"><div>${label?'<h1>'+h(label)+'</h1>':''}
      <div class="docDate"><b>${h(day)}</b>${time?'<time>'+h(time)+'</time>':''}${d.actor?'<span>'+h(d.actor)+'</span>':''}</div></div>
    <div class="docTools">
      ${d.posted===false?'<span class="risk">Без движения</span>':''}
      ${editable?'<button id="docStatus"></button>':d.status?statusBadge(d.status):''}
      ${canEdit&&isOperation(kind)?button('revise','Изменить',ref,'outline','edit'):''}
      ${button('docHistory','История',ref,'outline','history')}
    </div></div>
  </section>`;
}
function docFooter(ref,d){
  const kind=ref.split('/')[0];
  const canEdit=isOperation(kind)?rights.includes(kind):['local','max','damir'].includes(who);
  if(!canEdit&&!d.note)return '';
  return `<section class="docComment" data-ref="${h(ref)}">
    ${d.note?'<div><small>Комментарий</small><span>'+h(d.note)+'</span></div>':''}
    ${canEdit?button('comment',d.note?'Изменить комментарий':'Добавить комментарий',ref,'link',d.note?'edit':'plus'):''}
  </section>`;
}
function bindStatus(ref,d){
  const key=ref.split('/')[0];
  if(!document.querySelector('dialog[open] #docStatus,#page #docStatus'))return;
  combo('docStatus',statesFor(key).includes('')?'Без статуса':'Выбери статус',stateChoices(key),d.status||'',value=>{
    if(value===(d.status||''))return;
    const control=document.querySelector('dialog[open] #docStatus')||$('docStatus');
    const header=control.closest('.docHead');
    const buttons=header.parentElement.querySelectorAll('.docHead button,.docComment button,.docComment textarea');
    buttons.forEach(b=>b.disabled=true);
    control.querySelector('span').textContent='Сохраняем…';
    saveAmendment(ref,{status:value},control).finally(()=>{
      if(header.isConnected){
        buttons.forEach(b=>b.disabled=false);
        bindStatus(ref,d);
      }
    });
  });
}
async function saveAmendment(ref,patch,form){
  const doc=docRecord(ref),rev=doc.revision||0;
  const key=JSON.stringify(patch);
  if(form.dataset.patch!==key){
    form.dataset.patch=key;
    form.dataset.request=crypto.randomUUID();
  }
  const path=route;
  await transact(form,async()=>{
    const result=await api('document/'+ref,{...patch,revision:rev,request:form.dataset.request});
    applyState(result);
    if(path!==route)return navigate(route,true,opReturn);
    if(ref.startsWith('purchaseorder/')){
      dialog.close();
      if($('ordersGrid'))showInbox();
      showOrder(doc.id);
    }else navigate(path,true,opReturn);
    if(patch.note!==undefined&&patch.lines===undefined)document.querySelector('dialog[open] .docComment,#page .docComment')?.scrollIntoView({block:'nearest'});
  });
}
function comment(ref){
  const d=docRecord(ref);
  const footer=document.querySelector('dialog[open] .docComment,#page .docComment');
  footer.innerHTML=`<form id="docNoteForm"><label for="docNote">Комментарий</label>
    <textarea id="docNote" rows="3" maxlength="500">${h(d.note)}</textarea>
    <div class="actions">${button('cancelNote','Отмена',ref,'outline')}<button class="primary" disabled>Сохранить</button></div></form>`;
  const form=$('docNoteForm');
  form.addEventListener('input',()=>{form.dataset.dirty=$('docNote').value.trim()===(d.note||'')?'':'1'});
  form.onkeydown=e=>{if(e.key==='Escape'){
    e.preventDefault();e.stopPropagation();actions.cancelNote(ref);
  }else if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();if(!form.querySelector('.primary').disabled)form.requestSubmit()}};
  form.scrollIntoView({block:'nearest'});
  $('docNote').oninput=e=>{form.querySelector('.primary').disabled=e.target.value.trim()===(d.note||'')};
  form.onsubmit=e=>{e.preventDefault();saveAmendment(ref,{note:$('docNote').value.trim()},form)};
  $('docNote').focus();
}
function snapshotLines(r){
  if(!r.kind)return (r.items||r.lines).map(i=>[pastProduct(r,i.product),i.batch,i.slot&&pastSlot(r,i.slot),qty(i.qty)+' '+unitName(i.product)].filter(Boolean).join(', '));
  const archived='posted' in r;
  return r.items.filter(i=>archived||r.kind!=='move'||i.qty<0).map(i=>{
    const locations=[['source',fromPlace(r)],['target',toPlace(r)]].filter(([,s])=>s).map(([key,store])=>{
      const cell=addressOf(r,i,key);
      return [store,cell!==store&&cell].filter(Boolean).join(', ');
    });
    return [i.label||productLabel(products.get(i.product)),i.batch,qty(Math.abs(i.qty))+' '+unitName(i.product),locations.join(' → ')].filter(Boolean).join(', ');
  });
}
async function docHistory(ref){
  const before=route;
  const rows=await api('document/'+ref);
  if(before!==route)return;
  const items=rows.map(({record:r,actor,version,changed},idx)=>{
    const last=rows[idx-1]?.record;
    const diff=[];
    for(const [name,label] of [['status','Статус'],['reason','Основание'],['note','Комментарий']]){
      if((r[name]||'')!==(last?.[name]||''))diff.push([label,(idx?(last[name]||'—')+' → ':'')+(r[name]||'—')]);
    }
    const lines=snapshotLines(r),previous=last?snapshotLines(last):[];
    const changes=[];
    for(let j=0;j<Math.max(lines.length,previous.length);j++){
      if(lines[j]!==previous[j])changes.push(`<p>${previous[j]?'<del>'+h(previous[j])+'</del>':''}${lines[j]?'<span>'+h(lines[j])+'</span>':''}</p>`);
    }
    const stamp=changed?.includes('-')?date(changed.slice(0,10))+' '+changed.slice(11):changed;
    const label=version?'Изменение '+version:actor?'Создание документа':'Исходный документ';
    return `<article><b>${label}</b><small>${h([stamp,actor].filter(Boolean).join(', '))}</small>
      ${diff.length?details(diff):''}
      ${changes.length?'<details '+(idx?'open':'')+'><summary>'+(idx?'Изменения строк':'Состав документа')+'</summary>'+changes.join('')+'</details>':''}</article>`;
  });
  popup('История документа','<section class="timeline">'+items.reverse().join('')+'</section>'+
    '<div class="actions">'+(ref.startsWith('purchaseorder/')?button('showOrder','К заказу',ref.split('/')[1],'outline'):button('close','Закрыть','','outline'))+'</div>');
}
function revise(ref){
  const d=docRecord(ref);
  const addresses=[['source','src','Откуда'],['target','dst','Куда']].filter(([,k])=>d[k]);
  const sid={src:d.src||null,dst:d.dst||null};
  let rows=d.lines.map(i=>({product:i.product,qty:String(i.qty),batch:i.batch||'',source:i.source||null,target:i.target||null}));
  const original=JSON.stringify(rows);
  const warehouses=source.stores.filter(s=>!s.archived).map(s=>[s.id,s.name]);
  const goods=source.products.filter(p=>!p.archived&&p.kind!=='service'&&unit(p.id)).map(p=>[p.id,
    [p.article,p.name===p.article?'':p.name].filter(Boolean).join(', '),[p.code,...p.barcodes].filter(Boolean).join(', ')]);
  const locationPicker=(key,label)=>`<div><label for="rev${key}">${label}</label><button id="rev${key}"></button></div>`;
  const single=!d.historical;
  popup('Изменить '+d.number,`<form id="reviseForm">
    <div class="revGrid">${addresses.map(([,k,label])=>locationPicker(k,label)).join('')}</div>
    ${single?'<div class="revGrid">'+addresses.map(([side,,label])=>locationPicker(side,'Адрес. '+label.toLowerCase())).join('')+'</div>':''}
    <div id="revRows"></div>${button('addRevision','Добавить позицию','','link','plus')}
    ${single&&d.reason?'<label for="revReason">Основание</label><button id="revReason"></button>':''}
    <label for="revNote">Комментарий</label><textarea rows="2" id="revNote" maxlength="500">${h(d.note)}</textarea>
    <p class="revisionHint">${!single&&!d.inOpening?'Изменится только запись в истории. Документ не входит в начальные остатки.':'После сохранения остатки пересчитаются с учётом исправления.'}</p>
    <div class="actions">${button('close','Отмена')}<button class="primary">Сохранить изменения</button></div></form>`);
  const form=$('reviseForm');
  guardForm(form);
  const fixed={source:d.source?.slot,target:d.target?.slot};
  function wireAddress(id,k,side,current,select){
    const cells=addrList(sid[k],side==='source');
    const opts=cells.map(c=>[c.id,c.name,c.barcode]);
    if(!single&&!current&&stores.get(sid[k]).count)opts.unshift(['','Без ячейки']);
    combo(id,'Выбери адрес',opts,current||'',v=>select(v||null));
  }
  function build(){
    if(single)for(const [side,k] of addresses){
      wireAddress('rev'+side,k,side,fixed[side],v=>{fixed[side]=v;for(const row of rows)row[side]=v});
    }
    $('revRows').innerHTML=rows.map((l,i)=>`<div class="revLine">
      <div class="revProduct"><button class="productPick" id="revP${i}"></button>
        <button class="iconBtn" type="button" aria-label="Убрать строку ${i+1}" data-action="removeRevision" data-arg="${i}">${icon('close')}</button></div>
      ${!single?'<div class="revGrid">'+addresses.filter(([,k])=>stores.get(sid[k]).count).map(([side,,label])=>locationPicker(side+i,label)).join('')+'</div>':''}
      <div class="revGrid">${single?'<div><label for="revB'+i+'">Партия</label><input id="revB'+i+'" maxlength="60" placeholder="Не сверена" value="'+h(l.batch)+'"></div>':''}
      <div><label for="revQ${i}">Количество${l.product?', '+h(unitName(l.product)):''}</label>
        <input id="revQ${i}" maxlength="12" required inputmode="decimal" value="${h(l.qty)}"></div></div>
    </div>`).join('');
    rows.forEach((l,i)=>{
      combo('revP'+i,'Выбери товар',goods,l.product,v=>{if(v!==l.product){l.product=v;l.batch='';build()}});
      if(!single)for(const [side,k] of addresses){
        if(stores.get(sid[k]).count)wireAddress('rev'+side+i,k,side,l[side],v=>l[side]=v);
        else l[side]=null;
      }
      if(single)$('revB'+i).oninput=e=>l.batch=e.target.value;
      $('revQ'+i).oninput=e=>l.qty=e.target.value;
    });
  }
  for(const [side,k,label] of addresses)combo('rev'+k,label,warehouses,sid[k],v=>{
    if(v===sid[k])return;
    sid[k]=v;fixed[side]=newAddress(v).slot||null;
    for(const l of rows)l[side]=fixed[side];
    build();
  });
  if($('revReason'))combo('revReason','Основание',reasons[d.kind],d.reason);
  actions.addRevision=()=>{
    if(rows.length>=500)return fail(new Error('В документе уже 500 строк.'));
    rows.push({product:'',qty:'',batch:'',source:fixed.source||null,target:fixed.target||null});
    form.dataset.dirty='1';build();$('revP'+(rows.length-1)).focus();
  };
  actions.removeRevision=i=>{rows.splice(+i,1);form.dataset.dirty='1';build()};
  build();
  form.onsubmit=e=>{
    e.preventDefault();
    const note=$('revNote').value.trim(),reason=$('revReason')?.value;
    if(!rows.length||rows.some(l=>!l.product||!/^\d+(?:[.,]\d{1,3})?$/.test(l.qty)||Number(l.qty.replace(',','.'))<=0))
      return fail(new Error('Выбери товар и укажи положительное количество в каждой строке.'));
    const change=original!==JSON.stringify(rows)||sid.src!==(d.src||null)||sid.dst!==(d.dst||null)||(reason||'')!==(d.reason||'');
    if(!change&&note===(d.note||''))return fail(new Error('Нет изменений.'));
    if(single&&addresses.some(([side])=>!fixed[side]))return fail(new Error('Выбери адрес.'));
    const lines=rows.map(l=>({...l,qty:Number(l.qty.replace(',','.'))}));
    saveAmendment(ref,change?{...sid,lines,note,reason,serial:source.serial,receipts:docs.length,sequence:source.operations.length}:{note},form);
  };
}

function showOperation(d){
  const ref=d.kind+'/'+d.id;
  const places=[...new Set([fromPlace(d),toPlace(d)].filter(Boolean))];
  const line=(i)=>{
    const p=products.get(i.product),name=i.label||productLabel(p),u=unitName(i.product);
    const origins=Object.entries(i.origins||{}).filter(([id])=>id!==d.id).map(([id,n])=>originLink(id,n,i.product)).join('');
    const leg=(side,sid)=>{
      const a=addressOf(d,i,side);
      const t=d.historical?null:d.items.find(x=>x.line===i.line&&(side==='source'?x.qty<0:x.qty>0));
      return sid?'<td><b>'+h(a||'—')+'</b>'+(t?'<small>'+qty(t.cellBefore)+' → '+qty(t.cellAfter)+' '+h(u)+'</small>':'')+'</td>':'';
    };
    return `<tr data-row><td>${withPhoto(i.product,`${button('openStock',name,i.product+'/'+(d.dst||d.src),'link')}<b class="printSku">${h(name)}</b>
      <small>${h([i.name||p.name,i.barcode].filter(s=>s&&s!==name).join(', '))}</small>`)}</td>
      ${d.historical?'':'<td>'+h(lotText(i.batch))+origins+'</td>'}${leg('source',d.src)}${leg('target',d.dst)}
      <td><b>${qty(i.qty)} ${h(u)}</b></td></tr>`;
  };
  const headings=['Товар',...(!d.historical?['Партия и приход']:[]),...(d.src?['Откуда']:[]),...(d.dst?['Куда']:[]),'Количество'];
  page.innerHTML=returnLink(view)+docHeader(ref,operations[view][1]+' '+d.number,d.created,d)+
    `<div class="panel posted opDoc"><div class="panelTitle"><div><h2>${h(places.join(' → '))}</h2>
       <small>${h(receiptAmount({items:d.lines}))}</small></div>
       <div class="titleTools">${button('exportDoc','CSV',d.id,'outline','download')}${button('print','Печать','','outline','print')}</div></div>
       ${d.reason?'<p class="opNote">'+h(d.reason)+'</p>':''}
       <div class="tableWrap"><table><thead><tr>${headings.map(k=>'<th>'+k+'</th>').join('')}</tr></thead>
       <tbody>${d.lines.map(line).join('')||'<tr><td colspan="'+headings.length+'">В документе нет позиций.</td></tr>'}</tbody></table></div></div>
       ${docFooter(ref,d)}`;
  bindStatus(ref,d);
}

const sections = {move:['Перемещения','arrows'],enter:['Оприходования','receive'],loss:['Списания','file'],stock:['Остатки','box'],supply:['Заказы поставщикам','file'],inbox:['Приёмки','receive'],lots:['Партии','layers'],moves:['Движения','arrows'],...catalog};
const productLabel = p => p.article || p.name || p.code;
const productTitle = p => p.article && p.article !== p.name ? p.name : p.group.split('/').pop();
const supplier = o => companies.get(o.supplier).name;
const addressSort = new Intl.Collator('ru', {numeric:true});
// Documents change the opening report only through signed, posted movements.
let ledger, outstanding, balanceCache, searchCache, stockFilter='', issueFilter='', stockCache;
const unit=id=>products.get(id)?.spec?.unit??source.stockReport?.units[id]??'шт';
const unitName=id=>unit(id)||'ед. не указана';
const stockTime=()=>source.stockReport?.time||source.time;
const precise=n=>Math.round(n*1e6)/1e6;
function amountText(rows,idFor,qtyFor=r=>r.qty){
  const sums=new Map();
  for(const row of rows){
    const n=qtyFor(row),u=unitName(idFor(row));
    if(n)sums.set(u,(sums.get(u)||0)+n);
  }
  return [...sums].map(([u,n])=>qty(n)+' '+u).join(', ')||'0';
}
const orderAmount=(o,left)=>amountText(o.lines,r=>r.product,r=>left?left.get(r.id):r.qty);
function gapAmount(d){
  const o=orders.get(d.order);
  return amountText(o.lines,l=>l.product,l=>d.shortages[l.id]||0);
}
function draftAmount(){return amountText(draft.items,i=>order.lines.find(l=>l.id===i.line).product)}
const receiptAmount=d=>amountText(d.items,r=>r.product);
const stockKey=(id,store)=>store+'|'+id;
function indexInventory(){
  ledger=new Map();balanceCache=new Map();searchCache=new Map();stockCache=null;
  outstanding=new Map();
  for(const o of source.orders){
    const left=available(o);
    for(const l of o.lines){
      if(!o.local&&l.expected!==l.qty)continue;
      const k=stockKey(l.product,o.store);
      if(!outstanding.has(k))outstanding.set(k,{base:0,open:0});
      const effect=outstanding.get(k);
      if(!o.local)effect.base+=l.expected;
      effect.open+=left.get(l.id);
    }
  }
  function location(id,slot,n,d,item){
    const cell=slots.get(slot)||{...stores.get(slot),store:slot,name:stores.get(slot).count?'Без размещения':stores.get(slot).name},key=stockKey(id,cell.store);
    if(!ledger.has(key)) ledger.set(key,{locations:new Map(),received:0,out:0,history:[]});
    const entry=ledger.get(key);
    if(!entry.locations.has(slot))entry.locations.set(slot,{cell,initial:0,received:0,items:[]});
    const line=entry.locations.get(slot);
    if(d){
      if(!d.historical&&(d.kind!=='move'||d.src!==d.dst)){
        if(n>0)entry.received+=n;else entry.out-=n;
      }
      line.received+=n;
      entry.history.push({d,item});line.items.push({d,item});
    }else line.initial=n;
  }
  for(const [slot,content] of Object.entries(source.stockReport?.slots||{}))
    for(const [id,n] of Object.entries(content))if(n)location(id,slot,n);
  for(const l of stockLots){
    if(!l.batch&&stores.has(l.slot))location(l.product,l.slot,0);
  }
  for(const d of opList)if(d.historical&&d.correction?.length){
    const byStore=new Map();
    for(const item of d.correction){
      location(item.product,item.slot,item.qty,d,item);
      const key=stockKey(item.product,item.store);
      byStore.set(key,precise((byStore.get(key)||0)+item.qty));
    }
    for(const [key,delta] of byStore){
      const entry=ledger.get(key);
      if(delta>0)entry.received+=delta;else entry.out-=delta;
    }
  }
  for(const d of events)for(const item of d.items)location(item.product,item.slot,item.qty,d,item);
  for(const [key,entry] of ledger){
    for(const [slot,line] of entry.locations){
      if(stores.has(slot)){
        const id=key.split('|')[1],r=source.stockReport;
        line.initial=(source.plainStores?.includes(slot)??!stores.get(slot).count)?r?.values[id]?.[r.stores.indexOf(slot)]?.[0]||0:0;
      }
    }
  }
}
function getBalance(id,store=source.main) {
  const key=stockKey(id,store);
  if(balanceCache.has(key))return balanceCache.get(key);
  const p=products.get(id),s=stores.get(store),r=source.stockReport;
  const row=r?.values[id]?.[r.stores.indexOf(store)];
  const local=p.local||s.local;
  const [initial,reserve,expected]=local?[0,0,0]:row||[store===source.main?source.balances[id]??null:null,null,null];
  const change=outstanding.get(key);
  const inTransit=expected==null||expected<(change?.base||0)?null:precise(expected-(change?.base||0)+(change?.open||0));
  const entry=ledger.get(key),received=entry?.received||0,out=entry?.out||0;
  const current=initial==null?null:precise(initial+received-out);
  const net=current==null||reserve==null?null:precise(current-reserve);
  const free=net==null?null:Math.max(0,net),deficit=net==null?null:Math.max(0,-net);
  const locations=[...(entry?.locations.values()||[])].filter(l=>precise(l.initial+l.received)!==0).sort((a,b)=>addressSort.compare(a.cell.name,b.cell.name));
  const placed=precise(locations.reduce((sum,l)=>s.count&&l.cell.id===store?sum:sum+l.initial+l.received,0));
  const diff=s.count&&current!=null&&r?precise(current-placed):null;
  const issue=current==null||inTransit==null||current<0||reserve<0||inTransit<0||!!diff||locations.some(l=>l.initial<0)||!unit(id);
  const flags=[];
  if(diff)flags.push('difference');
  if(locations.some(l=>l.initial<0))flags.push('location');
  if(current<0||reserve<0||inTransit<0)flags.push('negative');
  if(!unit(id))flags.push('unit');
  if(current==null||inTransit==null)flags.push('missing');
  // Only show stock age for an unchanged, positive matching report row.
  let days=current>0&&!received&&!out?source.context?.days[store]?.[id]??null:null;
  if(current>0&&initial===0&&!out&&entry?.history.length){
    const inputs=entry.history.filter(({d,item})=>item.qty>0&&(!d.kind||d.src!==d.dst));
    const dates=new Set(inputs.map(({d})=>d.historical?'':d.created.slice(0,10)));
    if(!dates.has('')&&dates.size===1){
      const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow'}).format(new Date());
      days=Math.max(0,Math.round((Date.parse(today)-Date.parse([...dates][0].split('.').reverse().join('-')))/86400000));
    }
  }
  const result={days,initial,received,out,current,reserve,expected,inTransit,flags,free,deficit,locations,placed,diff,issue,history:entry?.history||[]};
  balanceCache.set(key,result);
  return result;
}

// Prepare text once per record. Only identifiers tolerate punctuation and script changes.
const letters='авекмнорстух',latin='abekmhopctyx';
const fold=v=>norm(v).replaceAll('ё','е').replace(/[‐‑‒–—−]/g,'-').replaceAll('／','/');
const compact=v=>v.replace(/[авекмнорстух]/g,c=>latin[letters.indexOf(c)]).replace(/[\s/._:–-]/g,'');
const keyboardFrom="qwertyuiop[]asdfghjkl;'zxcvbnm,.";
const keyboardTo='йцукенгшщзхъфывапролджэячсмитьбю';
function otherLayout(v){
  const [from,to]=/[а-я]/.test(v)?[keyboardTo,keyboardFrom]:[keyboardFrom,keyboardTo];
  return v.replace(/[а-яa-z]/g,c=>from.includes(c)?to[from.indexOf(c)]:c);
}
function entryFor(text,ids=[]){
  const normalized=ids.filter(Boolean).map(fold);
  return {text:fold(text.concat(normalized).filter(Boolean).join('\u001f')),ids:normalized,codes:normalized.map(compact)};
}
function productKeys(p){return [p.article,p.code,...p.barcodes]}
function productSearch(p,extra=[]){
  const s=p.spec||{};
  return entryFor([p.name,p.group,p.note,s.description,s.brand,s.color,s.goods,s.origin,s.country,s.material,
    s.size,s.external,vendorName(s.supplier),...(view==='products'?[s.lot,s.label]:[])],[...productKeys(p),...extra]);
}
function searchTerms(q){
  return fold(q).split(/[;\n]+/).map(s=>s.trim()).filter(Boolean).map(full=>{
    const parts=full.split(/[\s,]+/).filter(Boolean);
    return {full,key:compact(full),parts:parts.map(t=>{
      const alt=otherLayout(t);
      return {t,code:compact(t),alt:alt!==t&&t.length>=2?alt:'',altCode:compact(alt)};
    })};
  });
}
function searchRank(entry,terms){
  if(!terms.length)return 0;
  let best=Infinity;
  for(const {full,key,parts} of terms){
    if(entry.ids.includes(full))return 0;
    if(key&&entry.codes.includes(key))best=Math.min(best,1);
    if(!parts.length)continue;
    let rank=2;
    for(const {t,code,alt,altCode} of parts){
      if(entry.text.includes(t))continue;
      if(code&&entry.codes.some(v=>v.includes(code))){rank=Math.max(rank,3);continue}
      if(alt&&(entry.text.includes(alt)||(altCode&&entry.codes.some(v=>v.includes(altCode))))){rank=4;continue}
      rank=Infinity;break;
    }
    best=Math.min(best,rank);
  }
  return best;
}
function ranked(rows,terms,build){
  if(!terms.length)return rows;
  const groups=[[],[],[],[],[]];
  for(const row of rows){
    const rank=searchRank(build(row),terms);
    if(rank!==Infinity)groups[rank].push(row);
  }
  return groups.flat();
}
function wireSearch(render){
  const input=$('search');
  let frame;
  input.oninput=()=>{
    query=input.value;pageIndex=0;
    cancelAnimationFrame(frame);
    if(limit>100)frame=requestAnimationFrame(()=>{if(input.isConnected)render()});
    else render();
  };
  input.onpaste=e=>{
    const text=e.clipboardData?.getData('text');
    if(!text||!text.trim().includes('\n'))return;
    e.preventDefault();input.setRangeText(text.trim().split(/\r?\n/).join('; '),input.selectionStart,input.selectionEnd,'end');input.oninput();
  };
  input.onkeydown=e=>{
    if(e.key!=='Enter'||e.isComposing)return;
    e.preventDefault();cancelAnimationFrame(frame);render();
    const hits=page.querySelectorAll('tbody tr');
    if(hits.length===1)hits[0].querySelector('button.link')?.click();
    else if(hits.length)hits[0].querySelector('button.link')?.focus();
  };
}

function available(o, withDraft=false) {
  const left = new Map(o.lines.map(l => [l.id, l.qty]));
  for (const d of docs) {
    if (d.order !== o.id) continue;
    for (const r of d.items) left.set(r.line, left.get(r.line) - r.qty);
    for (const k of Object.keys(d.shortages)) left.set(k, 0);
  }
  if (withDraft) for (const r of draft.items) left.set(r.line, left.get(r.line) - r.qty);
  return left;
}
function openQty(o) {
  return [...available(o).values()].reduce((a,b)=>a+b,0);
}

const HOME_ROUTE='stock';
let who='', route=HOME_ROUTE, flyout=null, sortKey=-1, direction=0, listFilter='', groupFilter='', archived=false;
let limit=100;
const names={products:'товар',companies:'контрагента',stores:'склад',slots:'ячейку'};
const groups=[
  ['goods','Товары','box',[['stock','Остатки'],['move','Перемещения'],['enter','Оприходования'],['loss','Списания'],['','Переупаковка'],['','Инвентаризация']]],
  ['buy','Закупки','receive',[['supply','Заказы поставщикам'],['inbox','Приёмки']]],
  ['sales','Продажи','file',[['','Заказы покупателей'],['','Отгрузки'],['','Возвраты'],['','Опт']]],
  ['fulfill','Сборка','scan',[['','Волны и отбор'],['','Упаковка'],['','Поставки']]],
  ['refs','Справочники','building',[['products','Номенклатура'],['companies','Контрагенты'],['stores','Склады'],['slots','Ячейки']]],
  ['links','Интеграции','arrows',[['','Маркетплейсы'],['','Сайт'],['','1С:Фреш'],['','Платежи']]],
  ['system','Управление','sliders',[['','Сотрудники'],['','Сводка'],['','Журнал'],['','Поддержка'],['','Диагностика']]]
];
let expanded;
function prefs(k){return 'luk-review-'+who+'-'+k}
function activeView(){return ['lots','moves'].includes(view)?'stock':['inbox','receive','posted','history'].includes(view)?'inbox':view}
function groupOf(){return groups.find(g=>g[3].some(([key])=>key===activeView())) || groups[0]}
function nav(){
  const compact=document.body.classList.contains('compact') && innerWidth>1020;
  const links=groups.map(([id,label,glyph,rows])=>{
    const open=expanded===id && !compact;
    return `<div class="section ${open?'expanded':''}">
      <button class="group ${id===groupOf()[0]?'current':''}" aria-label="${label}" title="${label}" aria-expanded="${open}" data-action="expand" data-arg="${id}">${icon(glyph)}<span>${label}</span>${icon('down')}</button>
      <div class="children" ${open?'':'hidden'}>${navRows(rows)}</div></div>`;
  });
  const side=$('sidebar');
  if(!side.firstElementChild){
    side.innerHTML=`<div class="brand"><span class="lookdecor"></span>
      <button class="iconBtn burger" aria-label="Закрыть меню" data-action="menu">${icon('close')}</button>
      <button type="button" data-action="collapse" aria-controls="navSections" class="collapse">${icon('back')}</button>
    </div><nav id="navSections" aria-label="Разделы"></nav>`;
    placeLogo(side);
  }
  const control=side.querySelector('.collapse');
  control.title=compact?'Развернуть меню':'Свернуть меню';
  control.setAttribute('aria-label',control.title);
  control.setAttribute('aria-expanded',String(!compact));
  $('navSections').innerHTML=links.join('');
}
function navRows(rows){
  return rows.map(([key,name])=> key ? button('go',name,key,key===activeView()?'selected':'') : `<button disabled>${name}<small>Скоро</small></button>`).join('');
}
function expand(id){
  if(document.body.classList.contains('compact') && innerWidth>1020){
    if($('navFly')?.dataset.id===id) return $('navFly').remove();
    $('navFly')?.remove();
    const group=groups.find(g=>g[0]===id), anchor=document.querySelector('nav [data-arg="'+id+'"]');
    const fly=document.createElement('nav');
    fly.id='navFly';fly.dataset.id=id;
    fly.innerHTML='<h3>'+group[1]+'</h3><div class="children">'+navRows(group[3])+'</div>';
    document.body.append(fly);
    fly.style.top=Math.max(8,Math.min(anchor.getBoundingClientRect().top,innerHeight-fly.offsetHeight-10))+'px';
  }else{
    expanded=expanded===id?'':id;
    nav();
    document.querySelector('nav [data-arg="'+id+'"]').focus({preventScroll:true});
  }
}
function collapse(){
  $('navFly')?.remove();
  document.body.classList.add('animateNav');
  const compact=document.body.classList.toggle('compact');
  if(!compact)expanded=groupOf()[0];
  localStorage.setItem(prefs('compact'),compact?'1':'0');
  nav();
}
function shell(){
  $('navFly')?.remove();
  closeChoices();
  expanded=groupOf()[0];
  nav();
  const meta=who==='local'?'Локально':who;
  $('top').innerHTML=`<button class="iconBtn burger" data-action="menu" aria-label="Меню">${icon('menu')}</button>
    <span class="trail">${groupOf()[1]} ${icon('next')} <b>${sections[activeView()][0]}</b></span>
    <div class="spacer"></div>
    <button class="iconBtn" data-action="refresh" title="Обновить данные" aria-label="Обновить данные">${icon('refresh')}</button>
    <button class="help" data-action="help" aria-label="Как проверить">${icon('info')}Как проверить</button>
    ${themeSwitch()}
    <button data-action="account" title="Мой профиль" aria-label="Мой профиль" class="avatar">${h(meta.slice(0,1).toUpperCase())}</button>`;
  document.body.classList.remove('showNav');
}
function account(){
  popup('Мой профиль',details([['Вход',who==='local'?'На этом компьютере':who],['Снимок МойСклад',source.time+'']])+
   `<div class="actions">${button('protocol','Протокол проверки','','outline','file')}${who==='local'?'':button('logout','Выйти','','primary')}</div>`);
}
async function logout(){
  await api('logout',{});
  Object.keys(sessionStorage).filter(k=>k.startsWith(prefs('draft-'))).forEach(k=>sessionStorage.removeItem(k));
  history.replaceState(null,'',location.pathname+location.search);
  location.reload();
}
document.addEventListener('pointerdown',e=>{
  if(!e.target.closest('#navFly, .group')) $('navFly')?.remove();
  if(!e.target.closest('.choicePopup,.combo,[aria-controls="choices"]'))closeChoices();
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'){
    hidePhoto();$('navFly')?.remove();
    document.body.classList.remove('showNav');
  }
  if(e.key==='/'&&!$('viewer')&&!dialog.open && $('search') && !e.target.closest('input,textarea')&&!e.metaKey&&!e.ctrlKey&&!e.altKey){
    e.preventDefault();$('search').select();
  }
});
matchMedia('(max-width:1020px)').addEventListener('change',()=>{if(who){$('navFly')?.remove();nav();}});
function title(name, right='') {
  return `<div class="row title"><h1>${h(name)}</h1>${right}</div>`;
}

let choiceTarget=null;
function closeChoices(){
  if(choiceTarget) choiceTarget.setAttribute('aria-expanded','false');
  choiceTarget=null;
  $('choices')?.remove();
}
function choices(target,options,selected,pick,editable=false){
  closeChoices();
  choiceTarget=target;
  target.setAttribute('aria-expanded','true');
  const list=document.createElement('div');
  list.id='choices';list.className='choicePopup';
  const entries=options.map(([id,label,more])=>products?.has(id)?productSearch(products.get(id),[more]):entryFor([label],[label,more]));
  const optionIndex=new Map(options.map((row,i)=>[row,entries[i]]));
  const productPicker=target.id==='opProduct'||target.classList.contains('productPick');
  const filter=!editable&&(options.length>8||productPicker);
  list.innerHTML=(filter?'<input type="search" aria-label="Найти вариант" placeholder="Найти…">':'')+'<div role="listbox" class="options"></div>';
  if(productPicker){
    list.classList.add('pickProducts');
    list.querySelector('input').placeholder='Артикул, название, код или штрихкод';
  }
  (target.closest('dialog')||document.body).append(list);
  const wrap=list.querySelector('.options'), input=filter?list.querySelector('input'):target;
  let rows=[],at=-1;
  function position(){
    const r=target.getBoundingClientRect(),parent=list.offsetParent?.getBoundingClientRect();
    const width=Math.min(innerWidth-20,Math.max(filter?300:150,r.width));
    list.style.width=width+'px';
    const room=innerHeight-r.bottom;
    const above=room<240&&r.top>room;
    wrap.style.maxHeight=Math.min(280,Math.max(100,(above?r.top:room)-(filter?78:24)))+'px';
    const top=above?r.top-list.offsetHeight-5:r.bottom+5;
    list.style.left=Math.max(8,Math.min(r.left,innerWidth-width-10))+'px';
    list.style.top=Math.max(5,top)+'px';
  }
  function highlight(){
    for(const el of wrap.children)el.classList.toggle('hover',el.dataset.index===String(at));
    const cur=wrap.children[at];
    if(cur){
      const y=cur.offsetTop-wrap.offsetTop;
      if(y<wrap.scrollTop)wrap.scrollTop=y;
      if(y+cur.offsetHeight>wrap.scrollTop+wrap.clientHeight)wrap.scrollTop=y+cur.offsetHeight-wrap.clientHeight;
      input.setAttribute('aria-activedescendant',cur.id);
    }
    else input.removeAttribute('aria-activedescendant');
  }
  function render(){
    const value=(filter||editable)?norm(input.value):'';
    rows=ranked(options,searchTerms(value),row=>optionIndex.get(row));
    if(editable&&target.id==='address'&&value&&rows.some(([name,,code])=>[name,code].includes(input.value.trim())))return closeChoices();
    at=editable?-1:value?0:Math.max(0,rows.findIndex(r=>r[0]===selected));
    wrap.innerHTML=rows.map(([k,v,info],i)=>`<div id="option-${i}" role="option" ${statusControl(target)?'data-tone="'+statusTone(k)+'"':''} data-index="${i}" aria-selected="${k===selected}">${products?.has(k)?thumb(k):''}<span>${h(v)}${productPicker&&info?'<small>'+h(info)+'</small>':''}</span>${k===selected?icon('check'):''}</div>`).join('')||'<small>Нет совпадений</small>';
    position();highlight();
  }
  function confirm(i){
    if(!rows[i])return;
    const row=rows[i];
    closeChoices();target.focus({preventScroll:true});pick(row[0],row[1]);
  }
  wrap.onmousedown=e=>e.preventDefault();
  wrap.onclick=e=>{const opt=e.target.closest('[role=option]');if(opt)confirm(Number(opt.dataset.index))};
  function keyboard(e){
    if(!list.isConnected)return;
    if(e.key==='Tab'){closeChoices();return}
    if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();closeChoices();target.focus();return}
    if(e.key==='Enter' || (e.key===' '&&!filter&&!editable)){
      if(editable&&at===-1){closeChoices();return}
      e.stopImmediatePropagation();e.preventDefault();confirm(at);return;
    }
    if(e.key==='ArrowUp'||e.key==='ArrowDown'){
      e.preventDefault();e.stopImmediatePropagation();
      at=Math.max(0,Math.min(rows.length-1,at+(e.key==='ArrowUp'?-1:1)));highlight();
    }
  }
  const abort=new AbortController(), settings={capture:true,signal:abort.signal};
  document.addEventListener('keydown',keyboard,settings);
  const observer=new MutationObserver(()=>{if(!list.isConnected){abort.abort();observer.disconnect();input.removeAttribute('aria-activedescendant')}});
  observer.observe(list.parentElement,{childList:true});
  window.addEventListener('resize',closeChoices,settings);
  document.addEventListener('scroll',e=>{if(!list.contains(e.target))position()},settings);
  if(filter){input.oninput=render;input.focus({preventScroll:true});}
  if(editable)input.addEventListener('input',render,{signal:abort.signal});
  render();
}
function combo(id,label,values,value,change){
  const el=id==='docStatus'?document.querySelector('dialog[open] #docStatus')||$('docStatus'):$(id);
  el.type='button';el.classList.add('combo');el.setAttribute('aria-haspopup','listbox');
  el.setAttribute('aria-controls','choices');el.setAttribute('aria-expanded','false');
  const rows=values.map(r=>Array.isArray(r)?r:[r,r]);
  function set(key){
    const text=rows.find(r=>r[0]===key)?.[1]||label;
    if(statusControl(el))el.dataset.tone=statusTone(key);
    el.title=text;
    el.value=key;
    el.setAttribute('aria-label',label===text?text:label+', '+text);
    el.innerHTML='<span>'+h(text)+'</span>'+icon('down');
  }
  set(value);
  const open=()=>{if(el===choiceTarget)return closeChoices();choices(el,rows,el.value,key=>{set(key);el.closest('form')?.dispatchEvent(new Event('input'));change?.(key)})};
  el.onclick=open;
  el.onkeydown=e=>{if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();open()}};
}
function searchBox(placeholder){
  return `<div class="search">${icon('search')}<input type="search" autocomplete="off" autocapitalize="none" spellcheck="false" id="search" title="Все слова в любом порядке. Раздели разные запросы точкой с запятой или вставь столбец. Enter откроет единственное совпадение." aria-label="Поиск" placeholder="${h(placeholder)}" value="${h(query)}"><kbd>/</kbd></div>`;
}
function refreshRows(){
  pageIndex=0; paintRows();
}
function sizePicker(){
  combo('pageSize','На странице',['100','500','1000'],String(limit),value=>{
    limit=Number(value);localStorage.setItem(prefs('limit'),value);pageIndex=0;
    if (['inbox','history','supply'].includes(view)) showInbox(); else paintRows();
  });
}
function pager(n){
  const start=pageIndex*limit;
  return `<div class="pager"><span>На странице</span><button type="button" id="pageSize"></button>
    <span class="range">${n?qty(start+1)+'–'+qty(Math.min(n,start+limit))+' из '+qty(n):'0 записей'}</span>
    <button class="iconBtn" data-action="prev" aria-label="Назад" ${start?'':'disabled'}>${icon('back')}</button>
    <button class="iconBtn" data-action="next" aria-label="Дальше" ${start+limit<n?'':'disabled'}>${icon('next')}</button></div>`;
}
function pageStep(delta){
  pageIndex+=delta;
  if(['inbox','history','supply'].includes(view))showInbox(); else paintRows();
  window.scrollTo(0,0);
}

function showGuide() {
  if(isOperation(view)){
    const steps={
      move:'Подтверди исходный адрес. Выбери товар по названию или артикулу либо сканируй штрихкод. Выбери партию и введи количество. Добавь все позиции с этого адреса. Выбери место назначения и отдельно отсканируй его.',
      enter:'Подтверди адрес и выбери товар или сканируй его штрихкод, укажи партию и количество. Для разных партий добавь отдельные строки. Выбери основание. Поставку по заказу оформляй через приёмку.',
      loss:'Подтверди адрес и выбери товар или сканируй его штрихкод. Выбери партию, укажи количество и основание. Брак до утилизации перемести на склад «Брак». Списывай его там при утилизации.'
    };
    return popup(operations[view][1],`<p>${steps[view]}</p>
      <p>Для проверки без терминала введи точный код и нажми Enter. Для склада без ячеек используй его название. Код ячейки склада ФБС — FBS латиницей.</p>
      <p>До подтверждения строки хранятся в этой вкладке. При выходе из аккаунта черновики очищаются.</p>
      <p>В истории документа видны изменения. Движения меняют остатки только здесь. Расхождения при пересчёте оформляются отдельно через инвентаризацию.</p>
      <div class="actions">${button('close','Понятно','','primary')}</div>`);
  }
  const example = exampleLine();
  const checked=docs.find(d=>orders.get(d.order).lines.some(l=>l.qty===8&&d.items.some(i=>i.line===l.id))&&!orders.get(d.order).local);
  const hint = example ? `<p>Для пробы открой заказ <b>${h(example.o.number)}</b>, выбери <b>${h(productLabel(example.p))}</b> и введи штрихкод <b>${h(example.p.barcodes[0])}</b>. При ожидании 8 шт. прими 7, укажи учебную партию, подтверди адрес и отметь недовоз 1 шт.</p>` : checked?`<p>Контрольная позиция уже принята. ${go('posted/'+checked.id,'Открыть '+docNo(checked.id))}</p>`:'';
  popup('Первая проверка',`<p>Копия данных МойСклад от ${h(source.time)}. Приёмки и движения сохраняются только здесь. В МойСклад документы не отправляются.</p>
    <h3>Сверь справочники</h3><p>В карточке товара сравни артикул, код и штрихкоды. Найди поставщика, склад и ячейку. В выборке контрагентов только организации без контактных данных.</p>
    <h3>Проведи приёмку</h3>${hint}<p>Проверь отказ на чужой штрихкод и количество сверх заказа. Кнопка «Подставить» заменяет ручной ввод при проверке без сканера.</p>
    <h3>Поиск</h3><p>Введи часть артикула или слова в любом порядке. Можно вставить столбец из таблицы. Enter откроет единственное совпадение.</p>
    <h3>Проверь движение</h3><p>В проведённом документе нажми на товар. В остатках сравни количество до и после, партию, адрес и резерв. Свободное количество может быть меньше принятого. Обнови страницу и найди тот же номер в журнале.</p>
    <div class="actions">${example?go('receive/'+example.o.id+'/'+example.line.id,'Открыть позицию','primary'):button('close','Понятно','','primary')}</div>`);
}
function exampleLine() {
  for (const o of source.orders.filter(o=>!o.local)) {
    const left = available(o);
    const line = o.lines.find(l => left.get(l.id)===8 && l.qty===8);
    if (line) return {o, line, p:products.get(line.product)};
  }
}
// Filter by the document's own wall clock. Dates in the warehouse are Moscow dates.
let period=null;
const moscowDay=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow'}).format(new Date());
const orderClock=o=>o.time||o.updated?.slice(11,16)||'';
const orderStamp=o=>[date(o.date),orderClock(o)].filter(Boolean).join(' ');
function withinPeriod(d){
  if(!period)return true;
  const stamp=d.date?orderStamp(d):d.created;
  if(!stamp)return false;
  const day=dateToISO(stamp.slice(0,10)),time=stamp.slice(11,16);
  if(!day)return false;
  if(!time)return period.from<=day+' 00:00'&&day+' 23:59'<=period.to;
  const minute=day+' '+time;
  return minute>=period.from&&minute<=period.to;
}
const isoDay=day=>day.toISOString().slice(0,10);
const shiftDay=(iso,n)=>isoDay(new Date(Date.parse(iso)+n*86400000));
function dateToISO(text){
  if(!/^\d{2}\.\d{2}\.[1-9]\d{3}$/.test(text))return '';
  const iso=text.split('.').reverse().join('-'),stamp=Date.parse(iso);
  return Number.isFinite(stamp)&&isoDay(new Date(stamp))===iso?iso:'';
}
function quickPeriods(today){
  const yesterday=shiftDay(today,-1);
  return [['Сегодня',today,today],['Вчера',yesterday,yesterday],['7 дней',shiftDay(today,-6),today],
    ['30 дней',shiftDay(today,-29),today],['Этот месяц',today.slice(0,8)+'01',today]]
    .map(([name,a,b])=>({name,from:a+' 00:00',to:b+' 23:59'}));
}
function periodText(){
  if(!period)return 'Всё время';
  const [a,start]=period.from.split(' '),[b,end]=period.to.split(' ');
  const days=a===b?date(a):date(a)+' – '+date(b);
  if(start==='00:00'&&end==='23:59')return days;
  return date(a)+' '+start+' – '+(a===b?'':date(b)+' ')+end;
}
function periodControl(){
  const label=periodText();
  return '<div class="periodControl'+(period?' applied':'')+'"><button id="periodButton" type="button" data-action="choosePeriod" aria-haspopup="dialog" aria-label="Период, '+label+'" title="'+label+'">'+icon('calendar')+'<span>'+label+'</span>'+(period?'':icon('down'))+'</button>'+
    (period?'<button type="button" aria-label="Сбросить период" data-action="clearPeriod">'+icon('close')+'</button>':'')+'</div>';
}
function setPeriod(range){
  if(dialog.open)dialog.close();
  period=range;pageIndex=0;
  if(['inbox','history','supply'].includes(view))showInbox();else showCatalog();
  $('periodButton').focus({preventScroll:true});
}
function choosePeriod(){
  const today=moscowDay(),presets=quickPeriods(today);
  const field=(side,label)=>{
    const [day,clock]=(period?.[side]||today+(side==='from'?' 00:00':' 23:59')).split(' ');
    return '<div class="periodSide" data-side="'+side+'"><label for="'+side+'Date">'+label+'</label>'+
      '<div><input id="'+side+'Date" aria-label="Дата '+(side==='from'?'начала':'окончания')+'" inputmode="numeric" maxlength="10" value="'+date(day)+'">'+
      '<input id="'+side+'Time" aria-label="Время '+(side==='from'?'начала':'окончания')+'" inputmode="numeric" maxlength="5" value="'+clock+'"></div></div>';
  };
  const title=view==='inbox'||view==='supply'?'Период по дате заказа':
    view==='history'?'Период по дате приёмки':view==='moves'?'Период движений':'Период по дате документа';
  popup(title,`<form id="rangePicker" autocomplete="off">
    <div class="quickDays">${presets.map(({name,from,to},i)=>`<button type="button" data-preset="${i}" title="${date(from.slice(0,10))} – ${date(to.slice(0,10))}">${name}</button>`).join('')}</div>
    <div class="periodBounds">${field('from','С')}${field('to','По')}</div>
    <div class="monthNav"><button type="button" class="iconBtn" data-shift="-1" aria-label="Предыдущий месяц">${icon('back')}</button><strong id="monthTitle" aria-live="polite"></strong>
      <button type="button" class="iconBtn" data-shift="1" aria-label="Следующий месяц">${icon('next')}</button></div>
    <div class="weekDays" aria-hidden="true">${'Пн Вт Ср Чт Пт Сб Вс'.split(' ').map(s=>'<span>'+s+'</span>').join('')}</div>
    <div id="calendarDays" role="group" aria-labelledby="monthTitle"></div>
    <div id="periodError" role="alert"></div>
    <div class="actions"><button type="button" class="link" data-all>Всё время</button>${button('close','Отмена')}<button class="primary">Применить</button></div>
  </form>`);
  const form=$('rangePicker'),grid=$('calendarDays');
  const read=side=>dateToISO($(side+'Date').value);
  let side='from',cursor=read(side),firstClick=true;
  function paint(focus=false){
    const a=read('from'),b=read('to');
    for(const btn of form.querySelectorAll('[data-preset]')){
      const range=presets[btn.dataset.preset];
      btn.setAttribute('aria-pressed',String(range.from===a+' '+$('fromTime').value&&range.to===b+' '+$('toTime').value));
    }
    const start=cursor.slice(0,8)+'01',month=new Date(start);
    const monday=shiftDay(start,-((month.getUTCDay()+6)%7));
    const label=month.toLocaleDateString('ru-RU',{month:'long',timeZone:'UTC'})+' '+month.getUTCFullYear();
    $('monthTitle').textContent=label[0].toUpperCase()+label.slice(1);
    for(const field of form.querySelectorAll('.periodSide'))field.classList.toggle('current',side===field.dataset.side);
    const days=[];
    for(let i=0;i<42;i++){
      const day=shiftDay(monday,i);
      if(!/^([1-9]\d{3})-/.test(day)){days.push('<span></span>');continue}
      const endpoint=day===a||day===b;
      const cls=[endpoint?'edge':day>a&&day<b?'inside':'',day.slice(0,7)!==start.slice(0,7)?'outside':''].join(' ');
      days.push(`<button type="button" data-day="${day}" class="${cls}" tabindex="${cursor===day?0:-1}" aria-label="${date(day)}" aria-pressed="${endpoint}" ${day===today?'aria-current="date"':''}>${Number(day.slice(-2))}</button>`);
    }
    grid.innerHTML=days.join('');
    if(focus)grid.querySelector('[tabindex="0"]').focus({preventScroll:true});
  }
  function changeMonth(delta){
    const month=new Date(cursor.slice(0,8)+'01');
    month.setUTCMonth(month.getUTCMonth()+delta);
    if(month.getUTCFullYear()<1000||month.getUTCFullYear()>9999)return;
    const start=isoDay(month);
    month.setUTCMonth(month.getUTCMonth()+1,0);
    cursor=shiftDay(start,Math.min(month.getUTCDate(),Number(cursor.slice(-2)))-1);
  }
  form.onclick=e=>{
    const btn=e.target.closest('button');
    if(!btn)return;
    const {day,preset,shift,all}=btn.dataset;
    if(all!==undefined)return setPeriod(null);
    if(preset!==undefined)return setPeriod(presets[Number(preset)]);
    if(shift){changeMonth(Number(shift));paint();return}
    if(!day)return;
    $('periodError').textContent='';
    if(side==='from'){
      $('fromDate').value=date(day);
      if(firstClick||read('to')<day)$('toDate').value=date(day);
      side='to';
    }else{
      if(day<read('from')){
        $('toDate').value=$('fromDate').value;
        $('fromDate').value=date(day);
      }else $('toDate').value=date(day);
      side='from';
    }
    firstClick=false;cursor=day;paint(true);
  };
  grid.onkeydown=e=>{
    cursor=e.target.dataset.day||cursor;
    const step={ArrowLeft:-1,ArrowRight:1,ArrowUp:-7,ArrowDown:7}[e.key];
    if(step){
      const next=shiftDay(cursor,step);
      if(dateToISO(date(next)))cursor=next;
    }
    else if(e.key==='PageUp'||e.key==='PageDown')changeMonth(e.key==='PageUp'?-1:1);
    else return;
    e.preventDefault();paint(true);
  };
  for(const input of form.querySelectorAll('input')){
    input.onfocus=()=>{
      side=input.closest('.periodSide').dataset.side;
      if(input.id.endsWith('Date'))firstClick=false;
      cursor=read(side)||cursor;paint();input.select();
    };
    input.oninput=()=>{
      $('periodError').textContent='';
      const digits=input.value.replace(/\D/g,''),isDate=input.id.endsWith('Date');
      if(input.selectionStart===input.value.length){
        input.value=(isDate?[digits.slice(0,2),digits.slice(2,4),digits.slice(4,8)]:[digits.slice(0,2),digits.slice(2,4)]).filter(Boolean).join(isDate?'.':':');
      }
      if(isDate){cursor=read(side)||cursor;firstClick=false}
      paint();
    };
  }
  form.onsubmit=e=>{
    e.preventDefault();
    const result = {};
    for(const key of ['from','to']){
      const day=read(key),time=$(key+'Time').value;
      if(!day||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)){
        $('periodError').textContent=!day?'Укажи существующую дату в формате ДД.ММ.ГГГГ.':'Укажи время от 00:00 до 23:59.';
        $(key+(!day?'Date':'Time')).focus();return;
      }
      result[key]=day+' '+time;
    }
    if(result.from>result.to){$('periodError').textContent='Конец периода раньше начала.';return}
    setPeriod(result);
  };
  paint();
}

const statusKey=d=>d.status||'__empty';
function statusTabs(records){
  const target=$('statusTabs');
  if(!target)return;
  const all=view==='supply'?source.orders:opList.filter(d=>d.kind===view);
  const available=new Set(all.map(statusKey));
  const totals=new Map();
  for(const record of all)totals.set(statusKey(record),(totals.get(statusKey(record))||0)+1);
  const counts=new Map();
  for(const record of records){
    const key=statusKey(record);
    counts.set(key,(counts.get(key)||0)+1);
  }
  const keys=['',...[...available].sort((a,b)=>Number(a==='__empty')-Number(b==='__empty')||
    (totals.get(b)||0)-(totals.get(a)||0))];
  if(opFilter&&!available.has(opFilter))keys.push(opFilter);
  // Keep the tabs fixed while typing in the list.
  const tab=(key)=>{
    const label=key==='__empty'?'Без статуса':key||'Все';
    const n=key?counts.get(key)||0:records.length;
    return `<button type="button" data-action="statusTab" ${key?'data-tone="'+statusTone(key)+'"':''} data-arg="${h(key)}" aria-pressed="${key===opFilter}"
      class="${key===opFilter?'on':''}">${h(label)} <span class="tabCount">${qty(n)}</span></button>`;
  };
  const offset=target.scrollLeft;
  target.innerHTML=keys.map(tab).join('');
  target.scrollLeft=offset;
  const active=target.querySelector('.on');
  if(active&&active.offsetLeft+active.offsetWidth>target.scrollLeft+target.clientWidth)
    target.scrollLeft=active.offsetLeft+active.offsetWidth-target.clientWidth+12;
  if(active&&active.offsetLeft<target.scrollLeft)target.scrollLeft=active.offsetLeft-12;
}
function tabs() {
  const tab=(key,label)=>`<button type="button" data-action="go" data-arg="${key}" class="${view===key?'on':''}"
    aria-pressed="${view===key}">${label} <span class="tabCount"></span></button>`;
  return `<div class="tabs">${tab('inbox','Ожидают приёмки')}${tab('history','Приёмки')}</div>`;
}

function showInbox(){
  const pending=view==='supply'?source.orders:source.orders.filter(o=>openQty(o)>0);
  const cmd=view==='supply'? button('newSupply','Новый заказ','','primary','plus'):
   button('choose','Создать приёмку','','primary','plus');
  page.innerHTML=title(view==='supply'?'Заказы поставщикам':'Приёмки',`<div class="titleTools">${view!=='supply'?button('protocol','Протокол','','outline','file'):''}${cmd}</div>`)+
   `<div class="panel documents">${view==='supply'?'<div class="tabs statusTabs" id="statusTabs"></div>':tabs()}
   <div class="tools">${searchBox('Заказ, поставщик или товар')}<button id="storeFilter"></button>${periodControl()}<span id="count" aria-live="polite"></span></div><div id="ordersGrid"></div></div>`;
  const render=()=>{
    const terms=searchTerms(query);
    const matchItems=(items,receipts=false)=>items.filter(r=>{
      if(!withinPeriod(r))return false;
      const o=receipts?orders.get(r.order):r;
      if(selectedStore && selectedStore!==o.store)return false;
      if(!terms.length)return true;
      const common=[o.number,r.status,r.note,supplier(o),r.labels?.supplier,stores.get(o.store).name,date(o.date)];
      if(receipts)common.push(docNo(r.id),pastStore(r),r.created);
      return (receipts?r.items:o.lines).some(item=>{
        const p=products.get(item.product);
        const extra=receipts?[item.batch,item.barcode,pastProduct(r,p.id),pastSlot(r,item.slot),slots.get(item.slot).name]:[];
        return searchRank(productSearch(p,[...common,...extra]),terms)!==Infinity;
      });
    });
    let matches=matchItems(pending);
    if(view!=='supply'){
      const receipts=matchItems(docs,true);
      const counts=page.querySelectorAll('.documents .tabs .tabCount');
      counts[0].textContent=qty(matches.length);counts[1].textContent=qty(receipts.length);
      if(view==='history')matches=receipts;
    }else{
      statusTabs(matches);
      if(opFilter)matches=matches.filter(o=>statusKey(o)===opFilter);
    }
    pageIndex=Math.min(pageIndex,Math.max(0,Math.ceil(matches.length/limit)-1));
    const slice=matches.slice(pageIndex*limit,(pageIndex+1)*limit);
    $('count').textContent=view==='supply'?'Найдено '+qty(matches.length):'';
    const missing=query||selectedStore||opFilter||period?'Нет совпадений. Измени запрос или фильтр.':view==='history'?'Здесь появятся проведённые приёмки.':'Нет заказов к приёмке.';
    const grid= !matches.length?empty(missing): view==='history'?receiptsTable(slice):
    `<div class="tableWrap"><table><thead><tr><th>Заказ поставщику</th><th>Поставщик</th><th>Склад</th><th>Позиций</th><th>К приёмке</th><th>Статус</th><th></th></tr></thead>
    <tbody>${slice.map(o=>{
      const n=openQty(o), saved=readDraft(o);
      const status=statusBadge(o.status);
      return `<tr data-row><td>${button('showOrder',o.number,o.id,'link')}<small>${h(orderStamp(o))}</small></td><td>${h(supplier(o))}</td>
       <td>${h(stores.get(o.store).name)}</td><td>${o.lines.length}</td><td class="num">${h(orderAmount(o,available(o)))}</td><td>${status}</td>
       <td>${n?go('receive/'+o.id,saved?.items?.length?'Продолжить':'Принять','outline'):icon('check')}</td></tr>`;
    }).join('')}</tbody></table></div>`;
    $('ordersGrid').innerHTML=grid+pager(matches.length);
    const table=$('ordersGrid').querySelector('table');if(table)captionCells(table);
    sizePicker();
  };
  combo('storeFilter','Склад',[['','Все склады'],...source.stores.filter(s=>!s.archived).map(s=>[s.id,s.name])],selectedStore,v=>{selectedStore=v;pageIndex=0;render()});
  wireSearch(render);render();
}
function showOrder(id){
  const o=orders.get(id), left=available(o), related=docs.filter(d=>d.order===id);
  const ref='purchaseorder/'+o.id;
  popup('Заказ '+o.number,docHeader(ref,'',orderStamp(o),o)+details([['Поставщик',supplier(o)],['Склад',stores.get(o.store).name],['Количество',orderAmount(o)]])+
   `<div class="linehead"><b>Товар</b><small>Осталось из заказа</small></div>${o.lines.map(l=>`<div class="linehead"><span>${withPhoto(l.product,h(productLabel(products.get(l.product))))}</span><b>${qty(left.get(l.id))} из ${qty(l.qty)} ${h(unitName(l.product))}</b></div>`).join('')}
   ${related.map(d=>receiptLink(d,d.created+', +'+receiptAmount(d))).join('')}
   ${docFooter(ref,o)}
   <div class="actions">${button('close','Закрыть')}${openQty(o)?go('receive/'+o.id,'Принять','primary'):''}</div>`);
  bindStatus(ref,o);
}

function newSupply(){
  const suppliers=source.companies.filter(s=>!s.archived).map(s=>[s.id,s.name,s.code]);
  const warehouses=source.stores.filter(s=>!s.archived&&s.count).map(s=>[s.id,s.name]);
  const productRows=source.products.filter(p=>!p.archived&&p.kind!=='service'&&p.barcodes.length&&unit(p.id))
    .map(p=>[p.id,(p.article&&p.article!==p.name?p.article+', ':'')+p.name+', '+unitName(p.id)+(p.code?', '+p.code:''),[p.code,...p.barcodes].join(' ')]);
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow'}).format(new Date());
  popup('Новый заказ поставщику',`<form id="supplyForm">
    <div class="pair"><div><label for="sNumber">Номер заказа</label><input id="sNumber" required maxlength="80"></div>
    <div><label for="sDate">Дата</label><input type="date" id="sDate" value="${today}" required></div></div>
    <label for="sSupplier">Поставщик</label><button id="sSupplier"></button>
    <label for="sStore">Склад приёмки</label><button id="sStore"></button><small>Доступны склады с активными ячейками. Количество вводится целым числом.</small>
    <div class="linehead"><b>Товары</b><small>Количество в единицах товара</small></div><div id="sLines"></div>
    ${button('addSupplyRow','Добавить строку','','link','plus')}
    <label for="sNote">Комментарий</label><textarea id="sNote" rows="2" maxlength="500"></textarea>
    <div class="actions">${button('close','Отмена')}<button class="primary">Создать заказ</button></div></form>`);
  combo('sSupplier','Выбери поставщика',suppliers,'');
  combo('sStore','Склад приёмки',warehouses,source.main);
  let uid=crypto.randomUUID(), index=0;
  actions.addSupplyRow=()=>{
    const row=document.createElement('div');row.className='sLine';
    const id='pLine'+(++index);
    row.innerHTML=`<button type="button" id="${id}"></button><input type="number" min="1" max="10000000" step="1" required inputmode="numeric" aria-label="Количество в строке ${index}"><button type="button" class="iconBtn" aria-label="Убрать строку">${icon('close')}</button>`;
    $('sLines').append(row);
    row.lastElementChild.onclick=()=>row.remove();
    combo(id,'Выбери товар',productRows,'');
  };
  actions.addSupplyRow();
  $('supplyForm').onsubmit=e=>{
    e.preventDefault();
    transact(e.target,async()=>{
      const lines=[...$('sLines').children].map(r=>({product:r.firstElementChild.value,qty:Number(r.querySelector('input').value)}));
      if(!$('sSupplier').value||!lines.length||lines.some(l=>!l.product))throw new Error('Выбери поставщика и заполни товары в заказе.');
      const payload={id:uid,store:$('sStore').value,supplier:$('sSupplier').value,lines,number:$('sNumber').value.trim(),date:$('sDate').value,note:$('sNote').value.trim()};
      applyState(await api('supply',payload));navigate('supply');showOrder(uid);
    });
  };
  guardForm($('supplyForm'));$('sNumber').focus();
}

function empty(text) {
  return `<div class="empty">${h(text)}</div>`;
}
function receiptsTable(slice) {
  if (!docs.length) return empty('После проведения здесь появятся документы приёмки.');
  return `<div class="tableWrap"><table><thead><tr><th>Приёмка</th><th>Основание</th><th>Поставщик</th><th>Принято</th><th>Недовоз</th></tr></thead>
    <tbody>${slice.map(d=>`<tr data-row><td>${go('posted/'+d.id,docNo(d.id))}<small>${h(d.created)}</small></td>
    <td>${h(orders.get(d.order).number)}</td><td>${h(pastSupplier(d))}</td><td>${h(receiptAmount(d))}</td>
    <td>${h(gapAmount(d))}</td></tr>`).join('')}</tbody></table></div>`;
}
function choose() {
  popup('Создать приёмку',button('newSupply','Новый заказ поставщику','','outline','plus')+source.orders.filter(o=>openQty(o)).map(o=>`<button class="choice" data-action="go" data-arg="receive/${o.id}">
    <span>${h(o.number)} от ${date(o.date)}<small>${h(supplier(o))}, ${h(orderAmount(o,available(o)))}</small></span>${icon('next')}</button>`).join(''));
}

const issues={difference:'Расхождение по ячейкам',location:'Минус в ячейке',negative:'Минус по складу',unit:'Без единицы',missing:'Нет данных'};
const stockModes=[
  ['','Все',()=>true],['positive','В наличии',b=>b.current>0],['free','Свободно',b=>b.free>0],
  ['zero','Нулевые',b=>b.current===0],['reserve','В резерве',b=>b.reserve>0],
  ['short','Нехватка',b=>b.deficit>0],['expected','Ожидаются',b=>b.inTransit>0],
  ['incoming','С приходом',b=>b.received>0],['issue','На сверку',b=>b.issue]
];
let cardStore;
function stockRows(){
  if(stockCache?.store!==selectedStore){
    const warehouses=selectedStore?[stores.get(selectedStore)]:source.stores.filter(s=>!s.archived);
    const rows=[];
    for(const p of source.products){
      if(p.archived||p.kind==='service')continue;
      const base=productSearch(p);
      for(const store of warehouses){
        const b=getBalance(p.id,store.id);
        const extra=[...b.locations.flatMap(l=>[l.cell.name,l.cell.barcode]),
          ...b.history.flatMap(({d,item})=>[item.batch,item.barcode,num(d),item.label||pastProduct(d,p.id),place(item.slot).name,orders.get(d.order)?.number])];
        const places=b.locations.map(l=>l.cell.name).join(', ');
        const cells=[p.article,p.name,b.current,b.reserve,b.free,b.inTransit,places,b.days];
        if(!selectedStore)cells.push(store.name);
        rows.push({id:p.id,p,b,store,cells,entry:extra.length?productSearch(p,extra):base});
      }
    }
    rows.sort((a,b)=>b.b.received-a.b.received||Number(b.b.current>0)-Number(a.b.current>0)||
      Number(b.b.current!==0)-Number(a.b.current!==0)||Number(b.b.current!=null)-Number(a.b.current!=null));
    stockCache={store:selectedStore,rows};
  }
  return [['Артикул','Товар','Остаток','Резерв','Свободно','Ожидается','Ячейки','Дней на складе',...(!selectedStore?['Склад']:[])],stockCache.rows.filter(({p})=>!groupFilter||(p.group||'__none')===groupFilter)];
}
function filterStock(rows){
  $('stockModes').closest('.inventory').classList.toggle('multiStore',!selectedStore);
  $('stockModes').innerHTML=stockModes.map(([id,label,test])=>{
    const n=rows.reduce((sum,r)=>sum+Number(test(r.b)),0);
    return `<button data-action="stockMode" data-arg="${id}" aria-pressed="${id===stockFilter}">${label}<span>${qty(n)}</span></button>`;
  }).join('');
  const selected=stockModes.find(([id])=>id===stockFilter);
  const base=rows.filter(r=>selected[2](r.b));
  const matches=stockFilter==='issue'&&issueFilter?base.filter(r=>r.b.flags.includes(issueFilter)):base;
  $('issueModes').hidden=stockFilter!=='issue';
  if(stockFilter==='issue'){
    $('issueModes').innerHTML=[['','Все причины'],...Object.entries(issues)].map(([id,name])=>{
      const count=base.filter(r=>!id||r.b.flags.includes(id)).length;
      return !count&&id!==issueFilter?'':`<button class="link" data-action="issueMode" aria-pressed="${issueFilter===id}" data-arg="${id}">${name} <span class="tabCount">${qty(count)}</span></button>`;
    }).join('');
  }
  const store=stores.get(selectedStore);
  const summary=store?'<span>'+h(store.name)+' <b class="positionCount">'+qty(matches.length)+'</b> поз.</span>':
    '<span>Товаров <b>'+qty(new Set(matches.map(r=>r.id)).size)+'</b></span><span>Строк по складам <b class="positionCount">'+qty(matches.length)+'</b></span>';
  const totals=new Map();
  if(store)for(const {p,b} of matches){
    const u=unit(p.id);
    if(!u||b.current==null||!b.current)continue;
    totals.set(u,precise((totals.get(u)||0)+b.current));
  }
  const sumText=[...totals].map(([u,n])=>qty(n)+' '+u).join(', ');
  $('stockSummary').innerHTML=`${summary}
    ${sumText?`<span class="stockTotals">Остаток <b>${h(sumText)}</b></span>`:''}
    ${stockFilter==='short'?'<span>Резерв превышает остаток или остаток отрицательный.</span>':''}
    ${stockFilter==='incoming'?'<span>Включены приёмки, оприходования и поступления с других складов.</span>':''}
    ${/WB FBO|Остатки ПАРТИЙ/i.test(store?.name)?'<span class="risk">Данные склада требуют отдельной сверки</span>':''}
    <button class="link" data-action="stockHelp">${icon('info')}Как считаем</button>`;
  return matches;
}
function stockHelp(){
  popup('Как читать остатки',`<p>В режиме «Все склады» у каждого товара отдельная строка на каждом складе, включая нулевые остатки. Числа на фильтрах показывают количество строк с учётом поиска и группы. Для суммарного остатка выбери конкретный склад.</p>
    <p><b>Остаток</b> складывается из количества по отчёту МойСклад и проведённых здесь движений. Черновики его не меняют.</p>
    <p><b>Резерв</b> зафиксирован на момент выгрузки. <b>Ожидается</b> учитывает новые заказы, проведённые приёмки и закрытый недовоз. Ожидаемый товар в остаток не входит.</p>
    <p><b>Свободно</b> — остаток за вычетом резерва, минимум ноль. Отдельно показана нехватка. Для площадок ещё нужна сверка по фабричным партиям.</p>
    <p><b>Ячейки</b> отражают отдельный отчёт по размещению и проведённые движения. Расхождение с итогом склада видно в карточке. Прочерк означает отсутствие данных.</p>
    <p><b>Дней на складе</b> берём из отчёта по выбранному складу, если совпадает количество. Для нового остатка с одной датой прихода считаем дни с этой даты по Москве. Прочерк означает, что срок не подтверждён.</p>
    <small>Снимок остатков от ${h(stockTime())}</small>`);
}
function stockCell(i,v,r){
  const {b,p}=r,u=h(unitName(p.id));
  const number=n=>n==null?'—':qty(n);
  if(i===0)return `<span class="sku">${h(v||'—')}</span>${b.issue?'<small class="risk">'+b.flags.map(f=>issues[f]).join(', ')+'</small>':''}`;
  if(i===1){
    const same=!!p.group&&norm(v)===norm(p.article);
    const title=same?p.group:v;
    const sub=[same?'':p.group,p.code||p.barcodes[0]].filter(Boolean).join(', ');
    return `<button class="link" data-action="stockAt" data-arg="${h(p.id+'/'+r.store.id)}" aria-label="${h([p.article,title,r.store.name].filter(Boolean).join(', '))}">${h(title)}</button><small>${h(sub)}</small>`;
  }
  if(i===2)return `<b class="${v<0?'risk':''}">${number(v)} <span class="uom">${u}</span></b>${b.received?'<small class="gain">+'+qty(b.received)+' приход</small>':''}${b.out?'<small>−'+qty(b.out)+' расход</small>':''}`;
  if(i===4)return `<b class="${v>0?'gain':''}">${number(v)}</b>${b.deficit?'<small class="risk">Не хватает '+qty(b.deficit)+'</small>':''}`;
  if(i===8)return h(v);
  if(i===7)return number(v);
  if(i===6)return b.locations.length?`<span class="place">${h(b.locations[0].cell.name)}${b.locations.length>1?' и ещё '+(b.locations.length-1):''}</span>`:'—';
  return number(v);
}
function stockBreakdown(p,store){
  const b=getBalance(p.id,store),u=h(unitName(p.id));
  const active=stores.get(store);
  const stockValue=(v)=>v==null?'—':qty(v);
  const metrics=[['Остаток',b.current],['Резерв',b.reserve],['Свободно',b.free],['Ожидается',b.inTransit]];
  const other=source.stores.filter(s=>!s.archived&&s.id!==store).map(s=>({s,b:getBalance(p.id,s.id)}))
    .sort((a,z)=>(z.b.free||0)-(a.b.free||0)||(z.b.current||0)-(a.b.current||0));
  const places=b.locations.map(l=>{
    const n=precise(l.initial+l.received);
    const breakdown=stockLots.filter(v=>v.slot===l.cell.id&&v.product===p.id&&v.count>0);
    const parts=breakdown.some(v=>v.batch)?breakdown.map(v=>'<small>'+h(lotText(v.batch))+', '+qty(v.count)+' '+u+'</small>').join(''):'';
    return `<div class="placeLine"><div><b>${h(l.cell.name)}</b>${l.cell.barcode&&l.cell.barcode!==l.cell.name?'<small>'+h(l.cell.barcode)+'</small>':''}</div>
      <div>${l.initial&&l.received?'<small class="'+(l.initial<0?'risk':'')+'">По снимку '+qty(l.initial)+'</small>':''}
      ${parts}${l.items.map(movementLink).join('')}</div><strong class="${n<0?'risk':''}">${qty(n)}</strong></div>`;
  }).join('');
  return `<section class="stockBreak" data-product="${p.id}" data-store="${store}"><div class="row"><h3>${h(active.name)}</h3><small>${u}</small></div>
    <div class="stockMetrics">${metrics.map(([k,v])=>`<div><small>${k}</small><b class="${v<0?'risk':k==='Свободно'&&v>0?'gain':''}">${stockValue(v)}</b></div>`).join('')}</div>
    ${b.deficit?`<p class="risk">Не хватает ${qty(b.deficit)} ${u} с учётом резерва.</p>`:''}
    ${(b.received||b.out)?`<small>На начало ${stockValue(b.initial)} &nbsp; Приход +${qty(b.received)} &nbsp; Расход −${qty(b.out)} &nbsp; Остаток ${stockValue(b.current)}</small>`:''}
    ${b.days!=null?'<p class="stockDays">Дней на складе <b>'+qty(b.days)+'</b></p>':''}
    ${!unit(p.id)?'<p class="risk">В источнике не указана единица измерения.</p>':''}
    ${(b.diff||b.locations.some(l=>l.initial<0))?`<p class="reconcile">Проверь расхождение. По ячейкам ${qty(b.placed)}, по складу ${stockValue(b.current)}.${b.diff?' Разница '+qty(Math.abs(b.diff))+' '+u+'.':''}${b.locations.some(l=>l.initial<0)?' Есть отрицательная запись по ячейке.':''}</p>`:''}
    ${places?'<h3>Размещение</h3>'+places:active.count&&b.current?'<small>Нет размещения в отчёте ячеек.</small>':''}
    ${!p.archived&&unit(p.id)?'<div class="opQuick">'+rights.filter(k=>k==='enter'||b.free>0).map(k=>button('opQuick',operations[k][3],k+'/'+p.id+'/'+store,'link')).join('')+'</div>':''}
    ${button('productMoves','Движения товара',p.id+'/'+store,'link','arrows')}
    ${other.length?`<details class="compare" ${view==='stock'?'open':''}><summary>Другие склады <span class="tabCount">${other.length}</span></summary>
      <div class="whRow"><small>Склад</small><small>Остаток</small><small>Резерв</small><small>Свободно</small><small>Ожид.</small></div>
      ${other.map(({s,b})=>`<div class="whRow">${button('stockAt',s.name,p.id+'/'+s.id,'link')}<span class="${b.current<0?'risk':''}">${stockValue(b.current)}</span><span>${stockValue(b.reserve)}</span><b class="${b.free>0?'gain':b.deficit?'risk':''}">${stockValue(b.free)}</b><span>${stockValue(b.inTransit)}</span></div>`).join('')}
      </details>`:''}
    </section>`;
}
function exportStock(){
  const fields=['Склад','Артикул','Наименование','Код','Штрихкоды','Группа','Ед.','На начало','Приход','Расход','Остаток','Резерв','Свободно','Нехватка','Ожидается','Ячейки и количество','Склад минус ячейки','Причины сверки','Снимок','Дней на складе'];
  const rows=pageRows.map(({p,b,store})=>[store.name,p.article,p.name,p.code,p.barcodes.join(', '),p.group,unit(p.id),
    b.initial,b.received,b.out,b.current,b.reserve,b.free,b.deficit,b.inTransit,
    b.locations.map(l=>l.cell.name+' ('+qty(l.initial+l.received)+')').join(', '),b.diff,b.flags.map(k=>issues[k]).join(', '),stockTime(),b.days]);
  downloadRows(fields,rows,'Остатки_'+(stores.get(selectedStore)?.name||'Все склады').replace(/[^а-яёa-z0-9 -]/gi,'_'));
}

function showCatalog(){
  const footnote={lots:'Показаны остатки с номером партии. Начальные остатки без разбивки по партиям доступны в разделе «Остатки».',
    products:'Остаток на складе «'+h(stores.get(source.main).name)+'». Прочерк означает отсутствие данных.'}[view];
  const editable=view in catalog;
  const warehouse=isOperation(view)||['slots','stock','moves','lots'].includes(view);
  const hint=isOperation(view)?'Номер, товар, партия или адрес':{products:'Товар, код, бренд, цвет или поставщик',companies:'Название или код',stores:'Название склада',slots:'Адрес или штрихкод',moves:'Товар, партия или адрес',lots:'Партия, адрес или приёмка',stock:innerWidth<=660?'Товар, код, партия или ячейка':'Артикул, название, код, партия или ячейка'}[view];
  const op=isOperation(view);
  const saved=op&&savedOperation(view);
  const create=op&&rights.includes(view)?button('opNew',saved?'Продолжить черновик':operations[view][2],'','primary',saved?'edit':'plus'):'';
  const subnav=['stock','lots','moves'].includes(view)?'<div class="stockNav">'+['stock','lots','moves'].map(k=>button('stockNav',sections[k][0],k,k===view?'selected':'',sections[k][1])).join('')+'</div>':'';
  const focusDoc=movementPath&&movementLog.find(d=>docPath(d)===movementPath);
  const filterText=focusDoc?(focusDoc.kind?operations[focusDoc.kind][1]:'Приёмка')+' '+num(focusDoc):
    movementProduct?productLabel(products.get(movementProduct)):'';
  page.innerHTML=(view==='moves'&&filterText?returnLink('stock'):'')+title(sections[view][0],`<div class="titleTools">${button('export','Экспорт CSV','','outline','download')}${create}${editable?button('edit','Добавить '+names[view],'','primary','plus'):''}</div>`)+
    subnav+(filterText?'<div class="activeFilter">'+button('clearMovement',filterText,'','link','close')+'</div>':'')+`<div class="panel records ${view==='stock'?'inventory':''}">${op?'<div id="statusTabs" class="tabs statusTabs"></div>':''}<div class="tools">${searchBox(hint)}
    ${warehouse?'<button id="storeFilter"></button>':''}
    ${op||view==='moves'?periodControl():''}
    ${view==='moves'&&!movementPath?'<button id="moveFilter"></button>':''}
    ${view==='products'?'<button id="kindFilter"></button><button id="photoFilter"></button>':''}
    ${['products','stock'].includes(view)?'<button id="groupFilter"></button>':''}
    ${editable?'<button id="archiveFilter"></button>':''}
    <button data-action="reset" class="link" hidden id="reset">Сбросить</button>
    <small id="count" aria-live="polite"></small></div>${view==='stock'?'<div id="stockModes"></div><div id="issueModes" hidden></div><div id="stockSummary"></div>':''}<div id="grid"></div></div>
    ${footnote?`<p class="footnote">${footnote}</p>`:''}`;
  wireSearch(paintRows);
  if(view==='moves'&&!movementPath)combo('moveFilter','Документ',[['','Все документы'],['supply','Приёмки'],...Object.keys(operations).map(k=>[k,operations[k][0]])],movementType,k=>{movementType=k;refreshRows()});
  if(warehouse)combo('storeFilter','Склад',[['','Все склады'],...source.stores.filter(s=>!s.archived||archived).map(s=>[s.id,s.name])],selectedStore,k=>{
    if(view==='stock'&&sortKey===8&&k){sortKey=-1;direction=0}
    selectedStore=k;issueFilter='';refreshRows();
  });
  if(editable)combo('archiveFilter','Статус',[['','Активные'],['arch','Архив']],archived?'arch':'',k=>{archived=!!k;refreshRows()});
  if(view==='products'){
    combo('photoFilter','Фото',[['','Все фото'],['has','С фото'],['multi','Несколько фото'],['none','Без фото']],photoFilter,k=>{photoFilter=k;refreshRows()});
    combo('kindFilter','Тип',[['','Все типы'],['product','Товары'],['variant','Модификации'],['service','Услуги'],['blank','Без артикула'],['countries','Сверить страну'],['labelCheck','Проверить текст FBO'],['missingUnit','Без единицы'],['label','С этикеткой FBO'],['bulky','КГТ']],listFilter,k=>{listFilter=k;refreshRows()});
  }
  if(['stock','products'].includes(view)){
    combo('groupFilter','Группа',[['','Все группы'],...productGroups(),['__none','Без группы']],groupFilter,k=>{groupFilter=k;refreshRows()});
  }
  paintRows();
}
function productGroups(){
  return [...new Set(source.products.map(p=>p.group).filter(Boolean))].sort(addressSort.compare);
}

function lots(){return stockLots.filter(g=>g.batch&&g.count>0)}
const originNo=id=>opIndex.get(id)?.number||docNo(id.slice(1));
function catalogRows(){
  const all=(key)=>source[key].filter(x=>!!x.archived===archived);
  const match=store=>!selectedStore||store===selectedStore;
  if(isOperation(view))return operationRows();
  if(view==='lots') return [['Фабричная партия','Товар','Склад','Адрес','Остаток','Ед.','Приходы'],lots().map((g,i)=>{
    const sid=slots.get(g.slot)?.store||g.slot;
    return {id:i,product:g.product,keys:[...productKeys(products.get(g.product)),products.get(g.product).name,place(g.slot).barcode],store:sid,
      cells:[g.batch,productLabel(products.get(g.product)),stores.get(sid).name,place(g.slot).name,g.count,unitName(g.product),Object.keys(g.origins).map(originNo).join(', ')]};
  }).filter(r=>match(r.store))];
  if(view==='products')return [['Артикул','Наименование','Код','Штрихкоды','Остаток','Ед.'],all('products')
    .filter(p=>!photoFilter||(photoFilter==='none'?!photoIds(p.id).length:photoIds(p.id).length>=(photoFilter==='multi'?2:1)))
    .filter(p=>(!listFilter||(listFilter==='blank'?!p.article:listFilter==='countries'?countryIssue(p.spec):
      listFilter==='labelCheck'?p.spec?.label&&!labelCountry(p.spec):listFilter==='missingUnit'?!unit(p.id):listFilter==='label'?!!p.spec?.label:listFilter==='bulky'?!!p.spec?.bulky:p.kind===listFilter))&&(!groupFilter||(p.group||'__none')===groupFilter))
    .map(p=>({id:p.id,cells:[p.article,p.name,p.code,p.barcodes.join(', '),p.kind==='service'?null:getBalance(p.id).current,unit(p.id)]}))];
  if(view==='stock')return stockRows();
  if(view==='companies') return [['Организация','Код','Заказы поставщику'],all('companies').map(c=>({id:c.id,cells:[c.name,c.code,source.orders.filter(o=>o.supplier===c.id).length]}))];
  if(view==='stores')return [['Склад','Активных ячеек'],all('stores').map(s=>({id:s.id,cells:[s.name,s.count]}))];
  if(view==='slots')return [['Адрес','Штрихкод','Склад'],all('slots').filter(s=>match(s.store)).map(s=>({id:s.id,cells:[s.name,s.barcode,stores.get(s.store).name]}))];
  return [['Документ','Дата','Товар','Партия','Склад','Адрес','Изменение','Ед.','Было','Стало'],movementLog
    .filter(d=>withinPeriod(d)&&(!movementPath||docPath(d)===movementPath)&&(!movementType||movementType===(d.kind||'supply')))
    .flatMap(d=>d.items.filter(i=>(!movementProduct||movementProduct===i.product)&&match(i.store||orders.get(d.order).store)).map(i=>{
      const a=d.kind?(i.qty>0?d.target:d.source):null;
      const type=d.kind?operations[d.kind][1]:'Приёмка';
      return {id:docPath(d),product:i.product,type,keys:[i.barcode,...productKeys(products.get(i.product)),products.get(i.product).name,type,d.actor,d.status,d.note],
        cells:[num(d),d.created,i.label||pastProduct(d,i.product),d.historical?'':lotText(i.batch),i.warehouse||a?.warehouse||pastStore(d),
          d.historical?i.address:a?.name||pastSlot(d,i.slot),i.qty,unitName(i.product),i.before,i.after]};
    }))];
}
function sortColumn(index){
  const key=Number(index);direction=key!==sortKey?1:direction===1?-1:direction===-1?0:1;
  sortKey=key;refreshRows();
}
function paintRows(){
  let [heads,rows]=catalogRows();
  const terms=searchTerms(query);
  pageRows=ranked(rows,terms,row=>{
    if(row.entry)return row.entry;
    if(['moves','lots'].includes(view)){
      return entryFor(row.cells,[...row.cells.filter(v=>typeof v==='string'),...(row.keys||[])]);
    }
    const key=view+'|'+row.id;
    if(!searchCache.has(key))searchCache.set(key,view==='products'?productSearch(products.get(row.id)):
      entryFor(row.cells,row.cells.filter(v=>typeof v==='string')));
    return searchCache.get(key);
  });
  if(isOperation(view)){
    statusTabs(pageRows.map(r=>r.d));
    if(opFilter)pageRows=pageRows.filter(r=>statusKey(r.d)===opFilter);
  }
  if(view==='stock')pageRows=filterStock(pageRows);

  page.querySelector('[data-action="export"]').disabled=!pageRows.length;
  if(direction)pageRows.sort((a,b)=>{
    const time=r=>r.cells[1].slice(0,10).split('.').reverse().join('')+r.cells[1].slice(10);
    if((isOperation(view)||view==='moves')&&sortKey===1)return direction*time(a).localeCompare(time(b));
    const x=a.cells[sortKey],y=b.cells[sortKey];
    if(x==null||x===''||y==null||y==='')return Number(x==null||x==='')-Number(y==null||y==='');
    return direction*(typeof x==='number'&&typeof y==='number'?x-y:addressSort.compare(x,y));
  });
  $('count').textContent='Найдено '+qty(pageRows.length);
  $('reset').hidden=!(query||period||photoFilter||opFilter||movementProduct||movementType||movementPath||stockFilter||archived||listFilter||groupFilter||direction||selectedStore!==(view==='stock'?source.main:''));
  pageIndex=Math.min(pageIndex,Math.max(0,Math.ceil(pageRows.length/limit)-1));
  const start=pageIndex*limit,slice=pageRows.slice(start,start+limit);
  const cell=(i,v,r)=>{
    const primary=i===(['products','stock'].includes(view)?1:0);
    const missing=v===''||v==null;
    if(r.d)return operationCell(i,v,r.d,heads[i]);
    if (view==='moves'&&i===0)return '<td data-caption="Документ">'+button('detail',v,r.id,'link')+'<small>'+h(r.type)+'</small></td>';
    if(view==='moves'&&i===6)return '<td class="numeric '+(v>0?'gain':'risk')+'" data-caption="Изменение">'+signed(v)+'</td>';
    let value=view==='stock'?stockCell(i,v,r):missing?'—':primary?button('detail',v,r.id,'link'):typeof v==='number'?qty(v):h(v);
    if(view==='products'&&i===1){
      const p=products.get(r.id),line=specLine(p);
      if(line)value+='<small class="skuSummary">'+h(line)+'</small>';
      if(countryIssue(p.spec))value+='<small class="risk">Сверить страну</small>';
      else if(p.spec?.label&&!labelCountry(p.spec))value+='<small class="risk">Проверить текст FBO</small>';
    }
    const pid=i===1&&['products','stock'].includes(view)?r.id:
      (view==='moves'&&i===2||view==='lots'&&i===1)?r.product:null;
    return `<td data-caption="${h(heads[i])}" class="${typeof v==='number'?'numeric':missing?'absent':''}">${pid?withPhoto(pid,value):value}</td>`;
  };
  const columns=heads.map((_,i)=>i);
  // Keep the warehouse next to the product without changing sort keys or stock cell types.
  if(view==='stock'&&!selectedStore)columns.splice(2,0,columns.pop());
  const hideColumns=new Set();
  if(view==='moves'&&slice.length){
    for(const i of [3,8,9])if(pageRows.every(r=>r.cells[i]==null||r.cells[i]===''))hideColumns.add(i);
  }
  const content=slice.length?`<div class="tableWrap"><table class="list"><thead><tr>${columns.map(i=>{
    const t=heads[i];
    if(hideColumns.has(i))return '';
    const dir=sortKey===i?direction:0;
    return `<th aria-sort="${dir>0?'ascending':dir<0?'descending':'none'}">${button('sortColumn',t,i,'sort',dir?'down':'sort')}</th>`;
  }).join('')}</tr></thead><tbody>${slice.map(r=>`<tr data-row="${h(r.id)}" ${view==='stock'?'data-store="'+h(r.store.id)+'"':''}>${columns.map(i=>hideColumns.has(i)?'':cell(i,r.cells[i],r)).join('')}</tr>`).join('')}</tbody></table></div>`:
    empty(isOperation(view)&&!query&&!selectedStore&&!opFilter&&!period?'Документов пока нет.':view==='lots'&&!lots().length?'Нет остатков с указанной партией.':view==='moves'&&!movementLog.length?'Движений пока нет.':archived&&!query?'В архиве пока нет записей.':'Нет совпадений. Измени запрос или фильтр.');
  $('grid').innerHTML=content+pager(pageRows.length);sizePicker();
  const scroller=$('grid').querySelector('.tableWrap');
  if(scroller)scroller.onscroll=()=>scroller.classList.toggle('shift',scroller.scrollLeft>0);
}
function pastProduct(d,id){return d.labels?.products[id]||productLabel(products.get(id))}
function pastSlot(d,id){return d.labels?.slots[id]||slots.get(id).name}
function pastStore(d){return d.labels?.store||stores.get(orders.get(d.order).store).name}
function pastSupplier(d){return d.labels?.supplier||supplier(orders.get(d.order))}

const specLabels={
  description:'Описание',country:'Страна',supplier:'Поставщик',unit:'Единица измерения',
  vat:'НДС',weight:'Вес, кг',volume:'Объём, м³',bulky:'КГТ',label:'Этикетка FBO',
  length:'Длина',width:'Ширина',height:'Высота',material:'Состав',goods:'Товар',
  origin:'Страна производства',lot:'Партия в карточке',brand:'Бренд',color:'Основной цвет',
  size:'Размер',external:'Внешний код'
};
const measures=['weight','volume','length','width','height'];
const hasValue=v=>v!==undefined&&v!==null&&v!=='';
const priceNames=()=>Object.entries(source.cardOptions?.prices||{});
const priceTitle=title=>title.replace(/^ООО "ЛУКДЕКОР" /,'');
const vatText=v=>v==='parent'?'Из группы':v==='off'?'Без НДС':v+'%';
const priceText=n=>(n/100).toFixed(2).replace('.',',');
const vendorName=id=>companies.get(id)?.name||source.cardOptions?.suppliers[id];
function specText(p,key){
  const v=p.spec?.[key];
  if(!hasValue(v))return '';
  if(key==='supplier')return vendorName(v)||'Поставщик недоступен';
  if(key==='vat')return vatText(v);
  if(key==='bulky')return v?'Да':'Нет';
  return measures.includes(key)?String(v).replace('.',','):String(v);
}
let countryNames=new Map();
function labelCountry(s){
  if(!s?.label)return '';
  for(const line of s.label.trim().split('\n').reverse()){
    const value=fold(line.trim().replace(/^страна(?: производства)?\s*:\s*/i,''));
    if(countryNames.has(value))return countryNames.get(value);
  }
  return '';
}
function countryIssue(s){
  if(!s)return '';
  const a=fold(s.country),b=fold(s.origin);
  const last=labelCountry(s),c=fold(last);
  const fields=a&&b&&a!==b;
  const label=c&&(a&&a!==c||b&&b!==c);
  if(!fields&&!label)return '';
  return [fields?'Страна и страна производства различаются.':'',label?'На этикетке FBO указано «'+last+'». Сверь страну перед печатью.':''].filter(Boolean).join(' ');
}
function specLine(item){
  const s=item.spec||{};
  return [s.description,s.brand,s.color,s.size].filter(v=>v&&v!==item.name).join(', ');
}
function productInfo(item){
  const s=item.spec||{}, parent=products.get(source.cardOptions?.parents[item.id]);
  const pair=k=>[specLabels[k],specText(item,k)];
  const fields=keys=>keys.map(pair).filter(([,v])=>hasValue(v));
  const facts=rows=>`<dl class="skuFacts">${rows.map(([k,v])=>`<div><dt>${h(k)}</dt><dd>${h(hasValue(v)?v:'—')}</dd></div>`).join('')}</dl>`;
  const block=(title,rows)=>rows.length?`<h3>${h(title)}</h3>${facts(rows)}`:'';
  const issue=countryIssue(s)||(s.label&&!labelCountry(s)?'Страну в этикетке FBO не удалось определить. Сверь текст перед печатью.':''), prices=priceNames().filter(([k])=>hasValue(s.prices?.[k]));
  return `<div class="skuDetails">
    ${issue?'<p class="skuAlert">'+h(issue)+'</p>':''}
    ${facts([['Артикул',item.article],['Код',item.code],['Группа',item.group],pair('unit'),
      ...(parent?[['Базовый товар',parent.name],pair('size')]:[]),...fields(['supplier','country','vat']),
      ['Штрихкоды',item.barcodes.join(', ')]])}
    ${block('Характеристики',fields(['goods','brand','color','material','origin','lot']))}
    ${block('Размеры и хранение',fields(['length','width','height','weight','volume','bulky']))}
    ${s.label?'<h3>Этикетка FBO</h3><div class="skuLabel">'+h(s.label)+'</div>':''}
    ${prices.length?`<details class="skuSection"><summary>Цены, ₽${icon('down')}</summary>${facts(prices.map(([k,v])=>[priceTitle(v),priceText(s.prices[k])]))}</details>`:''}
    ${s.external?'<small class="skuExternal">Внешний код '+h(s.external)+'</small>':''}
    ${item.note?'<h3>Комментарий</h3><p class="skuDescription">'+h(item.note)+'</p>':''}
    ${item.updated&&!(item.local&&item.version===1)?'<small>Обновлено '+h(item.updated)+', '+h(item.actor)+'</small>':''}
  </div>`;
}
function showProduct(item,stock,controls){
  const initial=!!stock&&view!=='products';
  const tabs=stock?`<div class="skuTabs"><button type="button" aria-controls="skuInfo">Карточка</button>
    <button type="button" aria-controls="skuBalance">Остатки</button></div>`:'';
  const type={product:'Товар',variant:'Модификация',service:'Услуга'}[item.kind];
  popup(item.name,`<div class="skuView">
    <div class="skuHead"><div><span>${type}${item.article&&item.article!==item.name?', '+h(item.article):''}</span>${item.archived?badge('В архиве','amber'):''}${item.spec?.description?'<p class="skuDescription">'+h(item.spec.description)+'</p>':''}</div>${productPhotos(item.id)}</div>
    ${tabs}<div id="skuInfo">${productInfo(item)}</div><div id="skuBalance">${stock}</div>
    ${controls?'<div class="actions cardActions">'+controls+'</div>':''}</div>`);
  function select(balance){
    $('skuInfo').hidden=balance;$('skuBalance').hidden=!balance;
    for(const el of dialog.querySelectorAll('.skuTabs button')){
      el.setAttribute('aria-pressed',String(balance===(el.getAttribute('aria-controls')==='skuBalance')));
    }
    dialog.scrollTop=0;
  }
  for(const el of dialog.querySelectorAll('.skuTabs button'))el.onclick=()=>select(el.getAttribute('aria-controls')==='skuBalance');
  select(initial);
}
function specChanges(before,after){
  const lines=[];
  const change=(name,a,b)=>{if(a!==b)lines.push([name,(a||'—')+' → '+(b||'—')])};
  for(const [key,name] of Object.entries(specLabels))change(name,specText(before,key),specText(after,key));
  for(const [key,name] of priceNames()){
    const value=p=>hasValue(p.spec?.prices?.[key])?priceText(p.spec.prices[key])+' ₽':'';
    change(priceTitle(name),value(before),value(after));
  }
  return lines;
}
function exportProducts(){
  const items=pageRows.map(r=>products.get(r.id));
  const keys=Object.keys(specLabels).filter(k=>k!=='unit'&&items.some(p=>hasValue(p.spec?.[k])));
  // Keep the general purpose export free of commercial prices.
  const heads=[...catalogRows()[0],'Группа',...keys.map(k=>specLabels[k]),'Комментарий','Проверка страны'];
  downloadRows(heads,items.map((p,i)=>[...pageRows[i].cells,p.group,...keys.map(k=>specText(p,k)),p.note,countryIssue(p.spec)]),'Номенклатура');
}

function card(id,storeOverride){
  const location=storeOverride||(view==='stock'?(selectedStore||cardStore):source.main);
  if(view==='stock')cardStore=location;
  const s=storeOverride||view==='stock'?'products':view;
  const item=source[s].find(r=>r.id===id);
  let pairs=[],extra='';
  if(s==='products'){
    if(item.kind!=='service'){
      extra=stockBreakdown(item,location);
    }
  }else if(s==='stores'){
    pairs=[['Активных ячеек',String(item.count)]];
    if(!item.archived)extra='<div class="relatedLinks">'+go('slots/'+id,'Посмотреть ячейки')+go('stock/'+id,'Остатки склада')+'</div>';
  }else if(s==='slots'){
    pairs=[['Штрихкод',item.barcode],['Склад',stores.get(item.store).name]];
    const content=source.products.filter(p=>!p.archived&&ledger.get(stockKey(p.id,item.store))?.locations.has(id));
    extra=content.map(p=>{
      const line=ledger.get(stockKey(p.id,item.store)).locations.get(id);
      return `<div class="linehead">${button('openStock',productLabel(p),p.id+'/'+item.store,'link')}<b>${qty(line.initial+line.received)} ${h(unitName(p.id))}</b></div>`+
        line.items.map(movementLink).join('');
    }).join('')||'<p>В ячейке нет зарегистрированных остатков.</p>';
  }else{
    pairs=[['Код',item.code]];
    extra=source.orders.filter(o=>o.supplier===id).map(o=>documentLink('showOrder',o.id,'Заказ '+o.number,'от '+date(o.date))).join('');
  }
  if(item.note)pairs.push(['Комментарий',item.note]);
  if(item.updated)pairs.push(['Обновлено',item.updated+', '+item.actor]);
  const controls=(s!==view&&view!=='stock')?'':button('historyItem','История',id,'link')+button('archiveItem',item.archived?'Восстановить':'В архив',id,'outline')+
    (!item.archived?button('edit','Изменить',id,'primary','edit'):'');
  if(s==='products')return showProduct(item,extra,controls);
  popup(item.name,(item.archived?badge('В архиве','amber'):'')+details(pairs)+extra+`<div class="actions cardActions">${controls}</div>`);
}
const editSection=()=>view==='stock'?'products':view;
function catalogHistory(section,history){
  const product=section==='products';
  const fields={name:'Название',barcode:'Штрихкод',barcodes:'Штрихкоды',code:'Код',article:'Артикул',note:'Комментарий',group:'Группа',store:'Склад',archived:'В архиве'};
  const cell=(r,k)=>k==='store'?stores.get(r[k])?.name:k==='archived'?(r[k]?'Да':'Нет'):Array.isArray(r[k])?r[k].join(', '):r[k]||'';
  const entries=history.map(({record:r,actor,changed},i)=>{
    const previous=history[i+1]?.record;
    // The oldest product is the baseline (snapshot or manual creation), never an edit.
    if(product&&!previous)return '';
    const stamp=h([actor,changed].filter(Boolean).join(', '));
    if(!previous)return `<p><b>${stamp}</b></p>${h(r.name)}`;
    const diff=[];
    for(const [key,label] of Object.entries(fields)){
      const a=cell(previous,key),b=cell(r,key);
      if(a!==b)diff.push([label,(a||'—')+' → '+(b||'—')]);
    }
    if(product)diff.push(...specChanges(previous,r));
    if(!diff.length)return '';
    return `<article><b>${stamp}</b>${details(diff)}</article>`;
  }).join('');
  return entries?`<section class="timeline">${entries}</section>`:empty('Изменений пока нет.');
}
async function historyItem(id){
  const trigger=dialog.querySelector('[data-action="historyItem"]');
  if(!trigger||trigger.disabled)return;
  const section=editSection();
  const current=()=>dialog.open&&dialog.contains(trigger);
  trigger.disabled=true;
  trigger.textContent='Загрузка…';
  $('issue').textContent='';
  let history;
  try{
    history=await api('changes/'+section+'/'+id);
    if(!Array.isArray(history)||!history.length||history.some(row=>row.record?.id!==id))
      throw new Error('Не удалось получить историю. Попробуй ещё раз.');
  }catch(error){
    if(current()){
      fail(error);
      $('issue').scrollIntoView({block:'nearest'});
    }
    return;
  }finally{
    trigger.disabled=false;
    trigger.textContent='История';
  }
  if(!current())return;
  // Restore the same warehouse, tab, expanded fields and scroll position.
  const content=[...dialog.childNodes],scroll=dialog.scrollTop;
  popup('История изменений',catalogHistory(section,history)+
    '<div class="actions"><button type="button" class="outline" id="backToCard">К карточке</button></div>');
  $('backToCard').onclick=()=>{
    dialog.replaceChildren(...content);
    dialog.scrollTop=scroll;
    trigger.focus({preventScroll:true});
  };
  $('backToCard').focus({preventScroll:true});
}
function inputField(label,id,value='',required=false,max=128){
  return `<div><label for="${id}">${label}${required?' *':''}</label><input id="${id}" maxlength="${max}" value="${h(value)}" ${required?'required':''}></div>`;
}
function productEditor(item,uuid){
  const s=item.spec||{}, options=source.cardOptions, existing=!!item.id;
  const field=(key,max=350)=>inputField(specLabels[key],'spec-'+key,s[key],false,max);
  const group=(title,body,open=true)=>`<details class="skuSection" ${open?'open':''}><summary>${title}${icon('down')}</summary>${body}</details>`;
  const choice=(id,title)=>`<div><label for="${id}">${title}</label><button type="button" id="${id}"></button></div>`;
  const memo=(key,rows,max)=>`<div class="wide"><label for="spec-${key}">${specLabels[key]}</label><textarea id="spec-${key}" rows="${rows}" maxlength="${max}"></textarea></div>`;
  const decimal=(id,label,value,locked=false)=>`<div><label for="${id}">${h(label)}</label>
    <input id="${id}" value="${h(value)}" inputmode="decimal" maxlength="22" ${locked?'readonly':''}></div>`;
  const measure=k=>decimal('spec-'+k,specLabels[k],specText(item,k));
  const parent=products.get(options?.parents[item.id]);
  const prices=priceNames().map(([key,name])=>decimal('price-'+key,priceTitle(name),
    hasValue(s.prices?.[key])?priceText(s.prices[key]):'',!options.editPrices)).join('');
  popup(existing?'Изменить карточку':'Новый товар',`<form id="editor" class="skuEdit" autocomplete="off">
    <div class="skuGrid">
      <div class="wide">${inputField('Наименование','iName',item.name,true,350)}</div>
      ${parent?'<div><label>Базовый товар</label><p>'+h(parent.name)+'</p></div>'+field('size'):''}
      ${inputField('Артикул','iArticle',item.article,false,160)}${inputField('Код','iCode',item.code)}
      ${existing?'':choice('iType','Тип')}
      ${inputField('Группа','iGroup',item.group,false,350)}
      ${choice('spec-unit','Единица измерения')}
      <div class="${existing?'wide':''}"><label for="iCodes">Штрихкоды</label><textarea id="iCodes" rows="2" placeholder="По одному в строке">${h((item.barcodes||[]).join('\n'))}</textarea></div>
    </div>
    ${group('Общие данные',`<div class="skuGrid">${memo('description',2,20000)}
      ${field('country')}${choice('spec-supplier','Поставщик')}${choice('spec-vat','НДС')}${field('external')}</div>`)}
    ${group('Характеристики',`<div class="skuGrid">${field('goods')}${field('brand')}${field('color')}${field('origin')}
      ${field('lot')}${field('material',4000)}</div>
      <small>Партия в карточке не меняет партии в ячейках.</small>`)}
    ${group('Размеры и хранение',`<div class="skuGrid dimensions">${measures.slice(2).map(measure).join('')}
      ${measure('weight')}${measure('volume')}
      <label class="bulky"><input id="spec-bulky" type="checkbox" ${s.bulky?'checked':''}>КГТ</label></div>`)}
    <div id="skuWarn" class="skuAlert" aria-live="polite" hidden></div>
    ${memo('label',7,10000)}
    ${prices?group('Цены, ₽','<div class="skuGrid">'+prices+'</div>',false):''}
    <label for="iNote">Комментарий</label><textarea rows="2" id="iNote" maxlength="500"></textarea>
    <div class="actions">${button('close','Отмена')}<button type="submit" class="primary">${existing?'Сохранить':'Создать'}</button></div>
  </form>`);
  const form=$('editor');
  form.querySelector('.actions').prepend($('issue'));
  const el=k=>$('spec-'+k);
  $('iNote').value=item.note||'';
  el('description').value=s.description||'';el('label').value=s.label||'';
  if(!existing)combo('iType','Тип',[['product','Товар'],['service','Услуга']],'product');
  autocomplete($('iGroup'),productGroups().map(v=>[v,v]));
  for(const key of ['country','origin','brand','color','goods','material']){
    const base=options?.[key==='origin'?'country':key]||[];
    const names=new Set([...base,...source.products.map(p=>p.spec?.[key]).filter(Boolean)]);
    autocomplete(el(key),[...names].sort(addressSort.compare).map(v=>[v,v]));
  }
  const available=[...companies.values()].filter(c=>!c.archived||c.id===s.supplier).map(c=>[c.id,c.name]);
  available.push(...Object.entries(options?.suppliers||{}));
  combo('spec-supplier','Поставщик',[['','Не указан'],...available.sort((a,b)=>addressSort.compare(a[1],b[1]))],s.supplier||'');
  const currentUnit=existing?unit(item.id):'шт';
  const units=[...new Set(['шт','рул','упак','кг','м','м2','пог. м',...(options?.unit||[]),currentUnit])].filter(Boolean);
  combo('spec-unit','Единица измерения',[...(currentUnit?[]:[['','Выбери единицу']]),...units],currentUnit);
  if(currentUnit&&options?.lockedUnits?.includes(item.id)){
    el('unit').disabled=true;
    el('unit').insertAdjacentHTML('afterend','<small class="unitHint">Единица закреплена остатками или документами</small>');
  }
  const rates=[...new Set(['parent','off','0','5','7','10','20','22',s.vat])].filter(Boolean);
  combo('spec-vat','НДС',[['','Не указан'],...rates.map(k=>[k,vatText(k)])],s.vat||'');
  function checkCountry(){
    const issue=countryIssue({country:el('country').value,origin:el('origin').value,label:el('label').value});
    $('skuWarn').textContent=issue;$('skuWarn').hidden=!issue;
  }
  form.addEventListener('input',checkCountry);
  checkCountry();
  function invalid(input,message){
    const section=input.closest('details');
    if(section)section.open=true;
    input.setAttribute('aria-invalid','true');
    input.focus();input.scrollIntoView({block:'center'});
    throw new Error(message);
  }
  function number(input,money){
    const value=input.value.trim().replace(',','.');
    if(!value)return null;
    const ok=money?/^\d{1,10}(\.\d{1,2})?$/:/^(?:\d+|\d*\.\d{1,9})$/;
    if(!ok.test(value)||(!money&&Number(value)>1e9))
      invalid(input,money?'Укажи цену в рублях, до двух цифр после запятой.':'Укажи неотрицательное число, например 0,95.');
    if(!money)return Number(value);
    const [rub,kop='']=value.split('.');
    return Number(rub)*100+Number(kop.padEnd(2,'0'));
  }
  function changedSpec(){
    const patch=existing?{}:{bulky:el('bulky').checked};
    for(const key of Object.keys(specLabels)){
      const input=el(key);
      if(!input)continue;
      const v=measures.includes(key)?number(input,false):key==='bulky'?input.checked:input.value;
      const old=s[key]??(key==='bulky'?false:measures.includes(key)?null:'');
      if(v===old||typeof old==='string'&&v===old.replace(/\r\n?/g,'\n'))continue;
      const value=typeof v==='string'&&!['label','description'].includes(key)?v.trim():v;
      if(value!==old)patch[key]=value;
    }
    if(options?.editPrices)for(const [key] of priceNames()){
      const n=number($('price-'+key),true);
      if(n!==(s.prices?.[key]??null))(patch.prices??={})[key]=n;
    }
    return patch;
  }
  form.addEventListener('input',e=>{
    e.target.removeAttribute('aria-invalid');
    $('issue').textContent='';
  });
  form.onkeydown=e=>{
    if(e.key==='Enter'&&e.target.matches('input')&&!e.ctrlKey&&!e.metaKey)e.preventDefault();
  };
  form.onsubmit=e=>{
    e.preventDefault();closeChoices();
    transact(form,async()=>{
      const text=k=>$(k).value.trim();
      if(!text('iName'))invalid($('iName'),'Укажи наименование.');
      const spec=changedSpec();
      const record={section:'products',id:uuid,version:item.version||0,kind:item.kind||text('iType'),
        name:text('iName'),article:text('iArticle'),code:text('iCode'),group:text('iGroup'),
        barcodes:text('iCodes').split(/[,;\n]+/).map(v=>v.trim()).filter(Boolean),note:text('iNote'),spec};
      if(!existing&&!spec.unit&&record.kind!=='service')invalid(el('unit'),'Выбери единицу измерения.');
      if(existing&&!Object.keys(spec).length&&['name','code','article','barcodes','group','note'].every(k=>
        JSON.stringify(record[k])===JSON.stringify(item[k]??'')))return card(item.id);
      await saveRecord(record,!existing);
    });
  };
  guardForm(form);$('iName').focus({preventScroll:true});
}

function edit(id){
  const section=editSection(),item=source[section].find(x=>x.id===id)||{};
  const isProduct=section==='products',isSlot=section==='slots',isCompany=section==='companies';
  const name=({products:'Наименование',stores:'Название склада',slots:'Адрес',companies:'Название организации'})[section];
  const title=id?'Изменить '+names[section]:({products:'Новый товар',companies:'Новый контрагент',stores:'Новый склад',slots:'Новая ячейка'})[section];
  const uuid=id||crypto.randomUUID();
  if(isProduct)return productEditor(item,uuid);
  popup(title,`<form id="editor" autocomplete="off">
    ${isSlot?'<label for="iStore">Склад *</label><button id="iStore"></button>':''}
    ${inputField(name,'iName',item.name,true,350)}
    ${isCompany?inputField('Код','iCode',item.code):''}
    ${isSlot?inputField('Штрихкод ячейки','iBarcode',item.barcode,false,120):''}
    <label for="iNote">Комментарий</label><textarea rows="2" id="iNote" maxlength="500">${h(item.note)}</textarea>
    <div class="actions">${button('close','Отмена')}<button type="submit" class="primary">${id?'Сохранить':'Создать'}</button></div></form>`);
  const form=$('editor');
  if(isSlot)combo('iStore','Склад',source.stores.filter(s=>!s.archived).map(s=>[s.id,s.name]),item.store||selectedStore||source.main);
  form.onsubmit=e=>{
    e.preventDefault();
    transact(form,async()=>{
      const field=k=>$(k)?.value.trim()||'';
      const record={id:uuid,version:item.version||0,section,name:field('iName'),note:field('iNote'),code:field('iCode'),barcode:field('iBarcode'),store:field('iStore')};
      if(!record.name)throw new Error('Заполни поле «'+name+'».');
      await saveRecord(record,!id);
    });
  };
  guardForm(form);$('iName').focus();
}
function guardForm(form){
  form.oninput=()=>form.dataset.dirty='1';
}
function dismiss(){
  if(busy)return;
  const form=dialog.querySelector('form[data-dirty="1"]');
  if(form && !form.querySelector('.discard')){
    form.insertAdjacentHTML('beforeend',`<div class="discard">Изменения не сохранены. ${button('discard','Закрыть без сохранения','','link')}</div>`);
    form.querySelector('.discard').scrollIntoView({block:'nearest'});return;
  }
  if(!form)dialog.close();
}
function archiveItem(id){
  const section=editSection(),r=source[section].find(x=>x.id===id);
  popup(r.archived?'Восстановить запись?':'Переместить в архив?',`<p>${h(r.name)}</p><p>${r.archived?'Карточка вернётся в активный список.':'Карточка останется в истории и исчезнет из активного списка.'}</p><form id="archiveForm"><div class="actions">${button('detail','Назад',id,'outline')}<button class="primary">${r.archived?'Восстановить':'В архив'}</button></div></form>`);
  $('archiveForm').onsubmit=e=>{
    e.preventDefault();transact(e.target,async()=>{
      const allowed=['id','name','code','article','version','group','barcodes','kind','barcode','store','note'];
      await saveRecord({...Object.fromEntries(allowed.filter(k=>r[k]!=null).map(k=>[k,r[k]])),section,archived:!r.archived},false,true);
    });
  };
}
async function saveRecord(record,isNew,archiveOnly=false){
  applyState(await api('catalog',record));
  dialog.close();
  if(isNew){
    archived=false;query=record.name;listFilter='';photoFilter='';groupFilter='';pageIndex=0;
    if(view==='slots')selectedStore=record.store;
  }
  showCatalog();
  if(archiveOnly)return fail(new Error(record.archived?'Запись в архиве':'Запись восстановлена'));
  card(record.id);
  const status=document.createElement('span');
  status.className='badge green';
  status.setAttribute('role','status');
  const anchor=dialog.querySelector('.skuHead>div>span')||dialog.querySelector('.row');
  anchor.after(status);
  status.textContent=isNew?'Карточка создана':'Изменения сохранены';
  setTimeout(()=>status.remove(),4000);
}
async function transact(form,fn){
  if(busy)return;
  busy=true;
  const submit=form.querySelector('button.primary');
  if(submit)submit.disabled=true;
  if($('issue'))$('issue').textContent='';
  try{await fn()}catch(error){fail(error);if(!form.classList.contains('skuEdit'))$('issue')?.scrollIntoView({block:'nearest'})}
  finally{busy=false;if(submit)submit.disabled=false}
}
function autocomplete(el,rows){
  el.setAttribute('aria-autocomplete','list');el.setAttribute('aria-controls','choices');
  const show=()=>{if(choiceTarget!==el)choices(el,rows,'',v=>{el.value=v;el.form?.dispatchEvent(new Event('input'))},true)};
  el.addEventListener('blur',()=>{if(choiceTarget===el)closeChoices()});
  el.addEventListener('click',show);
  el.addEventListener('input',show);
  el.addEventListener('keydown',e=>{if(e.key==='ArrowDown'&&el!==choiceTarget){e.preventDefault();show()}});
}

function downloadRows(heads,rows,name) {
  const quote = v => {
    if(typeof v==='number')return String(v).replace('.',',');
    const text = String(v ?? '');
    return '"' + (/^\s*[-+=@]/.test(text) ? "'" : '') + text.replaceAll('"','""') + '"';
  };
  const csv = [heads,...rows].map(r=>r.map(quote).join(';')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\uFEFF'+csv],{type:'text/csv;charset=utf-8'}));
  link.download = 'ЛУКДЕКОР_'+name+'.csv';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),5000);
}
function detail(id) {
  if (view==='lots') {
    const g=lots()[Number(id)];
    const origins=Object.entries(g.origins).map(([id,n])=>originLink(id,n,g.product)).join('');
    const changes=events.flatMap(d=>d.kind==='move'||d.kind==='loss'?d.items.filter(i=>i.slot===g.slot&&i.product===g.product&&i.batch===g.batch).map(item=>movementLink({d,item})):[]).join('');
    return popup('Партия '+g.batch,details([['Товар',productLabel(products.get(g.product))],['Адрес',place(g.slot).name],['Остаток',qty(g.count)+' '+unitName(g.product)]])+productPhotos(g.product)+'<h3>Источники остатка</h3>'+origins+(changes?'<h3>Перемещения и расход</h3>'+changes:''));
  }
  if (view==='moves') return follow(id);
  if (isOperation(view))return openOperation(id);
  return card(id);
}
function activeLine() { return order.lines.find(l=>l.id===chosen); }
function remaining(l) { return available(order,true).get(l.id); }
function readDraft(o){
  const value=JSON.parse(sessionStorage.getItem(prefs('draft-'+o.id))||'null');
  return value?.revision===docs.filter(d=>d.order===o.id).length ? value : null;
}
function saveDraft(){sessionStorage.setItem(prefs('draft-'+order.id),JSON.stringify(draft))}
function begin(o,line){
  order=o;
  const revision=docs.filter(d=>d.order===o.id).length;
  const saved=readDraft(o);
  const old=JSON.parse(sessionStorage.getItem(prefs('draft-'+o.id))||'null');
  if(!openQty(o)&&!old){
    const done=docs.find(d=>d.order===o.id);
    if(done)return navigate('posted/'+done.id,true);
  }
  draft=saved||{serial:source.serial,order:o.id,revision,items:[],shortages:[],request:crypto.randomUUID()};
  draft.serial=source.serial;
  chosen=line && available(order,true).get(line)>0 && !draft.shortages.includes(line) ? line : '';
  renderReceipt();
  if(!saved&&old&&(old.items.length||old.shortages.length)){
    popup('Заказ уже изменён',`<p>Сверь прежний черновик с проведёнными документами. Позиции не добавлены повторно.</p>
      ${old.items.map(i=>`<p>${h(i.barcode)}, ${h(i.batch)}, ${h(i.address)}, ${qty(i.qty)}</p>`).join('')}
      ${old.shortages.map(id=>`<p>Отметка о недовозе по позиции ${h(productLabel(products.get(o.lines.find(l=>l.id===id).product)))}</p>`).join('')}
      ${docs.filter(d=>d.order===o.id).map(d=>receiptLink(d,d.created)).join('')}
      <div class="actions">${button('close','Понятно','','primary')}</div>`);
  }
}
function renderReceipt() {
  const left = available(order,true);
  const original = available(order);
  const gap = draft.shortages.reduce((sum,id)=>sum+left.get(id),0);
  const lineRow = l => {
    const p=products.get(l.product), count=original.get(l.id)-left.get(l.id);
    const closed = draft.shortages.includes(l.id);
    const action=`<button class="item ${l.id===chosen?'picked':''}" data-action="line" data-arg="${l.id}" ${!left.get(l.id)||closed?'disabled':''}>
     <span class="itemLabel"><strong>${h(productLabel(p))}</strong><small>${h(p.barcodes[0])}</small></span>
     <span>${count ? badge('+'+qty(count),'green') : ''}${closed ? badge('Недовоз '+qty(left.get(l.id)), 'amber') : ''}</span>
     <span class="num">${!left.get(l.id)||closed?'Готово':qty(left.get(l.id))+' '+h(unitName(l.product))}</span>${icon('next')}</button>`;
    return photoIds(p.id).length?'<div class="linePhoto">'+photoButton(p.id)+action+'</div>':action;
  };
  page.innerHTML = `<div class="row">${go('inbox','← Приёмки')}${badge('Черновик','amber')}</div>`+
   title('Заказ '+order.number)+
   `<div class="orderMeta">${h(supplier(order))}, ${date(order.date)}, ${h(stores.get(order.store).name)}</div>
    <div class="split"><section class="panel lines"><div class="panelTitle"><h2>Позиции заказа</h2><small>Осталось принять</small></div>${order.lines.map(lineRow).join('')}</section>
    <section class="panel form" id="receiveForm"></section></div>
    <section class="panel basket"><div class="panelTitle"><h2>К проведению</h2><strong>${h(draftAmount())}</strong></div>
      ${draft.items.map((r,i)=>`<div class="itemEntry"><div><b>${h(productLabel(products.get(order.lines.find(l=>l.id===r.line).product)))}</b>
       <small>Партия ${h(r.batch)}, ячейка ${h(slots.get(r.slot).name)}</small></div><b>+${qty(r.qty)} ${h(unitName(order.lines.find(l=>l.id===r.line).product))}</b>
       <button class="iconBtn" data-action="remove" data-arg="${i}" aria-label="Убрать из черновика">${icon('close')}</button></div>`).join('') || empty('Выбери позицию заказа или отсканируй товар.')}
      ${draft.shortages.map(id=>`<div class="itemEntry warningLine"><div><b>${h(productLabel(products.get(order.lines.find(l=>l.id===id).product)))}</b>
      <small>Недовоз закроет остаток строки</small></div><b>${qty(left.get(id))} ${h(unitName(order.lines.find(l=>l.id===id).product))}</b>
      <button class="iconBtn" data-action="unskip" data-arg="${id}" aria-label="Убрать отметку о недовозе">${icon('close')}</button></div>`).join('')}
      <div class="draftNote"><label for="receiptNote">Комментарий</label><textarea id="receiptNote" rows="2" maxlength="500">${h(draft.note)}</textarea></div>
      <div class="bottomBar"><span>${gap && !draft.items.length ? 'Для приёмки нужен хотя бы один полученный товар' : gap ? 'Недовоз '+h(amountText(order.lines,l=>l.product,l=>draft.shortages.includes(l.id)?left.get(l.id):0)) : [...left.values()].some(n=>n>0)?'Остальные позиции останутся открытыми':'Все позиции приняты'}</span>
      <button data-action="confirm" class="primary" ${draft.items.length?'':'disabled'}>${icon('check')}Провести приёмку</button></div>
    </section>`;
  $('receiptNote').oninput=e=>{draft.note=e.target.value;draft.request=crypto.randomUUID();saveDraft()};
  renderForm();
}
function renderForm() {
  const l=activeLine(), p=l ? products.get(l.product) : null;
  const options=source.slots.filter(s=>!s.archived && s.store===order.store);
  const hint=options.find(s=>!s.local) || options[0];
  $('receiveForm').innerHTML=`<h2>${p ? h(productLabel(p)) : 'Сканирование товара'}</h2>
    ${p?productPhotos(p.id):''}<form id="receive" autocomplete="off">
      <label for="barcode">Штрихкод товара</label>
      <div class="field">${icon('scan')}<input id="barcode" placeholder="Сканируй или введи код" required>
      ${p?button('fillcode','Подставить','','link'):''}</div>
      ${p?`<small>Штрихкод в заказе ${h(p.barcodes.join(', '))}</small><small>Сверь код на упаковке и укажи фактическое количество.</small>
      <div class="pair"><div><label for="quantity">Количество, ${h(unitName(l.product))}</label>
      <input id="quantity" type="number" min="1" max="${remaining(l)}" step="1" placeholder="Из ${remaining(l)}" required inputmode="numeric"></div>
      <div><label for="batch">Фабричная партия</label><input id="batch" maxlength="60" placeholder="Номер на упаковке" required></div></div>
      <label for="address">Ячейка размещения</label>
      <div class="field">${icon('shelves')}<input id="address" placeholder="Адрес или штрихкод" required></div>
      <div class="suggestion">${hint?'Выбрать '+button('suggest',hint.name,hint.name,'link'):'Добавь ячейку на этом складе перед приёмкой.'}</div>
      <label class="check" id="shortBlock" hidden><input type="checkbox" id="short"><span id="shortLabel"></span></label>
      <div id="error" role="alert"></div><button class="primary wide" type="submit">${icon('plus')}Добавить в приёмку</button>
      ${button('skipLine','Не привезли оставшиеся '+qty(remaining(l))+' '+unitName(l.product),'','link missing')}` :
      `<div id="error" role="alert"></div><button type="submit" class="outline wide">Найти в заказе</button>`}
    </form>`;
  $('receive').onsubmit=event=>{event.preventDefault();addItem();};
  $('barcode').onkeydown=e=>{
    if (e.key!=='Enter') return;
    e.preventDefault();
    if (!l) return matchScan();
    if (!p.barcodes.includes($('barcode').value.trim())) return fieldError('Штрихкод не совпал. Проверь выбранную позицию.');
    $('quantity').select();
  };
  if (!p) return;
  $('quantity').oninput=()=>{
    const diff=remaining(l)-Number($('quantity').value);
    $('shortBlock').hidden=!(diff>0 && diff<remaining(l));
    $('short').checked=false;
    $('shortLabel').textContent='Зафиксировать недовоз '+qty(diff)+' '+unitName(l.product)+'. Остаток строки закроется.';
  };
  autocomplete($('address'),options.map(s=>[s.name,s.name,s.barcode]));
  for (const [here,next] of [['quantity','batch'],['batch','address']]) {
    $(here).onkeydown=e=>{ if (e.key==='Enter') {e.preventDefault();$(next).focus();} };
  }
}
function fieldError(message) {
  $('error').textContent=message;
}
function matchScan() {
  const code=$('barcode').value.trim();
  const left=available(order,true);
  const found=order.lines.filter(l=>left.get(l.id)>0 && !draft.shortages.includes(l.id) && products.get(l.product).barcodes.includes(code));
  if (found.length!==1) return fieldError(found.length?'Код встречается в нескольких строках. Выбери строку заказа.':'В открытых позициях такого штрихкода нет.');
  selectLine(found[0].id);
  $('barcode').value=code;
  $('quantity').select();
}
function unfinished(){
  return view==='receive'&&['barcode','quantity','batch','address'].some(k=>$(k)?.value.trim());
}
function confirmLeave(fn){
  popup('Строка ещё не добавлена',`<p>Уже добавленные позиции останутся в черновике в этой вкладке. Введённые поля текущей строки будут очищены.</p><div class="actions">${button('close','Вернуться','','outline')}${button('leaveLine','Продолжить без строки','','primary')}</div>`);
  actions.leaveLine=()=>{dialog.close();fn()};
}
function selectLine(id,allowed=false) {
  if(chosen===id)return;
  if(chosen&&!allowed&&unfinished())return confirmLeave(()=>selectLine(id,true));
  chosen=id;
  renderReceipt();
  if (innerWidth<=850) $('receiveForm').scrollIntoView({block:'start'});
  $('barcode').focus({preventScroll:true});
}
function addItem() {
  const line=activeLine();
  if (!line) return matchScan();
  const barcode=$('barcode').value.trim(), address=$('address').value.trim();
  const count=Number($('quantity').value), batch=$('batch').value.trim();
  if (!products.get(line.product).barcodes.includes(barcode)) return fieldError('Чужой штрихкод. Сверь артикул и повтори скан.');
  if (!Number.isInteger(count) || count<1 || count>remaining(line)) return fieldError('Проверь количество по заказу.');
  if (!batch) return fieldError('Укажи номер фабричной партии.');
  const found=source.slots.filter(s=>!s.archived && s.store===order.store && [s.name,s.barcode].some(c=>c && norm(c)===norm(address)));
  if (found.length!==1) return fieldError('Ячейка не найдена на складе приёмки. Проверь адрес.');
  draft.items.push({line:chosen,barcode,qty:count,batch,slot:found[0].id,address:found[0].name});
  if ($('short').checked && remaining(line)>0) draft.shortages.push(chosen);
  chosen='';
  draft.request=crypto.randomUUID();
  saveDraft();
  renderReceipt();
  document.querySelector('.basket').scrollIntoView({block:'nearest'});
}
function checkPost() {
  if (chosen || $('barcode').value.trim()) {
    popup('Есть незавершённая позиция',`<p>В документ попадут только добавленные строки. Сейчас в нём ${h(draftAmount())}</p>
      <div class="actions">${button('close','Вернуться')}${button('onlyAdded','Только добавленные','','primary')}</div>`);
    return;
  }
  confirmAdded();
}
function confirmAdded() {
  const gaps=draft.shortages.map(id=>{
    const line=order.lines.find(l=>l.id===id);
    return `<p class="warn">Недовоз ${h(productLabel(products.get(line.product)))}, ${qty(remaining(line))} ${h(unitName(line.product))}</p>`;
  });
  popup('Провести приёмку?',`<p>Заказ ${h(order.number)}, ${h(supplier(order))}</p>
    ${draft.items.map(i=>`<p><b>${h(productLabel(products.get(order.lines.find(l=>l.id===i.line).product)))}, +${qty(i.qty)} ${h(unitName(order.lines.find(l=>l.id===i.line).product))}</b><small>Партия ${h(i.batch)}, ячейка ${h(slots.get(i.slot).name)}</small></p>`).join('')}
    ${gaps.join('')}${draft.note?.trim()?'<p>'+h(draft.note)+'</p>':''}<p>Остаток изменится только здесь. В МойСклад документ не отправится.</p>
    <div class="actions">${button('close','Назад') }${button('post','Подтвердить','','primary','check')}</div>`);
}
async function post() {
  if (busy) return;
  busy=true;
  const submit=dialog.querySelector('[data-action="post"]');
  submit.disabled=true;
  try {
    const result=await api('receipts', draft);
    applyState(result);
    sessionStorage.removeItem(prefs('draft-'+order.id));
    reviewState.status[5]='';
    navigate('posted/'+result.id);
  } finally {
    busy=false;
    submit.disabled=false;
  }
}
function showPosted(d) {
  const o=orders.get(d.order);
  const gap=Object.values(d.shortages).reduce((a,b)=>a+b,0);
  const ref='supply/'+d.id;
  page.innerHTML=returnLink('history')+docHeader(ref,'Приёмка '+docNo(d.id),d.created,d)+
   `<p class="orderMeta">Заказ ${h(o.number)}, ${h(pastSupplier(d))}, ${h(pastStore(d))}</p>
    <div class="result">${icon('check')}<div><b>Принято ${h(receiptAmount(d))}${gap?', недовоз '+h(gapAmount(d)):''}</b>
      <small>Документ сохранён. По заказу осталось принять ${h(orderAmount(o,available(o)))}</small></div></div>
    <div class="panel posted"><div class="panelTitle"><h2>Движение по складу</h2>${button('print','Распечатать','','outline','print')}</div>
     <div class="tableWrap"><table><thead><tr><th>Товар</th><th>Партия</th><th>Ячейка</th><th>Было</th><th>Приход</th><th>Стало</th></tr></thead>
     <tbody>${d.items.map(r=>`<tr data-row><td>${withPhoto(r.product,`${button('openStock',pastProduct(d,r.product),r.product+'/'+o.store,'link')}<b class="printSku">${h(pastProduct(d,r.product))}</b><small>${h(r.barcode)}, ${h(unitName(r.product))}</small>`)}</td>
     <td>${h(r.batch)}</td><td>${h(pastSlot(d,r.slot))}</td><td>${qty(r.before)}</td><td class="gain">+${qty(r.qty)}</td><td><b>${qty(r.after)}</b></td></tr>`).join('')}</tbody></table></div>
     ${Object.entries(d.shortages).map(([key,n])=>`<p class="warn">Недовоз по позиции ${h(pastProduct(d,o.lines.find(l=>l.id===key).product))}, ${qty(n)} ${h(unitName(o.lines.find(l=>l.id===key).product))}</p>`).join('')}
     </div>${docFooter(ref,d)}<div class="actions">${button('protocol','Протокол','','outline','file')}${go('inbox','К приёмкам','primary')}</div>`;
  bindStatus(ref,d);
}
// A draft belongs to this operator and tab. Reuse its UUID after a timeout.
// A selected address (or product) sets the expectation, never the scan.
let opDraft=null,opReturn=null;
const opKey=k=>prefs('draft-op-'+k);
function savedOperation(kind){
  const saved=JSON.parse(sessionStorage.getItem(opKey(kind))||'null');
  if(saved&&opIndex.has(saved.id)){
    sessionStorage.removeItem(opKey(kind));return null;
  }
  return saved;
}
function keepOp(){
  sessionStorage.setItem(opKey(view),JSON.stringify(opDraft));
}
function capturePoint(){
  const wrap=page.querySelector('.tableWrap');
  return {route,query,period,selectedStore,pageIndex,stockFilter,issueFilter,groupFilter,listFilter,photoFilter,opFilter,archived,sortKey,direction,
    movementPath,movementProduct,movementType,scroll:wrap?.scrollTop,left:wrap?.scrollLeft,y:scrollY,
    product:dialog.open?dialog.querySelector('.stockBreak')?.dataset.product:'',store:dialog.querySelector('.stockBreak')?.dataset.store,
    top:dialog.scrollTop,previous:opReturn};
}
function follow(path){
  const prev=capturePoint();
  history.replaceState({point:prev,user:who},'','#'+route);
  history.pushState({user:who},'','#'+path);
  navigate(path,true,prev);
}
function openOperation(id){follow(view+'/'+id)}
function returnLink(fallback){
  const key=opReturn?.route.split('/')[0];
  const text=opReturn?.product?'К товару':key&&opReturn.route.includes('/')&&isOperation(key)?'К документу':
    sections[key]?.[0]||sections[fallback]?.[0]||'К приёмкам';
  return button('opBack',text,fallback,'link','back');
}
function restorePoint(saved){
  navigate(saved.route,true,saved.previous);
  ({query,period=null,selectedStore,pageIndex,stockFilter,issueFilter,groupFilter,listFilter,photoFilter,opFilter,archived,sortKey,direction,movementPath,movementProduct,movementType}=saved);
  if($('search')){
    if(['inbox','history','supply'].includes(view))showInbox();else showCatalog();
    const wrap=page.querySelector('.tableWrap');
    if(wrap){wrap.scrollTop=saved.scroll||0;wrap.scrollLeft=saved.left||0}
  }
  window.scrollTo(0,saved.y||0);
  if(saved.product&&products.has(saved.product)){
    card(saved.product,saved.store);
    dialog.scrollTop=saved.top||0;
  }
}
function backToList(fallback){
  if(opReturn)history.back();
  else navigate(fallback||view);
}
window.addEventListener('popstate',e=>{
  if(!source||!who)return;
  if(e.state?.user===who&&e.state.point)return restorePoint(e.state.point);
  const path=location.hash.slice(1);
  navigate(Object.hasOwn(sections,path.split('/')[0])?path:HOME_ROUTE,true,e.state?.user===who?e.state.previous:null);
});
function addrList(store,sending=false){
  const s=stores.get(store);
  if(!s||s.archived)return [];
  if(!s.count)return [s];
  const cells=source.slots.filter(c=>!c.archived&&c.store===store);
  if(sending&&source.plainStores?.includes(store)&&stockLots.some(l=>l.slot===store&&l.count>0))cells.unshift(s);
  return cells;
}
const codeOf=c=>c?.barcode||c?.name||'';
function newAddress(store,slot=''){
  const list=addrList(store);
  return {store,slot:slot||(list.length===1?list[0].id:''),scan:''};
}
function startOp(pid='',store=source.main){
  if(!rights.includes(view))return fail(new Error('Нет права на эту операцию.'));
  const saved=JSON.parse(sessionStorage.getItem(opKey(view))||'null');
  opDraft=savedOperation(view);
  if(saved&&opIndex.has(saved.id))return navigate(view+'/'+saved.id,true,opReturn);
  if(!opDraft){
    const locations=pid?getBalance(pid,store).locations.filter(l=>l.initial+l.received>0&&(!stores.get(store).count||l.cell.id!==store||source.plainStores?.includes(store))):[];
    const slot=locations.length===1&&view!=='enter'?locations[0].cell.id:'';
    opDraft={id:crypto.randomUUID(),kind:view,serial:source.serial,receipts:docs.length,sequence:source.operations.length,
      source:view==='enter'?null:newAddress(store,slot),target:view==='loss'?null:newAddress(store),
      reason:'',note:'',lines:[],expected:pid,barcode:'',batch:'',quantity:'',picked:false};
  }
  if(opDraft.serial!==source.serial||opDraft.receipts!==docs.length||opDraft.sequence!==source.operations.length){
    opDraft.recheck=true;
    opDraft.serial=source.serial;opDraft.receipts=docs.length;opDraft.sequence=source.operations.length;
    for(const side of ['source','target']){
      const a=opDraft[side];
      if(a)a.scan='';
    }
    keepOp();
  }
  renderOp();
}
function checkedAddress(a){
  if(!a||!a.scan.trim())return null;
  const c=place(a.slot);
  if(!c||c.archived||stores.get(a.store)?.archived||(c.store||c.id)!==a.store||
      (c.id===a.store&&stores.get(a.store).count&&(a!==opDraft.source||!source.plainStores?.includes(a.store)||!stockLots.some(l=>l.slot===a.store&&l.count>0))))return null;
  return a.scan.trim()===codeOf(c)?c:null;
}
function resetOpLine(){
  Object.assign(opDraft,{expected:'',barcode:'',quantity:'',batch:'',picked:false});
}
function opError(message,id){
  const field=$(id);
  const el=field?.closest('.opBlock')?.querySelector('.opAlert')||$('opProblem');
  el.textContent=message;
  if(field){field.focus();field.select?.()}
  el.scrollIntoView({block:'nearest'});
}
function opAddress(side,label){
  return `<div class="opBlock" id="${side}Block"><h3>${label}</h3>
    <div class="opPair"><div><label for="${side}Store">Склад</label><button id="${side}Store"></button></div>
      <div><label for="${side}Slot">Адрес</label><button id="${side}Slot"></button></div></div>
    <label for="${side}Scan">Скан адреса</label>
    <div class="field">${icon('scan')}<input id="${side}Scan" maxlength="350" enterkeyhint="next" autocomplete="off" autocapitalize="none" spellcheck="false"></div>
    <small id="${side}Hint"></small><div class="opAlert" role="alert"></div></div>`;
}
function setupAddress(side){
  const a=opDraft[side],end=side==='target'&&view==='move';
  const fixed=!end&&opDraft.lines.length>0;
  const ready=!end||opDraft.lines.length>0;
  const store=$(side+'Store'),slot=$(side+'Slot'),scan=$(side+'Scan'),hint=$(side+'Hint');
  const cells=addrList(a.store,side==='source');
  const options=cells.map(c=>[c.id,c.name,c.barcode]);
  const select=k=>{
    if(fixed)return;
    opDraft[side]=newAddress(k);
    if(side==='source'&&opDraft.reason==='Утилизация брака')opDraft.reason='';
    if(!end){resetOpLine();if(view==='move')opDraft.target.scan=''}
    keepOp();renderOp(end&&!opDraft[side].slot?'targetSlot':side+'Scan');
  };
  combo(store.id,'Склад',source.stores.filter(s=>!s.archived).map(s=>[s.id,s.name]),a.store,select);
  combo(slot.id,end?'Выбери ячейку':'По скану',options,a.slot,k=>{
    if(fixed)return;
    opDraft[side]=newAddress(a.store,k);
    if(!end){const wanted=opDraft.expected;resetOpLine();opDraft.expected=wanted}
    keepOp();renderOp(side+'Scan');
  });
  store.disabled=fixed;
  slot.disabled=fixed||options.length===1;
  scan.value=a.scan;
  scan.disabled=!ready||(!a.slot&&end);
  function update(){
    const c=place(a.slot);
    const valid=checkedAddress(a);
    scan.closest('.field').classList.toggle('correct',!!valid);
    hint.textContent=valid?'Подтверждено, '+valid.name:!ready?'Сначала добавь товары.':
      end&&!a.slot?'Выбери адрес, затем отсканируй его.':c?'Код адреса '+codeOf(c):'Сканируй код ячейки на выбранном складе.';
    scan.placeholder=valid?'':c?'Ожидается '+codeOf(c):'Штрихкод ячейки';
    if(!end){
      const locked=fixed&&!!valid;
      scan.readOnly=locked;
      if(locked)scan.tabIndex=-1;
    }
  }
  scan.oninput=()=>{
    const previous=a.slot;
    a.scan=scan.value.trim();
    if(!fixed&&!end&&a.auto){a.slot='';slot.querySelector('span').textContent='По скану'}
    if(!end&&!fixed&&!a.slot){
      const match=cells.filter(c=>codeOf(c)===a.scan);
      if(match.length===1&&!cells.some(c=>codeOf(c)!==a.scan&&codeOf(c).startsWith(a.scan))){
        a.slot=match[0].id;a.auto=true;
        slot.querySelector('span').textContent=match[0].name;
      }
    }
    $(side+'Block').querySelector('.opAlert').textContent='';
    if(side==='source'&&previous!==a.slot){opDraft.picked=false;opDraft.batch='';opLine()}
    keepOp();update();
  };
  scan.onkeydown=e=>{
    if(e.key!=='Enter')return;
    e.preventDefault();
    if(!end&&!a.slot){
      const found=cells.filter(c=>codeOf(c)===a.scan);
      if(found.length===1){a.slot=found[0].id;keepOp();return renderOp('opCode')}
    }
    if(!checkedAddress(a))return opError('Код не совпадает с адресом. Повтори скан.',scan.id);
    if(end)$('opFinish').focus();
    else {delete a.auto;keepOp();renderOp('opCode')}
  };
  update();
}
function lineLots(pid){
  const a=opDraft.source;
  if(!a)return [];
  return stockLots.filter(l=>l.slot===a.slot&&l.product===pid&&l.count>0)
    .map(l=>({...l,remaining:precise(l.count-total(opDraft.lines.filter(i=>i.product===pid&&i.batch===l.batch)))}))
    .filter(l=>l.remaining>0);
}
function lineLimit(pid,batch){
  const a=opDraft.source;
  if(!a)return 10000000;
  const b=getBalance(pid,a.store), lot=lineLots(pid).find(l=>l.batch===batch);
  const placed=b.locations.find(l=>l.cell.id===a.slot);
  const taken=total(opDraft.lines.filter(i=>i.product===pid));
  const max=Math.min(lot?.remaining||0,(b.free||0)-taken,(placed?placed.initial+placed.received:0)-taken);
  return Math.max(0,source.fractionalUnits.includes(unit(pid))?precise(max):Math.floor(precise(max)));
}
function matchOpProduct(showError=true){
  const code=opDraft.barcode;
  const matches=source.products.filter(p=>!p.archived&&p.kind!=='service'&&p.barcodes.includes(code));
  const manual=!code&&products.get(opDraft.expected);
  const p=manual&&!manual.archived&&manual.kind!=='service'?manual:matches.length===1?matches[0]:null;
  let message='';
  if(!p)message=code?'Такого штрихкода нет среди активных товаров.':'Выбери товар или отсканируй штрихкод.';
  else if(opDraft.expected&&opDraft.expected!==p.id)message='Штрихкод не совпадает с выбранным товаром.';
  else if(!unit(p.id))message='Сначала сверь единицу измерения.';
  else if(opDraft.source&&!lineLots(p.id).length)message='Этого товара нет по адресу или весь остаток уже добавлен.';
  if(message){
    if(showError)opError(message,'opCode');
    return null;
  }
  return p;
}
function checkStart(){
  const side=view==='enter'?'target':'source';
  const a=opDraft[side];
  if(!a.slot&&a.scan){
    const found=addrList(a.store,side==='source').filter(c=>codeOf(c)===a.scan);
    if(found.length===1){a.slot=found[0].id;keepOp()}
  }
  if(!checkedAddress(a)){
    opError('Отсканируй правильный адрес выбранного склада.',side+'Scan');return false;
  }
  return true;
}
function opLine(){
  const gain=view==='enter',a=opDraft.source;
  const code=$('opCode'),lot=$('opBatch'),n=$('opQty'),info=$('opAvailable');
  const offered=a?.slot?new Set(stockLots.filter(l=>l.slot===a.slot&&l.count>0).map(l=>l.product)):null;
  const items=source.products.filter(p=>!p.archived&&p.kind!=='service'&&unit(p.id)&&(!offered||offered.has(p.id)));
  const options=items.map(p=>{
    const b=a&&getBalance(p.id,a.store);
    const available=a?.slot?Math.min((b.free||0)-total(opDraft.lines.filter(l=>l.product===p.id)),total(lineLots(p.id).map(l=>({qty:l.remaining})))):b?.free;
    const info=[a?'Свободно '+qty(Math.max(0,available||0))+' '+unitName(p.id):'',p.code,p.barcodes[0],
      a&&!a.slot?b.locations.filter(l=>l.initial+l.received>0).map(l=>l.cell.name).join(', '):''].filter(Boolean);
    return [p.id,[p.article,p.name===p.article?'':p.name].filter(Boolean).join(', '),[...new Set(info)].join(', '),available];
  });
  if(a)options.sort((x,y)=>(y[3]>0)-(x[3]>0));
  combo('opProduct','Выбери товар',options,opDraft.expected,key=>{
    resetOpLine();opDraft.expected=key;
    if(a&&!a.slot&&!a.scan){
      const locations=getBalance(key,a.store).locations.filter(l=>l.initial+l.received>0&&(!stores.get(a.store).count||l.cell.id!==a.store||source.plainStores?.includes(a.store)));
      if(locations.length===1)a.slot=locations[0].cell.id;
    }
    keepOp();
    const first=gain?'target':'source';
    renderOp(!checkedAddress(opDraft[first])?first+'Scan':gain||lineLots(key).length>1?'opBatch':'opQty');
  });
  code.value=opDraft.barcode;
  n.value=opDraft.quantity;
  if(gain){lot.value=opDraft.batch;lot.oninput=()=>{opDraft.batch=lot.value;keepOp()}}
  function present(){
    const p=(opDraft.barcode||opDraft.expected)&&matchOpProduct(false);
    const picked=p||products.get(opDraft.expected);
    const identity=p&&opDraft.barcode?[p.article,p.name===p.article?'':p.name].filter(Boolean).join(', '):'';
    $('opIdentified').innerHTML=picked?withPhoto(picked.id,'<small>'+h(identity||picked.barcodes[0]||'')+'</small>'):'';
    n.inputMode=p&&source.fractionalUnits.includes(unit(p.id))?'decimal':'numeric';
    $('opUom').textContent=p?', '+unit(p.id):'';
    const possible=p?lineLots(p.id):[];
    if(!gain){
      if(possible.length===1){opDraft.batch=possible[0].batch;opDraft.picked=true}
      if(!possible.some(l=>l.batch===opDraft.batch))opDraft.picked=false;
      combo('opBatch','Выбери партию',possible.map((l,k)=>[String(k),lotText(l.batch)+' ('+qty(l.remaining)+' '+unitName(p.id)+')']),
        opDraft.picked?String(possible.findIndex(l=>l.batch===opDraft.batch)):'',key=>{
          opDraft.batch=possible[Number(key)].batch;opDraft.picked=true;keepOp();present();n.focus();
        });
      lot.disabled=possible.length<2;
    }
    info.textContent='';
    if(a&&opDraft.expected&&!p&&!opDraft.barcode){
      const places=getBalance(opDraft.expected,a.store).locations.filter(l=>l.initial+l.received>0);
      info.textContent=places.length?'Доступные адреса: '+places.map(l=>l.cell.name).join(', '):'В этом складе нет доступных адресов.';
    }
    if(p&&a){
      const b=getBalance(p.id,a.store),left=opDraft.picked?lineLimit(p.id,opDraft.batch):null;
      info.textContent=(left==null?'Выбери партию':'Доступно '+qty(left)+' '+unitName(p.id))+
        (b.reserve?', резерв склада '+qty(b.reserve):'')+(b.diff?'. Есть расхождение по ячейкам.':'');
      info.classList.toggle('risk',left===0||!!b.diff);
    }
  }
  code.oninput=()=>{
    opDraft.barcode=code.value.trim();
    if(!gain){opDraft.batch='';opDraft.picked=false}
    $('opLine').querySelector('.opAlert').textContent='';
    present();keepOp();
  };
  code.onkeydown=e=>{
    if(e.key!=='Enter')return;
    e.preventDefault();
    if(!checkStart()||!matchOpProduct())return;
    present();
    if(gain||!opDraft.picked){lot.focus();if(!gain)lot.click()}else n.select();
  };
  lot.onkeydown=gain?e=>{if(e.key==='Enter'){e.preventDefault();n.select()}}:lot.onkeydown;
  n.oninput=()=>{opDraft.quantity=n.value;keepOp()};
  n.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();addOpLine()}};
  present();
}
function addOpLine(){
  if(!checkStart())return;
  const p=matchOpProduct();
  if(!p)return;
  const d=opDraft,batch=d.batch.trim(),n=Number(d.quantity.replace(',','.'));
  if(d.source?!d.picked:!batch)return opError('Укажи фабричную партию.','opBatch');
  const fractional=source.fractionalUnits.includes(unit(p.id));
  if(!(fractional?/^\d+(?:[.,]\d{1,3})?$/:/^\d+$/).test(d.quantity)||n<=0||n>10000000)
    return opError(fractional?'Количество от 0,001 до 10 000 000, до трёх знаков после запятой.':'Введи целое количество от 1 до 10 000 000.','opQty');
  const max=lineLimit(p.id,batch);
  if(n>max)return opError('Можно взять '+qty(max)+' '+unitName(p.id)+' с учётом резерва и добавленных строк.','opQty');
  if(d.lines.length>=500)return opError('В документе уже 500 строк.','opQty');
  d.lines.push({product:p.id,barcode:d.barcode,manual:!d.barcode,qty:n,batch});
  if(view==='move')d.target.scan='';
  resetOpLine();keepOp();renderOp('opCode');
}

function renderOp(focus){
  const d=opDraft,gain=view==='enter',move=view==='move';
  const first=gain?'target':'source';
  const hasLines=!!d.lines.length;
  const amount=receiptAmount({items:d.lines});
  page.innerHTML=returnLink(view)+
    title(operations[view][2],button('opClear','Сбросить','','link'))+
    `<div class="split opEditor">
      <section class="panel">
        ${opAddress(first,gain?'Куда оприходовать':'Откуда взять')}
        <div class="opBlock" id="opLine">
          <div class="row"><h3>Товар</h3>${button('opClearLine','Очистить строку','','link')}</div>
          <button type="button" id="opProduct"></button>
          <label for="opCode">Или сканируй штрихкод</label>
          <div class="field">${icon('scan')}<input id="opCode" autocomplete="off" autocapitalize="none" maxlength="150" enterkeyhint="next"></div>
          <div id="opIdentified"></div>
          <div class="opPair lotPair"><div><label for="opBatch">Фабричная партия</label>
            ${gain?'<input id="opBatch" maxlength="60" autocomplete="off" enterkeyhint="next">':'<button id="opBatch"></button>'}
          </div><div><label for="opQty">Кол-во<span id="opUom"></span></label>
            <input id="opQty" inputmode="numeric" maxlength="12" enterkeyhint="done" autocomplete="off">
          </div></div>
          <small id="opAvailable" aria-live="polite"></small>
          <div class="opAlert" role="alert"></div>
          ${button('opAdd','Добавить в документ','','outline wide','plus')}
        </div>
      </section>
      <section class="panel opCart">
        <div class="panelTitle"><h2>${move?'В погрузчике':'В документе'}</h2><b>${hasLines?h(amount):''}</b></div>
        ${hasLines?d.lines.map((i,j)=>`<div class="itemEntry">${withPhoto(i.product,`<div><b>${h(productLabel(products.get(i.product)))}</b>
            <small>${i.barcode?h(i.barcode)+', ':''}${h(i.batch?'партия '+i.batch:lotText(''))}</small></div>`)}
            ${button('opEdit',qty(i.qty)+' '+unitName(i.product),j,'link','edit')}
            <button class="iconBtn" aria-label="Убрать строку ${j+1}" data-action="opRemove" data-arg="${j}">${icon('close')}</button></div>`).join(''):
          '<p class="opEmpty">Подтверди адрес, выбери товар и укажи количество.</p>'}
        ${move?opAddress('target','Куда переместить'):''}
        <div class="opBlock opFinal">
          ${move?'':'<label for="opReason">Основание</label><button id="opReason"></button>'}
          <label for="newStatus">Статус</label><button id="newStatus"></button>
          <label for="opNote">Комментарий</label>
          <input id="opNote" maxlength="500" value="${h(d.note)}" autocomplete="off">
          <div class="opAlert" id="opProblem" role="alert"></div>
          ${d.recheck?'<p class="opCaution">Обновились складские данные. Сверь строки и повтори скан адресов.</p>':''}
          <button class="primary wide" id="opFinish" data-action="opConfirm" ${hasLines?'':'disabled'}>${operations[view][3]}${hasLines?' '+h(amount):''}</button>
        </div>
      </section>
    </div>`;
  page.querySelector('.opEditor').addEventListener('input',e=>{
    const alert=e.target.closest('.opBlock')?.querySelector('.opAlert');
    if(alert)alert.textContent='';
  });
  setupAddress(first);
  if(move)setupAddress('target');
  else combo('opReason','Выбери основание',reasons[view].filter(r=>r!=='Утилизация брака'||d.source.store===source.defectStore),d.reason,k=>{
    $('opProblem').textContent='';d.reason=k;keepOp();if(k==='Другое основание')$('opNote').focus();
  });
  combo('newStatus','Статус',stateChoices(view),d.status||'',k=>{d.status=k;keepOp()});
  $('opNote').oninput=e=>{d.note=e.target.value;keepOp()};
  opLine();
  if(focus)$(focus)?.focus();
  else if(innerWidth>850)$(checkedAddress(d[first])?'opCode':first+'Scan').focus({preventScroll:true});
}
function changeOpLine(arg,edit){
  const d=opDraft;
  if(edit&&(d.barcode||d.quantity||d.expected||d.batch))return opError('Сначала добавь или очисти текущую строку.','opCode');
  const [i]=d.lines.splice(Number(arg),1);
  if(edit)Object.assign(d,{expected:i.product,barcode:i.barcode,batch:i.batch,picked:true,quantity:String(i.qty)});
  if(view==='move')d.target.scan='';
  keepOp();renderOp(edit?'opQty':'opCode');
}
function confirmOp(){
  const d=opDraft;
  if(!d.lines.length||!checkStart())return;
  if(d.barcode||d.quantity||d.expected||d.batch)return opError('Сначала добавь или очисти текущую строку.','opCode');
  if(view==='move'){
    if(!checkedAddress(d.target))return opError('Выбери и отсканируй адрес назначения.',d.target.slot?'targetScan':'targetSlot');
    if(d.source.slot===d.target.slot)return opError('Исходный и конечный адрес совпадают.','targetSlot');
  }else if(!d.reason)return opError('Укажи основание.','opReason');
  if(d.reason==='Другое основание'&&!d.note.trim())return opError('Опиши основание операции.','opNote');
  const placeText=a=>[stores.get(a.store).name,a.slot!==a.store?place(a.slot).name:''].filter(Boolean).join(', ');
  const pairs=[['Откуда',d.source&&placeText(d.source)],['Куда',d.target&&placeText(d.target)],['Основание',d.reason],['Комментарий',d.note]].filter(([k,v])=>v);
  const lines=d.lines.map(i=>`<p><b>${h(productLabel(products.get(i.product)))}, ${qty(i.qty)} ${h(unitName(i.product))}</b>
      <small>${h(i.batch?'Партия '+i.batch:lotText(i.batch))}</small></p>`).join('');
  const warn=d.lines.some(i=>!i.batch)?'<p class="opCaution">У части товара нет подтверждённой партии. В продажу его не передаём.</p>':'';
  const a=d.target,conflict=a&&stockLots.some(l=>l.slot===a.slot&&l.count>0&&d.lines.some(i=>l.product!==i.product||l.batch!==i.batch));
  const hasMix=new Set(d.lines.map(i=>i.product+'|'+i.batch)).size>1;
  const mixed=a&&(conflict||hasMix)&&a.store!==a.slot?'<p class="opCaution">В одной ячейке будут разные товары или партии. Проверь размещение.</p>':'';
  popup(operations[view][3]+' '+receiptAmount({items:d.lines})+'?',details(pairs)+lines+warn+mixed+
    '<small>Изменения сохранятся только здесь. В МойСклад документ не отправится.</small>'+
    '<div class="actions">'+button('close','Назад','','outline')+button('opPost','Подтвердить','','primary','check')+'</div>');
}
async function submitOp(){
  const d=opDraft;
  const opScan=a=>a&&({store:a.store,slot:a.slot,scan:a.scan});
  const payload={id:d.id,kind:d.kind,serial:d.serial,receipts:d.receipts,sequence:d.sequence,
    source:opScan(d.source),target:opScan(d.target),reason:d.reason,note:d.note,status:d.status||"",lines:d.lines};
  await transact(dialog,async()=>{
    try{
      const result=await api('operations',payload);
      applyState(result);
      sessionStorage.removeItem(opKey(view));
      navigate(view+'/'+d.id,true,opReturn);
    }catch(e){
      if(e.status===409&&!dialog.querySelector('[data-action=opRefresh]'))$('issue').insertAdjacentHTML('afterend',button('opRefresh','Обновить и сверить','','outline wide','refresh'));
      throw e;
    }
  });
}
function clearOp(){
  popup('Сбросить черновик?','<p>Введённые строки и адреса в этой вкладке будут очищены. Остатки не изменятся.</p><div class="actions">'+button('close','Назад','','outline')+button('opDiscard','Сбросить','','primary')+'</div>');
}

function navigate(path,allowed=false,previous=null) {
  if(!allowed&&unfinished()&&!busy)return confirmLeave(()=>navigate(path,true));
  hidePhoto();$('viewer')?.close();
  dialog.close();
  const [key,id,line,wh]=path.split('/');
  const receiptTab=['inbox','history'].includes(key)&&['inbox','history'].includes(view)&&view!==key;
  if(!receiptTab)period=null;
  opFilter='';
  opReturn=previous;
  movementType='';movementPath='';movementProduct='';
  route=path;history.replaceState({user:who,previous},'','#'+path);
  stockFilter='';issueFilter='';listFilter='';photoFilter='';groupFilter='';archived=false;sortKey=-1;direction=0;
  view=key;
  pageIndex=0;
  if(!receiptTab){
    selectedStore=view==='slots'&&stores.has(id)?id:view==='stock'?(stores.has(id)?id:source.main):'';
    query='';
  }
  shell();
  if (['inbox','history','supply'].includes(view)) showInbox();
  else if(isOperation(view)&&id==='new'&&rights.includes(view))startOp(products.has(line)?line:'',stores.has(wh)?wh:source.main);
  else if(isOperation(view)&&opIndex.get(id)?.kind===view)showOperation(opIndex.get(id));
  else if (view==='receive') begin(orders.get(id),line);
  else if (view==='posted') showPosted(docs.find(d=>String(d.id)===id));
  else showCatalog();
  page.querySelectorAll('.documents table,.posted table').forEach(captionCells);
  window.scrollTo(0,0);
  if (view==='receive' && chosen && innerWidth<=850) $('receiveForm').scrollIntoView({block:'start'});
  if (view==='receive' && innerWidth>850) $('barcode').focus({preventScroll:true});
}
function captionCells(table) {
  const labels=[...table.querySelectorAll('th')].map(th=>th.textContent);
  table.querySelectorAll('tbody tr').forEach(tr=>[...tr.cells].forEach((cell,i)=>cell.dataset.caption=labels[i]));
}
const reviewItems = ['Товары','Штрихкоды','Контрагенты','Склады','Ячейки','Приёмка и движение'];
const reviewState = {status: reviewItems.map(()=>''), comment:''};
function evidence() {
  const o = source.orders.find(o=>!o.local&&o.lines.some(r=>r.qty===8))||source.orders.find(o=>!o.local);
  const l = o.lines.find(r=>r.qty===8) || o.lines[0], p = products.get(l.product);
  const s = source.slots.find(r=>!r.local && !r.archived && r.store===o.store) || source.slots.find(r=>!r.archived && r.store===o.store);
  return [productLabel(p)+(p.code?', код '+p.code:''), p.barcodes.join(', '), supplier(o), stores.get(o.store).name,
    s ? s.name+(s.barcode&&s.barcode!==s.name?', код '+s.barcode:'') : 'По справочнику',docs.length?docs.map(d=>docNo(d.id)).join(', '):'Пока нет проведённых документов'];
}
function protocol() {
  const examples=evidence();
  popup('Протокол первой проверки',`<p>Сравни примеры с МойСклад. Отметь только проверенное. Результат можно скачать и передать в рабочий чат.</p>
    ${reviewItems.map((name,i)=>`<div class="reviewRow"><div><b>${name}</b><small>${h(examples[i])}</small></div>
    <button type="button" id="criterion${i}"></button></div>`).join('')}
    <label for="comment">Замечания и дополнительные примеры</label>
    <textarea id="comment" maxlength="4000" placeholder="Что проверяли, что ожидали и что получилось">${h(reviewState.comment)}</textarea>
    <small>Сохрани отметки в своём профиле или скачай протокол для общего чата.</small>
    <div class="actions">${button('persistReport','Сохранить','','outline')}${button('saveProtocol','Скачать протокол','','primary','download')}</div>`);
  reviewItems.forEach((label,i)=>combo('criterion'+i,label,[['','Не проверено'],...(i===5&&!docs.length?[]:['Совпало']),'Замечание'],reviewState.status[i],key=>reviewState.status[i]=key));
  $('comment').oninput=e=>reviewState.comment=e.target.value;
}
async function persistReport(){
  if(reviewState.status.includes('Замечание')&&!reviewState.comment.trim())throw new Error('Опиши замечание.');
  await api('report',{...reviewState,serial:source.serial,count:docs.length});
  dialog.close();fail(new Error('Протокол сохранён'));
}
function saveProtocol(){
  if (reviewState.status.includes('Замечание')&&!reviewState.comment.trim()) throw new Error('Опиши замечание, чтобы его можно было повторить.');
  const examples=evidence();
  const report=['ЛУКДЕКОР. Первая проверка складской системы','Снимок МойСклад от '+source.time+'',
    'Остатки МойСклад от '+stockTime()+'', 'Проверяющий '+who,'Версия справочников '+source.serial, 'Заполнено '+new Date().toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})+'',
    '',...reviewItems.map((name,i)=>name+' ('+(reviewState.status[i] || 'Не проверено')+') '+examples[i]),
    '', 'Тестовые приёмки и движения'];
  for (const d of docs){
    const o=orders.get(d.order);
    report.push(docNo(d.id)+' от '+d.created+', заказ '+o.number+', '+pastSupplier(d)+', '+pastStore(d));
    for (const r of d.items) report.push(pastProduct(d,r.product)+', '+r.barcode+', партия '+r.batch+', '+pastSlot(d,r.slot)+
      ', было '+qty(r.before)+', приход '+qty(r.qty)+', стало '+qty(r.after)+' '+unitName(r.product));
    for (const [line,n] of Object.entries(d.shortages)) report.push('Недовоз '+pastProduct(d,o.lines.find(l=>l.id===line).product)+', '+qty(n)+' '+unitName(o.lines.find(l=>l.id===line).product));
  }
  report.push('','Комментарии',reviewState.comment || 'Не заполнено','','Рабочий протокол. Подтверждение сторон фиксируется отдельно в чате.');
  const link=document.createElement('a');
  link.href=URL.createObjectURL(new Blob(['\uFEFF'+report.join('\r\n')],{type:'text/plain;charset=utf-8'}));
  link.download='ЛУКДЕКОР_первая_проверка.txt';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),5000);
}
const actions={
  choosePeriod,clearPeriod:()=>setPeriod(null),
  photo,revise,comment,docHistory,
  cancelNote:ref=>{document.querySelector('.docComment').outerHTML=docFooter(ref,docRecord(ref));document.querySelector('[data-action=comment]')?.focus()},
  opBack:backToList,opNew:()=>openOperation('new'),opConfirm:confirmOp,opPost:submitOp,opClear:clearOp,
  opDiscard:()=>{sessionStorage.removeItem(opKey(view));backToList()},
  opRefresh:()=>{dialog.close();return refresh()},
  opAdd:addOpLine,opRemove:i=>changeOpLine(i,false),opEdit:i=>changeOpLine(i,true),
  opClearLine:()=>{resetOpLine();keepOp();renderOp('opCode')},
  productMoves:arg=>{follow('moves');[movementProduct,selectedStore]=arg.split('/');showCatalog()},
  clearMovement:()=>{movementPath='';movementProduct='';pageIndex=0;showCatalog()},
  stockNav:key=>{
    const sid=selectedStore;
    follow(key);
    if(selectedStore!==sid){
      selectedStore=sid;showCatalog();
    }
  },
  exportDoc:id=>exportOperations([opIndex.get(id)]),
  opQuick:arg=>{
    const [kind,pid,sid]=arg.split('/');
    if(savedOperation(kind)){
      popup('Есть черновик',`<p>В этой вкладке открыт документ. Выбранный товар в него не добавлен.</p><div class="actions">${button('close','Назад','','outline')}${go(kind+'/new','Продолжить черновик','primary')}</div>`);
      return;
    }
    follow(kind+'/new/'+pid+'/'+sid);
  },
  toggleTheme,archiveItem,historyItem,edit,showOrder,newSupply,expand,collapse,refresh,account,logout,persistReport,sortColumn,
  statusTab:key=>{
    opFilter=key;pageIndex=0;
    if(view==='supply')showInbox();else paintRows();
    $('statusTabs').querySelector('.on')?.focus({preventScroll:true});
  },
  stockMode:k=>{stockFilter=k;issueFilter='';refreshRows()},
  issueMode:k=>{issueFilter=k;refreshRows()},
  stockHelp,
  stockAt:args=>card(...args.split('/')),
  openStock:args=>card(...args.split('/')),
  reset:()=>navigate(view),discard:()=>dialog.close(),
  skipLine:()=>{
    if (!activeLine() || !remaining(activeLine())) return;
    if ($('quantity').value || $('batch').value.trim() || $('address').value.trim()) return fieldError('Сначала добавь привезённый товар или очисти заполненные поля.');
    draft.shortages.push(chosen);
    draft.request=crypto.randomUUID();
    chosen='';
    saveDraft();
    renderReceipt();
    document.querySelector('.basket').scrollIntoView({block:'nearest'});
  },
  unskip:arg=>{
    draft.shortages=draft.shortages.filter(id=>id!==arg);
    draft.request=crypto.randomUUID();
    saveDraft();
    renderReceipt();
  },
  protocol, saveProtocol,
  onlyAdded:confirmAdded,
  go:path=>/^(move|enter|loss|posted)\//.test(path)?follow(path):navigate(path), menu:()=>document.body.classList.toggle('showNav'), close:dismiss,
  choose, help:showGuide, line:selectLine, detail, post, confirm:checkPost, print:()=>window.print(),
  fillcode:()=>{$('barcode').value=products.get(activeLine().product).barcodes[0];$('quantity').select();},
  suggest:value=>{$('address').value=value;},
  remove:arg=>{
    const [r]=draft.items.splice(Number(arg),1);
    draft.shortages=draft.shortages.filter(key=>key!==r.line);
    draft.request=crypto.randomUUID();
    saveDraft();
    renderReceipt();
  },
  next:()=>pageStep(1),prev:()=>pageStep(-1),
  export:()=>isOperation(view)?exportOperations(pageRows.map(r=>r.d)):view==='stock'?exportStock():view==='products'?exportProducts():downloadRows(catalogRows()[0],pageRows.map(r=>r.cells),sections[view][0])
};
document.addEventListener('click',e=>{
  const pending=document.querySelector('#docNoteForm[data-dirty="1"]');
  if(pending&&!e.target.closest('#docNoteForm,.photoBtn,#viewer')&&e.target.closest('button,[data-row]')){
    if(!pending.querySelector('.discard'))pending.insertAdjacentHTML('beforeend','<p class="discard">Комментарий не сохранён. Сохрани его или нажми «Отмена».</p>');
    pending.scrollIntoView({block:'nearest'});e.preventDefault();e.stopImmediatePropagation();
  }
},true);
document.addEventListener('click',async e=>{
  if(busy||e.defaultPrevented)return;
  let target=e.target.closest('[data-action]');
  if(!target){
    const row=e.target.closest('tr[data-row]');
    if(!row||e.target.closest('button,a,label,input,textarea,select,[contenteditable]'))return;
    const selection=window.getSelection();
    if(selection&&!selection.isCollapsed&&selection.containsNode(row,true))return;
    // Reuse the keyboard-accessible primary action. Secondary controls keep their own action.
    target=row.querySelector('button.link[data-action]:enabled');
  }
  try {
    if (target) await actions[target.dataset.action](target.dataset.arg);
  } catch(error) {fail(error);}
});

function applyState(state){
  if(source && source.serial!==state.source.serial)reviewState.status=reviewItems.map(()=>'');
  if(docs && docs.length!==state.docs.length)reviewState.status[5]='';
  source=state.source;docs=state.docs;who=state.user;
  countryNames=new Map((source.cardOptions?.country||[]).map(v=>[fold(v),v]));
  limit=[100,500,1000].includes(+localStorage.getItem(prefs('limit')))?+localStorage.getItem(prefs('limit')):100;
  document.body.classList.toggle('compact',localStorage.getItem(prefs('compact'))==='1');
  source.slots.sort((a,b)=>addressSort.compare(a.name,b.name));
  source.stores.sort((a,b)=>b.count-a.count);
  source.products.sort((a,b)=>addressSort.compare(productLabel(a),productLabel(b)));
  source.orders.sort((a,b)=>b.date.localeCompare(a.date)||Number(!!b.local)-Number(!!a.local));
  products=indexById(source.products);orders=indexById(source.orders);companies=indexById(source.companies);
  stores=indexById(source.stores);slots=indexById(source.slots);normalizeOps(state);indexInventory();
  if(state.report){
    reviewState.comment=state.report.comment;
    reviewState.status=state.report.serial===source.serial?[...state.report.status]:reviewItems.map(()=>'');
    if(state.report.count!==docs.length)reviewState.status[5]='';
  }
  $('pending')?.remove();$('offline')?.remove();
}
function signin(){
  dialog.close();closeChoices();
  document.body.className='login';
  $('top').innerHTML='';$('sidebar').innerHTML='';
  page.innerHTML=`<form id="login">
    <div class="brand"><span class="lookdecor"></span>${themeSwitch()}</div>
    <h1>Вход в склад</h1>
    <label for="loginName">Логин</label><input id="loginName" required autocomplete="username" autocapitalize="none" spellcheck="false">
    <label for="password">Пароль</label><input type="password" id="password" required autocomplete="current-password">
    <div id="error" role="alert"></div><button class="primary wide">Войти</button>
    </form>`;
  placeLogo($('login'));
  $('loginName').focus();
  $('login').onsubmit=async e=>{
    e.preventDefault();
    const btn=e.target.querySelector('button.primary');
    if(btn.disabled)return;
    btn.disabled=true;
    btn.textContent='Входим…';
    fieldError('');
    try{
      await api('login',{login:$('loginName').value,password:$('password').value});
      $('password').value='';
      btn.textContent='Загружаем склад…';
      await boot();
    }catch(error){fieldError(error.message);btn.disabled=false;btn.textContent='Войти'}
  };
}
async function refresh(){
  if(unfinished()){
    return fail(new Error('Сначала добавь заполненную строку в черновик.'));
  }
  if(busy)return;
  busy=true;
  try{applyState(await api('state'))}finally{busy=false}
  if(selectedStore&&stores.get(selectedStore)?.archived&&!archived)selectedStore=view==='stock'?source.main:'';
  if(['inbox','history','supply'].includes(view)){shell();showInbox()}
  else if((isOperation(view)&&!route.includes('/'))||view in catalog||['moves','lots','stock'].includes(view)){shell();showCatalog()}
  else navigate(route,false,opReturn);
}
async function boot(){
  try{
    applyState(await api('state'));
    document.body.classList.remove('login');
    const initial=location.hash.slice(1).split('/');
    const ok=(Object.hasOwn(sections,initial[0])||initial[0]==='history'||(initial[0]==='posted'&&docs.some(d=>String(d.id)===initial[1]))||(initial[0]==='receive'&&orders.has(initial[1])));
    navigate(ok?initial.join('/'):HOME_ROUTE,true,history.state?.user===who?history.state.previous:null);
  }catch(error){
    if(error.status===401)return signin();
    page.innerHTML=empty('База недоступна. Обнови страницу, чтобы повторить подключение.');
    fail(error);
  }
}
async function checkChanges(){
  if(!who||document.hidden||busy||!source)return;
  try{
    const [count,serial,opCount=0]=await api('serial');
    $('offline')?.remove();
    if(count!==docs.length||serial!==source.serial||opCount!==source.operations.length){
      if(!$('pending'))$('top').insertAdjacentHTML('beforeend','<button id="pending" data-action="refresh" class="primary">Обновить данные</button>');
    }else $('pending')?.remove();
  }catch(e){
    if(e.status===401)return location.reload();
    if(!$('offline'))$('top').insertAdjacentHTML('beforeend','<button id="offline" data-action="refresh" class="outline">Нет связи. Повторить</button>');
  }
}
document.addEventListener('DOMContentLoaded',()=>{
  page=$('page');
  dialog=$('dialog');
  dialog.addEventListener('close',()=>{if(!dialog.open){closeChoices();dialog.replaceChildren()}});
  dialog.addEventListener('cancel',e=>{e.preventDefault();dismiss()});
  window.addEventListener('focus',checkChanges);
  setInterval(checkChanges,20000);
  boot();
},{once:true});
