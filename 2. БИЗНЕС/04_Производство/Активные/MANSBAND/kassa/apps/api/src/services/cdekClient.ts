import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { withOperationLock } from "../lib/idempotency.js";
import { uuidPattern, type ResponseOrder } from "./cdekPolicy.js";

const base = "https://api.cdek.ru/v2";
export const directory = process.env.CDEK_CONFIG_DIR || "/root/.config/mansband/cdek";
export interface CdekConfig { clientId: string; clientSecret: string; enabled: boolean; activatedAt: number }
export async function configuration(): Promise<CdekConfig | null> {
  try {
    const c = JSON.parse(await readFile(join(directory,"config.json"),"utf8")) as CdekConfig;
    if (!c.clientId || !c.clientSecret || !Number.isFinite(c.activatedAt) || c.activatedAt <= 0) throw new Error("invalid_cdek_configuration");
    return c;
  } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
}
let cached: { token: string; until: number } | undefined;
let inFlight: Promise<string> | undefined;
async function token() {
  if (cached && cached.until > Date.now()) return cached.token;
  if (!inFlight) inFlight = (async () => {
    const c = await configuration();
    if (!c) throw new Error("cdek_not_configured");
    const r = await fetch(base+"/oauth/token",{method:"POST", redirect:"error", signal:AbortSignal.timeout(12000),
      body:new URLSearchParams({grant_type:"client_credentials",client_id:c.clientId,client_secret:c.clientSecret})});
    if (!r.ok) throw new Error("cdek_auth_"+r.status);
    const data = await r.json() as {access_token: string; expires_in: number};
    if (!data.access_token) throw new Error("cdek_token_missing");
    cached = {token:data.access_token,until:Date.now()+Math.max(1,Number(data.expires_in || 600)-60)*1000};
    return cached.token;
  })().finally(() => { inFlight = undefined; });
  return inFlight;
}
async function request(path: string, body?: object): Promise<Response> {
  const send = async () => fetch(base+path,{method:body?"POST":"GET",redirect:"error",signal:AbortSignal.timeout(20000),
    headers:{Authorization:"Bearer "+await token(), Accept:"*/*", "Content-Type":"application/json","Accept-Language":"rus"},
    body:body ? JSON.stringify(body) : undefined});
  let r = await send();
  if (r.status===401) {cached=undefined; r=await send();}
  if (!r.ok) throw new Error("cdek_http_"+r.status);
  return r;
}
export async function getOrder(n: string, byUuid=false): Promise<ResponseOrder> {
  const p = byUuid ? "/orders/"+encodeURIComponent(n) : "/orders?cdek_number="+encodeURIComponent(n);
  return await (await request(p)).json() as ResponseOrder;
}
export type FormKind = "invoice" | "barcode";
interface FormReply { entity?: {uuid?:string;statuses?:{code:string;date_time:string}[]}; requests?: { state?: string;errors?:unknown[] }[] }
async function atomicSave(path: string, data: Buffer | string) {
  const tmp = path+"."+randomUUID();
  await writeFile(tmp,data,{mode:0o600}); await rename(tmp,path);
}
async function existing(path: string) {
  try {return await readFile(path);} catch(e) {if ((e as NodeJS.ErrnoException).code==="ENOENT") return null; throw e;}
}
export async function printable(orderUuid: string, kind: FormKind): Promise<Buffer | null> {
  if (!uuidPattern.test(orderUuid) || !["invoice","barcode"].includes(kind)) throw new Error("invalid_document");
  return withOperationLock("cdek-print:"+orderUuid+":"+kind,async () => {
    const dir=join(directory,"prints");
    await mkdir(dir,{recursive:true,mode:0o700});
    const file=join(dir,orderUuid+"-"+kind), bytes=await existing(file+".pdf");
    if (bytes?.subarray(0,5).toString()==="%PDF-") return bytes;
    const endpoint=kind==="invoice"?"/print/orders":"/print/barcodes";
    let id=(await existing(file+".id"))?.toString();
    if (!id || !uuidPattern.test(id)) {
      const body={orders:[{order_uuid:orderUuid}],copy_count:1,...(kind==="barcode"?{format:"A4"}:{})};
      const response=await (await request(endpoint,body)).json() as FormReply;
      id=response.entity?.uuid;
      if (!id || !uuidPattern.test(id) || response.requests?.some(x=>x.errors?.length)) throw new Error("cdek_print_rejected");
      await atomicSave(file+".id",id);
    }
    let status: FormReply;
    try {status=await (await request(endpoint+"/"+id)).json() as FormReply;}
    catch(e) {if((e as Error).message==="cdek_http_404"){await atomicSave(file+".id","");return null;}throw e;}
    const codes=status.entity?.statuses?.map(x=>x.code)??[];
    if (status.requests?.some(x=>x.errors?.length || x.state==="INVALID") || codes.includes("INVALID")) {
      await atomicSave(file+".id","");throw new Error("cdek_print_rejected");
    }
    if (!codes.includes("READY") && !codes.includes("FORMED")) return null;
    const pdf=Buffer.from(await (await request(endpoint+"/"+id+".pdf")).arrayBuffer());
    if (pdf.subarray(0,5).toString()!=="%PDF-") throw new Error("invalid_cdek_pdf");
    await atomicSave(file+".pdf",pdf);return pdf;
  });
}

