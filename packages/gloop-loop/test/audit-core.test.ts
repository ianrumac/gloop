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
