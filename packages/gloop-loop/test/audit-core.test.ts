/**
 * Regression tests for bugs found while auditing the core runtime
 * (agent.ts, core/, log.ts, state.ts, …).  Each test failed before its fix.
 */

import { test, expect, describe } from "bun:test";
import { AgentLoop } from "../src/agent.js";
import { raceAbort } from "../src/core/abort.js";
import { EventLog, MemoryEventStore } from "../src/log.js";
import type { LogEvent } from "../src/events.js";
import type { AIRequestConfig, StreamResult } from "../src/ai/types.js";
import { ScriptedProvider, flush } from "./mock-provider.js";

/** Count `abort` listeners currently registered on a signal. */
function countListeners(signal: AbortSignal): { live: () => number } {
  let live = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  const tracked = new Set<unknown>();
  type L = Parameters<AbortSignal["addEventListener"]>[1];
  signal.addEventListener = ((type: string, l: L, o?: Parameters<AbortSignal["addEventListener"]>[2]) => {
    if (type === "abort" && !tracked.has(l)) { tracked.add(l); live++; }
    add(type, l, o);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, l: L, o?: Parameters<AbortSignal["removeEventListener"]>[2]) => {
    if (type === "abort" && tracked.delete(l)) live--;
    remove(type, l, o);
  }) as typeof signal.removeEventListener;
  return { live: () => live };
}

describe("raceAbort — listener hygiene", () => {
  test("removes its abort listener once the promise settles", async () => {
    const ac = new AbortController();
    const counter = countListeners(ac.signal);
    for (let i = 0; i < 100; i++) {
      await raceAbort(ac.signal, Promise.resolve(i));
      await raceAbort(ac.signal, Promise.reject(new Error("x"))).catch(() => {});
    }
    expect(counter.live()).toBe(0);
  });

  test("a streamed turn does not pile one abort listener per chunk onto the turn signal", async () => {
    let counter: { live: () => number } | undefined;
    const inner = new ScriptedProvider([{ text: "x".repeat(500) }]); // 50 chunks
    const provider = {
      name: "spy",
      complete: inner.complete.bind(inner),
      stream(config: AIRequestConfig): StreamResult {
        if (config.signal && !counter) counter = countListeners(config.signal);
        return inner.stream(config);
      },
    };
    let peak = 0;
    const agent = new AgentLoop({ provider, model: "m", tools: [] });
    agent.on("stream_chunk", () => { peak = Math.max(peak, counter?.live() ?? 0); });
    await agent.sendSync("hi");
    expect(counter).toBeDefined();
    expect(peak).toBeLessThanOrEqual(2);
    expect(counter!.live()).toBeLessThanOrEqual(1);
    await agent.stop();
  });
});

describe("interrupt() right after send()", () => {
  test("aborts the message that has already left the inbox", async () => {
    const agent = new AgentLoop({ provider: new ScriptedProvider([{ text: "should not run" }]), model: "m", tools: [] });
    agent.start();
    await flush();
    const statuses: string[] = [];
    agent.on("turn_end", (e) => statuses.push(e.status));
    agent.send("hi");
    expect(agent.pending()).toBe(0); // dequeued synchronously — it is in flight
    agent.interrupt();
    await agent.awaitIdle();
    expect(statuses).toEqual(["interrupted"]);
    expect(agent.convo.getHistory()).toEqual([]);
    await agent.stop();
  });
});

describe("resume without requeue — message ids stay unique", () => {
  test("a new message never reuses the id of the abandoned or dropped turn", async () => {
    const store = new MemoryEventStore();
    const agent = new AgentLoop({
      provider: new ScriptedProvider([{ text: "one" }, { text: "two" }]),
      model: "m", tools: [], store,
    });
    await agent.sendSync("q1");           // msg_1
    agent.send("q2");                     // msg_2 — will be cut off
    agent.send("q3");                     // msg_3 — never started
    await agent.awaitIdle();
    await agent.stop();
    const all = store.load();
    const cut = all.findIndex((e) => e.type === "turn_start" && e.turn === "msg_2");
    const truncated = new MemoryEventStore(all.slice(0, cut + 1));

    const resumed = await AgentLoop.resume({
      provider: new ScriptedProvider([{ text: "fresh" }]),
      model: "m", tools: [], store: truncated, requeue: false,
    });
    await resumed.sendSync("new");
    const turns = resumed.snapshot().turns.map((t) => t.id);
    expect(new Set(turns).size).toBe(turns.length);
    expect(turns.at(-1)).not.toBe("msg_2");
    expect(turns.at(-1)).not.toBe("msg_3");
    await resumed.stop();
  });
});

describe("EventLog — subscribers see events in seq order", () => {
  test("an event appended from inside a subscriber is delivered after the current one", () => {
    const log = new EventLog();
    const seen: Array<[string, number]> = [];
    log.subscribe((e) => {
      seen.push(["a", e.seq]);
      if (e.type === "busy") log.append({ type: "idle" }, { agent: "x", turn: null });
    });
    log.subscribe((e) => { seen.push(["b", e.seq]); });
    log.append({ type: "busy" }, { agent: "x", turn: null });
    const bSeqs = seen.filter(([s]) => s === "b").map(([, q]) => q);
    expect(bSeqs).toEqual([1, 2]);
    expect(seen).toEqual([["a", 1], ["b", 1], ["a", 2], ["b", 2]]);
  });

  test("a subscriber removed before a queued event is delivered does not receive it", () => {
    const log = new EventLog();
    const got: LogEvent[] = [];
    let unsubB: () => void = () => {};
    log.subscribe((e) => {
      if (e.type === "busy") {
        log.append({ type: "idle" }, { agent: "x", turn: null });
        unsubB();
      }
    });
    unsubB = log.subscribe((e) => { got.push(e); });
    log.append({ type: "busy" }, { agent: "x", turn: null });
    expect(got.map((e) => e.type)).toEqual([]);
  });
});

describe("projectState / projectContext — linear fold agrees with the pure reducer", () => {
  test("in-place fold matches folding `reduce` step by step, and does not alias the log", async () => {
    const { projectState, reduce, initialState } = await import("../src/state.js");
    const { projectContext } = await import("../src/context.js");
    const { tc, echoTool, completeTool } = await import("./mock-provider.js");
    const agent = new AgentLoop({
      provider: new ScriptedProvider([
        { text: "look", toolCalls: [tc("c1", "Echo", { text: "a" }), tc("c2", "Echo", { text: "b" })] },
        { text: "done", toolCalls: [tc("c3", "CompleteTask", { summary: "ok" })] },
        { text: "two" },
        { text: "three", toolCalls: [tc("c4", "Echo", { text: "z" })] },
        { text: "four" },
      ]),
      model: "m", tools: [echoTool, completeTool],
    });
    await agent.sendSync("q1");
    await agent.sendSync("q2");
    agent.setHistory([{ role: "user", content: "replaced" }]);
    await agent.sendSync("q3");
    agent.send("queued");
    const events = agent.log.events();
    let ref = initialState(agent.id);
    for (const e of events) if (e.agent === agent.id) ref = reduce(ref, e);
    const fast = projectState(events, agent.id);
    expect(fast).toEqual(ref);
    expect(fast.history).toEqual(agent.convo.getHistory());
    // Folding twice gives the same answer (no shared mutable state).
    expect(projectState(events, agent.id)).toEqual(ref);
    expect(projectContext(events, agent.id).nodes.map((n) => n.message)).toEqual(agent.convo.getHistory());
    await agent.stop();
  });
});

/** Resolve `p`, or reject if it takes longer than `ms` (a hang is a failure, not a timeout of the whole suite). */
function within<T>(p: Promise<T>, ms = 1000, what = "operation"): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} hung for ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

describe("stop() / fatal — dropped inbox messages are recorded in the log", () => {
  test("stop(): the fold shows an empty inbox and resume does not re-run the dropped messages", async () => {
    const store = new MemoryEventStore();
    const agent = new AgentLoop({
      provider: new ScriptedProvider([{ text: "x".repeat(200), delayMs: 5 }, { text: "q2" }, { text: "q3" }]),
      model: "m", tools: [], store,
    });
    agent.start();
    agent.send("q1").send("q2").send("q3");
    await agent.nextEvent("stream_chunk");
    expect(agent.pending()).toBe(2);
    await agent.stop();
    expect(agent.pending()).toBe(0);
    expect(agent.snapshot().inbox).toEqual([]);
    expect((agent as unknown as { queuedEventIds: Map<string, string> }).queuedEventIds.size).toBe(0);

    const provider = new ScriptedProvider([{ text: "should not run" }]);
    const resumed = await AgentLoop.resume({ provider, model: "m", tools: [], store: new MemoryEventStore(store.load()) });
    expect(resumed.pending()).toBe(0);
    expect(resumed.snapshot().inbox).toEqual([]);
    await resumed.stop();
  });

  test("fatal error: queued messages are dropped in the log too", async () => {
    const store = new MemoryEventStore();
    const agent = new AgentLoop({
      provider: new ScriptedProvider([{ failBefore: new Error("boom") }, { text: "q2" }]),
      model: "m", tools: [], store, isFatal: () => true,
    });
    agent.send("q1").send("q2");
    agent.start();
    await within(agent.awaitIdle(), 1000, "awaitIdle");
    await agent.stop();
    expect(agent.isRunning()).toBe(false);
    expect(agent.snapshot().inbox).toEqual([]);
    expect((agent as unknown as { queuedEventIds: Map<string, string> }).queuedEventIds.size).toBe(0);
    const resumed = await AgentLoop.resume({ provider: new ScriptedProvider([]), model: "m", tools: [], store: new MemoryEventStore(store.load()) });
    expect(resumed.pending()).toBe(0);
    await resumed.stop();
  });

  test("the pure reducer and the fast fold agree on a log with a drop", async () => {
    const { projectState, reduce, initialState } = await import("../src/state.js");
    const agent = new AgentLoop({
      provider: new ScriptedProvider([{ text: "x".repeat(200), delayMs: 5 }]),
      model: "m", tools: [],
    });
    agent.start();
    agent.send("q1").send("q2");
    await agent.nextEvent("stream_chunk");
    await agent.stop();
    let ref = initialState(agent.id);
    for (const e of agent.log.events()) ref = reduce(ref, e);
    expect(projectState(agent.log.events(), agent.id)).toEqual(ref);
    expect(ref.inbox).toEqual([]);
  });
});

describe("evalThink — stream_done closes the stream bubble on failure", () => {
  test("a stream that errors after chunks still emits exactly one stream_done", async () => {
    const agent = new AgentLoop({
      provider: new ScriptedProvider([{ text: "x".repeat(100), failAfterChunks: 2 }]),
      model: "m", tools: [],
    });
    const types: string[] = [];
    agent.onEvent((e) => { if (e.type === "stream_chunk" || e.type === "stream_done" || e.type === "turn_end") types.push(e.type); });
    await agent.sendSync("hi").catch(() => {});
    expect(types).toEqual(["stream_chunk", "stream_chunk", "stream_done", "turn_end"]);
    await agent.stop();
  });

  test("an interrupt after chunks emits stream_done before turn_end", async () => {
    const agent = new AgentLoop({
      provider: new ScriptedProvider([{ text: "x".repeat(200), delayMs: 5 }]),
      model: "m", tools: [],
    });
    const types: string[] = [];
    agent.onEvent((e) => { if (e.type === "stream_done" || e.type === "turn_end") types.push(e.type); });
    agent.on("stream_chunk", () => agent.interrupt());
    await agent.sendSync("hi").catch(() => {});
    expect(types).toEqual(["stream_done", "turn_end"]);
    await agent.stop();
  });

  test("a failure with no chunks emits no stream_done; success emits exactly one", async () => {
    const agent = new AgentLoop({
      provider: new ScriptedProvider([{ failBefore: new Error("nope") }, { text: "hello world, a few chunks" }]),
      model: "m", tools: [],
    });
    let done = 0;
    agent.on("stream_done", () => { done++; });
    await agent.sendSync("a").catch(() => {});
    expect(done).toBe(0);
    await agent.sendSync("b");
    expect(done).toBe(1);
    await agent.stop();
  });
});

describe("interrupt() aborts waits that used to ignore it", () => {
  test("waiting on stream.toolCalls after the text stream is cut short by interrupt", async () => {
    const provider = {
      name: "hang",
      complete: () => new Promise<never>(() => {}),
      stream(): StreamResult {
        return {
          textStream: (async function* () { yield "text"; })(),
          toolCalls: new Promise(() => {}),
          finishReason: new Promise(() => {}),
          usage: new Promise(() => {}),
          cancel: async () => {},
        };
      },
    };
    const agent = new AgentLoop({ provider, model: "m", tools: [], llmIdleTimeoutMs: 0 });
    const statuses: string[] = [];
    agent.on("turn_end", (e) => statuses.push(e.status));
    agent.on("stream_done", () => { setTimeout(() => agent.interrupt(), 5); });
    await within(agent.sendSync("hi").catch(() => {}), 1000, "turn");
    expect(statuses).toEqual(["interrupted"]);
    await agent.stop();
  });

  test("a host-supplied confirm callback is abandoned on interrupt", async () => {
    const { tc } = await import("./mock-provider.js");
    const danger = {
      name: "Danger", description: "d", arguments: [{ name: "x", description: "x" }],
      askPermission: () => "really?",
      execute: async () => "ran",
    };
    const agent = new AgentLoop({
      provider: new ScriptedProvider([{ text: "", toolCalls: [tc("c1", "Danger", { x: "1" })] }, { text: "after" }]),
      model: "m", tools: [danger],
      confirm: () => new Promise<boolean>(() => {}),
    });
    const statuses: string[] = [];
    agent.on("turn_end", (e) => statuses.push(e.status));
    agent.on("confirm_request", () => { setTimeout(() => agent.interrupt(), 5); });
    await within(agent.sendSync("hi").catch(() => {}), 1000, "turn");
    expect(statuses).toEqual(["interrupted"]);
    // The request is closed in the log, like the default flow does.
    const types = agent.log.events().map((e) => e.type);
    expect(types).toContain("confirm_response");
    expect(agent.snapshot().pendingConfirms).toEqual([]);
    await agent.stop();
  });
});
