import { atomic, sql } from "../db/index.js";
import { importEnabled, localMode } from "../env.js";
import * as ms from "../clients/ms.js";
import { withOperationLock } from "../lib/idempotency.js";
import { broadcast } from "../ws/hub.js";
import { applyMovement, type Line } from "./localOperations.js";

const hrefId = (href: string) => {
  const id = href?.split("?")[0]?.split("/").pop();
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error("Неверный идентификатор прихода");
  return id;
};
export async function receiptHeaders() {
  const all = new Map<string, ms.MsEnterRow>();
  for await (const page of ms.iterateEnters())
    for (const doc of page) {
      if (!doc.id || !doc.updated || typeof doc.applicable !== "boolean" || all.has(doc.id))
        throw new Error("Неполный или повторный документ прихода");
      all.set(doc.id, doc);
    }
  return [...all.values()];
}
export async function acceptReceipt(doc: ms.MsEnterRow, lines: Line[]) {
  if (!localMode()) throw new Error("Не включён локальный учёт");
  return atomic(async () => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${doc.id},804))`;
    const [old] = await sql`select * from local_receipts where document=${doc.id} for update`;
    if (old?.historical || (old && old.version >= doc.updated)) return false;
    if (doc.applicable && (!lines.length || lines.length !== doc.positions.meta.size))
      throw new Error("Неполное оприходование");
    const changes = new Map<string, Line>();
    function add(line: Line, sign: number) {
      if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0)
        throw new Error("Неверное количество в приходе");
      const key = line.product + ":" + line.warehouse;
      changes.set(key, { ...line, quantity: (changes.get(key)?.quantity ?? 0) + sign * line.quantity });
    }
    for (const l of old?.lines ?? []) add(l, -1);
    const next = doc.applicable ? lines : [];
    for (const l of next) add(l, 1);
    const revision = Number(old?.revision ?? 0) + 1;
    for (const [k, l] of [...changes].sort()) {
      if (!l.quantity) continue;
      const [valid] = await sql`select 1 from products p,ms_refs s where p.ms_id=${l.product}
        and s.kind='store' and s.ms_id=${l.warehouse}`;
      if (!valid) throw new Error("Не найден товар или склад прихода");
      await applyMovement("enter:" + doc.id + ":" + revision + ":" + k, l, "Импорт");
      if (l.quantity > 0)
        await sql`insert into product_enters(product_ms_id,first_enter_at,last_enter_at)
        values (${l.product},${doc.moment}::timestamp at time zone 'Europe/Moscow',${doc.moment}::timestamp at time zone 'Europe/Moscow')
        on conflict(product_ms_id) do update set last_enter_at=greatest(product_enters.last_enter_at,excluded.last_enter_at),updated_at=now()`;
    }
    await sql`insert into local_receipts(document,version,revision,lines) values(${doc.id},${doc.updated},${revision},${JSON.stringify(next)})
      on conflict(document) do update set version=excluded.version,revision=excluded.revision,lines=excluded.lines`;
    return true;
  });
}
export async function importCatalog() {
  if (!importEnabled()) return { products: 0, stock: 0, disabled: true };
  return withOperationLock("local-import", async () => {
    try {
      const { syncProducts } = await import("./bootstrap.js");
      const result = await syncProducts();
      const rows = await receiptHeaders();
      const known = await sql`select document,version,historical,lines from local_receipts`;
      if (!known.length && rows.length) throw new Error("Нет стартового списка оприходований");
      const versions = new Map(known.map((r) => [r.document, r]));
      let broken = 0,
        changed = 0;
      for (const doc of rows) {
        const prior = versions.get(doc.id);
        if (prior && (prior.historical || prior.version >= doc.updated)) continue;
        try {
          const lines: Line[] = [];
          if (doc.applicable) {
            const warehouse = hrefId(doc.store.meta.href);
            const seen = new Set<string>();
            for await (const page of ms.iterateEnterPositions(doc.id))
              for (const item of page) {
                if (!item.id || seen.has(item.id)) throw new Error("Повтор позиции прихода");
                seen.add(item.id);
                lines.push({ product: hrefId(item.assortment.meta.href), warehouse, quantity: item.quantity });
              }
          }
          if (await acceptReceipt(doc, lines)) changed++;
        } catch {
          broken++;
        }
      }
      // A missing page must never be interpreted as deletion of goods.
      const listed = new Set(rows.map((d) => d.id));
      if (known.some((k) => !k.historical && k.lines?.length && !listed.has(k.document))) broken++;
      broadcast("catalog.updated", { source: "import" });
      if (broken) throw new Error("Требуют сверки документы прихода: " + broken);
      await sql`update local_cutover set last_import=now(),import_failure=null`;
      return { ...result, stock: changed };
    } catch (e) {
      await sql`update local_cutover set import_failure=now()`;
      throw e;
    }
  });
}
