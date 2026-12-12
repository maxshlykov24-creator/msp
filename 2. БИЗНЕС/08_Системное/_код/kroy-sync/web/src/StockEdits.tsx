import React,{useEffect,useState} from 'react';
import {DialogFrame} from './UI';
import {ProductPicker} from './ProductPicker';
import {ItemPhoto} from './ItemPhoto';
type Row=Record<string,any>;
type Line={item:Row;version:number;known:boolean;before:number;ice:number;reserved:number;total:string;frozen:string;releases:Record<string,string>};
type StockRow={row:number;barcode:string;article:string;total:string;itemId:string;automatic:boolean};
function stockLine(item:Row,location:string):Line {
 const balance=item.balances?.find((b:Row)=>b.location===location);
 const ice=Number(balance?.frozen||0),reserved=Number(balance?.reserved||0);
 const before=Number(balance?.free||0)+reserved+ice;
 return {item,version:balance?.version||0,known:!!balance?.known,before,ice,reserved,total:balance?.known?String(before):'',frozen:String(ice),releases:{}};
}
function importStockRows(sheet:unknown[][],items:Row[],mappings:Row[]):StockRow[] {
 const header=(sheet[0]||[]).map(v=>String(v??'').trim().toLowerCase());
 const [code,article,qty]=['баркод','артикул','количество'].map(key=>{
  const index=header.indexOf(key);
  if(index<0||index!==header.lastIndexOf(key))throw Error('В первой строке нужны столбцы Баркод, Артикул и Количество, каждый один раз.');
  return index;
 });
 const owners=new Map<string,Set<string>>(),ids=new Set(items.map(i=>i.id));
 function remember(value:unknown,id:string){
  const key=String(value??'').trim();
  if(!key||!ids.has(id))return;
  const set=owners.get(key)??new Set<string>();set.add(id);owners.set(key,set);
 }
 for(const item of items)for(const key of item.barcodes||[])remember(key,item.id);
 for(const m of mappings)if(m.state==='unique')for(const c of m.candidates||[])for(const key of c.market_barcodes||[])remember(key,m.item_id);
 const rows:StockRow[]=[],seen=new Map<string,number>();
 sheet.slice(1).forEach((cells,i)=>{
  if(!cells.some(v=>v!=null&&String(v).trim()!==''))return;
  const row=i+2,barcode=String(cells[code]??'').trim(),total=String(cells[qty]??'').trim();
  if(!barcode||!/^\d+$/.test(total)||Number(total)>=1e12)throw Error('Строка '+row+': укажи баркод и целое неотрицательное количество.');
  if(seen.has(barcode))throw Error('Строки '+seen.get(barcode)+' и '+row+': повторяется баркод '+barcode+'.');
  seen.set(barcode,row);
  const matches=owners.get(barcode);
  const itemId=matches?.size===1?[...matches][0]:'';
  rows.push({row,barcode,article:String(cells[article]??'').trim(),total:String(Number(total)),itemId,automatic:!!itemId});
 });
 if(!rows.length)throw Error('В файле нет строк с остатками.');
 return rows;
}
export function StockEdits({items,location,api,cmd,close}:{items:Row[];location:string;api:(p:string)=>Promise<Row[]>;cmd:(c:string,p:any,id:string,reason:string)=>Promise<void>;close:()=>void}){
 const [lines,setLines]=useState<Line[]>([]),[batches,setBatches]=useState<Row[]>([]),[review,setReview]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[reason,setReason]=useState(''),[op,setOp]=useState('');
 const [fileRows,setFileRows]=useState<StockRow[]|null>(null),[fileName,setFileName]=useState(''),[skip,setSkip]=useState(false),[fileNote,setFileNote]=useState('');
 const [countedAt,setCountedAt]=useState('');
 const garments=items.filter(i=>i.kind==='garment');
 async function readStockFile(file:File){
  setBusy(true);setError('');setSkip(false);
  try{
   const {default:readSheet,readSheetNames}=await import('read-excel-file');
   const names=await readSheetNames(file);
   const sheetName=names.find(n=>n.trim().toLowerCase()==='остатки')||(names.length===1?names[0]:'');
   if(!sheetName)throw Error('В книге нужен лист «Остатки».');
   const [sheet,mappings]=await Promise.all([readSheet(file,{sheet:sheetName,parseNumber:s=>s}),api('entities/mapping')]);
   setFileRows(importStockRows(sheet,garments,mappings));setFileName(file.name);
  }catch(e){setError(e instanceof Error?e.message:'Не удалось прочитать файл остатков.')}finally{setBusy(false)}
 }
 const missing=fileRows?.filter(r=>!r.itemId).length||0;
 function takeFile(){
  if(!fileRows||(missing&&!skip))return;
  const rows=fileRows.filter(r=>r.itemId),seen=new Map<string,number>(),byId=new Map(garments.map(i=>[i.id,i]));
  if(rows.length>500){setError('В одном изменении можно подтвердить до 500 позиций. Раздели файл.');return}
  for(const r of rows){
   if(seen.has(r.itemId)){setError('Строки '+seen.get(r.itemId)+' и '+r.row+' указывают на один размер. Проверь сопоставление.');return}
   seen.set(r.itemId,r.row);
  }
  setLines(rows.map(r=>({...stockLine(byId.get(r.itemId)!,location),total:r.total})));
  setFileNote('Из файла: '+rows.length+' поз. Пропущено: '+missing+'.');setReason(('Остатки из файла '+fileName).slice(0,500));setFileRows(null);setError('');
 }
 useEffect(()=>{api('entities/freeze').then(setBatches).catch(e=>setError(e.message))},[]);
 function add(ids:string[]){
  setLines(current=>{
   const chosen=new Set(ids);
   for(const line of current)chosen.delete(line.item.id);
   const added=items.filter(item=>chosen.has(item.id)).map(item=>stockLine(item,location));
   return [...current,...added]
  });
  setError('')
 }
 function patch(id:string,data:Partial<Line>){setLines(lines.map(l=>l.item.id===id?{...l,...data}:l))}
 const lots=(l:Line)=>batches.filter(b=>b.item_id===l.item.id&&b.location===location&&Number(b.remaining)>0);
 function release(l:Line){return l.ice<=Number(l.frozen)?{}:lots(l).length===1?{[lots(l)[0].id]:String(l.ice-Number(l.frozen))}:Object.fromEntries(Object.entries(l.releases).filter(([,v])=>Number(v)>0))}
 const changed=lines.filter(l=>!l.known||Number(l.total)!==l.before||Number(l.frozen)!==l.ice);
 function preview(){setError('');if(fileNote&&(!countedAt||!Number.isFinite(Date.parse(countedAt+'+03:00')))){setError('Укажи дату и время фактического подсчёта');return}for(const l of lines){if(!/^\d+$/.test(l.total)||!/^\d+$/.test(l.frozen)||Number(l.total)<Number(l.frozen)+l.reserved){setError('Проверь остаток, резерв и заморозку: '+l.item.name);return}if(l.ice>Number(l.frozen)&&Object.values(release(l)).reduce((sum,v)=>sum+Number(v),0)!==l.ice-Number(l.frozen)){setError('Выбери партии для разморозки');return}}setOp(crypto.randomUUID());setReview(true)}
 async function commit(){if(busy)return;setBusy(true);try{await cmd('stock.batch',{location,...(fileNote?{source:'excel',as_of:new Date(countedAt+'+03:00').toISOString()}:{}),rows:changed.map(l=>({item_id:l.item.id,version:l.version,initial:!l.known,total:l.total,frozen:l.frozen,releases:release(l)}))},op,reason.trim());close()}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 return <DialogFrame title={review?'Проверить изменения':'Редактировать остатки'} busy={busy} close={close}><div className="stock-edit-stack">
 {fileNote&&<label>Время фактического подсчёта, МСК<input type="datetime-local" required disabled={review||busy} value={countedAt} onChange={e=>setCountedAt(e.target.value)}/></label>}
 {!review&&!fileRows&&!lines.length&&<label>Загрузить остатки из Excel<input type="file" accept=".xlsx" disabled={busy||!location} onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void readStockFile(f)}}/></label>}
 {fileRows&&<section className="stock-edit-stack"><h3>{fileName}</h3><p>Строк в файле: {fileRows.length}. Сопоставлено: {fileRows.length-missing}. Требуют выбора: {missing}.</p>
 {fileRows.filter(r=>!r.automatic).map(r=><div key={r.row}><strong>Строка {r.row} · {r.article}</strong><p>{r.barcode} · {r.total} шт.</p><ProductPicker label={'Изделие для строки '+r.row} items={garments} value={r.itemId} onChange={id=>{setSkip(false);setError('');setFileRows(fileRows.map(v=>v.row===r.row?{...v,itemId:id}:v))}}/></div>)}
 {missing>0&&<label><input type="checkbox" checked={skip} onChange={e=>setSkip(e.target.checked)}/> Пропустить несопоставленные строки ({missing})</label>}
 <div className="actions"><button className="secondary" onClick={()=>{setFileRows(null);setError('')}}>Отмена загрузки</button><button disabled={!fileRows.some(r=>r.itemId)||(missing>0&&!skip)} onClick={takeFile}>Перенести в форму</button></div></section>}
 {fileNote&&<p role="status">{fileNote}</p>}
 {!review&&!fileRows&&!busy&&<ProductPicker label="Выбрать товары и размеры" items={garments.filter(i=>!lines.some(l=>l.item.id===i.id))} lookup={garments} onAdd={add}/>}
 {(review?changed:lines).map(l=><section key={l.item.id} className="stock-edit-line"><div className="count-product"><ItemPhoto item={l.item} className="count-photo"/><span><strong>{l.item.model}</strong><small>{l.item.color} · {l.item.size}</small></span></div>{review?<div>Остаток {l.known?l.before:'не внесён'} → <b>{l.total}</b><br/>Заморожено {l.known?l.ice:'не внесено'} → <b>{l.frozen}</b></div>:<><div className="cut-form-grid"><label>Остаток<input aria-label={'Остаток '+l.item.name} type="number" min="0" value={l.total} onChange={e=>patch(l.item.id,{total:e.target.value})}/></label><label>Заморожено<input aria-label={'Заморожено '+l.item.name} type="number" min="0" value={l.frozen} onChange={e=>patch(l.item.id,{frozen:e.target.value})}/></label></div>{Number(l.frozen)<l.ice&&lots(l).length>1&&lots(l).map(b=><label key={b.id}>Снять из партии {b.id.slice(0,8)} · доступно {Number(b.remaining)}<input type="number" min="0" max={b.remaining} value={l.releases[b.id]||''} onChange={e=>patch(l.item.id,{releases:{...l.releases,[b.id]:e.target.value}})}/></label>)}<button className="text-button" onClick={()=>setLines(lines.filter(x=>x!==l))}>Убрать строку</button></>}</section>)}
 {!review&&!fileRows&&<label>Основание<input value={reason} onChange={e=>setReason(e.target.value)} maxLength={500}/></label>}{error&&<div className="error" role="alert">{error}</div>}
 {!fileRows&&<div className="actions">{review?<><button className="secondary" disabled={busy} onClick={()=>setReview(false)}>Назад</button><button disabled={busy} onClick={commit}>Подтвердить изменения</button></>:<button disabled={busy||!changed.length||!reason.trim()} onClick={preview}>Проверить изменения</button>}</div>}</div></DialogFrame>
}
