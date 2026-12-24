import { workspacePreview } from "./workspacePreview.js";
import { z } from "zod";
import { nextMoscowMidnight, phoneAgent } from "../plugins/auth.js";
import { disconnectAccount } from "../ws/hub.js";
import type { User } from "@kassa/shared";
import type { FastifyInstance } from "fastify";
import { loginSchema, changePasswordSchema } from "@kassa/shared";
import * as auth from "../services/auth.js";

export default async function authRoutes(app: FastifyInstance) {
  workspacePreview(app);
  function session(user: User, version: string | undefined, ua?: string) {
    const phone = phoneAgent(ua);
    const now = Math.floor(Date.now() / 1000);
    const token = app.jwt.sign({ sub: user.id, role: user.role, name: user.name, version,
      mustChangePassword: user.mustChangePassword, device: phone ? "phone" : "desk",
      exp: phone ? now + 90 * 86400 : nextMoscowMidnight(now) });
    return { token, user };
  }

  app.post("/auth/login", async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: "Некорректные данные" });
    const account = await auth.verifyCredentials(parsed.data.login, parsed.data.password);
    if (!account) return reply.code(401).send({ message: "Неверный логин или пароль" });
    reply.header("Cache-Control", "no-store");
    return session(account.user, account.version, req.headers["user-agent"]);
  });

  app.post("/auth/set-password", async (req, reply) => {
    const parsed = changePasswordSchema.pick({ newPassword: true }).extend({
      id: z.string().uuid(), secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: "Проверьте ссылку и новый пароль (от 8 до 256 символов)" });
    const { id, secret, newPassword } = parsed.data;
    const account = await auth.redeemPasswordLink(id, secret, newPassword);
    if (!account) return reply.code(409).send({ message: "Ссылка недействительна. Войдите с новым паролем или попросите новую ссылку." });
    reply.header("Cache-Control", "no-store");
    return session(account.user, account.version, req.headers["user-agent"]);
  });

  app.get("/auth/me", { preHandler: [app.authenticate] }, async (req, reply) => {
    const user = await auth.getUserById(req.user.sub);
    if (!user) return reply.code(401).send({ message: "Не авторизован" });
    reply.header("Cache-Control", "no-store");
    const ua = req.headers["user-agent"];
    if ((req.query as { renew?: string }).renew === "1" && phoneAgent(ua) && req.user.device !== "desk") {
      return { ...user, renewedToken: session(user, req.user.version, ua).token };
    }
    return user;
  });

  app.post("/auth/change-password", { preHandler: [app.authenticate] }, async (req, reply) => {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message });
    const res = await auth.changePassword(
      req.user.sub,
      parsed.data.currentPassword,
      parsed.data.newPassword
    );
    if (!res) return reply.code(400).send({ message: "Неверный текущий пароль или запрошена его смена" });
    disconnectAccount(req.user.sub);
    reply.header("Cache-Control", "no-store");
    return { ok: true, ...session(res.user, res.version, req.headers["user-agent"]) };
  });
}
