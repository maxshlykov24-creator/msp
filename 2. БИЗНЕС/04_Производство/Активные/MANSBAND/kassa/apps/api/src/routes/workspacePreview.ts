import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gunzip, gzip } from "node:zlib";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { getUserById } from "../services/auth.js";

const unzip = promisify(gunzip);
const zip = promisify(gzip);
type Product = { name: string; article: string; model: string; price: number };
type View = "panel" | "catalog";

async function buildViews(file: string) {
  const source = await readFile(file);
  const revision = createHash("sha256").update(source).digest("hex");
  const snapshot = JSON.parse((await unzip(source)).toString()) as {
    products: Product[];
    sales: { items: { product: number }[] }[];
  };
  const sold = new Set(snapshot.sales.flatMap((sale) => sale.items.map((item) => item.product)));
  const products = snapshot.products.map(({ name, article, model, price }) => ({
    name,
    article,
    model,
    price,
  }));
  const panel = {
    ...snapshot,
    revision,
    products: products.map((product, index) => (sold.has(index) ? product : null)),
  };
  const catalog = { revision, products };
  const [panelGz, catalogGz] = await Promise.all([zip(JSON.stringify(panel)), zip(JSON.stringify(catalog))]);
  return { panel: panelGz, catalog: catalogGz };
}

// Separate from requireFinanceQueues. This permission grants no access to live operations.
export function workspacePreview(
  app: FastifyInstance,
  lookup = getUserById,
  dir = process.env.CRM_ANALYTICS_DIR || "/root/.config/mansband",
) {
  const file = join(dir, "workspace-v1.json.gz");
  let views: { key: string; data: ReturnType<typeof buildViews> } | undefined;
  app.get<{ Querystring: { view?: View } }>(
    "/stats/workspace-preview",
    { preHandler: [app.requireRoles(["admin", "logist"])] },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store").header("Vary", "Authorization, Accept-Encoding");
      const deny = () => reply.code(403).send({ message: "Нет доступа" });
      const user = await lookup(req.user.sub);
      if (!user || user.id !== req.user.sub || user.mustChangePassword || user.role !== req.user.role)
        return deny();
      if (user.role !== "admin") {
        const access = await readFile(join(dir, "workspace-access.json"), "utf8")
          .then((raw) => JSON.parse(raw)?.subject)
          .catch(() => null);
        if (!access || user.role !== "logist" || access !== user.id) return deny();
      }
      try {
        const { view } = req.query;
        if (req.method === "HEAD") {
          await stat(file);
          return reply.type("application/json; charset=utf-8").send();
        }
        let body: Buffer;
        if (view === "panel" || view === "catalog") {
          const info = await stat(file);
          const key = [info.ino, info.size, info.mtimeMs].join(":");
          if (views?.key !== key) {
            const data = buildViews(file).catch((error) => {
              if (views?.data === data) views = undefined;
              throw error;
            });
            views = { key, data };
          }
          body = (await views.data)[view];
        } else {
          body = await readFile(file);
        }
        const accepts = req.headers["accept-encoding"]?.split(",").some((entry) => {
          const [name, q] = entry.trim().split(/;\s*q=/);
          return name === "gzip" && (q === undefined || Number(q) > 0);
        });
        if (accepts) reply.header("Content-Encoding", "gzip");
        return reply.type("application/json; charset=utf-8").send(accepts ? body : await unzip(body));
      } catch {
        return reply.code(503).send({ message: "Срез недоступен" });
      }
    },
  );
}
