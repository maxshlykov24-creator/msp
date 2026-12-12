import fp from "fastify-plugin";
import fastifyJwt from "@fastify/jwt";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sessionAccount } from "../services/auth.js";
import { getEnv } from "../env.js";

// JWT-плагин: декораторы authenticate (любой вошедший) и requireAdmin.

const FINANCE_QUEUE_ROLES = ["finance", "rop", "admin"];
const LOGIST_ROUTES: Partial<Record<string, ReadonlySet<string>>> = {
  GET: new Set([
    "/users/me/day-store", "/auth/me", "/deals", "/deals/board", "/deals/amo", "/deals/search", "/deals/:ref",
    "/deals/:ref/linked-returns", "/deals/:ref/item-state", "/users/directory", "/tasks", "/tasks/:id", "/stats/summary",
    "/catalog/references", "/catalog/barcode", "/push/key", "/catalog/search", "/catalog/browse", "/catalog/:productId/stock",
    "/catalog/label-templates", "/suits/completeness", "/suits/half-sets",
    "/suits/breaks", "/suits/stock-stats",
  ]),
  POST: new Set([
    "/auth/change-password", "/push/subscribe", "/push/unsubscribe", "/tasks/:id/scan", "/tasks", "/tasks/movement", "/catalog/:productId/label",
    "/suits/cart-check", "/suits/price-group",
  ]),
  PUT: new Set(["/users/me/day-store"]),
  PATCH: new Set(["/tasks/:id/complete", "/tasks/:id/reopen"]),
};

export function canAccessFinanceQueues(role: string): boolean {
  return FINANCE_QUEUE_ROLES.includes(role);
}

/** В журнал не должны попадать JWT, секрет вебхука и поисковые телефоны. */
export function safeRequestLog(req: { method: string; url: string; hostname?: string; ip?: string }) {
  return { method: req.method, url: req.url.split("?")[0], hostname: req.hostname, remoteAddress: req.ip };
}

export function completedDealEditError(stage: string, role: string, reason?: string): { status: number; message: string } | null {
  if (!["Успех", "Провал", "Не слив"].includes(stage)) return null;
  if (!["rop", "admin"].includes(role)) return { status: 403, message: "Завершённую заявку может изменить только РОП или администратор" };
  if (!reason?.trim()) return { status: 400, message: "Укажите причину изменения завершённой заявки" };
  return null;
}

export interface SessionClaims {
  sub: string;
  role: string;
  name: string;
  mustChangePassword?: boolean;
  version?: string;
  device?: "phone" | "desk";
  iat?: number;
  exp?: number;
}

export const phoneAgent = (ua = "") => /iPhone|iPod|Android.+Mobile|Windows Phone/i.test(ua);

export function nextMoscowMidnight(seconds: number) {
  const offset = 3 * 3600;
  return (Math.floor((seconds + offset) / 86400) + 1) * 86400 - offset;
}

export function sessionEnd(claims: SessionClaims, ua?: string) {
  if (!claims.exp || !claims.iat) return 0;
  if (phoneAgent(ua) && claims.device !== "desk") return claims.exp;
  if (claims.device === "phone") return 0;
  return Math.min(claims.exp, nextMoscowMidnight(claims.iat));
}

declare module "fastify" {
  interface FastifyInstance {
    validSession: (claims: SessionClaims, ua?: string) => Promise<boolean>;
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireAdmin: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireRoles: (roles: string[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** Очередь Эдвина / счета компаний — finance|rop|admin. */
    requireFinanceQueues: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: SessionClaims;
    user: SessionClaims;
  }
}

async function accountAllowsSession(claims: SessionClaims) {
  const account = await sessionAccount(claims.sub);
  return !!account && !account.pending && account.version === claims.version && account.role === claims.role;
}

export default fp<{ accountAllowsSession?: typeof accountAllowsSession }>(async (app, options) => {
  const env = getEnv();
  await app.register(fastifyJwt, {
    secret: env.JWT_SECRET,
    sign: { expiresIn: env.JWT_EXPIRES_IN },
  });

  const accountAllowed = options.accountAllowsSession ?? accountAllowsSession;
  app.decorate("validSession", async (claims: SessionClaims, ua?: string) => {
    if (sessionEnd(claims, ua) * 1000 <= Date.now()) return false;
    return accountAllowed(claims);
  });
  async function verify(req: FastifyRequest, reply: FastifyReply) {
    const ended = { code: "SESSION_ENDED", message: "Войдите в кассу заново" };
    try { await req.jwtVerify(); }
    catch { reply.code(401).send(ended); return false; }
    try {
      if (await app.validSession(req.user, req.headers["user-agent"])) return true;
      reply.code(401).send(ended);
    } catch { reply.code(503).send({ message: "Кассе не удалось проверить сессию. Попробуйте ещё раз." }); }
    return false;
  }

  app.decorate("authenticate", async (req: FastifyRequest, reply: FastifyReply) => {
    if (!await verify(req, reply)) return;
    if (req.user.role === "logist") {
      const method = req.method === "HEAD" ? "GET" : req.method;
      const route = req.routeOptions.url?.replace(/^\/api(?=\/)/, "");
      if (!route || !LOGIST_ROUTES[method]?.has(route)) {
        return reply.code(403).send({ message: "Действие недоступно для логиста" });
      }
    }
  });

  function roleGuard(roles: string[], message: string) {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      if (!await verify(req, reply)) return;
      if (!roles.includes(req.user.role)) reply.code(403).send({ message });
    };
  }
  app.decorate("requireAdmin", roleGuard(["admin"], "Доступ только для администратора"));
  app.decorate("requireRoles", (roles: string[]) =>
    roleGuard(roles, `Недостаточно прав. Разрешённые роли: ${roles.join(", ")}`));
  app.decorate("requireFinanceQueues", roleGuard(FINANCE_QUEUE_ROLES, "Недостаточно прав для очереди Эдвина"));
});
