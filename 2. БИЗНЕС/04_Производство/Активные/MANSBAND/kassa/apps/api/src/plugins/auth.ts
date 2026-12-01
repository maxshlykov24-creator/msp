import fp from "fastify-plugin";
import fastifyJwt from "@fastify/jwt";
import type { FastifyReply, FastifyRequest } from "fastify";
import { getEnv } from "../env.js";

// JWT-плагин: декораторы authenticate (любой вошедший) и requireAdmin.

const FINANCE_QUEUE_ROLES = ["finance", "rop", "admin"];
const LOGIST_ROUTES: Partial<Record<string, ReadonlySet<string>>> = {
  GET: new Set([
    "/auth/me", "/deals", "/deals/amo", "/deals/search", "/deals/:ref",
    "/deals/:ref/item-state", "/users/directory", "/tasks", "/tasks/:id", "/stats/summary",
    "/catalog/references", "/catalog/barcode", "/push/key", "/catalog/search", "/catalog/browse", "/catalog/:productId/stock",
    "/catalog/label-templates", "/suits/completeness", "/suits/half-sets",
    "/suits/breaks", "/suits/stock-stats",
  ]),
  POST: new Set([
    "/auth/change-password", "/push/subscribe", "/push/unsubscribe", "/tasks/:id/scan", "/tasks", "/tasks/movement", "/catalog/:productId/label",
    "/suits/cart-check", "/suits/price-group",
  ]),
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

declare module "fastify" {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireAdmin: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireRoles: (roles: string[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** Очередь Эдвина / счета компаний — finance|rop|admin. */
    requireFinanceQueues: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; role: string; name: string; mustChangePassword?: boolean };
    user: { sub: string; role: string; name: string; mustChangePassword?: boolean };
  }
}

export default fp(async (app) => {
  const env = getEnv();
  await app.register(fastifyJwt, {
    secret: env.JWT_SECRET,
    sign: { expiresIn: env.JWT_EXPIRES_IN },
  });

  app.decorate("authenticate", async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      await req.jwtVerify();
      if (req.user.role === "logist") {
        const method = req.method === "HEAD" ? "GET" : req.method;
        const route = req.routeOptions.url?.replace(/^\/api(?=\/)/, "");
        if (!route || !LOGIST_ROUTES[method]?.has(route)) {
          return reply.code(403).send({ message: "Действие недоступно для логиста" });
        }
      }
    } catch {
      reply.code(401).send({ message: "Не авторизован" });
    }
  });

  app.decorate("requireAdmin", async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      await req.jwtVerify();
      if (req.user.role !== "admin") {
        reply.code(403).send({ message: "Доступ только для администратора" });
      }
    } catch {
      reply.code(401).send({ message: "Не авторизован" });
    }
  });

  app.decorate("requireRoles", (roles: string[]) => {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        await req.jwtVerify();
        if (!roles.includes(req.user.role)) {
          reply.code(403).send({ message: `Недостаточно прав. Разрешённые роли: ${roles.join(", ")}` });
        }
      } catch {
        reply.code(401).send({ message: "Не авторизован" });
      }
    };
  });

  app.decorate("requireFinanceQueues", async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      await req.jwtVerify();
      if (!canAccessFinanceQueues(req.user.role)) {
        reply.code(403).send({ message: "Недостаточно прав для очереди Эдвина" });
      }
    } catch {
      reply.code(401).send({ message: "Не авторизован" });
    }
  });
});
