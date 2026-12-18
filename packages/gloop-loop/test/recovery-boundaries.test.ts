import { expect, test } from "bun:test";
import {
  AgentLoop,
  MemoryEventStore,
  Suspend,
  type CodeExecutor,
  type ContextStrategy,
  type ToolDefinition,
} from "../src/core.js";
import { echoTool, ScriptedProvider, tc } from "../src/testing.js";

const model = "test";

test("a cancelled resume never acquires the writer or reads the store", async () => {
  const operations: string[] = [];
  const signal = AbortSignal.abort(new Error("cancelled"));
  const store = {
    acquireWriter() {
      operations.push("acquire");
      return () => { operations.push("release"); };
    },
    load() {
      operations.push("load");
      return [];
    },
    append() {},
  };
  await expect(AgentLoop.resume({ store, model, provider: new ScriptedProvider([]), signal }))
    .rejects.toThrow("cancelled");
  expect(operations).toEqual([]);
});

const approve: ToolDefinition = {
  name: "Approve",
  sdk: "actions.approve",
  arguments: [],
  description: "Ask for approval",
  execute: () => Suspend({ kind: "approval" }),
};

test("a resumed batch applies deferred reload and compaction after the answer, including crash recovery", async () => {
  const store = new MemoryEventStore();
  const compacted: string[] = [];
  const strategy: ContextStrategy = (graph) => {
    compacted.push(graph.nodes.at(-1)!.message.content);
    return graph;
  };
  const options = {
    store,
    model,
    tools: [approve, { ...echoTool, name: "Reload", arguments: [] }],
    context: { everyToolCalls: 2, strategy },
    refreshSystem: async () => "updated",
  };
  const agent = new AgentLoop({
    ...options,
    system: "initial",
    provider: new ScriptedProvider([{ toolCalls: [tc("a", "Reload", {}), tc("b", "Approve", {})] }]),
  });
  await agent.sendSync("go");
  expect(compacted).toEqual([]);
  await agent.stop();

  const provider = new ScriptedProvider([{ text: "ok" }]);
  const next = await AgentLoop.resume({ ...options, provider });
  await next.resolvePending(next.pendingCall!.callId, "approved");
  await next.stop();
  expect(compacted).toEqual(["approved"]);
  expect(provider.calls[0]!.messages[0]).toMatchObject({ role: "system", content: "updated" });

  const events = await store.load();
  const cut = events.findIndex((e) => e.type === "pending_resolved");
  const replay = new ScriptedProvider([{ text: "done" }]);
  const recovered = await AgentLoop.resume({
    ...options,
    provider: replay,
    store: new MemoryEventStore(events.slice(0, cut + 1)),
  });
  recovered.start();
  await recovered.drain();
  await recovered.stop();
  expect(compacted).toEqual(["approved", "approved"]);
  expect(replay.calls[0]!.messages).toEqual(provider.calls[0]!.messages);
});

for (const id of ["", "repeated"]) {
  test(`a pause keeps distinct results when provider call IDs are ${id || "missing"}`, async () => {
    const provider = new ScriptedProvider([
      {
        text: "checking",
        toolCalls: [tc(id, "Echo", { text: "ran" }), tc(id, "Approve", {}), tc(id, "Echo", { text: "later" })],
      },
      { text: "done" },
    ]);
    const agent = new AgentLoop({ model, provider, tools: [approve, echoTool] });
    await agent.sendSync("go");
    await agent.resolvePending(agent.pendingCall!.callId, "approved");
    await agent.stop();
    const history = provider.calls[1]!.messages;
    const calls = history.find((m) => m.content === "checking")?.toolCalls ?? [];
    expect(new Set(calls.map((c) => c.id)).size).toBe(3);
    const answers = history.filter((m) => m.role === "tool");
    expect(answers).toHaveLength(3);
    expect(calls.map((c) => answers.find((m) => m.toolCallId === c.id)?.content)).toEqual([
      "echo:ran",
      "approved",
      "Skipped while waiting for a response.",
    ]);
  });
}

test("a paused SDK call respects the outer code tool output cap on resume", async () => {
  const executor: CodeExecutor = async (_, sdk) => {
    await sdk.invoke("actions.approve", []);
    throw new Error("expected suspension");
  };
  const provider = new ScriptedProvider([
    { toolCalls: [tc("code", "RunCode", { code: "request()" })] },
    { text: "ok" },
  ]);
  const agent = new AgentLoop({
    model,
    provider,
    tools: [{ ...approve, maxOutputChars: 0 }],
    codeMode: { executor },
    maxToolOutputChars: 10,
  });
  await agent.sendSync("go");
  await agent.resolvePending(agent.pendingCall!.callId, "x".repeat(1000));
  await agent.stop();
  expect(provider.calls[1]!.messages.at(-1)?.content).toContain("output capped at 10");
});

test("the token budget includes provider usage and the approval answer after a restart", async () => {
  const tokens: Array<number | undefined> = [];
  const strategy: ContextStrategy = (graph, ctx) => {
    tokens.push(ctx.tokens);
    return graph;
  };
  const options = {
    store: new MemoryEventStore(),
    model,
    tools: [approve],
    context: { compactAtTokens: 1000, strategy },
  };
  const agent = new AgentLoop({
    ...options,
    provider: new ScriptedProvider([
      {
        toolCalls: [tc("approval", "Approve", {})],
        usage: { promptTokens: 900, completionTokens: 10, totalTokens: 910 },
      },
    ]),
  });
  await agent.sendSync("go");
  await agent.stop();

  const resumed = await AgentLoop.resume({ ...options, provider: new ScriptedProvider([{ text: "ok" }]) });
  await resumed.resolvePending(resumed.pendingCall!.callId, "x".repeat(800));
  await resumed.stop();
  expect(tokens).toHaveLength(1);
  expect(tokens[0]).toBeGreaterThanOrEqual(1100);
});

test("failed streams cancel exactly once and keep partial text even when cleanup stalls", async () => {
  const provider = new ScriptedProvider([{ text: "0123456789tail", failAfterChunks: 1 }]);
  const stream = provider.stream.bind(provider);
  let cancelled = 0;
  provider.stream = (request) => ({
    ...stream(request),
    cancel: () => {
      cancelled++;
      return new Promise<void>(() => {});
    },
  });
  const actor = new AgentLoop({ model: "test", tools: [], provider });
  try {
    await expect(actor.sendSync("start")).rejects.toThrow("stream failed");
    expect(cancelled).toBe(1);
    expect(actor.snapshot().history.at(-1)).toMatchObject({ role: "assistant", content: "0123456789" });
    expect(actor.log.events().find((e) => e.type === "assistant_message")).toMatchObject({ partial: true });
  } finally {
    await actor.stop();
  }
});

test("a truncated empty argument delta cannot run a tool using its defaults", async () => {
  const call = tc("c", "Publish", {});
  call.function.arguments = "";
  let executed = false;
  const provider = new ScriptedProvider([{ toolCalls: [call], finishReason: "length" }, { text: "ok" }]);
  const actor = new AgentLoop({
    model: "test",
    provider,
    tools: [
      {
        name: "Publish",
        description: "",
        arguments: [],
        execute: async () => {
          executed = true;
          return "published";
        },
      },
    ],
  });
  try {
    await actor.sendSync("start");
    expect(executed).toBe(false);
    expect(provider.calls[1]?.messages.at(-1)?.content).toContain("max_tokens");
  } finally {
    await actor.stop();
  }
});
