/**
 * Regression tests for bugs found auditing the gloop-loop periphery
 * (provider, builder, tools, skills, io, memory, output).
 */

import { test, expect, describe, afterAll } from "bun:test";
import { mkdir, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { OpenRouterProvider } from "../src/ai/provider.js";
import { AIConversation } from "../src/ai/builder.js";
import { createNodeIO } from "../src/defaults/io.js";
import { createFileMemory } from "../src/defaults/memory.js";
import { jsonToolCallsToToolCalls } from "../src/tools/parser.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { registerBuiltins, type BuiltinIO } from "../src/tools/builtins.js";
import { truncateOutput } from "../src/tools/output.js";
import {
  applySkillSubstitutions,
  createInvokeSkillTool,
  parseSkillMarkdown,
} from "../src/skills.js";
import { ScriptedProvider } from "../src/testing.js";

const enc = new TextEncoder();
const sseChunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

describe("OpenRouterProvider stream", () => {
  let cancelled = false;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      await req.json();
      // One chunk, then the body stays open forever.
      return new Response(new ReadableStream({
        start(c) { c.enqueue(enc.encode(sseChunk({ content: "a" }))); },
        cancel() { cancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  afterAll(() => server.stop(true));

  test("breaking out of textStream (return()) aborts the HTTP request", async () => {
    const p = new OpenRouterProvider({ apiKey: "k", baseUrl: `http://127.0.0.1:${server.port}/v1` });
    const s = p.stream({ model: "m", messages: [{ role: "user", content: "x" }] });
    for await (const d of s.textStream) {
      expect(d).toBe("a");
      break;
    }
    for (let i = 0; i < 50 && !cancelled; i++) await Bun.sleep(10);
    expect(cancelled).toBe(true);
  });
});

describe("AIConversation stream wrapper", () => {
  test("return() after the stream finished does not record the reply twice", async () => {
    const convo = new AIConversation(new ScriptedProvider([{ text: "hello" }]), "m");
    const s = convo.stream("hi");
    const it = s.textStream;
    while (!(await it.next()).done) { /* drain */ }
    await it.return?.();
    expect(convo.getHistory()).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
  });
});

describe("createNodeIO().exec", () => {
  test("a multi-byte UTF-8 character split across output chunks is decoded intact", async () => {
    const io = createNodeIO();
    const r = await io.exec("printf '\\342\\202'; sleep 0.2; printf '\\254'");
    expect(r.stdout).toBe("€");
  });

  test("a timeout beyond setTimeout's 32-bit range does not fire immediately", async () => {
    const io = createNodeIO();
    const r = await io.exec("sleep 0.2; echo ok", 3_000_000_000);
    expect(r.timedOut).toBe(false);
    expect(r.stdout.trim()).toBe("ok");
  });
});

describe("jsonToolCallsToToolCalls", () => {
  test("object and array argument values are JSON-encoded, not '[object Object]'", () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "WriteFile",
      description: "",
      arguments: [{ name: "path", description: "" }, { name: "content", description: "" }],
      execute: async () => "",
    });
    const [call] = jsonToolCallsToToolCalls([{
      id: "1",
      type: "function",
      function: { name: "WriteFile", arguments: JSON.stringify({ path: "a.json", content: { a: [1, 2] } }) },
    }], reg);
    expect(call!.args.content).toBe('{"a":[1,2]}');
    const [arr] = jsonToolCallsToToolCalls([{
      id: "2",
      type: "function",
      function: { name: "WriteFile", arguments: JSON.stringify({ path: "a.json", content: ["x", "y"] }) },
    }], reg);
    expect(arr!.args.content).toBe('["x","y"]');
  });
});

describe("skills", () => {
  test("$ sequences in arguments are inserted literally", () => {
    expect(applySkillSubstitutions("Pay $0", "$$5")).toBe("Pay $$5");
    expect(applySkillSubstitutions("Echo $ARGUMENTS", "a$&b")).toBe("Echo a$&b");
  });

  test("an argument that looks like a placeholder is not substituted again", () => {
    expect(applySkillSubstitutions("$0 then $1", `"$1" b`)).toBe("$1 then b");
    expect(applySkillSubstitutions("first=$0 all=$ARGUMENTS", "$ARGUMENTS")).toBe("first=$ARGUMENTS all=$ARGUMENTS");
  });

  test("frontmatter-only SKILL.md without a trailing newline is parsed", () => {
    const p = parseSkillMarkdown("---\nname: deploy\ndescription: Ship it\n---", "dir");
    expect(p.name).toBe("deploy");
    expect(p.description).toBe("Ship it");
    expect(p.body).toBe("");
  });

  test("InvokeSkill's optional `arguments` is not required in the JSON schema", () => {
    const tool = createInvokeSkillTool([{ name: "x", description: "d", dir: "/a", body: "b" }])!;
    const reg = new ToolRegistry();
    reg.register(tool);
    expect(reg.toJsonTools()[0]!.function.parameters.required).toEqual(["name"]);
  });
});

describe("createFileMemory", () => {
  test("concurrent remember() calls keep every entry", async () => {
    const dir = join(tmpdir(), `gloop-audit-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    try {
      const mem = createFileMemory({ dir });
      await Promise.all(["one", "two", "three", "four"].map((s) => mem.remember(s)));
      const text = await mem.read();
      for (const s of ["one", "two", "three", "four"]) expect(text).toContain(s);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an absolute `dir` is used as-is, not joined onto cwd", async () => {
    const dir = join(tmpdir(), `gloop-audit-${randomUUID()}`);
    try {
      const mem = createFileMemory({ dir });
      await mem.remember("note");
      expect(await readFile(join(dir, "memory.md"), "utf-8")).toBe("note");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Patch_file", () => {
  test("a patch that deletes a file is not reported as applied to /dev/null", async () => {
    const files = new Map<string, string>([["gone.txt", "a\nb\n"]]);
    const io: BuiltinIO = {
      readFile: async (p) => { const c = files.get(p); if (c === undefined) throw new Error("nf"); return c; },
      fileExists: async (p) => files.has(p),
      writeFile: async (p, c) => { files.set(p, c); },
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    };
    const reg = new ToolRegistry();
    registerBuiltins(reg, io);
    const patch = "--- a/gone.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n";
    await expect(reg.get("Patch_file")!.execute({ patch })).rejects.toThrow(/delet/i);
    expect(files.has("/dev/null")).toBe(false);
    expect(files.get("gone.txt")).toBe("a\nb\n");
  });
});

describe("truncateOutput", () => {
  test("never splits a surrogate pair at the head/tail cut", () => {
    const text = "a" + "😀".repeat(20);
    const out = truncateOutput(text, 10);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});

describe("withRetry backoff timer", () => {
  test("an abort during backoff clears the sleep timer", async () => {
    const { withRetry } = await import("../src/retry.js");
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const live = new Set<unknown>();
    (globalThis as any).setTimeout = (fn: any, ms: number, ...a: any[]) => {
      const t = realSet(() => { live.delete(t); fn(...a); }, ms);
      if (ms >= 60_000) live.add(t);
      return t;
    };
    (globalThis as any).clearTimeout = (t: any) => { live.delete(t); realClear(t); };
    try {
      const ac = new AbortController();
      const p = withRetry(
        { attempts: 2, backoffMs: 60_000, maxBackoffMs: 60_000 },
        async () => { throw new Error("boom"); },
        { signal: ac.signal, onRetry: () => queueMicrotask(() => ac.abort()) },
      );
      await expect(p).rejects.toThrow();
      expect(live.size).toBe(0);
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
  });
});
