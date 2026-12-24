import { z } from "zod";

// Все секреты и настройки — только из окружения (.env на сервере, _private локально).
// Падаем на старте, если не хватает критичного.

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("production"),
  PORT: z.coerce.number().default(3001),
  HOST: z.string().default("0.0.0.0"),

  DATABASE_URL: z.string().min(1, "DATABASE_URL обязателен"),

  JWT_SECRET: z.string().min(16, "JWT_SECRET слишком короткий"),
  JWT_EXPIRES_IN: z.string().default("12h"),

  CERTIFICATE_SERVICE_KEY: z.string().min(32).optional(),
  CRM_AUTOMATION_SERVICE_KEY: z.string().min(32).optional(),
  CRM_AUTOMATION_TASKS_ENABLED: z.enum(["true", "false"]).default("false"),
  MESSAGE_TEMPLATES_URL: z.string().url().optional(),
  MESSAGE_TEMPLATES_KEY: z.string().min(24).optional(),

  // amoCRM
  AMOCRM_API_BASE: z.string().url(),
  AMOCRM_LONG_LIVED_TOKEN: z.string().min(20),
  AMOCRM_PIPELINE_SALES: z.coerce.number(),
  AMOCRM_PIPELINE_COMPLAINTS: z.coerce.number(),
  AMOCRM_TYPED_PIPELINES_ENABLED: z.enum(["true", "false"]).default("false"),
  AMOCRM_TYPED_PIPELINES: z.string().default("{}"),
  AMOCRM_ASYNC_EDITS: z.enum(["true", "false"]).default("false"),

  // МойСклад
  KASSA_MODE: z.enum(["legacy", "local"]).default("legacy"),
  LOCAL_CRM_ENABLED: z.enum(["true","false"]).default("true"),
  MS_IMPORT_ENABLED: z.enum(["true", "false"]).default("false"),
  MOYSKLAD_API_BASE: z.string().optional(),
  MOYSKLAD_API_TOKEN: z.string().optional(),

  // Сидируемые пользователи (логин:пароль), пароли при первом входе меняются
  SEED_ADMIN_LOGIN: z.string().default("max"),
  SEED_ADMIN_PASSWORD: z.string().optional(),
  SEED_ADMIN_NAME: z.string().default("Максим"),
  SEED_MISHA_LOGIN: z.string().default("misha"),
  SEED_MISHA_PASSWORD: z.string().optional(),
  SEED_MISHA_NAME: z.string().default("Миша"),

  // Webhooks (секрет для проверки входящих)
  WEBHOOK_SECRET: z.string().default("change-me"),

  // Telegram (Фаза 4) — опционально
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_GROUP_BAUMANSKAYA: z.string().optional(),
  TELEGRAM_GROUP_PYATNITSKAYA: z.string().optional(),

  // Публичный адрес (для регистрации вебхуков)
  PUBLIC_BASE_URL: z.string().url().default("https://mansband-kassa.ru"),

  // Период фонового рефреша каталога/справочников, мин (устар. — оставлен для совместимости).
  SYNC_INTERVAL_MIN: z.coerce.number().default(30),

  // Период сверки остатков с МойСклад, мин (полная перезапись зеркала МС → сервер).
  // Между сверками остаток корректен за счёт оптимистичного списания при продаже.
  // С 29.07 синкаем 7 складов вместо 2 — интервал увеличен, иначе выгрузка не успевает.
  STOCK_SYNC_INTERVAL_MIN: z.coerce.number().default(60),
  // Час суточного синка номенклатуры (0–23) по локальному времени контейнера (TZ).
  CATALOG_SYNC_HOUR: z.coerce.number().int().min(0).max(23).default(7),
});

export type Env = z.infer<typeof schema>;

function msConfigured(env: Env) {
  return !!env.MOYSKLAD_API_TOKEN && env.MOYSKLAD_API_TOKEN.length >= 20 &&
    z.string().url().safeParse(env.MOYSKLAD_API_BASE).success;
}
export function localMode() { return getEnv().KASSA_MODE === "local"; }
export function importEnabled() {
  return localMode() && getEnv().MS_IMPORT_ENABLED === "true" && msConfigured(getEnv());
}

let cached: Env | null = null;

export function getEnv(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Некорректное окружение:\n${issues}`);
  }
  if (parsed.data.KASSA_MODE === "legacy" && !msConfigured(parsed.data)) {
    throw new Error("Для старого режима нужен доступ к МойСклад");
  }
  cached = parsed.data;
  return cached;
}
