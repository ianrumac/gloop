import { tryFileLock } from "../src/defaults/file-lock.js";
import { decodeRange } from "../src/tools/builtins.js";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  type AgentLoopOptions,
  JobManager,
  EventLog,
  MemoryEventStore,
  createJsonlEventStore,
  createFileMemory,
  contextFromHistory,
  trimContext,
  projectState,
  reduce,
  initialState,
  primitiveTools,
  foldTurns,
  type BuiltinIO,
} from "../src/index.js";
import { ScriptedProvider, tc, echoTool, completeTool, type ScriptedResponse } from "../src/testing.js";

const make = (responses: ScriptedResponse[], options: Partial<AgentLoopOptions> = {}) =>
  new AgentLoop({
    model: "test",
    tools: [echoTool, completeTool],
    provider: new ScriptedProvider(responses),
    ...options,
  });

test("stop during dequeue cannot resurrect the message", async () => {
  const store = new MemoryEventStore();
  const a = make([], { store });
  const result = a.sendSync("abandon").catch((e) => e.name);
  await a.stop();
  expect(await result).toBe("AbortError");
  const b = await AgentLoop.resume({ store, model: "m", provider: new ScriptedProvider([]) });
  expect(b.pending()).toBe(0);
  expect(b.snapshot().currentTurn).toBeNull();
  await b.stop();
});

test("colliding public ids settle independently, typed handlers can be reused", async () => {
  const a = make([{ text: "ok" }, { failBefore: new Error("second") }]);
  const events: string[] = [];
  const handler = (e: { type: string }) => {
    events.push(e.type);
  };
  a.on("turn_start", handler).on("turn_end", handler);
  const first = a.sendSync({ role: "user", id: "msg_1", content: "first" });
  const second = a.sendSync("second").catch((e) => e.message);
  expect(() => a.clear()).toThrow();
  await first;
  expect(await second).toBe("second");
  expect(events).toEqual(["turn_start", "turn_end", "turn_start", "turn_end"]);
  expect(new Set(a.snapshot().turns.map((t) => t.id)).size).toBe(2);
  await a.stop();
});

test("late foreground code cannot call the SDK, write state or start jobs after stop", async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  let count = 0;
  const code = `entered(); await gate;
    try { await tools.Echo("late") } catch {}
    try { state.late = true } catch {}
    try { jobs.start(async()=>1) } catch {}
    finished();`;
  const a = make([{ toolCalls: [tc("r", "RunCode", { code })] }], {
    tools: [
      {
        ...echoTool,
        execute: async () => {
          count++;
          return "oops";
        },
      },
    ],
    codeMode: { globals: { entered: entered.resolve, gate: gate.promise, finished: done.resolve } },
  });
  const turn = a.sendSync("go").catch((e) => e.name);
  await entered.promise;
  a.interrupt();
  expect(await turn).toBe("AbortError");
  await a.stop();
  gate.resolve();
  await done.promise;
  expect(count).toBe(0);
  expect(a.world.codeState?.late).toBeUndefined();
  expect(a.jobs.list()).toHaveLength(0);
});

test("fatal exit and stop before start cancel jobs", async () => {
  for (const fatal of [true, false]) {
    const a = make([{ failBefore: Error("fatal") }], { isFatal: () => true });
    const job = a.jobs.start({ kind: "test", title: "", run: () => new Promise(() => {}) });
    if (fatal) await expect(a.sendSync("go")).rejects.toThrow("fatal");
    await a.stop();
    expect(job.status).toBe("cancelled");
  }
});

test("reasoning wait can be interrupted with idle timeout disabled", async () => {
  const p = new ScriptedProvider([{ text: "a" }]);
  const stream = p.stream.bind(p);
  const entered = Promise.withResolvers<void>();
  p.stream = (cfg) => ({
    ...stream(cfg),
    get reasoning() {
      entered.resolve();
      return new Promise<never>(() => {});
    },
  });
  const a = make([], { provider: p, llmIdleTimeoutMs: 0 });
  const turn = a.sendSync("go").catch((e) => e.name);
  await entered.promise;
  a.interrupt();
  expect(await turn).toBe("AbortError");
  await a.stop();
});

test("completion summary survives in live history and replay", async () => {
  const a = make([{ toolCalls: [tc("x", "CompleteTask", { summary: "answer" })] }]);
  await a.sendSync("go");
  expect(a.convo.getHistory().at(-1)).toEqual({ role: "assistant", content: "answer" });
  expect(a.snapshot().history).toEqual(a.convo.getHistory());
  await a.stop();
});

test("failed batch cannot complete and missing required arguments never execute", async () => {
  let ran = false;
  const a = make(
    [{ toolCalls: [tc("1", "Echo", {}), tc("2", "CompleteTask", { summary: "oops" })] }, { text: "retry" }],
    {
      tools: [
        completeTool,
        {
          ...echoTool,
          execute: async () => {
            ran = true;
            return "";
          },
        },
      ],
    },
  );
  await a.sendSync("go");
  expect(ran).toBe(false);
  expect(a.snapshot().completions).toEqual([]);
  expect(a.convo.getHistory().at(-1)?.content).toBe("retry");
  await a.stop();
});

test("tool growth compacts a single turn before another request, preserving recent pairs", async () => {
  const provider = new ScriptedProvider(
    ["a", "b", "c"].map((id) => ({
      toolCalls: [tc(id, "Echo", { text: "x".repeat(3000) })],
      usage: { promptTokens: 25, completionTokens: 1, totalTokens: 26 },
    })),
  );
  const a = make([], { provider, context: { compactAtTokens: 1000, strategy: foldTurns() } });
  await a.sendSync("task");
  const last = provider.calls.at(-1)!.messages;
  expect(last[0]!.content).toBe("task");
  expect(last.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual(["c"]);
  expect(last.at(-2)?.toolCalls?.[0]?.id).toBe("c");
  await a.stop();
});

test("context fork inherits provider pin and cancellation", async () => {
  const provider = new ScriptedProvider([
    { toolCalls: [tc("1", "ManageContext", { instructions: "trim" })] },
    { text: "ok", delayMs: 100 },
  ]);
  const a = make([], { provider, tools: primitiveTools() });
  a.convo.setProviderRouting({ only: ["p"] });
  const turn = a.sendSync("go").catch((e) => e.name);
  while (provider.calls.length < 2) await Bun.sleep(1);
  a.interrupt();
  expect(await turn).toBe("AbortError");
  expect(provider.calls[1]!.provider).toEqual({ only: ["p"] });
  expect(provider.calls[1]!.signal?.aborted).toBe(true);
  await a.stop();
});

test("subagent summaries are capped before recording", async () => {
  const a = make([{ toolCalls: [tc("x", "Echo", { text: "task" })] }, { text: "ok" }], {
    maxToolOutputChars: 200,
    classifySpawn: () => "task",
    spawn: async () => ({ success: true, summary: "x".repeat(8000), stdout: "", stderr: "", exitCode: 0 }),
  });
  await a.sendSync("go");
  expect(a.snapshot().history.find((m) => m.role === "tool")?.content).toContain("characters omitted");
  await a.stop();
});

test("a throwing job formatter settles and old reports are released", async () => {
  const jobs = new JobManager({}, 1);
  const j = jobs.start({
    kind: "test",
    title: "",
    run: async () => 1,
    describe: () => {
      throw Error("bad formatter");
    },
  });
  await jobs.idle();
  expect(j.status).toBe("failed");
  jobs.start({ kind: "test", title: "", run: async () => 2 });
  await jobs.idle();
  expect(jobs.takeUnreported()).toHaveLength(2);
  expect(jobs.list()).toHaveLength(1);
});

test("store failures surface before effects and through flush", async () => {
  let ran = false;
  let writes = 0;
  const a = make([{ toolCalls: [tc("x", "Echo", { text: "x" })] }], {
    store: {
      load: () => [],
      append() {
        writes++;
        throw Error("disk full");
      },
    },
    tools: [
      {
        ...echoTool,
        execute: async () => {
          ran = true;
          return "";
        },
      },
    ],
  });
  await expect(a.sendSync("go")).rejects.toThrow("disk full");
  expect(ran).toBe(false);
  expect(() => a.send("later")).toThrow("disk full");
  await expect(a.sendSync("later")).rejects.toThrow("disk full");
  expect(a.pending()).toBe(0);
  await expect(a.stop()).rejects.toThrow("disk full");
  expect(writes).toBe(1);
});

test("a torn JSONL tail cannot swallow the next append", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gloop-log-"));
  try {
    const path = join(dir, "log");
    await writeFile(path, '{"seq":');
    const log = new EventLog({ store: createJsonlEventStore(path) });
    await log.load();
    log.append({ type: "idle" }, { agent: "a", turn: null });
    await log.flush();
    expect(await createJsonlEventStore(path).load()).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("patch creation cannot clobber and a failed commit rolls back earlier writes", async () => {
  const files = new Map([
    ["one", "a\n"],
    ["two", "b\n"],
  ]);
  const io: BuiltinIO = {
    readFile: async (p) => files.get(p)!,
    fileExists: async (p) => files.has(p),
    writeFile: async (p, s) => {
      if (p === "two") throw Error("disk full");
      files.set(p, s);
    },
    exec: async () => {
      throw Error("unexpected");
    },
  };
  const patch = primitiveTools(io).find((t) => t.name === "Patch_file")!;
  await expect(patch.execute({ patch: "--- /dev/null\n+++ b/one\n@@ -0,0 +1 @@\n+oops\n" })).rejects.toThrow(
    "conflict",
  );
  await expect(
    patch.execute({
      patch: "--- a/one\n+++ b/one\n@@ -1 +1 @@\n-a\n+A\n--- a/two\n+++ b/two\n@@ -1 +1 @@\n-b\n+B\n",
    }),
  ).rejects.toThrow("disk full");
  expect(files.get("one")).toBe("a\n");
});

test("review recovery does not modify or automatically replay an ambiguous tool turn", async () => {
  const store = new MemoryEventStore();
  const log = new EventLog({ store });
  const envelope = { agent: "agent", turn: "x" };
  log.append({ type: "turn_start", message: { id: "x", role: "user", content: "work" } }, envelope);
  log.append({ type: "tool_start", id: "t", name: "WriteFile", preview: "writing" }, envelope);
  await log.flush();
  const options = { store, provider: new ScriptedProvider([]), model: "m", recovery: "review" as const };
  await expect(AgentLoop.resume(options)).rejects.toThrow("Unfinished turn");
  expect(store.load()).toHaveLength(2);
  const fresh = make([]);
  expect(() => fresh.hydrate(store.load(), { recovery: "review" })).toThrow("Unfinished turn");
  await fresh.stop();
  const a = await AgentLoop.resume({ ...options, requeue: false });
  expect(a.pending()).toBe(0);
  await a.stop();
});

test("non-retained chunks reach listeners and the full answer still replays", async () => {
  const store = new MemoryEventStore();
  const a = make([{ text: "A long response here" }], { retainChunks: false, store });
  let text = "";
  a.on("stream_chunk", (e) => {
    text += e.text;
  });
  await a.sendSync("go");
  expect(text).toBe("A long response here");
  expect(a.log.events().some((e) => e.type === "stream_chunk")).toBe(false);
  expect(a.snapshot().history.at(-1)?.content).toBe(text);
  expect(store.load().some((e) => e.type === "stream_chunk")).toBe(true);
  const resumed = new EventLog({ store, retainChunks: false });
  expect((await resumed.load()).some((e) => e.type === "stream_chunk")).toBe(false);
  await a.stop();
});

test("default IO reads ranges, rejects binary files and preserves unrelated patch content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gloop-io-"));
  try {
    const path = join(dir, "file");
    const read = primitiveTools().find((t) => t.name === "ReadFile")!;
    const patch = primitiveTools().find((t) => t.name === "Patch_file")!;
    await writeFile(path, "abc\ndef\n");
    expect(await read.execute({ path, offsetBytes: "4", maxBytes: "4" })).toBe("def\n");
    await patch.execute({ patch: `--- ${path}\n+++ ${path}\n@@ -1 +1 @@\n-abc\n+ABC\n` });
    expect(await read.execute({ path })).toBe("ABC\ndef\n");
    await writeFile(path, "a\0b");
    await expect(read.execute({ path })).rejects.toThrow("Binary");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("large user-supplied message IDs cannot stall allocation after resume", async () => {
  const store = new MemoryEventStore();
  const a = make([{ text: "ok" }], { store });
  await a.sendSync({ role: "user", id: "msg_9007199254740992", content: "work" });
  await a.stop();
  const b = await AgentLoop.resume({
    store,
    provider: new ScriptedProvider([{ text: "ok" }, { text: "ok" }]),
    model: "m",
  });
  await b.sendSync("one");
  await b.sendSync("two");
  expect(new Set(b.snapshot().turns.map((turn) => turn.id)).size).toBe(3);
  await b.stop();
});

test("one JSONL writer at a time, readers stay available and stop releases ownership", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gloop-lease-"));
  const file = join(dir, "session.jsonl");
  const resume = () => AgentLoop.resume({
    model: "test", provider: new ScriptedProvider([{ text: "ok" }]), store: createJsonlEventStore(file),
  });
  try {
    const first = await resume();
    await expect(resume()).rejects.toThrow("active writer");
    await first.sendSync("one");
    await first.flush();
    const reader = createJsonlEventStore(file);
    const events = await reader.load();
    expect(events.length).toBeGreaterThan(0);
    await expect(Promise.resolve(reader.append(events[0]!))).rejects.toThrow("active writer");
    await first.stop();
    const next = await resume();
    await first.stop(); // A second stop must leave the new writer alone.
    await expect(resume()).rejects.toThrow("active writer");
    expect(() => first.start()).toThrow("Session closed");
    await next.sendSync("two");
    expect(next.snapshot().turns.map(t => t.id)).toEqual(["msg_1", "msg_2"]);
    await next.stop();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("every persisted restore prefix preserves the whole retry or skip decision", async () => {
  const log = new EventLog();
  for (const id of ["one", "two", "three"]) {
    const message = { role: "user" as const, id, content: id };
    log.append({ type: "message_queued", message }, { agent: "agent", turn: null });
    if (id === "one") {
      log.append({ type: "turn_start", message }, { agent: "agent", turn: id });
      log.append({ type: "user_message", content: "partial" }, { agent: "agent", turn: id });
    }
  }
  for (const requeue of [true, false]) {
    const opts = { model: "test", provider: new ScriptedProvider([]) };
    const a = await AgentLoop.resume({ ...opts, store: new MemoryEventStore(log.events()), requeue });
    const events = a.log.events();
    for (let i = events.findIndex(e => e.type === "restored") + 1; i <= events.length; i++) {
      const b = await AgentLoop.resume({ ...opts, store: new MemoryEventStore(events.slice(0, i)) });
      expect(b.snapshot().inbox.map(m => m.id)).toEqual(requeue ? ["one", "two", "three"] : []);
      expect(b.snapshot().history).toEqual([]);
      await b.stop();
    }
    await a.stop();
  }
});

test("unregistered special tools cannot prompt or invoke a context agent", async () => {
  const provider = new ScriptedProvider([
    { toolCalls: [tc("a", "ManageContext", {}), tc("b", "AskUser", { question: "?" }), tc("c", "CompleteTask", { summary: "no" })] },
    { text: "done" },
  ]);
  const a = make([], { provider, tools: [] });
  a.on("ask_request", e => a.respondToAsk(e.id, "unexpected"));
  await a.sendSync("go");
  expect(provider.calls).toHaveLength(2);
  expect(a.log.events(e => e.type === "ask_request")).toHaveLength(0);
  expect(a.log.events(e => e.type === "tool_done" && !e.ok)).toHaveLength(3);
  await a.stop();
});

test("synchronous prompt answers have a causal parent", async () => {
  const a = make([{ toolCalls: [tc("a", "AskUser", { question: "?" })] }, { text: "done" }],
    { tools: primitiveTools() });
  a.on("ask_request", e => a.respondToAsk(e.id, "yes"));
  await a.sendSync("go");
  const request = a.log.events(e => e.type === "ask_request")[0]!;
  const response = a.log.events(e => e.type === "ask_response")[0]!;
  expect(response.parent).toBe(request.eventId);
  expect(a.log.children(request.eventId)).toContain(response);
  await a.stop();
});

for (const name of ["Remember", "Bash"]) {
  test(`stop interrupts an unresponsive ${name} host`, async () => {
    const entered = Promise.withResolvers<void>();
    const stall = () => { entered.resolve(); return new Promise<never>(() => {}); };
    const a = make([{ toolCalls: [tc("a", name, name === "Bash" ? { command: "test" } : { content: "a" })] }],
      { tools: primitiveTools(), remember: stall, classifySpawn: () => "child", spawn: stall });
    const turn = a.sendSync("go").catch(error => error.name);
    await entered.promise;
    await a.stop();
    expect(await turn).toBe("AbortError");
  }, 2000);
}

test("stale memory owner is reclaimed but a slow live owner keeps its lease", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gloop-memory-"));
  const lock = join(dir, "memory.md.lock");
  const memory = createFileMemory({ dir });
  try {
    await mkdir(lock);
    await writeFile(join(lock, "2147483647-" + crypto.randomUUID()), "");
    await memory.remember("one");
    const release = tryFileLock(lock)!;
    const second = memory.remember("two");
    await Bun.sleep(60);
    expect(await memory.read()).toBe("one");
    release();
    await second;
    expect(await memory.read()).toBe("one\ntwo");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("byte continuation offsets never split a UTF-8 character", () => {
  const data = new TextEncoder().encode("A😀Bé");
  const read = (offset: number, size: number) => decodeRange(data.slice(offset, offset + size), offset, data.length);
  expect(read(0, 3)).toBe("A\n[Read through byte 1 of 8. Continue with offsetBytes=1]");
  expect(() => read(1, 3)).toThrow("maxBytes");
  expect(read(1, 6)).toBe("😀B\n[Read through byte 6 of 8. Continue with offsetBytes=6]");
  expect(read(6, 2)).toBe("é");
});

test("reasoning-only changes are retained by a context strategy", async () => {
  const graph = contextFromHistory([{ role: "assistant", content: "answer", reasoning: "hidden" }]);
  const trim = await trimContext(() => contextFromHistory([{ role: "assistant", content: "answer" }]),
    graph, { model: "test", agent: "agent", trigger: "tool", events: [], instructions: "", provider: new ScriptedProvider([]) });
  expect(trim.changed).toBe(true);
});

test("checkpoint replay matches pure reduction at every event boundary", async () => {
  const a = make([{ text: "one" }, { toolCalls: [tc("e", "Echo", { text: "hi" })] }, { text: "two" }]);
  await a.sendSync("first");
  await a.sendSync("second");
  await a.stop();
  const events = a.log.events();
  for (let i = 0; i <= events.length; i++) {
    const prefix = events.slice(0, i);
    const expected = prefix.reduce(reduce, initialState("agent"));
    const snapshot = projectState(prefix, "agent");
    expect(projectState(events.slice(i), "agent", snapshot)).toEqual(a.snapshot());
    expect(snapshot).toEqual(expected);
  }
});
