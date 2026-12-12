import type { FastifyInstance } from "fastify";
import type { Deal } from "@kassa/shared";
import { isTestDeal } from "@kassa/shared";
import { sql } from "../db/index.js";
import * as amo from "../clients/amo.js";

// Подстановка имени клиента из amoCRM по телефону (используется при вводе
// телефона в формах кассы — «Телефон → имя»).

export default async function contactsRoutes(app: FastifyInstance) {
  app.get("/contacts/local", { preHandler: [app.authenticate] }, async (req, reply) => {
    const digits = String((req.query as {phone?: string}).phone ?? "").replace(/\D/g, "");
    if (digits.length < 10) return reply.code(400).send({message: "Введите телефон целиком"});
    const rows = await sql<{ data: Deal }[]>`select data from deals
      where right(regexp_replace(data->>'clientPhone', '[^0-9]', '', 'g'),10) = ${digits.slice(-10)}
      order by created_at desc, number desc`;
    const visible = rows.map(row => row.data).filter(deal => req.user.role === "admin" || !isTestDeal(deal));
    return { client: visible[0] ?? null, sliv: visible.find(deal => deal.kind === "sliv") ?? null };
  });
  app.get("/contacts/by-phone", { preHandler: [app.authenticate] }, async (req, reply) => {
    const { phone } = req.query as { phone?: string };
    // Только цифры — Safari/прокси иногда плохо переваривают «+7 (926) …» в query
    const digits = String(phone ?? "").replace(/\D/g, "");
    if (digits.length < 10) {
      return reply.code(400).send({ message: "Нужен телефон (минимум 10 цифр)" });
    }
    const contact = await amo.findContactByPhone(digits).catch(() => {
      throw Object.assign(new Error("Не удалось проверить контакт в CRM"), { statusCode: 502 });
    });
    if (!contact) return reply.code(404).send({ message: "Контакт не найден" });
    return { id: contact.id, name: contact.name };
  });
}
