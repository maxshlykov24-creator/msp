import {useEffect,useState} from "react";
import {STORES} from "@kassa/shared";
import {useAuth} from "../auth/AuthContext";
import {useStore} from "../store";
import {disableTaskPush,enableTaskPush,pushOwner} from "../lib/taskPush";
import {Button} from "./ui";

export function TaskPushButton() {
  const {user}=useAuth();
  const {activeStore}=useStore();
  const chooseStore=user?.role==="consultant" && !user.store;
  const [store,setStore]=useState(()=>user?.store || localStorage.getItem("kassa:push-store:"+user?.id) || activeStore);
  const [enabled,setEnabled]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    let active=true;
    void pushOwner().then(id=>{if(active)setEnabled(!!user && id===user.id);}).catch(()=>{});
    return ()=>{active=false;};
  },[user]);
  return <div className="flex flex-wrap items-center gap-2">
    {chooseStore && <label>Магазин для уведомлений <select className="input" disabled={enabled || busy} value={store} onChange={event=>setStore(event.target.value)}>
      {STORES.map(name=><option key={name}>{name}</option>)}</select></label>}
    <Button variant="subtle" disabled={busy || !user} onClick={async()=>{
      if(!user)return;
      setBusy(true);setError("");
      try {
        if(enabled) await disableTaskPush();
        else await enableTaskPush(user.id,chooseStore?store:user.store??undefined);
        setEnabled(!enabled);
      } catch(e) {setError((e as Error).message);}
      finally {setBusy(false);}
    }}>{enabled?"Отключить уведомления":"Включить уведомления"}</Button>
    {error && <p role="alert" className="text-sm text-amber-300">{error}</p>}
  </div>;
}
