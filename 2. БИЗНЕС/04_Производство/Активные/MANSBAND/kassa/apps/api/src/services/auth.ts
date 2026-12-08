import { createHash, randomBytes, randomUUID } from "node:crypto";
import argon2 from "argon2";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { appSettings, auditLog, users } from "../db/schema.js";
import type { User } from "@kassa/shared";

function toUser(r: typeof users.$inferSelect): User {
  return {
    id: r.id,
    login: r.login,
    name: r.name,
    role: r.role as User["role"],
    mustChangePassword: r.mustChangePassword,
    store: r.store ?? undefined,
  };
}

/**
 * Временный пароль для ведомости доступов: показываем один раз при создании
 * учётки или сбросе, в базе лежит только хеш (созвон 04.09).
 */
export function generateTempPassword(): string {
  return randomBytes(9).toString("base64url"); // ~12 символов
}

interface AccessState {
  version: string;
  reset?: { digest: string; expiresAt: number };
}

const accessKey = (id: string) => `user_access:${id}`;
const accessJoin = eq(appSettings.key, sql`'user_access:' || ${users.id}::text`);
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");

export async function sessionAccount(id: string) {
  const [row] = await db.select({ role: users.role, state: appSettings.value }).from(users)
    .leftJoin(appSettings, accessJoin).where(eq(users.id, id)).limit(1);
  if (!row) return null;
  const state = row.state as AccessState | null;
  return { role: row.role, version: state?.version, pending: Boolean(state?.reset) };
}

export async function verifyCredentials(login: string, password: string) {
  const [row] = await db.select({ user: users, state: appSettings.value }).from(users)
    .leftJoin(appSettings, accessJoin).where(eq(users.login, login)).limit(1);
  const state = row?.state as AccessState | null;
  if (!row || state?.reset) return null;
  const ok = await argon2.verify(row.user.passwordHash, password).catch(() => false);
  return ok ? { user: toUser(row.user), version: state?.version } : null;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function setAccess(tx: Transaction, id: string, state: AccessState, actor: string) {
  const values = { value: state, updatedBy: actor, updatedAt: new Date() };
  await tx.insert(appSettings).values({ key: accessKey(id), ...values })
    .onConflictDoUpdate({ target: appSettings.key, set: values });
}

export async function issuePasswordLink(id: string, actor: { sub: string; name: string; role: string }) {
  const secret = randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + 30 * 60_000;
  return db.transaction(async tx => {
    const [target] = await tx.select({ login: users.login }).from(users).where(eq(users.id, id)).for("update");
    if (!target) return null;
    await setAccess(tx, id, { version: randomUUID(), reset: { digest: digest(secret), expiresAt } }, actor.name);
    await tx.insert(auditLog).values({ actorId: actor.sub, actorName: actor.name, actorRole: actor.role,
      action: "user.password_link_issued", entityType: "user", entityId: id });
    return { secret, expiresAt, login: target.login };
  });
}

export async function redeemPasswordLink(id: string, secret: string, password: string) {
  return db.transaction(async tx => {
    const [target] = await tx.select({ name: users.name }).from(users).where(eq(users.id, id)).for("update");
    if (!target) return null;
    const [stored] = await tx.select().from(appSettings).where(eq(appSettings.key, accessKey(id)));
    const state = stored?.value as AccessState | undefined;
    if (!state?.reset || state.reset.expiresAt <= Date.now() || state.reset.digest !== digest(secret)) return null;
    const [row] = await tx.update(users).set({ passwordHash: await argon2.hash(password), mustChangePassword: false })
      .where(eq(users.id, id)).returning();
    const version = randomUUID();
    await setAccess(tx, id, { version }, target.name);
    await tx.insert(auditLog).values({ actorId: id, actorName: row!.name, actorRole: row!.role,
      action: "user.password_changed", entityType: "user", entityId: id });
    return { user: toUser(row!), version };
  });
}

export async function getUserById(id: string): Promise<User | null> {
  const rows = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return rows[0] ? toUser(rows[0]) : null;
}

export async function listUsers(): Promise<User[]> {
  const rows = await db.select().from(users).orderBy(users.name);
  return rows.map(toUser);
}

/** Имена живых продавцов и колл-менеджеров. Без логина и пароля. */
export async function listStaffDirectory(): Promise<Array<{ name: string; role: string; store: string | null }>> {
  const rows = await db
    .select({ name: users.name, role: users.role, store: users.store })
    .from(users)
    .orderBy(users.name);
  // Нина выходит в зал, а доступ к шаблонам определяется ролью её учётки.
  return rows
    .map((row) => row.role === "admin" && row.name.trim() === "Нина"
      ? { ...row, role: "consultant" }
      : row)
    .filter((row) => ["consultant", "crm", "logist"].includes(row.role));
}

export async function updateUserRole(id: string, role: User["role"]): Promise<User | null> {
  const [row] = await db.update(users).set({ role }).where(eq(users.id, id)).returning();
  return row ? toUser(row) : null;
}

/**
 * Создание пользователя из интерфейса (созвон 20.08, п.7). Логин уникален;
 * пароль временный — при первом входе система требует его сменить.
 */
export async function createUser(input: {
  login: string;
  name: string;
  password?: string;
  role: User["role"];
  store?: string;
}): Promise<{ user?: User; tempPassword?: string; error?: string }> {
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.login, input.login)).limit(1);
  if (existing[0]) return { error: `Логин «${input.login}» уже занят` };
  const password = input.password?.length ? input.password : generateTempPassword();
  const passwordHash = await argon2.hash(password);
  const [row] = await db
    .insert(users)
    .values({
      login: input.login,
      name: input.name,
      passwordHash,
      role: input.role,
      store: input.store ?? null,
      mustChangePassword: true,
    })
    .returning();
  if (!row) return { error: "Не удалось создать пользователя" };
  return { user: toUser(row), tempPassword: password };
}

/**
 * Сброс пароля администратором: выдаёт новый временный пароль и требует смены
 * при входе. Нужен, когда сотрудник потерял доступ или ведомость устарела.
 */
export async function resetPassword(
  id: string
): Promise<{ user?: User; tempPassword?: string; error?: string }> {
  const password = generateTempPassword();
  const passwordHash = await argon2.hash(password);
  return db.transaction(async tx => {
    const [row] = await tx.update(users).set({ passwordHash, mustChangePassword: true })
      .where(eq(users.id, id)).returning();
    if (!row) return { error: "Пользователь не найден" };
    await setAccess(tx, id, { version: randomUUID() }, "Сброс временного пароля");
    return { user: toUser(row), tempPassword: password };
  });
}

/** Магазин сотрудника в ведомости доступов. */
export async function updateUserStore(id: string, store: string | null): Promise<User | null> {
  const [row] = await db.update(users).set({ store }).where(eq(users.id, id)).returning();
  return row ? toUser(row) : null;
}

export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string
) {
  return db.transaction(async tx => {
    const [row] = await tx.select().from(users).where(eq(users.id, userId)).for("update");
    if (!row || !await argon2.verify(row.passwordHash, currentPassword).catch(() => false)) return null;
    const [stored] = await tx.select().from(appSettings).where(eq(appSettings.key, accessKey(userId)));
    if ((stored?.value as AccessState | undefined)?.reset) return null;
    const [updated] = await tx.update(users).set({ passwordHash: await argon2.hash(newPassword), mustChangePassword: false })
      .where(eq(users.id, userId)).returning();
    const version = randomUUID();
    await setAccess(tx, userId, { version }, row.name);
    return { user: toUser(updated!), version };
  });
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password);
}
