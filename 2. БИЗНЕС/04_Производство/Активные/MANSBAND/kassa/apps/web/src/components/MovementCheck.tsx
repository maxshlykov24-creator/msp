import { useEffect, useRef, useState } from "react";
import { useAuth } from "../auth/AuthContext";
import { api } from "../api/client";
import { BarcodeScannerModal } from "./BarcodeScanner";
import { Button } from "./ui";
import { positionsFromTaskMeta, routeFromTaskMeta, type TaskDetailModel } from "./TaskDetail";

type Counts = Record<string,number>;
type Receipt = {operationId:string; version:number; quantities:Counts};
type Progress = { local?:boolean; scans?:Counts; received?:Counts; receiptVersion?:number; activeReceipt?:Receipt; discrepancy?:{responsible?:string} };

export function MovementCheck({initial,onClose}:{initial:TaskDetailModel;onClose:()=>void}) {
  const {user}=useAuth();
  const [loss,setLoss]=useState("");
  const [task,setTask] = useState(initial);
  const [quantities,setQuantities] = useState<Counts>({});
  const [code,setCode] = useState("");
  const [camera,setCamera] = useState(false);
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState("");
  const [error,setError] = useState("");
  const pending = useRef<{code:string;event:string} | null>(null);
  const action = useRef(false);
  const meta = (task.metadata ?? {}) as Progress;
  const receive = task.kind === "movement_accept";
  const route=routeFromTaskMeta(task.metadata ?? undefined);
  const grouped = new Map<string,{name:string;qty:number}>();
  for (const pos of positionsFromTaskMeta(task.metadata ?? undefined)) {
    const id=pos.productId ?? pos.name;
    grouped.set(id,{name:pos.name,qty:(grouped.get(id)?.qty ?? 0)+(pos.quantity ?? 1)});
  }
  const lines=[...grouped];
  const remaining = (id:string,n:number)=>n-(meta.received?.[id] ?? 0);
  const chosen:Counts={};
  for (const [id,p] of lines) if (meta.scans?.[id]) {
    const count=quantities[id] ?? remaining(id,p.qty);
    if(count>0) chosen[id]=count;
  }
  const ready=lines.length>0 && (receive ? !!meta.activeReceipt || Object.keys(chosen).length>0 :
    lines.every(([id,p])=>meta.scans?.[id]===p.qty));
  async function reload() { const fresh=await api.get<TaskDetailModel>("/tasks/"+task.id); setTask(fresh); return fresh; }

  useEffect(()=>{
    let live=true;
    async function refresh() {
      if (document.hidden || action.current) return;
      try {const fresh=await api.get<TaskDetailModel>("/tasks/"+initial.id); if(live && !action.current) setTask(fresh);} catch { /* следующий опрос */ }
    }
    void refresh();
    const timer=window.setInterval(refresh,3500);
    return ()=>{live=false;clearInterval(timer);};
  },[initial.id]);

  async function scan(raw:string) {
    if(!raw.trim() || action.current) return;
    if(pending.current && pending.current.code!==raw.trim()) {setError("Сначала повторите предыдущий скан для сверки");return;}
    action.current=true;setBusy(true);setError("");
    const attempt=pending.current ?? {code:raw.trim(),event:crypto.randomUUID()};
    pending.current=attempt;
    try {
      const result=await api.post<{scans:Counts;productId:string}>("/tasks/"+task.id+"/scan",attempt);
      pending.current=null;setCode("");
      setTask(prev=>({...prev,metadata:{...prev.metadata,scans:result.scans}}));
      const name=grouped.get(result.productId)?.name ?? "Товар";
      setMessage(name+" · "+result.scans[result.productId]+" из "+(receive ? 1 : grouped.get(result.productId)?.qty));
    } catch(e) {
      const status=(e as {status?:number}).status;
      if(status && status<500 && status!==408) pending.current=null;
      setError((e as Error).message);
    } finally {action.current=false;setBusy(false);}
  }
  async function complete() {
    if(!ready || action.current) return;
    action.current=true;setBusy(true);setError("");
    try {
      const receipt=meta.activeReceipt ?? {operationId:crypto.randomUUID(),version:meta.receiptVersion ?? 0,quantities:chosen};
      const next=await api.patch<TaskDetailModel>("/tasks/"+task.id+"/complete",receive?{receipt}:{});
      window.dispatchEvent(new Event("kassa:tasks"));setTask(next);setQuantities({});
      if(next.status==="done") onClose();
      else setMessage("Количество принято. Остаток ожидает сверки.");
    } catch(e) {setError((e as Error).message);await reload().catch(()=>{});}
    finally {action.current=false;setBusy(false);}
  }
  return <section className="space-y-3">
    <h2 className="text-lg font-bold">{receive?"Приёмка":"Отправка"} · {route.from} → {route.to}</h2>
    {meta.discrepancy && <p className="text-amber-300">Открыто расхождение. Ответственный: {meta.discrepancy.responsible || "отправитель"}</p>}
    {meta.discrepancy && !meta.activeReceipt && ["admin","rop"].includes(user?.role??"") && <details>
      <summary>{meta.local?"Списать подтверждённую недостачу":"Сверить проведённое списание"}</summary>
      {!meta.local && <label>ID документа МойСклад<input className="input" value={loss} onChange={e=>setLoss(e.target.value)}/></label>}
      <Button disabled={busy || (!meta.local && !loss.trim())} onClick={async()=>{
        setBusy(true);
        try { const result=await api.post<TaskDetailModel>("/tasks/"+task.id+"/loss",{document:meta.local?task.id:loss.trim()});
          setTask(result);window.dispatchEvent(new Event("kassa:tasks"));onClose();
        } catch(e) {setError((e as Error).message);} finally {setBusy(false);}
      }}>{meta.local?"Подтвердить списание":"Сверить и закрыть расхождение"}</Button></details>}
    {lines.map(([id,p])=><div key={id} className="rounded border border-ink-700 px-3 py-2">
      <strong>{p.name}</strong>
      <div>{receive ? "Принято "+(meta.received?.[id] ?? 0)+" из "+p.qty : "Отсканировано "+(meta.scans?.[id] ?? 0)+" из "+p.qty}</div>
      {receive && !!meta.scans?.[id] && remaining(id,p.qty)>0 && <label>Фактическое количество
        <input type="number" className="input" min={0} max={remaining(id,p.qty)} step={1} value={quantities[id] ?? remaining(id,p.qty)} onChange={e=>setQuantities({...quantities,[id]:Math.min(remaining(id,p.qty),Math.max(0,Math.floor(Number(e.target.value))))})}/>
      </label>}
    </div>)}
    {task.status==="pending" && !meta.activeReceipt && <>
      <label className="block">Штрихкод<input className="input" value={code} onChange={e=>setCode(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();void scan(code);}}}/></label>
      <Button variant="subtle" disabled={busy} onClick={()=>setCamera(true)}>Камера</Button>
      <Button variant="subtle" disabled={busy || !code.trim()} onClick={()=>void scan(code)}>Проверить код</Button>
    </>}
    {message && <p role="status" className="text-emerald-300">{message}</p>}
    {error && <p role="alert" className="text-red-300">{error}</p>}
    {pending.current && !busy && <Button onClick={()=>void scan(pending.current!.code)}>Сверить предыдущий скан</Button>}
    {task.status==="pending" && <Button disabled={busy || !ready} onClick={()=>void complete()}>{meta.activeReceipt?"Сверить приёмку":receive?"Принять указанное количество":"Отправить"}</Button>}
    {camera && <BarcodeScannerModal continuous feedback={error || message} onDetected={scan} onClose={()=>setCamera(false)}/>}
  </section>;
}
