import { test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ToolRegistry } from "../src/tools/registry.ts";
import { installTool } from "./install-tool.ts";
import { AgentLoop } from "@hypen-space/gloop-loop";
import { ScriptedProvider } from "@hypen-space/gloop-loop/testing";
import { registerBuiltins } from "../src/tools/builtins.ts";

let server: ReturnType<typeof Bun.serve>;
let base: string;
beforeAll(() => {
  server = Bun.serve({ port: 0, fetch: () => new Response("export default {};\n") });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));

let originalCwd: string;
let dir: string;
beforeEach(() => {
  originalCwd = process.cwd();
  dir = mkdtempSync(join(tmpdir(), "gloop-install-audit-"));
  process.chdir(dir);
});
afterEach(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});

const installed = () => {
  const tools = join(dir, ".gloop", "tools");
  return existsSync(tools) ? readdirSync(tools) : [];
};

test("a URL ending in / is named after its last path segment, not '.ts'", async () => {
  const out = await installTool(`${base}/tools/weather/`, new ToolRegistry());
  expect(installed()).toEqual(["weather.ts"]);
  expect(out).toContain("Installed weather.ts");
});

test("a query string does not leak into the file name", async () => {
  await installTool(`${base}/raw/greet.ts?token=abc`, new ToolRegistry());
  expect(installed()).toEqual(["greet.ts"]);
});

test("a URL with no path to name the tool after fails clearly and writes nothing", async () => {
  const out = await installTool(`${base}/?download=1`, new ToolRegistry());
  expect(out).toMatch(/cannot derive a tool file name/i);
  expect(installed()).toEqual([]);
});

test("failed path validation rolls back new files and replacements, and startup tolerates bad files", async () => {
  function create() {
    const actor = new AgentLoop({ tools: [], codeMode: true, model: "test", provider: new ScriptedProvider([]) });
    registerBuiltins(actor.registry);
    return actor;
  }
  const actor = create();
  const valid = 'export default { name:"Custom",sdk:"custom.read",arguments:[],execute:async()=>"original" };';
  const conflicting = valid.replace("custom.read", "fs.read");
  const target = join(dir, ".gloop", "tools", "example.ts");
  await Bun.write("example.ts", conflicting);
  expect(await installTool("example.ts", actor.registry)).toContain('Duplicate SDK path "fs.read"');
  expect(installed()).toEqual([]);
  await Bun.write("example.ts", valid);
  expect(await installTool("example.ts", actor.registry)).toContain("Installed example.ts");
  await Bun.write("example.ts", conflicting);
  expect(await installTool("example.ts", actor.registry)).toContain("failed");
  expect(installed()).toEqual(["example.ts"]);
  expect(await Bun.file(target).text()).toBe(valid);
  expect(await actor.registry.get("Custom")?.execute({})).toBe("original");
  await actor.stop();
  const fresh = create();
  expect(await fresh.registry.get("Reload")?.execute({})).toContain("Reloaded.");
  expect(fresh.registry.get("Custom")?.sdk).toBe("custom.read");
  await Bun.write(target, conflicting);
  const broken = create();
  expect(await broken.registry.get("Reload")?.execute({})).toContain("Duplicate SDK path");
  expect(broken.registry.has("ReadFile")).toBe(true);
  await fresh.stop();
  await broken.stop();
});
