import { importEnabled, localMode } from "../env.js";
import { sql } from "../db/index.js";
import type { FastifyInstance } from "fastify";
import {
  runBootstrap,
  syncCatalog,
  syncProducts,
  syncStock,
  syncAmoMeta,
  syncMsRefs,
} from "../services/bootstrap.js";
import * as sale from "../services/sale.js";
import * as catalog from "../services/catalog.js";
import { syncEnterDates } from "../services/stockStats.js";

// Ручной запуск синхронизаций (только админ).
export default async function adminRoutes(app: FastifyInstance) {
  app.get("/admin/operations", { preHandler: [app.requireRoles(["rop", "admin"])] }, async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    const overdue = await sql`
        with due as (select t.id,t.kind,t.deal_number as number,
          coalesce(nullif(t.metadata->>'dueAt',''),nullif(t.metadata->>'dueDate',''),
            case when t.kind='reserve' then coalesce(d.data->>'reservedUntil',d.data->>'deferredUntil') end) as deadline
          from tasks t left join deals d on d.number=t.deal_number
          where t.status='pending' and t.kind in ('reserve','movement','movement_accept')
            and coalesce(d.data->>'isTest','false')<>'true' and not coalesce(d.data?'moneyCancellation',false))
        select * from due where
          case when deadline like '%T%Z' then deadline<to_char(now() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          else left(deadline,10)<to_char(now() at time zone 'Europe/Moscow','YYYY-MM-DD') end order by deadline`;
    if (!localMode()) return { local: false, overdue };
    const [status] = await sql`select started_at,last_import,import_failure,
        coalesce(last_import,started_at)<now()-interval '35 minutes' as stale,
        (select count(*)::int from local_movements where discrepancy) as discrepancies,
        (select count(*)::int from local_crm_queue where state='pending') as pending
        from local_cutover`;
    const review =
      await sql`select deal_number as number, coalesce(reason,'binding') as reason from local_crm_queue
        where state='review' or state='pending' and due<now()-interval '10 minutes' order by due`;
    const history = await sql`select deal_number as number,coalesce(error_class,'review') as reason
        from local_baseline where sync_status<>'synced' and reconciled_at is null
        and coalesce(snapshot->>'isTest','false')<>'true' order by deal_number`;
    return { local: true, importEnabled: importEnabled(), status, overdue, review, history };
  });

  app.post("/admin/sync", { preHandler: [app.requireAdmin] }, async () => {
    await runBootstrap((m) => app.log.info(m), { throwOnError: true });
    return { ok: true };
  });

  app.post("/admin/sync/catalog", { preHandler: [app.requireAdmin] }, async () => {
    const res = await syncCatalog();
    return { ok: true, ...res };
  });

  app.post("/admin/sync/products", { preHandler: [app.requireAdmin] }, async () => {
    const res = localMode()?await syncCatalog():await syncProducts();
    return { ok: true, ...res };
  });

  // Сверка прайса после синка: сколько позиций без цены и когда обновлялись.
  app.get("/admin/prices/audit", { preHandler: [app.requireRoles(["rop", "admin"])] }, async () =>
    catalog.priceAudit()
  );

  app.post("/admin/sync/stock", { preHandler: [app.requireAdmin] }, async () => {
    const res = await syncStock();
    return { ok: true, ...res };
  });

  // Даты оприходований: возраст партии для статистики склада. Отдельной
  // кнопкой, потому что проход по документам с позициями заметно дольше каталога.
  app.post("/admin/sync/enters", { preHandler: [app.requireAdmin] }, async () => {
    const res = await syncEnterDates();
    return { ok: true, ...res };
  });

  app.post("/admin/sync/amo", { preHandler: [app.requireAdmin] }, async () => {
    await syncAmoMeta();
    return { ok: true };
  });

  app.post("/admin/sync/ms-refs", { preHandler: [app.requireAdmin] }, async () => {
    await syncMsRefs();
    return { ok: true };
  });

  // Перезалив конкретной заявки в amoCRM (заявки, застрявшие локально).
  app.post("/admin/resync/deal/:number", { preHandler: [app.requireAdmin] }, async (req, reply) => {
    const number = Number((req.params as { number: string }).number);
    if (!Number.isInteger(number)) return reply.code(400).send({ message: "Некорректный номер заявки" });
    if(localMode())return reply.code(409).send({message:"В локальном режиме повторное проведение отключено. Проверьте очередь CRM."});
    const deal = await sale.resyncToAmo(number, req.user.name);
    if (!deal) return reply.code(404).send({ message: "Заявка не найдена" });
    return { ok: deal.syncStatus === "synced", amoLeadId: deal.amoLeadId, syncStatus: deal.syncStatus, syncError: deal.syncError };
  });
}
