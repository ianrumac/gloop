import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * Drive the real headless entry point against a local OpenAI-compatible
 * server that records every request, so we can see exactly what the model
 * is sent on a rebooted run.
 */

type Msg = { role: string; content: unknown };
const requests: Msg[][] = [];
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
      const sse = chunk({ content: "ok" }) + chunk({}, "stop") + "data: [DONE]\n\n";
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
