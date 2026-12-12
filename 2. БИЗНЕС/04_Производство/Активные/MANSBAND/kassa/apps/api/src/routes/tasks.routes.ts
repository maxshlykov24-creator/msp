import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { isTestDeal, movementTaskSchema, taskSchema } from "@kassa/shared";
import * as taskService from "../services/tasks.js";
import * as deals from "../services/deals.js";
import { appendAudit } from "../services/audit.js";

const querySchema = z.object({
  role: z.string().optional(),
  status: z.string().optional(),
  store: z.string().optional(),
  dealNumber: z.coerce.number().int().positive().optional(),
});

async function testDealHidden(dealNumber: number | null | undefined, role: string): Promise<boolean> {
  if (role === "admin" || dealNumber == null) return false;
  const deal = await deals.getByNumber(dealNumber);
  return !!deal && isTestDeal(deal);
}

export function canAccessTask(task: { kind: string; metadata?: Record<string, unknown> }, user: { role: string; sub: string }) {
  return task.kind !== "defect_sticker" || ["admin", "rop"].includes(user.role)
    || task.metadata?.assigneeUserId === user.sub;
}

export default async function tasksRoutes(app: FastifyInstance) {
  app.get("/tasks", { preHandler: [app.authenticate] }, async (req, reply) => {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ message: "Некорректный фильтр задач" });
    const tasks = (await taskService.listTasks(parsed.data)).filter(task => canAccessTask(task, req.user));
    if (req.user.role === "admin") return tasks;
    const hidden = await deals.testDealKeys();
    return tasks.filter((task) => task.dealNumber == null || !hidden.numbers.has(task.dealNumber));
  });

  // Включая CDEK: задачи создаются только этим ручным endpoint, без авто-событий.
  app.post("/tasks", { preHandler: [app.authenticate] }, async (req, reply) => {
    const parsed = taskSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message });
    if(parsed.data.kind==="movement_accept") return reply.code(400).send({message:"Приёмка создаётся подтверждённой отправкой"});
    const dueDate = parsed.data.metadata?.dueDate;
    if (typeof dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
      return reply.code(400).send({ message: "Укажите срок" });
    }
    if (await testDealHidden(parsed.data.dealNumber, req.user.role)) {
      return reply.code(404).send({ message: "Заявка не найдена" });
    }
    // createdBy = ФИО из JWT; в metadata дублируем userId — чтобы отличить одноимённых.
    const task = await taskService.createTask(
      {
        ...parsed.data,
        metadata: {
          ...(parsed.data.kind==="movement" ? {needsSetup:true, dueDate, assigneeName:parsed.data.metadata?.assigneeName} : parsed.data.metadata ?? {}),
          createdByUserId: req.user.sub,
        },
      },
      req.user.name
    );
    await appendAudit({
      actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
      action: "task.created",
      entityType: "task",
      entityId: task.id,
      after: task,
    });
    return task;
  });

  app.post("/tasks/movement", { preHandler: [app.authenticate] }, async (req, reply) => {
    const parsed = movementTaskSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: parsed.error.issues[0]?.message });
    if (await testDealHidden(parsed.data.dealNumber, req.user.role)) {
      return reply.code(404).send({ message: "Заявка не найдена" });
    }
    const authorRole =
      req.user.role === "supply" || req.user.role === "logist"
        ? "logist"
        : req.user.role === "callmanager" || req.user.role === "crm"
          ? "crm"
          : "consultant";
    try {
      const task = await taskService.createMovement(
        {
          ...parsed.data,
          metadata: {
            ...(parsed.data.metadata ?? {}),
            createdByUserId: req.user.sub,
            authorRole,
          },
        },
        req.user.name
      );
      await appendAudit({
        actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
        action: "movement.created",
        entityType: "task",
        entityId: task.id,
        after: task,
      });
      return task;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Не удалось создать перемещение";
      return reply.code(400).send({ message });
    }
  });

  app.patch("/tasks/:id/reopen", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const current = await taskService.getTask(id);
    if (current && (!canAccessTask(current, req.user) || await testDealHidden(current.dealNumber, req.user.role))) {
      return reply.code(404).send({ message: "Задача не найдена" });
    }
    try {
      const task = await taskService.reopenTask(id, req.user.name);
      if (!task) return reply.code(404).send({ message: "Задача не найдена" });
      await appendAudit({
        actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
        action: "task.reopened",
        entityType: "task",
        entityId: id,
        after: task,
      });
      return task;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Не удалось отменить выполнение";
      return reply.code(400).send({ message });
    }
  });

  app.get("/tasks/:id",{preHandler:[app.authenticate]},async(req,reply)=>{
    const task=await taskService.getTask((req.params as {id:string}).id);
    if(!task || !canAccessTask(task, req.user) || await testDealHidden(task.dealNumber,req.user.role)) return reply.code(404).send({message:"Задача не найдена"});
    return task;
  });

  app.post("/tasks/:id/scan",{preHandler:[app.authenticate]},async(req,reply)=>{
    const payload=z.object({code:z.string().trim().min(1).max(200),event:z.string().uuid()}).safeParse(req.body);
    if (!payload.success) return reply.code(400).send({message:"Некорректный скан"});
    const {id}=req.params as {id:string};
    const current=await taskService.getTask(id);
    if (!current || await testDealHidden(current.dealNumber,req.user.role)) return reply.code(404).send({message:"Задача не найдена"});
    try {return await taskService.scanMovement(id,payload.data.code,payload.data.event);}
    catch(e){return reply.code(409).send({message:(e as Error).message});}
  });

  app.post("/tasks/:id/loss",{preHandler:[app.requireRoles(["admin","rop"])]},async(req,reply)=>{
    const parsed=z.object({document:z.string().uuid()}).safeParse(req.body);
    if(!parsed.success) return reply.code(400).send({message:"Укажите ID проведённого списания МойСклад"});
    try {
      return await taskService.closeMovementLoss((req.params as {id:string}).id,parsed.data.document,req.user.name);
    } catch (e) {return reply.code(409).send({message:(e as Error).message});}
  });
  app.patch("/tasks/:id/complete", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const current = await taskService.getTask(id);
    if (current && (!canAccessTask(current, req.user) || await testDealHidden(current.dealNumber, req.user.role))) {
      return reply.code(404).send({ message: "Задача не найдена" });
    }
    try {
      const body=z.object({receipt:z.object({operationId:z.string().uuid(),version:z.number().int().nonnegative(),quantities:z.record(z.number().int().positive())}).optional()}).parse(req.body ?? {});
      const task = await taskService.completeTask(id, req.user.name, body.receipt);
      if (!task) return reply.code(404).send({ message: "Задача не найдена" });
      await appendAudit({
        actor: { id: req.user.sub, name: req.user.name, role: req.user.role },
        action: "task.completed",
        entityType: "task",
        entityId: id,
        after: task,
      });
      return task;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Не удалось закрыть задачу";
      return reply.code(400).send({ message });
    }
  });
}
