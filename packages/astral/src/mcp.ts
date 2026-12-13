/**
 * Astral's canvas tools, served over MCP.
 *
 * Codex has no way to be handed tools in process: it only speaks to MCP
 * servers.  So Astral runs one, on loopback, and points each Codex thread at
 * its own endpoint — the tools are bound to a thread (an app drawn by one
 * conversation lands on that conversation's board), so the thread is part of
 * the address.
 *
 * This is MCP's streamable-HTTP transport in its simplest form: each POST
 * carries JSON-RPC and is answered with JSON.  Nothing is pushed from the
 * server, so there is no event stream and no session to keep.
 */

import { randomBytes } from "node:crypto";
import type { ToolDefinition } from "@hypen-space/gloop-loop";

const PROTOCOL_VERSION = "2025-06-18";

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
}

/** A tool argument as JSON Schema.  Tools take strings; a model may still pass a number or an object. */
function inputSchema(tool: ToolDefinition) {
  return {
    type: "object",
    properties: Object.fromEntries(tool.arguments.map((a) => [a.name, { description: a.description }])),
    required: tool.arguments.filter((a) => !a.optional).map((a) => a.name),
  };
}

export class McpServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  /** In the path of every endpoint: other local processes cannot guess it. */
  private readonly secret = randomBytes(18).toString("hex");
  private readonly toolsets = new Map<string, () => ToolDefinition[]>();

  /** Make a set of tools reachable, and return the URL to give the client. */
  expose(key: string, tools: () => ToolDefinition[]): string {
    this.toolsets.set(key, tools);
    const server = (this.server ??= Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      // A tool that draws can run for minutes while a render agent works.
      idleTimeout: 255,
      fetch: (req) => this.handle(req),
    }));
    return `http://127.0.0.1:${server.port}/mcp/${this.secret}/${encodeURIComponent(key)}`;
  }

  withdraw(key: string): void {
    this.toolsets.delete(key);
  }

  stop(): void {
    this.server?.stop(true);
    this.server = null;
  }

  private async handle(req: Request): Promise<Response> {
    const [, root, secret, key] = new URL(req.url).pathname.split("/");
    const tools = root === "mcp" && secret === this.secret ? this.toolsets.get(decodeURIComponent(key ?? "")) : undefined;
    if (!tools) return new Response("Not found", { status: 404 });
    // No server-to-client stream is offered.
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
    }
    const batch = Array.isArray(body);
    const replies = (await Promise.all((batch ? (body as RpcRequest[]) : [body as RpcRequest]).map((r) => this.answer(r, tools()))))
      .filter((r): r is object => r !== null);
    // Notifications get no reply at all.
    if (replies.length === 0) return new Response(null, { status: 202 });
    return Response.json(batch ? replies : replies[0]);
  }

  private async answer(request: RpcRequest, tools: ToolDefinition[]): Promise<object | null> {
    const { id, method, params } = request ?? {};
    if (id === undefined || id === null) return null; // a notification
    const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
    const error = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

    switch (method) {
      case "initialize":
        return result({
          protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "astral", version: "0.0.1" },
          instructions: "Tools that draw on the user's Astral board.",
        });
      case "ping":
        return result({});
      case "tools/list":
        return result({
          tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchema(t) })),
        });
      case "tools/call": {
        const tool = tools.find((t) => t.name === params?.name);
        if (!tool) return error(-32602, `Unknown tool: ${params?.name}`);
        const args: Record<string, string> = {};
        for (const [name, value] of Object.entries(params?.arguments ?? {})) {
          if (value !== undefined && value !== null) args[name] = typeof value === "string" ? value : JSON.stringify(value);
        }
        try {
          const text = await tool.execute(args);
          return result({ content: [{ type: "text", text }], isError: text.startsWith("Error") });
        } catch (err) {
          return result({ content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });
        }
      }
      default:
        return error(-32601, `Method not found: ${method}`);
    }
  }
}
