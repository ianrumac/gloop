import { afterEach, describe, expect, test } from "bun:test";
import { McpServer } from "../src/mcp.js";
import type { ToolDefinition } from "@hypen-space/gloop-loop";

const calls: Record<string, string>[] = [];
const tools: ToolDefinition[] = [
  {
    name: "RenderApp",
    description: "Draw an app",
    arguments: [{ name: "name", description: "App name" }, { name: "data", description: "Its data", optional: true }],
    execute: async (args) => { calls.push(args); return args.name === "bad" ? "Error: no such thing" : `Built ${args.name}`; },
  },
];

let server: McpServer | null = null;
afterEach(() => { server?.stop(); server = null; calls.length = 0; });

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
/** The decoded JSON-RPC reply. */
const rpcJson = async (url: string, body: unknown): Promise<any> => (await post(url, body)).json();

describe("MCP server for the canvas tools", () => {
  test("a client can initialise, list the tools and call one", async () => {
    server = new McpServer();
    const url = server.expose("thread-1", () => tools);

    const init = await rpcJson(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
    expect(init.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "astral" } });
    // A notification is acknowledged with no body.
    const note = await post(url, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);

    const list = await rpcJson(url, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.result.tools).toEqual([{
      name: "RenderApp", description: "Draw an app",
      inputSchema: { type: "object", properties: { name: { description: "App name" }, data: { description: "Its data" } }, required: ["name"] },
    }]);

    // Objects are passed to the tool as JSON, since tools take strings.
    const call = await rpcJson(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "RenderApp", arguments: { name: "Tree", data: { rows: [1] } } } });
    expect(call.result).toEqual({ content: [{ type: "text", text: "Built Tree" }], isError: false });
    expect(calls).toEqual([{ name: "Tree", data: '{"rows":[1]}' }]);
  });

  test("a tool's failure is a result marked as an error, not a protocol error", async () => {
    server = new McpServer();
    const url = server.expose("t", () => tools);
    const call = await rpcJson(url, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "RenderApp", arguments: { name: "bad" } } });
    expect(call.result).toEqual({ content: [{ type: "text", text: "Error: no such thing" }], isError: true });
    const unknown = await rpcJson(url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "Nope" } });
    expect(unknown.error.message).toBe("Unknown tool: Nope");
    const method = await rpcJson(url, { jsonrpc: "2.0", id: 3, method: "resources/list" });
    expect(method.error.code).toBe(-32601);
  });

  test("each thread has its own endpoint, and the address cannot be guessed", async () => {
    server = new McpServer();
    const one = server.expose("one", () => tools);
    const two = server.expose("two", () => []);
    expect((await rpcJson(two, { jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools).toEqual([]);
    expect((await rpcJson(one, { jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools).toHaveLength(1);

    const port = new URL(one).port;
    expect((await post(`http://127.0.0.1:${port}/mcp/wrong-secret/one`, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(404);
    expect((await fetch(one)).status).toBe(405); // no event stream on offer
    server.withdraw("one");
    expect((await post(one, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(404);
  });
});
