import { useEffect, useRef, useState } from "react";
import { ImageOff, Minus, Plus, Search, X, ZoomIn } from "lucide-react";
import "./warehouse.css";

export interface StockProduct {
  id: string;
  title: string;
  details: string;
  sku: string;
  unit: number;
  thumb?: string;
  photo?: string;
}
export interface StockRow { product: StockProduct; qty: number }
export interface OrderSource {
  number: number;
  demo?: boolean;
  load(): Promise<StockRow[]>;
  search(query: string): Promise<StockProduct[]>;
  save(rows: StockRow[]): Promise<void>;
}
const rub = (value: number) => value.toLocaleString("ru-RU") + " ₽";
const message = (error: unknown) => error instanceof Error ? error.message : "Не удалось получить данные";

function Picture({ product, onOpen }: { product: StockProduct; onOpen: () => void }) {
  const [failed, setFailed] = useState(false);
  if (!product.thumb || failed) return <div className="wh-no-photo"><ImageOff size={20}/><span>Нет фото</span></div>;
  return <button type="button" className="wh-thumb" onClick={onOpen} aria-label={"Увеличить фото: " + product.title}>
    <img alt={product.title} src={product.thumb} onError={() => setFailed(true)}/><ZoomIn size={15}/>
  </button>;
}

export function OrderPanel({ source }: { source: OrderSource }) {
  const [rows,setRows] = useState<StockRow[]>([]);
  const [dirty,setDirty] = useState(false);
  const [busy,setBusy] = useState(true);
  const [ready,setReady] = useState(false);
  const [status,setStatus] = useState("");
  const [catalog,setCatalog] = useState(false);
  const [query,setQuery] = useState("");
  const [results,setResults] = useState<StockProduct[]>([]);
  const [searchState,setSearchState] = useState("");
  const [photo,setPhoto] = useState<StockProduct|null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const saving = useRef(false);

  async function reload() {
    setBusy(true);
    try { setRows(await source.load()); setDirty(false); setReady(true); setStatus(""); }
    catch (e) { setReady(false); setStatus(message(e)); }
    finally { setBusy(false); }
  }
  useEffect(() => { void reload(); }, [source]);
  useEffect(() => {
    if (!catalog) return;
    search.current?.focus();
    let active = true;
    setResults([]); setSearchState("Поиск…");
    const timer = setTimeout(async () => {
      try {
        const products = await source.search(query.trim());
        if (active) { setResults(products); setSearchState(products.length ? "" : "Товаров не найдено"); }
      } catch (e) { if (active) setSearchState(message(e)); }
    }, 180);
    return () => { active=false; clearTimeout(timer); };
  },[source, catalog, query]);
  useEffect(() => { if (photo) dialog.current?.showModal(); },[photo]);
  async function save() {
    if (!dirty || saving.current) return;
    saving.current = true; setBusy(true); setStatus("");
    try {
      await source.save(rows); setDirty(false);
      setStatus(source.demo ? "Сохранено в этом просмотре" : "Сохранено в кассе");
    } catch (e) { setStatus(message(e)); }
    finally { saving.current = false; setBusy(false); }
  }
  function change(product: StockProduct, delta: number) {
    if (busy) return;
    setRows(prev => {
      const current = prev.find(row => row.product.id === product.id);
      if (!current) return delta > 0 ? [...prev,{product, qty:1}] : prev;
      return prev.map(row => row === current ? {...row, qty:Math.min(999,row.qty+delta)} : row).filter(row => row.qty > 0);
    });
    setDirty(true); setStatus("");
  }
  function closeCatalog() { setCatalog(false); setQuery(""); addButton.current?.focus(); }
  const total = rows.reduce((a,r) => a + r.qty * Math.round(r.product.unit * 100),0)/100;
  const count = rows.reduce((a,r) => a+r.qty,0);
  return <main className="wh">
    <div className="wh-top"><strong>MANSBAND</strong><span>Заказ № {source.number}</span></div>
    <header className="wh-heading"><h1>Склад</h1><button ref={addButton} className="wh-primary" disabled={busy || !ready} onClick={() => { if(catalog) closeCatalog(); else setCatalog(true); }}><Plus size={16}/>Добавить товар</button></header>
    {source.demo && <p className="wh-demo">Пробный просмотр · изменения сохраняются только здесь</p>}
    {catalog && <section className="wh-search" aria-label="Каталог">
      <div className="wh-input"><Search size={18}/><input ref={search} value={query} onChange={e=>setQuery(e.target.value)} placeholder="Название или артикул" aria-label="Название или артикул" onKeyDown={e=>{if(e.key==="Escape") closeCatalog();}}/><button aria-label="Закрыть поиск" onClick={closeCatalog}><X size={17}/></button></div>
      {searchState && <p role="status">{searchState}</p>}
      <div className="wh-matches">{results.map(p=><button key={p.id} disabled={busy || rows.some(r=>r.product.id===p.id && r.qty>=999)} aria-label={"Добавить: "+p.title+" "+p.sku} onClick={()=>{ change(p,1);closeCatalog(); }}><span><b>{p.title}</b><small>{p.details} · {p.sku}</small></span><span>{rub(p.unit)}</span><Plus size={15}/></button>)}</div>
    </section>}
    <div className="wh-section"><h2>Товары в заказе</h2><span>{count} шт.</span></div>
    {busy && !ready && <p role="status">Загружаем заказ…</p>}
    {ready && !rows.length && <p>В заказе пока нет товаров.</p>}
    {rows.map(({product:p,qty})=><article className="wh-row" key={p.id}>
      <Picture product={p} onOpen={()=>setPhoto(p)}/>
      <div className="wh-desc"><h3>{p.title}</h3><div>{p.details}</div>{p.sku && <small>{p.sku}</small>}</div>
      <div className="wh-line"><strong>{rub(p.unit*qty)}</strong>{qty>1 && <small>{rub(p.unit)} за шт.</small>}
      <div className="wh-step"><button aria-label={"Уменьшить: "+p.title} disabled={busy} onClick={()=>change(p,-1)}><Minus size={13}/></button><span>{qty}</span><button aria-label={"Увеличить: "+p.title} disabled={busy||qty>=999} onClick={()=>change(p,1)}><Plus size={13}/></button></div></div>
    </article>)}
    {ready && <div className="wh-total"><span>Сумма товаров</span><strong>{rub(total)}</strong></div>}
    <footer><span role="status">{status || (dirty ? "Есть несохранённые изменения" : "")}</span>
      {(!ready && !busy || dirty && !busy) && <button className="wh-reset" onClick={()=>void reload()}>{ready?"Сбросить":"Повторить"}</button>}
      {ready && <button className="wh-save" onClick={()=>void save()} disabled={!dirty||busy}>{busy?"Сохранение…":"Сохранить"}</button>}
    </footer>
    <dialog ref={dialog} onClose={()=>setPhoto(null)} className="wh-dialog" onClick={e=>{if(e.target===dialog.current) dialog.current?.close();}}>
      {photo && <figure><button onClick={()=>dialog.current?.close()} aria-label="Закрыть фото"><X size={19}/></button><img src={photo.photo||photo.thumb} alt={photo.title}/><figcaption>{photo.title} · {photo.sku}</figcaption></figure>}
    </dialog>
  </main>;
}
