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
import { manageContextFork } from "../src/defaults/context-manager.js";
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

// ---------------------------------------------------------------------------
// Second audit pass
// ---------------------------------------------------------------------------

describe("createFileMemory forget", () => {
  const withMem = async (fn: (mem: ReturnType<typeof createFileMemory>) => Promise<void>) => {
    const dir = join(tmpdir(), `gloop-audit-${randomUUID()}`);
    try { await fn(createFileMemory({ dir })); } finally { await rm(dir, { recursive: true, force: true }); }
  };

  test("a case-length-changing character before the match does not shift the cut", () => withMem(async (mem) => {
    await mem.remember("İİ istanbul");
    await mem.remember("drop XYZ entry");
    await mem.remember("last");
    await mem.forget("xyz");
    expect(await mem.read()).toBe("İİ istanbul\nlast");
  }));

  test("removes the whole entry containing the query, not a fragment of it", () => withMem(async (mem) => {
    await mem.remember("line with keyword inside");
    await mem.remember("other");
    await mem.forget("KEYWORD");
    expect(await mem.read()).toBe("other");
  }));

  test("a blank query is a no-op", () => withMem(async (mem) => {
    await mem.remember("keep");
    await mem.forget("   ");
    expect(await mem.read()).toBe("keep");
  }));
});

describe("llmContextStrategy indexing", () => {
  const call = (id: string, name: string, args: Record<string, string>) =>
    ({ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } });

  test("without a system message, #0 (the first user message) is deletable and the prompt does not claim a system message", async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [call("c1", "DeleteMessages", { indexes: "0,1" })] },
      { toolCalls: [call("c2", "Summarize", { summary: "S" })] },
      { toolCalls: [call("c3", "CompleteTask", { summary: "done" })] },
      { text: "" },
    ]);
    const convo = new AIConversation(provider, "m", "sys");
    convo.setHistory([
      { role: "user", content: "old q" },
      { role: "assistant", content: "old a" },
      { role: "user", content: "new q" },
    ]);
    await manageContextFork(convo, "prune");
    const sent = JSON.stringify(provider.calls[0]!.messages);
    expect(sent).not.toContain("system message (#0)");
    const h = convo.getHistory();
    expect(h.map((m) => m.content)).toEqual([
      expect.stringContaining("summary of conversation history"),
      "new q",
    ]);
  });

  test("the summary goes where the deleted messages were, after any kept leading messages", async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [call("c1", "DeleteMessages", { indexes: "1,2" })] },
      { toolCalls: [call("c2", "Summarize", { summary: "S" })] },
      { toolCalls: [call("c3", "CompleteTask", { summary: "done" })] },
      { text: "" },
    ]);
    const convo = new AIConversation(provider, "m", "sys");
    convo.setHistory([
      { role: "user", content: "task" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "a2" },
    ]);
    await manageContextFork(convo, "prune");
    const h = convo.getHistory().map((m) => m.content);
    expect(h[0]).toBe("task");
    expect(h[1]).toContain("summary of conversation history");
    expect(h.slice(2)).toEqual(["a2"]);
  });

  test("DeleteMessages accepts ranges and comma lists", async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [call("c1", "DeleteMessages", { indexes: "1-3, 5" })] },
      { toolCalls: [call("c3", "CompleteTask", { summary: "done" })] },
      { text: "" },
    ]);
    const convo = new AIConversation(provider, "m", "sys");
    convo.setHistory(["m0", "m1", "m2", "m3", "m4", "m5", "m6"].map((c, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, content: c })));
    await manageContextFork(convo, "prune");
    expect(convo.getHistory().map((m) => m.content)).toEqual(["m0", "m4", "m6"]);
  });
});

describe("AIBuilder penalties", () => {
  test("frequencyPenalty / presencePenalty setters reach the request", async () => {
    const { AIBuilder } = await import("../src/ai/builder.js");
    const provider = new ScriptedProvider([{ text: "ok" }]);
    const b = new AIBuilder(provider, "m");
    await b.frequencyPenalty(0.5).presencePenalty(() => -0.25).prompt("hi").query();
    expect(provider.calls[0]!.frequencyPenalty).toBe(0.5);
    expect(provider.calls[0]!.presencePenalty).toBe(-0.25);
  });
});

describe("OpenRouterProvider abort listener", () => {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      await req.json();
      return new Response("nope", { status: 500 });
    },
  });
  afterAll(() => server.stop(true));

  test("a stream that is never iterated removes its listener from the caller's signal once the request fails", async () => {
    const ac = new AbortController();
    let live = 0;
    const add = ac.signal.addEventListener.bind(ac.signal);
    const remove = ac.signal.removeEventListener.bind(ac.signal);
    (ac.signal as any).addEventListener = (...a: any[]) => { live++; return (add as any)(...a); };
    (ac.signal as any).removeEventListener = (...a: any[]) => { live--; return (remove as any)(...a); };
    const p = new OpenRouterProvider({ apiKey: "k", baseUrl: `http://127.0.0.1:${server.port}/v1` });
    const s = p.stream({ model: "m", messages: [{ role: "user", content: "x" }], signal: ac.signal });
    expect(live).toBeGreaterThan(0);
    await s.finishReason;
    expect(live).toBe(0);
  });
});

describe("createNodeIO().exec background processes", () => {
  test("a backgrounded child holding the pipes does not block until it exits", async () => {
    const io = createNodeIO();
    const t0 = Date.now();
    const r = await io.exec("sleep 5 & echo hi", 20_000);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.stdout).toBe("hi\n");
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
  });

  test("large output is captured completely", async () => {
    const io = createNodeIO();
    const r = await io.exec("head -c 3000000 /dev/zero | tr '\\0' 'a'; echo; echo done >&2");
    expect(r.stdout.length).toBe(3_000_001);
    expect(r.stderr).toBe("done\n");
  });
});
