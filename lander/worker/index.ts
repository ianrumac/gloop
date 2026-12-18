/**
 * Landing page Worker: static assets, plus the live gloop stream.
 *
 *   GET  /live/ws        WebSocket: recent backlog, then every new event
 *   GET  /live/recent    JSON: recent events (no-WebSocket fallback)
 *   GET  /live/history   JSON: older events, ?before=<id>&limit=<n> (the /log/ page)
 *   POST /live/ingest    the VM's relay pushes events (Bearer INGEST_TOKEN)
 *   *    /llm/v1/*       OpenRouter gateway for the VM (Bearer GATEWAY_TOKEN):
 *                        holds the real key and only allows ALLOWED_MODELS,
 *                        so a key leaked on stream is worth very little.
 */

import { DurableObject } from "cloudflare:workers";
import { redact, truncate, type StreamEvent } from "../../deploy/live/lib.ts";

export interface Env {
  ASSETS: Fetcher;
  LIVE: DurableObjectNamespace<LiveStream>;
  OPENROUTER_API_KEY: string;
  GATEWAY_TOKEN: string;
  INGEST_TOKEN: string;
  ALLOWED_MODELS: string;
}

const BACKLOG = 300;
const KEEP = 500_000;
const PAGE_MAX = 1000;
const OPENROUTER = "https://openrouter.ai/api/v1";

function bearer(req: Request): string {
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7) : "";
}

/** Constant-time string compare. */
function same(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/llm/v1/")) return gateway(req, env, url);
    if (url.pathname.startsWith("/live/")) {
      if (url.pathname === "/live/ingest" && !same(bearer(req), env.INGEST_TOKEN)) return json({ error: "unauthorized" }, 401);
      const stub = env.LIVE.get(env.LIVE.idFromName("gloop"));
      return stub.fetch(req);
    }
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;

async function gateway(req: Request, env: Env, url: URL): Promise<Response> {
  if (!same(bearer(req), env.GATEWAY_TOKEN)) return json({ error: { message: "unauthorized" } }, 401);
  const path = url.pathname.slice("/llm/v1".length);
  const allowed = env.ALLOWED_MODELS.split(",").map((s) => s.trim()).filter(Boolean);
  let body: string | undefined;

  if (req.method === "POST") {
    if (path !== "/chat/completions") return json({ error: { message: "only chat completions are allowed" } }, 403);
    body = await req.text();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return json({ error: { message: "invalid JSON" } }, 400);
    }
    const requested = [payload.model, ...(Array.isArray(payload.models) ? payload.models : [])];
    const bad = requested.find((m) => typeof m !== "string" || !allowed.includes(m));
    if (bad !== undefined) {
      return json({ error: { message: `model not allowed: ${String(bad)}. Allowed: ${allowed.join(", ")}` } }, 403);
    }
  } else if (req.method !== "GET" || !(path === "/models" || path.startsWith("/models/"))) {
    return json({ error: { message: "not allowed" } }, 403);
  }

  if (!env.OPENROUTER_API_KEY) {
    return json({ error: { message: "gateway has no OPENROUTER_API_KEY: set it with `wrangler secret put OPENROUTER_API_KEY`" } }, 503);
  }
  const upstream = await fetch(OPENROUTER + path + url.search, {
    method: req.method,
    headers: {
      authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
      "content-type": "application/json",
      "x-title": "gloop live",
    },
    body,
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
  });
}

interface StoredEvent extends StreamEvent {
  id: number;
}

/** One instance holds the stream: recent events in SQLite, viewers as hibernating WebSockets. */
export class LiveStream extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
  }

  private recent(limit = BACKLOG): StoredEvent[] {
    const rows = this.sql.exec<{ id: number; body: string }>("SELECT id, body FROM events ORDER BY id DESC LIMIT ?", limit).toArray();
    return rows.reverse().map((r) => ({ id: r.id, ...(JSON.parse(r.body) as StreamEvent) }));
  }

  private secrets(): string[] {
    return [this.env.GATEWAY_TOKEN, this.env.INGEST_TOKEN, this.env.OPENROUTER_API_KEY];
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);

    if (pathname === "/live/ws") {
      if (req.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ kind: "backlog", events: this.recent(), viewers: this.ctx.getWebSockets().length }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (pathname === "/live/recent") return json({ events: this.recent() });

    // Older events, oldest first: ?before=<id>&limit=<n>.
    if (pathname === "/live/history") {
      const q = new URL(req.url).searchParams;
      const before = Number(q.get("before")) || Number.MAX_SAFE_INTEGER;
      const limit = Math.min(PAGE_MAX, Math.max(1, Number(q.get("limit")) || 500));
      const rows = this.sql
        .exec<{ id: number; body: string }>("SELECT id, body FROM events WHERE id < ? ORDER BY id DESC LIMIT ?", before, limit)
        .toArray();
      const events = rows.reverse().map((r) => ({ id: r.id, ...(JSON.parse(r.body) as StreamEvent) }));
      return json({ events, more: rows.length === limit });
    }

    if (pathname === "/live/ingest" && req.method === "POST") {
      let incoming: unknown;
      try {
        const body = (await req.json()) as { events?: unknown; reset?: unknown };
        // The relay's owner can wipe the backlog (e.g. before a backfill).
        if (body.reset === true) {
          this.sql.exec("DELETE FROM events");
          return json({ ok: true, reset: true });
        }
        incoming = body.events;
      } catch {
        return json({ error: "invalid JSON" }, 400);
      }
      if (!Array.isArray(incoming)) return json({ error: "events must be an array" }, 400);
      const secrets = this.secrets();
      const added: StoredEvent[] = [];
      for (const raw of incoming.slice(0, 500)) {
        if (!raw || typeof raw !== "object") continue;
        const r = raw as Record<string, unknown>;
        const ev: StreamEvent = {
          ts: typeof r.ts === "number" ? r.ts : Date.now(),
          type: typeof r.type === "string" ? r.type.slice(0, 40) : "unknown",
          text: truncate(redact(typeof r.text === "string" ? r.text : "", secrets)),
        };
        if (typeof r.name === "string") ev.name = r.name.slice(0, 80);
        if (typeof r.ok === "boolean") ev.ok = r.ok;
        const body = JSON.stringify(ev);
        const row = this.sql.exec<{ id: number }>("INSERT INTO events (body) VALUES (?) RETURNING id", body).one();
        added.push({ id: row.id, ...ev });
      }
      if (added.length > 0) {
        this.sql.exec("DELETE FROM events WHERE id <= ?", added[added.length - 1]!.id - KEEP);
        const msg = JSON.stringify({ kind: "events", events: added });
        for (const ws of this.ctx.getWebSockets()) {
          try {
            ws.send(msg);
          } catch { /* closed */ }
        }
      }
      return json({ ok: true, added: added.length });
    }

    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") ws.send(JSON.stringify({ kind: "pong", viewers: this.ctx.getWebSockets().length }));
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code, "bye");
    } catch { /* already closed */ }
  }
}
