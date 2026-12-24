import { sql, atomic } from "../db/index.js";
import { getByNumber } from "./deals.js";
import { getStatusId } from "./bootstrap.js";
import * as amo from "../clients/amo.js";
import { withOperationLock, withIdempotency } from "../lib/idempotency.js";
import { HttpError } from "../lib/http.js";
import { buildLeadCustomFields, buildEditedLeadFields, writeKassaLink } from "./amoMapping.js";
import { ensureAmoLead, attachPhotosToLead, markOriginalReturnFlags, noteSaryInAmo } from "./sale.js";
import { broadcast } from "../ws/hub.js";
import { localMode } from "../env.js";
import { isTestDeal, type Deal } from "@kassa/shared";

async function publish(number: number, actor: string, before?: Deal) {
  const d = await getByNumber(number);
  if (!d || isTestDeal(d) || d.moneyCancellation) return;
  const lead = d.amoLeadId;
  if (lead) {
    const other = await sql`select 1 from deals where amo_lead_id=${lead} and number<>${number}
      and data->>'id' not like 'amo-%' limit 1`;
    if (other.length) throw new Error("ambiguous_lead");
    const remote = await amo.getLead(lead, true);
    if (!remote || remote.id !== lead) throw new Error("missing_lead");
    const statusId = await getStatusId(remote.pipeline_id, d.stage);
    const stageChanged = !before || d.stage !== before.stage;
    if (stageChanged && !statusId) throw new Error("stage_missing");
    if ([142, 143].includes(remote.status_id) && remote.status_id !== statusId) throw new Error("closed_lead");
    const customFields = before ? await buildEditedLeadFields(d, before) : await buildLeadCustomFields(d);
    if (stageChanged || customFields.length || before?.total !== d.total)
      await amo.updateLead(lead, {
        customFields,
        statusId: stageChanged ? (statusId ?? undefined) : undefined,
        price: before?.total === d.total ? undefined : Math.abs(d.total),
      });
  } else {
    const id = await ensureAmoLead(d);
    if (!id) throw new Error("missing_lead");
    d.amoLeadId = id;
    await sql`update deals set amo_lead_id=${id},data=jsonb_set(data,'{amoLeadId}',to_jsonb(${id}::bigint))
      where number=${number} and amo_lead_id is null`;
  }
  const id = d.amoLeadId!;
  if (d.certificateNumber && ["cert_digital", "cert_plastic"].includes(d.kind)) {
    await sql`update certificate_numbers set source_key=${"amo:32417154:" + id} where number=${d.certificateNumber}
      and source_key=${"local:" + d.id} and exists(select 1 from certificates where number=${d.certificateNumber} and buyer_deal_number=${number})`;
  }
  await writeKassaLink(id, number);
  for (const [pos, line] of (d.history ?? []).entries()) {
    if (pos < (before?.history?.length ?? 0) || !line.action.startsWith("Комментарий: ")) continue;
    await withIdempotency("amo-comment:" + number + ":" + pos + ":" + line.at, "amo", async () => {
      await amo.addLeadNote(id, line.action.slice("Комментарий: ".length));
      return { noted: true };
    });
  }
  if (d.photoAttached) {
    const photos =
      await sql`select filename,content from local_photos where deal_number=${number} and target is null`;
    await attachPhotosToLead(
      id,
      photos.map((p) => ({ filename: p.filename, contentBase64: p.content.toString("base64") })),
    );
  }
  if (d.linkedDealNumber && d.stage === "Успех" && (d.kind === "refund" || d.kind === "exchange"))
    await markOriginalReturnFlags(d.linkedDealNumber, d.kind);
  await noteSaryInAmo(d, actor, true);
}

let busy = false;
export async function flushLocalCrm() {
  if (busy || !localMode()) return;
  busy = true;
  try {
    const rows =
      await sql`select deal_number from local_crm_queue where state='pending' and due<=now() order by due limit 4`;
    for (const row of rows) {
      const number = Number(row.deal_number);
      await withOperationLock("local-crm:" + number, async () => {
        const [job] =
          await sql`select * from local_crm_queue where deal_number=${number} and state='pending' and due<=now()`;
        if (!job) return;
        let reason: string | null = null;
        let state = "synced";
        try {
          await publish(number, job.actor, job.prior);
        } catch (e) {
          const retry =
            e instanceof HttpError
              ? e.status === 0 || e.status === 429 || e.status >= 500
              : e instanceof TypeError || (e instanceof Error && e.name === "AbortError");
          reason = e instanceof HttpError ? "http_" + e.status : retry ? "network" : "verify_link_or_fields";
          state = retry && job.attempts < 7 ? "pending" : "review";
        }
        await atomic(async () => {
          // Checkout locks the deal first and then the queue. Use the same lock order here.
          await sql`select number from deals where number=${number} for update`;
          const changed =
            await sql`update local_crm_queue set state=${state},reason=${reason},attempts=attempts+1,
            due=now()+make_interval(secs=>${Math.min(900, 10 * 2 ** job.attempts)}),prior=case when ${state}='synced' then null else prior end
            where deal_number=${number} and version=${job.version} returning deal_number`;
          if (changed.length)
            await sql`update deals set data=jsonb_set(data,'{crmState}',to_jsonb(${state}::text)) where number=${number}`;
        });
        broadcast("deal.updated", { number });
      }).catch((e) => {
        if (e?.statusCode !== 409) throw e;
      });
    }
  } finally {
    busy = false;
  }
}
