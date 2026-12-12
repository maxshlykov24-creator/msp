import { and, eq, gte, lte, or, isNull, sql } from "drizzle-orm";
import { canonicalNumber, newNumber } from "./certificateRegistry.js";
import { certificateSpendingError, moscowTodayYmd, paymentKindOf } from "@kassa/shared";
import { db } from "../db/index.js";
import { certificates, idempotencyKeys } from "../db/schema.js";
import type { Certificate, Deal } from "@kassa/shared";
import { broadcast } from "../ws/hub.js";

function toCert(r: typeof certificates.$inferSelect): Certificate {
  const expired = r.status === "active" && r.validUntil < moscowTodayYmd() && r.balance > 0;
  return {
    number: r.number,
    validFrom: r.validFrom ?? undefined,
    nominal: r.nominal / 100,
    balance: r.balance / 100,
    status: expired ? "expired" : r.status as Certificate["status"],
    type: r.type as Certificate["type"],
    guestName: r.guestName ?? undefined,
    buyerDealNumber: r.buyerDealNumber ?? undefined,
    issuedAt: r.issuedAt,
    validUntil: r.validUntil,
  };
}

export async function list(): Promise<Certificate[]> {
  const rows = await db.select().from(certificates);
  const links=await db.execute(sql`SELECT number,source_key FROM certificate_numbers WHERE source_key LIKE 'amo:32417154:%'`);
  const byNumber=new Map(links.map(x=>[String(x.number),Number(String(x.source_key).split(":").at(-1))]));
  return rows.map(row=>({...toCert(row),amoLeadId:byNumber.get(row.number)}));
}

export interface CertificateUsage {
  dealNumber: number;
  createdAt: string;
  paidAt: string | null;
  clientName: string;
  store: string;
  consultant: string;
  stage: string;
  amount: number;
}

/** Заявки, в оплате которых списан этот сертификат. Продажа самого сертификата сюда не входит. */
export async function listUsages(number: string): Promise<CertificateUsage[]> {
  const needle = canonicalNumber(number);
  if (!needle) return [];
  const result = await db.execute(sql`
    SELECT d.number, d.stage, d.created_at, d.data,
      jsonb_agg(p ORDER BY ordinal) AS payments
    FROM deals d
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(d.data->'payments', '[]'::jsonb))
      WITH ORDINALITY AS payment(p, ordinal)
    LEFT JOIN idempotency_keys receipt ON receipt.key = 'cert-payment:' || d.number || ':' || (p->>'id')
    LEFT JOIN idempotency_keys legacy ON legacy.key = 'sale:' || (d.data->>'id')
    WHERE receipt.result->>'number' = ${needle} OR (
      btrim(p->>'certificateNumber') = ${needle} AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(COALESCE(legacy.result->'payments', '[]'::jsonb)) old
        WHERE old->>'id' = p->>'id' AND old->>'amount' = p->>'amount'
          AND old->>'certificateNumber' = p->>'certificateNumber'
      )
    )
    GROUP BY d.number, d.stage, d.created_at, d.data
    ORDER BY d.created_at DESC
  `);
  const rawRows = (Array.isArray(result)
    ? result
    : ((result as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;

  return rawRows.map((row) => {
    const data = row.data && typeof row.data === "object" ? (row.data as Record<string, unknown>) : {};
    const payments = Array.isArray(row.payments) ? row.payments : [];
    let amount = 0;
    let paidAt: string | null = null;
    for (const payment of payments) {
      if (!payment || typeof payment !== "object") continue;
      const line = payment as { certificateNumber?: unknown; amount?: unknown; paidAt?: unknown };
      const sum = Number(line.amount);
      if (Number.isFinite(sum) && sum > 0) amount += sum;
      if (typeof line.paidAt === "string" && line.paidAt.trim()) paidAt = line.paidAt.trim();
    }
    const created = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? "");
    return {
      dealNumber: Number(row.number),
      createdAt: created,
      paidAt,
      clientName: typeof data.clientName === "string" ? data.clientName : "",
      store: typeof data.store === "string" ? data.store : "",
      consultant: typeof data.consultant === "string" ? data.consultant : "",
      stage: typeof row.stage === "string" ? row.stage : "",
      amount,
    };
  });
}

export async function getCertificate(number: string): Promise<Certificate | null> {
  const [row] = await db.select().from(certificates).where(eq(certificates.number, canonicalNumber(number)));
  return row ? toCert(row) : null;
}

function spendingProblem(cert: Certificate | null, amount: number, today = moscowTodayYmd()): string | null {
  if (!cert) return "Сертификат не найден";
  return certificateSpendingError(cert, today)
    ?? (amount > Math.round(cert.balance * 100) ? "На сертификате недостаточно средств" : null);
}

export async function redemptionError(number: string, amountRub: number): Promise<string> {
  return spendingProblem(await getCertificate(number), Math.round(amountRub * 100))
    ?? "Баланс сертификата изменился. Проверьте остаток и повторите списание";
}

export async function redeem(number: string, amountRub: number, expectedBalance?: number): Promise<Certificate | null> {
  const amount = Math.round(amountRub * 100);
  if (amount <= 0) return null;
  const [updated] = await db
    .update(certificates)
    .set({
      balance: sql`${certificates.balance} - ${amount}`,
      status: sql`case when ${certificates.balance} - ${amount} = 0 then 'used' else ${certificates.status} end`,
    })
    .where(and(
      eq(certificates.number, canonicalNumber(number)),
      expectedBalance == null ? undefined : eq(certificates.balance, Math.round(expectedBalance * 100)),
      eq(certificates.status, "active"),
      gte(certificates.balance, amount),
      gte(certificates.validUntil, moscowTodayYmd()),
      or(isNull(certificates.validFrom), lte(certificates.validFrom, moscowTodayYmd()))
    ))
    .returning();
  if (!updated) return null;
  broadcast("certificate.updated", { number });
  return toCert(updated);
}

export async function redeemMany(
  redemptions: Array<{ number: string; amountRub: number }>
): Promise<Certificate[]> {
  return db.transaction(async (tx) => {
    const result: Certificate[] = [];
    for (const redemption of redemptions) {
      const amount = Math.round(redemption.amountRub * 100);
      if (amount <= 0) throw new Error(`Некорректная сумма сертификата №${redemption.number}`);
      const [updated] = await tx
        .update(certificates)
        .set({
          balance: sql`${certificates.balance} - ${amount}`,
          status: sql`case when ${certificates.balance} - ${amount} = 0 then 'used' else ${certificates.status} end`,
        })
        .where(and(
          eq(certificates.number, canonicalNumber(redemption.number)),
          eq(certificates.status, "active"),
          gte(certificates.balance, amount),
          gte(certificates.validUntil, moscowTodayYmd()),
      or(isNull(certificates.validFrom), lte(certificates.validFrom, moscowTodayYmd()))
        ))
        .returning();
      if (!updated) {
        throw new Error(`Сертификат №${redemption.number} не найден, просрочен или имеет недостаточный остаток`);
      }
      result.push(toCert(updated));
    }
    return result;
  });
}

export async function upsert(cert: Certificate): Promise<void> {
  const number=canonicalNumber(cert.number);
  const [existing]=await db.select().from(certificates).where(eq(certificates.number,number));
  if(existing){if(existing.buyerDealNumber!==cert.buyerDealNumber)throw new Error("Конфликт владельца сертификата");return;}
  if(!await issue(cert))throw new Error("Номер занят или требует сверки");
}

/** Выпуск: если номера ещё нет — создать с полным балансом; если есть — не трогать баланс. */
export async function issue(cert: Certificate, reviewedLegacy=false): Promise<boolean> {
  const number=canonicalNumber(cert.number);
  return db.transaction(async tx=>{
    const held=await tx.execute(sql`SELECT * FROM certificate_numbers WHERE number=${number} FOR UPDATE`);
    if(held.length && !(reviewedLegacy && held[0]!.state==='reserved' && held[0]!.source_key == null))return false;
    if(!held.length){const reserved=await tx.execute(sql`INSERT INTO certificate_numbers(number,state) VALUES (${number},'issued') ON CONFLICT DO NOTHING RETURNING number`);if(!reserved.length)return false;}
    const inserted=await tx.insert(certificates).values({number,nominal:Math.round(cert.nominal*100),balance:Math.round(cert.balance*100),status:cert.status,type:cert.type,guestName:cert.guestName,buyerDealNumber:cert.buyerDealNumber,issuedAt:cert.issuedAt,validUntil:cert.validUntil,validFrom:cert.validFrom??null}).onConflictDoNothing().returning({number:certificates.number});
    if(inserted.length)await tx.execute(sql`UPDATE certificate_numbers SET state='issued' WHERE number=${number}`);
    return Boolean(inserted.length);
  });
}

export async function generateDigitalNumber(): Promise<string> {
  for(let i=0;i<80;i++){const number=newNumber();const rows=await db.execute(sql`SELECT number FROM certificate_numbers WHERE number=${number}`);if(!rows.length)return number;}
  throw new Error("Не удалось подобрать свободный номер");
}

export interface CertificateImportPreview {
  valid: number;
  conflicts: string[];
  errors: Array<{ line: number; message: string }>;
  imported: number;
  dryRun: boolean;
}

function splitCsvLine(line: string, delimiter: "," | ";"): string[] {
  const out: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === delimiter && !quoted) {
      out.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  out.push(cell.trim());
  return out;
}

export async function importCsv(csv: string, dryRun: boolean): Promise<CertificateImportPreview> {
  const { certificateImportRowSchema } = await import("@kassa/shared");
  const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error("CSV должен содержать заголовок и данные");
  const delimiter = lines[0]!.includes(";") ? ";" : ",";
  const headerAliases: Record<string, string> = {
    номер: "number",
    номинал: "nominal",
    остаток: "balance",
    тип: "type",
    получатель: "guestName",
    "имя получателя": "guestName",
    "дата выдачи": "issuedAt",
    "действителен с": "validFrom",
    "дата начала": "validFrom",
    "действителен до": "validUntil",
    "срок действия": "validUntil",
  };
  const headers = splitCsvLine(lines[0]!, delimiter).map((h) => {
    const trimmed = h.trim();
    return headerAliases[trimmed.toLocaleLowerCase("ru")] ?? trimmed;
  });
  const rows: Certificate[] = [];
  const errors: Array<{ line: number; message: string }> = [];
  const seenNumbers = new Set<string>();
  for (let i = 1; i < lines.length; i++) {
    const values = splitCsvLine(lines[i]!, delimiter);
    const raw = Object.fromEntries(headers.map((h, idx) => [h, values[idx] ?? ""]));
    if (!raw.balance?.trim()) {
      errors.push({ line: i + 1, message: "Укажите подтверждённый остаток. Для погашенного сертификата укажите 0." });
      continue;
    }
    raw.number = canonicalNumber(raw.number ?? "");
    const parsed = certificateImportRowSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push({ line: i + 1, message: parsed.error.issues[0]?.message ?? "Некорректная строка" });
      continue;
    }
    if (seenNumbers.has(parsed.data.number)) {
      errors.push({ line: i + 1, message: `Дубликат номера ${parsed.data.number} внутри CSV` });
      continue;
    }
    seenNumbers.add(parsed.data.number);
    rows.push({ ...parsed.data, status: parsed.data.balance > 0 ? "active" : "used" });
  }
  const existing = rows.length ? await db.execute(sql`
    SELECT number FROM certificates
    UNION SELECT number FROM certificate_numbers WHERE state <> 'reserved' OR source_key IS NOT NULL
  `) : [];
  const requested = new Set(rows.map(row => row.number));
  const conflicts = new Set(existing.map(row => String(row.number)).filter(number => requested.has(number)));
  let imported = 0;
  if (!dryRun && errors.length === 0) {
    for (const row of rows) {
      if (conflicts.has(row.number)) continue;
      if (await issue(row, true)) imported++;
      else conflicts.add(row.number);
    }
  }
  return { valid: rows.length, conflicts: [...conflicts], errors, imported, dryRun };
}

/** Invalidates an unspent certificate only; never performs a financial refund. */
export async function cancel(number:string):Promise<Certificate|null>{
 const [row]=await db.update(certificates).set({status:"cancelled"}).where(and(eq(certificates.number,canonicalNumber(number)),eq(certificates.status,"active"),eq(certificates.balance,certificates.nominal))).returning();
 if(!row)return null;broadcast("certificate.updated",{number:row.number});return toCert(row);
}

/** Списание оплаты и квитанция выполняются одной транзакцией. Повтор не уменьшает баланс. */
type CertificateTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export async function redeemDealPayments(deal: Deal, transaction?: CertificateTransaction): Promise<Certificate[]> {
  const payments = deal.payments.filter(p => paymentKindOf(p.methodId) === "certificate");
  if (!payments.length) return [];
  const commit = async (tx: CertificateTransaction) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"cert:" + deal.id}, 715))`);
    const [legacy] = await tx.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, `sale:${deal.id}`)).limit(1);
    const today = moscowTodayYmd();
    const completed: Certificate[] = [];
    const sorted = payments.map(payment => ({
      payment, number: canonicalNumber(payment.certificateNumber ?? ""),
    })).sort((a, b) => a.number.localeCompare(b.number));
    for (const { payment, number } of sorted) {
      const key = `cert-payment:${deal.number}:${payment.id}`;
      const amount = Math.round(payment.amount * 100);
      if (!number || amount <= 0 || !Number.isSafeInteger(amount)) {
        throw Object.assign(new Error("Для оплаты сертификатом нужны номер и положительная сумма"), { statusCode: 400 });
      }
      const [receipt] = await tx.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, key)).limit(1);
      if (receipt) {
        const value = receipt.result as { number: string; amount: number };
        if (value.number !== number || value.amount !== amount) {
          throw Object.assign(new Error("Проведённую оплату сертификатом нельзя изменить"), { statusCode: 409 });
        }
        const [current] = await tx.select().from(certificates).where(eq(certificates.number, number));
        if (current) completed.push(toCert(current));
        continue;
      }
      // Старый полностью завершённый процесс уже списал эти строки.
      const old = legacy?.result as Deal | undefined;
      const previous = old?.payments?.find(p => p.id === payment.id);
      if (previous && canonicalNumber(previous.certificateNumber ?? "") === number && previous.amount === payment.amount) {
        await tx.insert(idempotencyKeys).values({ key, scope: "certificate", result: { number, amount, legacy: true } });
        continue;
      }
      const [updated] = await tx.update(certificates).set({
        balance: sql`${certificates.balance} - ${amount}`,
        status: sql`case when ${certificates.balance} - ${amount} = 0 then 'used' else ${certificates.status} end`,
      }).where(and(eq(certificates.number, number), eq(certificates.status, "active"),
        gte(certificates.balance, amount), gte(certificates.validUntil, today),
        or(isNull(certificates.validFrom), lte(certificates.validFrom, today)))).returning();
      if (!updated) {
        const [row] = await tx.select().from(certificates).where(eq(certificates.number, number));
        const problem = spendingProblem(row ? toCert(row) : null, amount, today);
        throw Object.assign(new Error(problem ?? "Баланс сертификата изменился. Обновите заявку"), { statusCode: 409 });
      }
      await tx.insert(idempotencyKeys).values({ key, scope: "certificate", result: { number, amount } });
      completed.push(toCert(updated));
    }
    return completed;
  };
  return transaction ? commit(transaction) : db.transaction(commit);
}
