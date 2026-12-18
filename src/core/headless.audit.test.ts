import { test, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync, mkdtempSync, rmSync, readdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * Drive the real headless entry point against a local OpenAI-compatible
 * server that records every request, so we can see exactly what the model
 * is sent on a rebooted run.
 */

type Msg = { role: string; content: unknown };
const requests: Msg[][] = [];
let reply: ((n: number) => string) | undefined;
let server: ReturnType<typeof Bun.serve>;
let dir: string;

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { messages: Msg[] };
      requests.push(body.messages);
      const bodyChunks = reply?.(requests.length) ?? chunk({ content: "ok" }) + chunk({}, "stop");
      const sse = bodyChunks.endsWith("EOF") ? bodyChunks.slice(0, -3) : bodyChunks + "data: [DONE]\n\n";
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  dir = mkdtempSync(join(tmpdir(), "gloop-headless-audit-"));
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const HEADLESS = join(import.meta.dir, "headless.ts");

async function runHeadless(instruction: string): Promise<number> {
  const proc = Bun.spawn(
    [process.execPath, HEADLESS, "--output", join(dir, "out.jsonl"), "--context-window", "100000", "--max-iterations", "1", "--retries", "1", instruction],
    {
      cwd: dir,
      env: { ...process.env, OPENROUTER_BASE_URL: `http://127.0.0.1:${server.port}/api/v1`, OPENROUTER_API_KEY: "test-key" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return proc.exited;
}

const userTexts = (msgs: Msg[]) =>
  msgs.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));

test("a rebooted headless run continues from history instead of re-sending the instruction", async () => {
  reply = undefined;
  const instruction = "ORIGINAL-INSTRUCTION do the thing";
  expect(await runHeadless(instruction)).toBe(0);
  const sessions = readdirSync(join(dir, ".gloop", "sessions")).filter((n) => n.endsWith(".jsonl"));
  expect(sessions).toHaveLength(1);

  // What wireRebootHandler leaves behind before respawning with the same argv.
  writeFileSync(
    join(dir, ".gloop", "reboot_session.json"),
    JSON.stringify({ reason: "loaded new code", log: join(dir, ".gloop", "sessions", sessions[0]!) }),
  );
  requests.length = 0;
  expect(await runHeadless(instruction)).toBe(0);

  expect(requests.length).toBeGreaterThan(0);
  const users = userTexts(requests[0]!);
  // The instruction is in the restored history exactly once...
  expect(users.filter((u) => u.includes("ORIGINAL-INSTRUCTION"))).toHaveLength(1);
  // ...and the new turn tells the agent it rebooted.
  expect(users.at(-1)).toContain("Rebooted successfully");
  expect(users.at(-1)).toContain("loaded new code");
}, 30_000);

const tool = (name: string, args: string) => chunk({
  tool_calls: [{index: 0, id: "c", type: "function", function: {name, arguments: args}}],
}) + chunk({}, "tool_calls");

async function launch(response: (n: number) => string, extra: string[] = []) {
  requests.length = 0;
  reply = response;
  const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../bin/launcher.ts"),
    "--task", "test", "--context-window", "100000", "--tool-mode", "code", "--retries", "1", "--max-iterations", "4", ...extra], {
    cwd: dir, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, OPENROUTER_BASE_URL: `http://127.0.0.1:${server.port}/api/v1`, OPENROUTER_API_KEY: "test-key" },
  });
  const result = await proc.exited;
  reply = undefined;
  return {code:result, stdout:(await new Response(proc.stdout).text()).trim()};
}

test("task mode rejects incomplete and malformed completion responses", async () => {
  expect((await launch(() => chunk({content:"partial"}, "length"))).code).toBe(1);
  expect((await launch(() => tool("CompleteTask", "{"))).code).toBe(1);
}, 15000);

test("task mode drains a report queued before the initial turn finished", async () => {
  const out = await launch(n => n === 1
    ? tool("RunCode", JSON.stringify({ code: "return jobs.start(async()=>42)" }))
    : chunk({content:n === 2 ? "preliminary" : "final 42"}, "stop"));
  expect(out).toEqual({code:0, stdout:"final 42"});
  expect(requests).toHaveLength(3);
}, 15000);

test("premature EOF rejects both text and complete-looking tool calls", async () => {
  expect((await launch(() => chunk({ content: "partial" }) + "EOF")).code).toBe(1);
  expect((await launch(() => chunk({
    tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "Bash", arguments: '{"command":"touch truncated"}' } }],
  }) + "EOF")).code).toBe(1);
  expect(await Bun.file(join(dir, "truncated")).exists()).toBe(false);
}, 15000);

test("failed Bash defers completion and the top-level session records the tool catalog", async () => {
  const result = await launch(n => n === 1 ? chunk({
    tool_calls: [
      { index: 0, id: "c", type: "function", function: { name: "Bash", arguments: '{"command":"exit 7"}' } },
      { index: 1, id: "d", type: "function", function: { name: "CompleteTask", arguments: '{"summary":"passed"}' } },
    ],
  }) + chunk({}, "tool_calls") : chunk({ content: "failed" }, "stop"));
  expect(result).toEqual({ code: 0, stdout: "failed" });
  expect(requests[1]?.some(m => m.role === "tool" && String(m.content).includes("exit code 7"))).toBe(true);
  const logs = join(dir, ".gloop", "sessions");
  const latest = readdirSync(logs).filter(f => f.endsWith(".jsonl")).sort().at(-1)!;
  expect(latest).not.toContain("-task-");
  const events = readFileSync(join(logs, latest), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(events.at(-1).agent).toBe("gloop");
  expect(events.filter(e => e.type === "tools_changed").at(-1).names).toContain("Bash");
}, 15000);

test("a task deadline kills a resistant foreground shell and its grandchild", async () => {
  const command = "trap '' TERM; echo yes > started; (sleep 2; echo late > escaped) & wait";
  const result = await launch(() => tool("Bash", JSON.stringify({ command })), ["--task-timeout", "1300"]);
  expect(result.code).toBe(124);
  expect(await Bun.file(join(dir, "started")).exists()).toBe(true);
  await Bun.sleep(2000);
  expect(await Bun.file(join(dir, "escaped")).exists()).toBe(false);
}, 15000);
