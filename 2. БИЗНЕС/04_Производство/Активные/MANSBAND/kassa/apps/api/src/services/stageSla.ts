import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { analyticsDir } from "./crmAnalyticsReport.js";

export interface SlaRow { lead_id: number | null; pipeline_id: number; stage: string; owner: number; due: number; id?: string | number; source?: string; number?: number }
interface Snapshot {
  at: number; scope: Record<string,number>; pipelineNames: Record<string,string>;
  stages: SlaRow[]; tasks: SlaRow[]; issues: {lead_id:number; stage:string; reason:string}[];
}
export function readStageSla(date?: string) {
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  try {
    const file = date ? "stage-sla-day-" + date + ".json" : "stage-sla-current.json";
    const snapshot: Snapshot = JSON.parse(readFileSync(path.join(analyticsDir(),file),"utf8"));
    if (!Number.isFinite(snapshot.at) || !Array.isArray(snapshot.tasks) || !Array.isArray(snapshot.stages) || !Array.isArray(snapshot.issues)) return null;
    return { ...snapshot, stale: !date && Date.now()-snapshot.at > 10*60000 };
  } catch { return null; }
}

let running = false;
export function refreshStageSla() {
  if (running || !existsSync(path.join(analyticsDir(),"stage-sla-enabled"))) return;
  running = true;
  const script = path.resolve("scripts/stage-sla-sync.mjs");
  const opts = {timeout:8*60000, maxBuffer:512000};
  execFile(process.execPath,[script,"--apply"],opts,(error)=>{
    if (error) {running=false; console.warn("Не удалось обновить задачи по срокам CRM"); return;}
    execFile(process.execPath,[script,"--publish"],opts,(readError)=>{
      if(readError) console.warn("Не удалось подтвердить срез сроков CRM");
      running=false;
    });
  });
}

