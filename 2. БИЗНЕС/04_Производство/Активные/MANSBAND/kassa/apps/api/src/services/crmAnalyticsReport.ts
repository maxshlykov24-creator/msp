import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type CrmAnalyticsMode = "demo" | "review" | "live";

interface CrmSnapshot {
  meta?: { accepted?: boolean; timeZone?: string; builtAt?: string; week?: unknown; overview?: unknown };
  deals?: unknown[];
}

export function analyticsDir(): string {
  return process.env.CRM_ANALYTICS_DIR || "/root/.config/mansband";
}

export function snapshotPath(): string {
  return path.join(analyticsDir(), "crm-analytics-snapshot.json");
}

export function loadCrmSnapshot(file = snapshotPath()): CrmSnapshot | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as CrmSnapshot;
    if (!parsed?.meta || !Array.isArray(parsed.deals)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function readTelphinCalls(dir = analyticsDir()) {
  try {
    const s = JSON.parse(readFileSync(path.join(dir, "telphin-calls.json"), "utf8"));
    if (s.version === 2 && s.scope === "Телфин" && Array.isArray(s.rows) &&
        Number.isSafeInteger(s.from) && Number.isSafeInteger(s.through) && s.from <= s.through) return s;
  } catch { /* Freshness and absence are displayed separately. */ }
  return null;
}

export function renderCrmAnalytics(
  snapshot: CrmSnapshot | null,
  files: { shell: string; calc: string; view: string },
): { mode: CrmAnalyticsMode; html: string } {
  if (!snapshot) return { mode: "demo", html: files.shell };
  const json = JSON.stringify(snapshot).replace(/</g, "\\u003c");
  const calc = files.calc.replace(/^export /gm, "");
  const badge = snapshot.meta?.accepted ? "" : `<span class="demo">Сверка не закрыта</span>`;
  const html = files.shell
    .replace(`<span class="demo">Демоданные</span>`, badge)
    .replace(/<script>[\s\S]*<\/script>/, () => `<script>\nwindow.SNAPSHOT=${json};\n${calc}\n${files.view}\n</script>`);
  return { mode: snapshot.meta?.accepted ? "live" : "review", html };
}

export function readCrmAnalytics(file = snapshotPath(), overview?: (snapshot: CrmSnapshot) => unknown): { mode: CrmAnalyticsMode; html: string } {
  const dir = new URL("../../reports/", import.meta.url);
  const files = {
    shell: readFileSync(new URL("crm-analytics.html", dir), "utf8"),
    calc: readFileSync(new URL("crm-analytics-calc.mjs", dir), "utf8"),
    view: readFileSync(new URL("crm-analytics-view.js", dir), "utf8"),
  };
  const snapshot = loadCrmSnapshot(file);
  if (!snapshot) {
    const calls = readTelphinCalls(path.dirname(file));
    if (!calls) return renderCrmAnalytics(null, files);
    const meta = { accepted: false, callsOnly: true, calls, timeZone: "Europe/Moscow", weekStartsOn: 1,
      builtAt: new Date(calls.through).toISOString(),
      week: { from: calls.through - 3600000, to: calls.through + 1, label: "Срез CRM недоступен" },
      coverage: {}, liveStages: [], range: { from: calls.from, to: calls.through + 1, label: "Срез CRM недоступен" } };
    return renderCrmAnalytics({ deals: [], meta }, files);
  }
  if (overview && snapshot.meta) {
    const { accepted, timeZone, builtAt, week } = snapshot.meta;
    return renderCrmAnalytics({ deals: [], meta: { accepted, timeZone, builtAt, week, overview: overview(snapshot) } }, files);
  }
  const attachments = { slaIncidents: "stage-sla-incidents.json" };
  const extra: Record<string, unknown> = { calls: readTelphinCalls(path.dirname(file)) };
  for (const [key, name] of Object.entries(attachments)) {
    try { extra[key] = JSON.parse(readFileSync(path.join(path.dirname(file), name), "utf8")); }
    catch { extra[key] = null; }
  }
  const folder = path.dirname(file);
  const queueDays: Record<string, unknown> = {};
  for (const name of readdirSync(folder).filter(name => /^crm-queue-day-\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort().slice(-366)) {
    try { queueDays[name.slice(14, -5)] = JSON.parse(readFileSync(path.join(folder, name), "utf8")); }
    catch { continue; }
  }
  extra.queueDays = queueDays;
  return renderCrmAnalytics({ ...snapshot, meta: { ...snapshot.meta, ...extra } }, files);
}
