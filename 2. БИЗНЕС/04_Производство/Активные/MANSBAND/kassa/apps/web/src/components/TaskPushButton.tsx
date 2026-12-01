import {useEffect,useState} from "react";
import {useAuth} from "../auth/AuthContext";
import {disableTaskPush,enableTaskPush,pushOwner} from "../lib/taskPush";
import {Button} from "./ui";
export function TaskPushButton(){
  const {user}=useAuth();
  const [enabled,setEnabled]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
  useEffect(()=>{let active=true;void pushOwner().then(id=>{if(active)setEnabled(!!user && id===user.id);}).catch(()=>{});return()=>{active=false;};},[user]);
  return <div><Button variant="subtle" disabled={busy || !user} onClick={async()=>{
    if(!user)return;setBusy(true);setError("");
    try{if(enabled) await disableTaskPush();else await enableTaskPush(user.id);setEnabled(!enabled);}
    catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }}>{enabled?"Отключить уведомления":"Включить уведомления"}</Button>{error && <p role="alert" className="text-sm text-amber-300">{error}</p>}</div>;
}
