import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { getEnv } from "../env.js";
import * as schema from "./schema.js";

const env = getEnv();

// Один пул соединений на процесс.
const pool = postgres(env.DATABASE_URL, {
  max: 10,
  idle_timeout: 30,
});

const root = drizzle(pool, { schema });
type Session = { db: typeof root; sql: typeof pool; events: Array<() => void> };
const current = new AsyncLocalStorage<Session>();

// Keep existing Drizzle and raw SQL callers on the same connection during checkout.
export const db = new Proxy(root, {
  get(target, key) {
    const source = current.getStore()?.db ?? target;
    const value = Reflect.get(source, key);
    return typeof value === "function" ? value.bind(source) : value;
  },
});
export const sql = new Proxy(pool, {
  apply(target, self, args) {
    return Reflect.apply(current.getStore()?.sql ?? target, self, args);
  },
  get(target, key) {
    return Reflect.get(current.getStore()?.sql ?? target, key);
  },
});
export function afterCommit(event: () => void) {
  const tx = current.getStore();
  if (!tx) return false;
  tx.events.push(event);
  return true;
}
export function inTransaction() {
  return !!current.getStore();
}
export async function atomic<T>(run: () => Promise<T>): Promise<T> {
  if (inTransaction()) return run();
  const events: Session["events"] = [];
  const result = await pool.begin(async (connection) => {
    const session = connection as unknown as typeof pool;
    Object.defineProperty(session, "options", { value: pool.options });
    const executor = drizzle(session, { schema });
    // Nested repositories join this transaction. Any SQL error aborts the whole checkout.
    Object.defineProperty(executor, "transaction", {
      value: (fn: (tx: typeof executor) => Promise<unknown>) => fn(executor),
    });
    return current.run({ db: executor, sql: session, events }, run);
  });
  for (const event of events) event();
  return result as T;
}

export { schema };
