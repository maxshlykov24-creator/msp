import { afterCommit } from "../db/index.js";
import { sessionEnd, type SessionClaims } from "../plugins/auth.js";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import type { WsEvent, WsEventType } from "@kassa/shared";

// Простой broadcast-хаб: бэкенд шлёт события всем открытым кассам.

const owners = new WeakMap<WebSocket, string>();
export function disconnectAccount(id: string) {
  for (const ws of clients.keys()) {
    if (owners.get(ws) === id) { clients.delete(ws); ws.close(4001, "session ended"); }
  }
}

const clients = new Map<WebSocket, string>();
const logistEvents = new Set<WsEventType>(["deal.created", "deal.updated", "deal.stage_changed", "catalog.updated", "ping"]);

export function addClient(ws: WebSocket, role = "") {
  clients.set(ws, role);
  ws.on("close", () => clients.delete(ws));
  ws.on("error", () => clients.delete(ws));
}

export function broadcast<T>(type: WsEventType, payload: T) {
  if (afterCommit(() => broadcast(type, payload))) return;
  const event: WsEvent<T> = { type, at: new Date().toISOString(), payload };
  const data = JSON.stringify(event);
  for (const [ws, role] of clients) {
    if (role === "logist" && !logistEvents.has(type)) continue;
    try {
      ws.send(data);
    } catch {
      clients.delete(ws);
    }
  }
}

export function clientCount(): number {
  return clients.size;
}

/** Без JWT соединение никогда не попадает в список получателей событий. */
export function registerRealtime(app: FastifyInstance) {
  app.register(async (wsApp) => {
    wsApp.get("/ws", { websocket: true }, async (socket, req) => {
      const protocols = req.headers["sec-websocket-protocol"]?.split(",").map(value => value.trim()) ?? [];
      const token = protocols.find(value => value.startsWith("bearer."))?.slice(7);
      let role: string | undefined;
      try {
        if (!token) throw new Error("Missing token");
        const claims = wsApp.jwt.verify<SessionClaims>(token);
        const ua = req.headers["user-agent"];
        if (!await wsApp.validSession(claims, ua) || socket.readyState !== 1) throw new Error("Session ended");
        owners.set(socket, claims.sub);
        role = claims.role;
        const end = sessionEnd(claims, ua) * 1000;
        // Mobile sessions can outlast the largest Node timeout.
        let timer: NodeJS.Timeout;
        const checkEnd = () => {
          if (end <= Date.now()) { clients.delete(socket); socket.close(4001, "expired"); return; }
          timer = setTimeout(checkEnd, Math.min(end - Date.now(), 2_147_483_647));
          timer.unref();
        };
        checkEnd();
        socket.once("close", () => clearTimeout(timer));
      } catch {
        socket.close(4001, "unauthorized");
        return;
      }
      addClient(socket, role);
      socket.send(JSON.stringify({ type: "ping", at: new Date().toISOString(), payload: { ok: true } }));
    });
  });
}
