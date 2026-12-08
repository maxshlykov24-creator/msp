import { assignDayStore, dayStoreInput, getDayStore, listDayStores } from "../services/dayStore.js";
import { z } from "zod";
import { disconnectAccount } from "../ws/hub.js";
import type { FastifyInstance } from "fastify";
import { createUserSchema, updateUserRoleSchema, updateUserStoreSchema } from "@kassa/shared";
import * as auth from "../services/auth.js";
import { appendAudit } from "../services/audit.js";

export default async function usersRoutes(app: FastifyInstance) {
  app.get("/users/me/day-store", { preHandler: [app.authenticate] }, async (req, reply) => {
    return reply.header("Cache-Control", "no-store").send(await getDayStore(req.user.sub));
  });

  app.put("/users/me/day-store", { preHandler: [app.authenticate] }, async (req, reply) => {
    const parsed = dayStoreInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: "Проверьте дату и магазин" });
    return assignDayStore(req.user.sub, parsed.data, req.user);
  });

  app.get("/users/day-stores", { preHandler: [app.requireAdmin] }, async (_req, reply) =>
    reply.header("Cache-Control", "no-store").send(await listDayStores()));

  app.put("/users/:id/day-store", { preHandler: [app.requireAdmin] }, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    const parsed = dayStoreInput.safeParse(req.body);
    if (!id.success || !parsed.success) return reply.code(400).send({ message: "Проверьте сотрудника, дату и магазин" });
    return assignDayStore(id.data, parsed.data, req.user);
  });

  app.get("/users/directory", { preHandler: [app.authenticate] }, async () => auth.listStaffDirectory());

  app.get("/users", { preHandler: [app.requireRoles(["rop", "admin"])] }, async () => auth.listUsers());

  // Заводка учёток команды из интерфейса (созвон 20.08, п.7). Только admin.
  app.post("/users", { preHandler: [app.requireRoles(["admin"])] }, async (req, reply) => {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message });
    const result = await auth.createUser(parsed.data);
    if (!result.user) return reply.code(409).send({ message: result.error });
    await appendAudit({
      actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
      action: "user.created",
      entityType: "user",
      entityId: result.user.id,
      after: { login: result.user.login, name: result.user.name, role: result.user.role },
    });
    // Временный пароль отдаём один раз — он нужен ведомости доступов.
    return { ...result.user, tempPassword: result.tempPassword };
  });

  app.post("/users/:id/password-link", { preHandler: [app.requireRoles(["admin"])] }, async (req, reply) => {
    const id = z.string().uuid().safeParse((req.params as { id: string }).id);
    if (!id.success) return reply.code(400).send({ message: "Некорректный пользователь" });
    const result = await auth.issuePasswordLink(id.data, req.user);
    if (!result) return reply.code(404).send({ message: "Пользователь не найден" });
    disconnectAccount(id.data);
    return reply.header("Cache-Control", "no-store").send(result);
  });

  // Сброс пароля: новый временный пароль виден один раз (созвон 04.09).
  app.post(
    "/users/:id/reset-password",
    { preHandler: [app.requireRoles(["admin"])] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const result = await auth.resetPassword(id);
      if (!result.user) return reply.code(404).send({ message: result.error });
      disconnectAccount(id);
      await appendAudit({
        actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
        action: "user.password_reset",
        entityType: "user",
        entityId: id,
        after: { login: result.user.login },
      });
      return { ...result.user, tempPassword: result.tempPassword };
    }
  );

  app.patch("/users/:id/store", { preHandler: [app.requireRoles(["admin"])] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = updateUserStoreSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: "Некорректный магазин" });
    const updated = await auth.updateUserStore(id, parsed.data.store || null);
    if (!updated) return reply.code(404).send({ message: "Пользователь не найден" });
    await appendAudit({
      actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
      action: "user.store_changed",
      entityType: "user",
      entityId: id,
      after: { store: updated.store },
    });
    return updated;
  });

  app.patch("/users/:id/role", { preHandler: [app.requireRoles(["admin"])] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = updateUserRoleSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: "Некорректная роль" });
    const before = await auth.getUserById(id);
    if (!before) return reply.code(404).send({ message: "Пользователь не найден" });
    const updated = await auth.updateUserRole(id, parsed.data.role);
    await appendAudit({
      actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
      action: "user.role_changed",
      entityType: "user",
      entityId: id,
      before: { role: before.role },
      after: { role: updated?.role },
    });
    return updated;
  });
}
