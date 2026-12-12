import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { AuthResponse, User, UserRole } from "@kassa/shared";
import {detachTaskPush,pushOwner} from "../lib/taskPush";
import { api, ApiError, getToken, setToken, tokenExpiry, isPhone, USE_MOCK } from "../api/client";

interface AuthState {
  user: User | null;
  loading: boolean;
  login: (login: string, password: string) => Promise<void>;
  redeem: (id: string, secret: string, newPassword: string) => Promise<User>;
  logout: () => void;
  changePassword: (currentPassword: string, newPassword: string) => Promise<User>;
}

const Ctx = createContext<AuthState | null>(null);

const ROLES: UserRole[] = ["consultant", "logist", "finance", "crm", "rop", "admin", "seller"];

/** Имя и роль из JWT, если /auth/me не ответил по сети. Токен при этом не стираем. */
function userFromToken(token: string): User | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((part.length + 3) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const json = JSON.parse(new TextDecoder().decode(bytes)) as {
      sub?: string;
      role?: string;
      name?: string;
      mustChangePassword?: boolean;
    };
    if (!json.sub || !json.role || !ROLES.includes(json.role as UserRole)) return null;
    return {
      id: json.sub,
      login: "",
      name: json.name ?? "",
      role: json.role as UserRole,
      mustChangePassword: json.mustChangePassword === true,
    };
  } catch {
    return null;
  }
}

const MOCK_USER: User = {
  id: "mock",
  login: "demo",
  name: "Демо",
  role: "admin",
  mustChangePassword: false,
};

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(USE_MOCK ? MOCK_USER : null);
  const [loading, setLoading] = useState<boolean>(!USE_MOCK);

  useEffect(() => {
    if (USE_MOCK) return;
    const unauthorized = () => { setUser(null); setLoading(false); };
    const storage = (e: StorageEvent) => {
      if (e.key === "kassa:session-change") window.location.reload();
    };
    window.addEventListener("kassa:unauthorized", unauthorized);
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener("kassa:unauthorized", unauthorized);
      window.removeEventListener("storage", storage);
    };
  }, []);

  useEffect(() => {
    if (USE_MOCK || !user) return;
    let timer: number;
    const check = () => {
      window.clearTimeout(timer);
      const token = getToken();
      if (!token) { setUser(null); return; }
      timer = window.setTimeout(check, Math.min(2_000_000_000, Math.max(1, tokenExpiry(token) - Date.now())));
    };
    check();
    window.addEventListener("pageshow", check);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [user]);

  useEffect(() => {
    if (USE_MOCK) return;
    const token = getToken();
    if (!token) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    // Жёсткий потолок Gate (не трогаем token — иначе гонка с опоздавшим /me)
    const hardStop = window.setTimeout(() => {
      if (!cancelled) setLoading(false);
    }, 12_000);
    api
      .get<User & { renewedToken?: string }>(isPhone() ? "/auth/me?renew=1" : "/auth/me")
      .then((u) => {
        if (cancelled || getToken() !== token) return;
        const { renewedToken, ...current } = u;
        if (renewedToken) setToken(renewedToken, false);
        setUser(current);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Выход только на ответ 401. Таймаут и обрыв сети сессию не сбрасывают.
        if (err instanceof ApiError && err.status === 401) {
          if (!getToken()) setUser(null);
          return;
        }
        const provisional = userFromToken(getToken() ?? "");
        if (provisional) setUser(provisional);
      })
      .finally(() => {
        window.clearTimeout(hardStop);
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(hardStop);
    };
  }, []);

  async function enter(res: AuthResponse) {
    const priorOwner = await pushOwner().catch(() => "");
    if (priorOwner && priorOwner !== res.user.id) await detachTaskPush(priorOwner).catch(() => {});
    setToken(res.token);
    setUser(res.user);
    return res.user;
  }

  const value: AuthState = {
    user,
    loading,
    login: async (login, password) => {
      const res = await api.post<AuthResponse>("/auth/login", { login, password });
      await enter(res);
    },
    redeem: async (id, secret, newPassword) => {
      return enter(await api.post<AuthResponse>("/auth/set-password", { id, secret, newPassword }));
    },
    logout: async () => {
      const cleanup = user && detachTaskPush(user.id).catch(() => {});
      setToken(null);
      setUser(null);
      await cleanup;
    },
    changePassword: async (currentPassword, newPassword) => {
      return enter(await api.post<AuthResponse>("/auth/change-password", { currentPassword, newPassword }));
    },
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth must be used within AuthProvider");
  return v;
}
