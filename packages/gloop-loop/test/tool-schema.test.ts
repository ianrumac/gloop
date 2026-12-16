/**
 * Tool arguments beyond strings: JSON Schema on arguments, typed input for
 * tools, zod-defined tools — natively and in code mode.
 */

import { test, expect, describe } from "bun:test";
import * as z from "zod";
import { AgentLoop } from "../src/agent.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { defineTool } from "../src/tools/define.js";
import { schemaToTs, typedInput } from "../src/tools/schema.js";
import { buildSdk } from "../src/codemode/index.js";
import type { ToolDefinition } from "../src/tools/types.js";
import type { JsonToolCall } from "../src/ai/types.js";
import { ScriptedProvider, tc } from "./mock-provider.js";

const seen: Array<{ args: Record<string, string>; input?: Record<string, unknown> }> = [];

const search: ToolDefinition = {
  name: "Search",
  sdk: "code.search",
  description: "Search files",
  arguments: [
    { name: "patterns", description: "What to look for", schema: { type: "array", items: { type: "string" } } },
    { name: "mode", description: "How", optional: true, schema: { enum: ["regex", "literal"] } },
    { name: "limit", description: "Max hits", optional: true, type: "integer" },
    { name: "options", description: "Options", optional: true, schema: { type: "object", properties: { deep: { type: "boolean" }, ext: { type: "array", items: { type: "string" } } }, required: ["deep"] } },
  ],
  execute: async (args, ctx) => {
    seen.push({ args, ...(ctx?.input && { input: ctx.input }) });
    return "ok";
  },
};

const deploy = defineTool({
  name: "Deploy",
  sdk: "ops.deploy",
  description: "Deploy services",
  input: z.object({
    services: z.array(z.string()).min(1).describe("Service names"),
    env: z.enum(["staging", "prod"]).default("staging").describe("Target"),
    options: z.object({ dryRun: z.boolean(), replicas: z.number().int().optional() }).optional(),
  }),
  returns: "{ deployed: string[]; env: string }",
  execute: async ({ services, env, options }) => ({
    output: `deployed ${services.join(",")} to ${env}${options?.dryRun ? " (dry run)" : ""}`,
    data: { deployed: services, env },
  }),
});

/** A native call with raw JSON arguments. */
const call = (id: string, name: string, json: unknown): JsonToolCall => ({ id, type: "function", function: { name, arguments: JSON.stringify(json) } });
const toolMessages = (agent: AgentLoop) => agent.convo.getHistory().filter((m) => m.role === "tool").map((m) => m.content);

describe("schemaToTs", () => {
  test("renders the common shapes", () => {
    expect(schemaToTs({ type: "string" })).toBe("string");
    expect(schemaToTs({ type: "integer" })).toBe("number");
    expect(schemaToTs({ enum: ["a", "b", 3] })).toBe('"a" | "b" | 3');
    expect(schemaToTs({ type: "array", items: { type: "string" } })).toBe("string[]");
    expect(schemaToTs({ type: "array", items: { enum: ["x", "y"] } })).toBe('Array<"x" | "y">');
    expect(schemaToTs({ type: "object", properties: { a: { type: "number" }, "b-c": { type: "boolean" } }, required: ["a"] })).toBe('{ a: number; "b-c"?: boolean }');
    expect(schemaToTs({ type: "object", additionalProperties: { type: "number" } })).toBe("Record<string, number>");
    expect(schemaToTs({ anyOf: [{ type: "string" }, { type: "null" }] })).toBe("string | null");
    expect(schemaToTs({ type: ["string", "number"] })).toBe("string | number");
    expect(schemaToTs({})).toBe("unknown");
  });
});

describe("argument schemas — native tool calling", () => {
  test("the model is shown the real JSON Schema", () => {
    const registry = new ToolRegistry();
    registry.register(search);
    registry.register(deploy);
    const [s, d] = registry.toJsonTools().map((t) => t.function.parameters);
    expect(s!.properties.patterns).toEqual({ type: "array", items: { type: "string" }, description: "What to look for" });
    expect(s!.properties.mode).toEqual({ enum: ["regex", "literal"], description: "How" });
    expect(s!.properties.limit).toEqual({ type: "integer", description: "Max hits" });
    expect(s!.required).toEqual(["patterns"]);
    expect(d!.properties.services).toMatchObject({ type: "array", items: { type: "string" }, description: "Service names" });
    expect(d!.properties.env).toMatchObject({ type: "string", enum: ["staging", "prod"] });
    expect(d!.required).toEqual(["services"]);
  });

  test("the tool gets typed values in ctx.input and their string form in args", async () => {
    seen.length = 0;
    const agent = new AgentLoop({
      provider: new ScriptedProvider([
        { toolCalls: [call("c1", "Search", { patterns: ["a", "b"], limit: 5, options: { deep: true, ext: ["ts"] } })] },
        // A model that stringifies everything still works.
        { toolCalls: [call("c2", "Search", { patterns: '["x"]', limit: "7", mode: "regex" })] },
        { text: "done" },
      ]),
      model: "m",
      tools: [search],
    });
    await agent.sendSync("go");
    expect(seen[0]).toEqual({
      args: { patterns: '["a","b"]', limit: "5", options: '{"deep":true,"ext":["ts"]}' },
      input: { patterns: ["a", "b"], limit: 5, options: { deep: true, ext: ["ts"] } },
    });
    expect(seen[1]!.input).toEqual({ patterns: ["x"], limit: 7, mode: "regex" });
    await agent.stop();
  });

  test("defineTool validates, applies defaults and reports what is wrong", async () => {
    const agent = new AgentLoop({
      provider: new ScriptedProvider([
        { toolCalls: [call("c1", "Deploy", { services: ["api", "web"], options: { dryRun: true } })] },
        { toolCalls: [call("c2", "Deploy", { services: [], env: "moon" })] },
        { text: "done" },
      ]),
      model: "m",
      tools: [deploy],
    });
    await agent.sendSync("go");
    const [ok, bad] = toolMessages(agent);
    expect(ok).toBe("deployed api,web to staging (dry run)");
    expect(bad).toContain("Invalid arguments for Deploy:");
    expect(bad).toContain("services");
    expect(bad).toContain("env");
    await agent.stop();
  });
});

describe("argument schemas — code mode", () => {
  test("declarations carry the TypeScript types", () => {
    const { declarations } = buildSdk([search, deploy], [], { throwOnFailure: true });
    expect(declarations).toContain('patterns: string[];');
    expect(declarations).toContain('mode?: "regex" | "literal";');
    expect(declarations).toContain("limit?: number;");
    expect(declarations).toContain("options?: { deep: boolean; ext?: string[] };");
    expect(declarations).toContain('deploy(services: string[], env?: "staging" | "prod", options?: { dryRun: boolean; replicas?: number }): Promise<{ deployed: string[]; env: string }>;');
  });

  test("code passes real arrays and objects; wrong types fail with the usage", async () => {
    seen.length = 0;
    const agent = new AgentLoop({
      provider: new ScriptedProvider([
        { toolCalls: [tc("c1", "RunCode", { code: `
          await code.search({ patterns: ["a"], options: { deep: false } });
          const d = await ops.deploy(["api"], "prod", { dryRun: false, replicas: 2 });
          let wrong; try { await code.search("not-an-array"); } catch (e) { wrong = e.message; }
          let invalid; try { await ops.deploy(["api"], "moon"); } catch (e) { invalid = e.name + ": " + e.output.split("\\n")[0]; }
          return { d, wrong, invalid };` })] },
        { text: "done" },
      ]),
      model: "m",
      tools: [search, deploy],
      codeMode: { throwOnFailure: true },
    });
    await agent.sendSync("go");
    expect(seen[0]!.input).toEqual({ patterns: ["a"], options: { deep: false } });
    const out = JSON.parse(toolMessages(agent)[0]!);
    expect(out.d).toEqual({ deployed: ["api"], env: "prod" });
    expect(out.wrong).toContain('Argument "patterns" must be an array, got "not-an-array"');
    expect(out.invalid).toBe("ToolError: Invalid arguments for Deploy:");
    await agent.stop();
  });

  test("a lone object is the argument itself when the first argument takes an object", async () => {
    let got: unknown;
    const configure: ToolDefinition = {
      name: "Configure",
      description: "c",
      arguments: [
        { name: "settings", description: "s", type: "object" },
        { name: "note", description: "n", optional: true },
      ],
      execute: async (_a, ctx) => { got = ctx?.input; return "ok"; },
    };
    const sdk = buildSdk([configure]).bind(async (name, args, call) => {
      await configure.execute(args, { input: call!.input });
      return { success: true, output: "ok" };
    }) as any;
    await sdk.tools.Configure({ theme: "dark" });
    expect(got).toEqual({ settings: { theme: "dark" } });
    await sdk.tools.Configure({ settings: { theme: "light" }, note: "hi" });
    expect(got).toEqual({ settings: { theme: "light" }, note: "hi" });
  });
});

test("typedInput leaves values it cannot convert alone", () => {
  const args = [{ name: "n", type: "number" as const }, { name: "o", type: "object" as const }, { name: "s" }];
  expect(typedInput(args, { n: "abc", o: "{broken", s: 5 })).toEqual({ n: "abc", o: "{broken", s: 5 });
});
