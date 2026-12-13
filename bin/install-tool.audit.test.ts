import { test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ToolRegistry } from "../src/tools/registry.ts";
import { installTool } from "./install-tool.ts";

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
