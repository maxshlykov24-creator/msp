// Тонкий типизированный HTTP-клиент к бэкенду кассы.
// База берётся из VITE_API_BASE (по умолчанию относительный /api — проксируется nginx).

const rawApi = import.meta.env.VITE_API_BASE as string | undefined;
const API_BASE = rawApi && rawApi.trim() ? rawApi.trim() : "/api";

const TOKEN_KEY = "kassa_token";
/** Обычные запросы. */
const REQUEST_TIMEOUT_MS = 45_000;
/** Проверка сессии — быстро падаем на экран входа. */
const ME_TIMEOUT_MS = 10_000;

// Native <img> requests cannot attach the SPA's Authorization header.
// Only same-site requests to the photo directory receive this session cookie.
let photoSession: string | null | undefined;
function syncPhotoSession(token: string | null) {
  if (photoSession === token) return;
  const secure = location.protocol === "https:" ? "; Secure" : "";
  try {
    document.cookie = "kassa_photo_session=" + encodeURIComponent(token ?? "") +
      "; Path=/catalog-photos/; SameSite=Strict" + secure + (token ? "" : "; Max-Age=0");
    photoSession = token;
  } catch {
    // The ordinary bearer session still works when the browser blocks cookies.
  }
}
/** Логин на Safari/LTE: первый POST иногда «висит» до abort. */
const LOGIN_TIMEOUT_MS = 45_000;
/** Список заявок. */
const DEALS_TIMEOUT_MS = 20_000;

export const isPhone = () => /iPhone|iPod|Android.+Mobile|Windows Phone/i.test(navigator.userAgent);
const DESK_COOKIE = "kassa_desk_session";

function deskCookie(token: string | null) {
  document.cookie = DESK_COOKIE + "=" + (token ?? "") + "; Path=/; SameSite=Strict" +
    (location.protocol === "https:" ? "; Secure" : "") + (token ? "" : "; Max-Age=0");
}

export function tokenExpiry(token: string) {
  try {
    const payload = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    return Number(payload.exp) * 1000 || 0;
  } catch { return 0; }
}

export function getToken(): string | null {
  try {
    let token: string | null;
    if (isPhone()) token = localStorage.getItem(TOKEN_KEY);
    else {
      localStorage.removeItem(TOKEN_KEY); // Удалить длительную сессию предыдущей версии на общем ПК.
      token = document.cookie.split("; ").find(c => c.startsWith(DESK_COOKIE + "="))?.slice(DESK_COOKIE.length + 1) ?? null;
    }
    if (token && tokenExpiry(token) <= Date.now()) {
      setToken(null);
      return null;
    }
    syncPhotoSession(token);
    return token;
  } catch { return null; }
}

export function setToken(token: string | null, notify = true) {
  if (isPhone() && token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  if (!isPhone() || !token) deskCookie(token);
  syncPhotoSession(token);
  if (notify) localStorage.setItem("kassa:session-change", String(Date.now()) + Math.random());
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function isAuthPath(path: string): boolean {
  return path.startsWith("/auth/");
}

function timeoutFor(method: string, path: string): number {
  if (path === "/auth/login" && method === "POST") return LOGIN_TIMEOUT_MS;
  if (path.split("?")[0] === "/auth/me") return ME_TIMEOUT_MS;
  if (isAuthPath(path)) return ME_TIMEOUT_MS;
  if (path === "/stats/workspace-preview?view=panel" || (method === "HEAD" && path === "/stats/workspace-preview")) return 10_000;
  if (path === "/stats/workspace-preview?view=catalog") return 20_000;
  if (path === "/deals" || path.startsWith("/deals?")) return DEALS_TIMEOUT_MS;
  return REQUEST_TIMEOUT_MS;
}

async function requestOnce<T>(
  method: string,
  path: string,
  body: unknown | undefined,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload && payload.length >= 10 * 1024 * 1024 && new Blob([payload]).size > 40 * 1024 * 1024) {
    throw new ApiError(413, "Уменьшите размер фото в заявке");
  }
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, timeoutMs);

  let res: Response;
  let text: string;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: payload,
      signal: ctrl.signal,
      cache: "no-store",
      credentials: "same-origin",
    });
    text = await res.text();
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError") {
      throw new ApiError(408, "Сервер не ответил вовремя. Проверьте сеть и попробуйте снова.");
    }
    throw new ApiError(0, "Нет связи с сервером");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }

  if (method === "HEAD" && res.ok) return undefined as T;
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    if (res.ok) throw new ApiError(502, "Получен неполный ответ от кассы");
  }
  if (!text && res.ok && ![204, 205].includes(res.status)) throw new ApiError(502, "Касса вернула пустой ответ");

  if (res.status === 401) {
    const sessionEnded = path.split("?")[0] === "/auth/me" ||
      (data && typeof data === "object" && "code" in data && data.code === "SESSION_ENDED");
    if (sessionEnded && token && getToken() === token) {
      setToken(null);
      try {
        window.dispatchEvent(new CustomEvent("kassa:unauthorized"));
      } catch {
        // SSR / нет window
      }
    }
    const msg =
      data && typeof data === "object" && "message" in data
        ? String((data as { message?: string }).message)
        : "Не авторизован";
    throw new ApiError(401, msg || "Не авторизован");
  }

  if (!res.ok) {
    const msg =
      (data && typeof data === "object" && ("message" in data || "error" in data)
        ? String(
            (data as { message?: string; error?: string }).message ||
              (data as { error?: string }).error
          )
        : null) || `Ошибка ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

/** Прогрев соединения перед логином (Safari/LTE). */
export async function warmupApi(): Promise<void> {
  try {
    await requestOnce("GET", "/health", undefined, 8_000);
  } catch {
    // игнорируем — логин всё равно попробуем
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  if (method !== "GET" && method !== "HEAD") reads.clear();
  const timeoutMs = timeoutFor(method, path);
  const maxAttempts =
    method === "POST" && path === "/auth/login" ? 3 : method === "GET" && path === "/auth/me" ? 1 : 1;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await requestOnce<T>(method, path, body, timeoutMs, signal);
    } catch (err) {
      lastErr = err;
      const retryable =
        err instanceof ApiError && (err.status === 408 || err.status === 0);
      if (!retryable || attempt >= maxAttempts) break;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  throw lastErr;
}

/** Собирает query без `undefined`, пустых строк и ручной конкатенации URL. */
export function apiPath(
  path: string,
  params: Record<string, string | number | boolean | null | undefined>
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    query.set(key, String(value));
  }
  const suffix = query.toString();
  return suffix ? `${path}?${suffix}` : path;
}

/** Бинарный ответ (PDF бирки и т.п.) — мимо JSON-парсинга. */
export async function apiBlob(method: string, path: string, body?: unknown): Promise<Blob> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      cache: "no-store",
      credentials: "same-origin",
    });
    if (!res.ok) {
      let msg = `Ошибка ${res.status}`;
      try {
        const data = JSON.parse(await res.text()) as { message?: string };
        if (data?.message) msg = data.message;
      } catch {
        // не JSON — оставляем статус
      }
      throw new ApiError(res.status, msg);
    }
    return await res.blob();
  } catch (error) {
    if (ctrl.signal.aborted) throw new ApiError(408, "Файл не был получен вовремя");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const reads = new Map<string, Promise<unknown>>();
function read<T>(path: string, signal?: AbortSignal): Promise<T> {
  if (signal || !/^\/(tasks|users\/directory|contacts\/local|users\/me\/day-store)(\?|$)/.test(path)) {
    return request<T>("GET", path, undefined, signal);
  }
  const key = JSON.stringify([getToken(), path]);
  const existing = reads.get(key);
  if (existing) return existing as Promise<T>;
  const pending = request<T>("GET", path).finally(() => {
    if (reads.get(key) === pending) reads.delete(key);
  });
  reads.set(key, pending);
  return pending;
}
export const api = {
  get: read,
  head: (path: string, signal?: AbortSignal) => request<void>("HEAD", path, undefined, signal),
  getQuery: <T>(
    path: string,
    params: Record<string, string | number | boolean | null | undefined>, signal?: AbortSignal
  ) => read<T>(apiPath(path, params), signal),
  post: <T>(path: string, body?: unknown) => request<T>("POST", path, body),
  put: <T>(path: string, body?: unknown) => request<T>("PUT", path, body),
  patch: <T>(path: string, body?: unknown) => request<T>("PATCH", path, body),
  del: <T>(path: string) => request<T>("DELETE", path),
};

export const USE_MOCK = (import.meta.env.VITE_USE_MOCK as string | undefined) === "1";
