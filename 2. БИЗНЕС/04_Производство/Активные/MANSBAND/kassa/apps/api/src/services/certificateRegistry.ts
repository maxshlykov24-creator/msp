import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { z } from "zod";
import { certificateImportRowSchema } from "@kassa/shared";
import type { AuditActor } from "./audit.js";
import { certificates, auditLog } from "../db/schema.js";
import { canonicalCertificateNumber as canonicalNumber } from "@kassa/shared";
import type { Certificate } from "@kassa/shared";
export { canonicalNumber };

export const LEGACY_NUMBERS = ["412454","412456","412358","00873","761233","00728","410956","62267","849355","465534","00789","00881","00788","00894","00871","558901","00884","483775","823371","490086","00776"];
export function newNumber(): string {
  const n=String(randomInt(10_000_000,100_000_000));return `MB-${n.slice(0,4)}-${n.slice(4)}`;
}
export async function initializeCertificateRegistry() {
  await db.execute(sql`ALTER TABLE certificates ADD COLUMN IF NOT EXISTS valid_from text`);
  await db.execute(sql`CREATE TABLE IF NOT EXISTS certificate_numbers (
    number text PRIMARY KEY, source_key text UNIQUE, state text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), note text NOT NULL DEFAULT '')`);
  await db.execute(sql`INSERT INTO certificate_numbers(number,state,note)
    SELECT number,'issued','existing registry' FROM certificates ON CONFLICT(number) DO NOTHING`);
  for (const number of LEGACY_NUMBERS) await db.execute(sql`INSERT INTO certificate_numbers(number,state,note)
    VALUES (${number},'reserved','owner photo 2026-10-30; amount and dates require review') ON CONFLICT(number) DO NOTHING`);
}
export async function reservedNumbers(includeReviewed = false) {
  return Array.from(await db.execute(sql`SELECT n.number, n.note, n.state, evidence.after->'nominal' AS nominal,
    evidence.metadata->>'document' AS "nominalDocument",
    CASE WHEN source_key ~ '^amo:32417154:[0-9]+$' THEN split_part(source_key, ':', 3) END AS "amoLeadId"
    FROM certificate_numbers n
    LEFT JOIN LATERAL (
      SELECT a.after, a.metadata FROM audit_log a
      WHERE a.entity_type='certificate' AND a.entity_id=n.number AND a.action='certificate.nominal.recorded'
      ORDER BY a.created_at DESC, a.id DESC LIMIT 1
    ) evidence ON true
    WHERE state IN ('reserved','reserved_new')
      OR (${includeReviewed} AND state IN ('review_used','review_refunded','review_archived')) ORDER BY number`));
}

const amount = z.number().finite().nonnegative().max(21474836.47)
  .refine(n => Math.abs(n * 100 - Math.round(n * 100)) < 0.000001, "Допустимы только рубли и копейки");
const confirmed = z.object({
  nominal: amount, balance: amount, type: z.enum(["plastic", "digital"]),
  issuedAt: z.string(), validFrom: z.string(), validUntil: z.string(),
});
export const reviewSchema = z.object({
  decision: z.enum(["comment","confirm","used","refunded","archive","reopen"]),
  expectedNote: z.string(), expectedState: z.string(),
  evidence: z.string().trim().min(3, "Укажи документ или результат проверки").max(800),
  certificate: confirmed.optional(),
});
export type ReviewInput = z.infer<typeof reviewSchema>;

export async function reviewCertificate(raw: string, input: ReviewInput, actor: AuditActor) {
  const number = canonicalNumber(raw);
  const {decision, evidence} = input;
  const cert = decision === "confirm"
    ? certificateImportRowSchema.parse({...confirmed.parse(input.certificate), number}) : null;
  if (cert && (cert.balance <= 0 || cert.issuedAt > cert.validUntil)) throw new Error("Проверь остаток и даты сертификата");
  return db.transaction(async tx => {
    const [row] = await tx.execute(sql`SELECT state,note,source_key FROM certificate_numbers WHERE number=${number} FOR UPDATE`);
    if (!row || row.state !== input.expectedState || row.note !== input.expectedNote)
      throw new Error("Запись изменилась. Обнови реестр и открой номер снова");
    const archived = row.state === "review_used" || row.state === "review_refunded" || row.state === "review_archived";
    if (row.state !== "reserved" && row.state !== "reserved_new" && !archived)
      throw new Error("Сверка уже завершена");
    if ((archived && decision !== "reopen") || (!archived && decision === "reopen"))
      throw new Error("Действие недоступно для текущего статуса");
    if ((row.source_key || row.state === "reserved_new") && decision !== "comment")
      throw new Error("Выпуск привязан к заявке. Проверь поля выпуска в исходной сделке");
    if ((await tx.select({number:certificates.number}).from(certificates).where(sql`${certificates.number}=${number}`)).length)
      throw new Error("Финансовая карточка уже существует");
    const state = cert ? "issued" : decision === "used" ? "review_used" : decision === "refunded" ? "review_refunded"
      : decision === "archive" ? "review_archived" : decision === "reopen" ? "reserved" : String(row.state);
    if (cert) {
      await tx.insert(certificates).values({number, nominal: Math.round(cert.nominal * 100), balance: Math.round(cert.balance * 100),
        type: cert.type, issuedAt: cert.issuedAt, validFrom: cert.validFrom, validUntil: cert.validUntil, status: "active"});
    }
    const descriptions = {comment:"Комментарий",confirm:"Остаток подтверждён",used:"Полностью погашен",refunded:"Деньги возвращены",archive:"Перенесён в архив",reopen:"Возвращён на сверку"};
    const note = [row.note, descriptions[decision] + " · " + evidence].filter(Boolean).join("\n");
    await tx.execute(sql`UPDATE certificate_numbers SET state=${state},note=${note} WHERE number=${number}`);
    await tx.insert(auditLog).values({actorId:actor.id,actorName:actor.name,actorRole:actor.role,
      source: actor.role === "system" ? "auto" : "manual", action:"certificate.review." + decision,
      entityType:"certificate",entityId:number,before:{state:row.state},after:{state,...(cert || {})},metadata:{evidence}});
    return {number,state,note};
  });
}
type RegistryTx=Parameters<Parameters<typeof db.transaction>[0]>[0];
async function claimNumber(tx:RegistryTx,sourceKey:string,preferred?:string,buyerDealNumber?:number):Promise<string>{
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${sourceKey}, 0))`);
    const existing=await tx.execute(sql`SELECT number FROM certificate_numbers WHERE source_key=${sourceKey}`);
    let number=existing[0]?.number as string|undefined;
    if (!number && preferred?.trim()) {
      const requested=canonicalNumber(preferred);
      const held=await tx.execute(sql`SELECT * FROM certificate_numbers WHERE number=${requested} FOR UPDATE`);
      if (held.length) {
        const [financial]=await tx.select().from(certificates).where(sql`${certificates.number}=${requested}`);
        const promote = sourceKey.startsWith("amo:") && String(held[0]!.source_key).startsWith("local:");
        if (!financial || !buyerDealNumber || financial.buyerDealNumber!==buyerDealNumber || (held[0]!.source_key && !promote)) {
          throw new Error("Номер сертификата занят или требует сверки; новый автоматически не выдаётся");
        }
        await tx.execute(sql`UPDATE certificate_numbers SET source_key=${sourceKey} WHERE number=${requested}`);
        number=requested;
      } else {
        await tx.execute(sql`INSERT INTO certificate_numbers(number,source_key,state) VALUES (${requested},${sourceKey},'reserved_new')`);number=requested;
      }
    }
    if (!number) {
      for(let i=0;i<50;i++) {
        const candidate=newNumber();const inserted=await tx.execute(sql`INSERT INTO certificate_numbers(number,source_key,state)
          VALUES (${candidate},${sourceKey},'reserved_new') ON CONFLICT(number) DO NOTHING RETURNING number`);
        if(inserted.length){number=candidate;break;}
      }
    }
    if(!number)throw new Error("Не удалось закрепить номер сертификата");
    return number;
}
export async function reserveNumber(sourceKey:string,preferred?:string,buyerDealNumber?:number):Promise<string>{
  return db.transaction(tx=>claimNumber(tx,sourceKey,preferred,buyerDealNumber));
}
/** Cross-source issuance key is amo lead ID, or local UUID before CRM exists. */
export async function ensureCertificate(sourceKey:string, cert:Certificate, preferred?:string):Promise<Certificate> {
  return db.transaction(async tx=>{
    const number=await claimNumber(tx,sourceKey,preferred,cert.buyerDealNumber);
    const [prior]=await tx.select().from(certificates).where(sql`${certificates.number}=${number}`);
    if(prior) return {number:prior.number,nominal:prior.nominal/100,balance:prior.balance/100,status:prior.status as Certificate["status"],type:prior.type as Certificate["type"],issuedAt:prior.issuedAt,validUntil:prior.validUntil,validFrom:prior.validFrom??undefined,buyerDealNumber:prior.buyerDealNumber??undefined};
    await tx.insert(certificates).values({number,nominal:Math.round(cert.nominal*100),balance:Math.round(cert.nominal*100),status:"active",type:cert.type,guestName:cert.guestName,buyerDealNumber:cert.buyerDealNumber,issuedAt:cert.issuedAt,validUntil:cert.validUntil,validFrom:cert.validFrom??cert.issuedAt});
    await tx.execute(sql`UPDATE certificate_numbers SET state='issued' WHERE number=${number}`);
    return {...cert,number};
  });
}
