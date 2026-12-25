import { eq, sql } from "drizzle-orm";
import { moscowTodayYmd, type Deal } from "@kassa/shared";
import { z } from "zod";
import { db } from "../db/index.js";
import { appSettings, auditLog, users } from "../db/schema.js";
import type { SessionClaims } from "../plugins/auth.js";

const shop = z.enum(["На Бауманской", "На Пятницкой"]);
export const dayStoreInput = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  store: shop,
  previous: shop.nullable(),
}).strict();
const prefix = "day_store:";
type Store = z.infer<typeof shop>;
type Snapshot = { day: string; store: Store };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function todayStore(value: unknown, day: string): Store | null {
  const saved = value as Snapshot | undefined;
  return saved?.day === day ? saved.store : null;
}

function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

function response(day: string, store: Store | null) {
  return { day, store, validForMs: Math.max(0, Date.parse(day + "T21:00:00Z") - Date.now()) };
}

export async function getDayStore(userId: string, tx?: Tx) {
  const query = (tx ?? db).select({ value: appSettings.value }).from(appSettings)
    .where(eq(appSettings.key, prefix + userId));
  // При закрытии смены назначение не должно поменяться между проверкой и записью.
  const [row] = await (tx ? query.for("share") : query);
  const day = moscowTodayYmd();
  return response(day, todayStore(row?.value, day));
}

export async function listDayStores() {
  const rows = await db.select({ id: users.id, name: users.name, login: users.login, value: appSettings.value })
    .from(users).leftJoin(appSettings, eq(appSettings.key, sql`${prefix} || ${users.id}::text`))
    .orderBy(users.name, users.login);
  const day = moscowTodayYmd();
  return { day, staff: rows.map(({ value, ...user }) => ({ ...user, store: todayStore(value, day) })) };
}

export async function assignDayStore(userId: string, input: z.infer<typeof dayStoreInput>, actor: SessionClaims) {
  return db.transaction(async tx => {
    const [target] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    if (!target) fail(404, "Пользователь не найден");
    const key = prefix + userId;
    const [row] = await tx.select().from(appSettings).where(eq(appSettings.key, key));
    const day = moscowTodayYmd();
    if (day !== input.day) fail(409, "Начался новый день. Выберите магазин на сегодня.");
    const before = todayStore(row?.value, day);
    const after = { day, store: input.store };
    if (before === input.store) return response(day, input.store);
    if (actor.role !== "admin" && before) fail(409, "Магазин на сегодня уже выбран. Сменить его может администратор.");
    if (input.previous !== before) fail(409, "Магазин уже изменился. Проверьте текущий выбор.");
    await tx.insert(appSettings).values({ key, value: after, updatedBy: actor.name })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: after, updatedBy: actor.name, updatedAt: new Date() } });
    await tx.insert(auditLog).values({
      actorId: actor.sub, actorName: actor.name, actorRole: actor.role, action: "user.day_store_changed",
      entityType: "user", entityId: userId, before: { day, store: before }, after,
    });
    return response(day, input.store);
  });
}

// В той же транзакции, что создание заявки. Повтор уже записанной операции проверяется раньше.
export async function checkCheckoutStore(tx: Tx, userId: string, deal: Pick<Deal, "kind" | "store">) {
  const [row] = await tx.select({ value: appSettings.value }).from(appSettings)
    .where(eq(appSettings.key, prefix + userId)).for("share");
  const store = todayStore(row?.value, moscowTodayYmd());
  if (!store) fail(409, "Выберите магазин на сегодня. Если окно выбора не появилось, обновите кассу.");
  if (deal.kind === "delivery" && deal.store === "Онлайн-магазин") return;
  if (store !== deal.store) fail(409, "Магазин на сегодня изменился. Проверьте магазин и товары перед сохранением.");
}
