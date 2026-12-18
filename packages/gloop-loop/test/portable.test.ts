import { expect, test } from "bun:test";
import {
  AgentLoop,
  MemoryEventStore,
  Suspend,
  projectState,
  type CodeExecutor,
  type ExecutorSdk,
  type ToolDefinition,
} from "../src/core.js";
import { AgentLoop as LocalAgent } from "../src/index.js";
import { ScriptedProvider, tc, echoTool, completeTool } from "../src/testing.js";

const snippet = (id: string, code: string) => ({ toolCalls: [tc(id, "RunCode", { code })] });
const card: ToolDefinition = {
  name: "Publish",
  sdk: "drafts.publish",
  arguments: [{ name: "id", description: "id" }],
  description: "Request approval",
  execute: (args) => Suspend({ kind: "approval", id: args.id }),
};
const model = "test";

test("native pause is durable, single-use, ordered before queued work, and crash safe after resolution", async () => {
  const store = new MemoryEventStore();
  let actions = 0;
  const tools = [
    echoTool,
    {
      ...card,
      retryable: true,
      execute: async () => {
        actions++;
        throw Suspend({ kind: "form" });
      },
    },
    completeTool,
  ];
  const a = new AgentLoop({
    store,
    model,
    tools,
    retry: { tool: { attempts: 3 } },
    provider: new ScriptedProvider([
      {
        toolCalls: [
          tc("first", "Echo", { text: "hello" }),
          tc("pause", "Publish", { id: "p" }),
          tc("next", "Publish", { id: "q" }),
          tc("finish", "CompleteTask", { summary: "done" }),
        ],
      },
    ]),
  });
  const result = a.sendSync("publish");
  a.send("later");
  await result;
  await a.drain();
  expect(a.snapshot().turns.at(-1)?.status).toBe("waiting");
  expect(a.snapshot().completions).toEqual([]);
  const callId = a.pendingCall!.callId;
  expect(a.pendingCall).toMatchObject({ toolCallId: "pause", toolName: "Publish", payload: { kind: "form" } });
  expect(actions).toBe(1);
  await a.stop();

  const persisted = new MemoryEventStore(JSON.parse(JSON.stringify(await store.load())));
  const provider = new ScriptedProvider([{ text: "resumed" }, { text: "second" }]);
  const b = await AgentLoop.resume({ store: persisted, model, tools, provider, recovery: "review" });
  b.start();
  await b.awaitIdle();
  expect(provider.calls).toHaveLength(0);
  await expect(b.resolvePending("wrong", "no")).rejects.toThrow("No pending");
  await expect(b.sendSync("unexpected")).rejects.toThrow("pending");
  const answer = b.resolvePending(callId, { approved: false });
  await expect(b.resolvePending(callId, "again")).rejects.toThrow("No pending");
  await answer;
  await b.drain();
  expect(provider.calls).toHaveLength(2);
  const history = provider.calls[0]!.messages;
  expect(history.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["publish"]);
  expect(
    history
      .filter((m) => m.role === "tool")
      .map((m) => m.toolCallId)
      .sort(),
  ).toEqual(["finish", "first", "next", "pause"]);
  expect(history.at(-1)).toMatchObject({ role: "tool", toolCallId: "pause", content: '{"approved":false}' });
  expect(b.snapshot().pendingCall).toBeUndefined();
  expect(actions).toBe(1);
  await b.stop();

  const events = await persisted.load();
  const boundary = events.findIndex((e) => e.type === "pending_resolved");
  const request = events.findIndex((e, i) => i > boundary && e.type === "llm_request");
  expect(request).toBeGreaterThan(boundary);
  for (const end of [boundary, request]) {
    const replay = new ScriptedProvider([{ text: "ok" }, { text: "later" }]);
    const c = await AgentLoop.resume({
      store: new MemoryEventStore(events.slice(0, end + 1)),
      provider: replay,
      tools,
      model,
    });
    c.start();
    await c.drain();
    expect(replay.calls[0]?.messages).toEqual(history);
    expect(actions).toBe(1);
    await c.stop();
  }
});

test("RPC suspension revokes the executor even if it catches the exception and never returns", async () => {
  const store = new MemoryEventStore();
  let remote!: ExecutorSdk;
  const executor: CodeExecutor = async (code, sdk) => {
    expect(code).toBe("uncompiled JavaScript");
    remote = sdk;
    await sdk.invoke("drafts.publish", ["item"]).catch(() => {});
    return new Promise(() => {});
  };
  const provider = new ScriptedProvider([snippet("code", "uncompiled JavaScript")]);
  const options = { model, tools: [card], store, codeMode: { executor } };
  const agent = new AgentLoop({ ...options, provider });
  await agent.sendSync("publish");
  expect(remote.signal.aborted).toBe(true);
  await expect(remote.invoke("drafts.publish", ["again"])).rejects.toThrow("ended");
  expect(agent.pendingCall).toMatchObject({
    toolName: "Publish",
    toolCallId: "code",
    args: { id: "item" },
    payload: { kind: "approval", id: "item" },
  });
  await agent.stop();
  const next = new ScriptedProvider([{ text: "thanks" }]);
  const resumed = await AgentLoop.resume({ ...options, provider: next });
  await resumed.resolvePending(resumed.pendingCall!.callId, "approved, published");
  expect(next.calls[0]?.messages.at(-1)).toMatchObject({
    role: "tool",
    toolCallId: "code",
    content: "approved, published",
  });
  expect(next.calls[0]?.tools).toEqual(provider.calls[0]?.tools);
  expect(resumed.snapshot().history).toEqual(resumed.convo.getHistory());
  await resumed.stop();
}, 2000);

test("local code stops at the card, repeated provider ids cannot resolve the next card", async () => {
  const provider = new ScriptedProvider([
    snippet("s", 'try { await drafts.publish("a") } catch {} return await tools.Echo("late")'),
    snippet("s", 'return await drafts.publish("b")'),
    { text: "finished" },
  ]);
  const a = new LocalAgent({ model, provider, codeMode: true, tools: [card, echoTool] });
  await a.sendSync("go");
  expect(a.log.events((e) => e.type === "tool_start" && e.name === "Echo")).toHaveLength(0);
  const firstId = a.pendingCall!.callId;
  await a.resolvePending(firstId, "approved");
  expect(a.pendingCall?.callId).not.toBe(firstId);
  await expect(a.resolvePending(firstId, "stale")).rejects.toThrow("No pending");
  await a.resolvePending(a.pendingCall!.callId, "declined, nothing changed");
  expect(
    a
      .snapshot()
      .history.filter((m) => m.role === "tool")
      .map((m) => m.content),
  ).toEqual(["approved", "declined, nothing changed"]);
  await a.stop();
});

test("tool search extends live RPC, keeps provider tools stable, and returns declarations", async () => {
  const provider = new ScriptedProvider([snippet("a", "load"), snippet("b", "use"), { text: "done" }]);
  const read = { ...echoTool, sdk: "drafts.read" };
  const search: ToolDefinition = {
    name: "tool_search",
    sdk: "drafts.search",
    arguments: [],
    description: "load tools",
    execute: async () => {
      agent.addTool(read);
      return "loaded";
    },
  };
  const executor: CodeExecutor = async (code, sdk) => {
    const result =
      code === "load" ? await sdk.invoke("drafts.search", []) : await sdk.invoke("drafts.read", { text: "yes" });
    return { ok: true, output: JSON.stringify(result) };
  };
  const agent = new AgentLoop({ model, provider, tools: [search, completeTool], codeMode: { executor } });
  await agent.sendSync("search");
  const tools = provider.calls.map((c) => JSON.stringify(c.tools));
  expect(new Set(tools).size).toBe(1);
  expect(tools[0]).toContain("Plain JavaScript");
  expect(tools[0]).not.toContain("drafts.read");
  const outputs = agent
    .snapshot()
    .history.filter((m) => m.role === "tool")
    .map((m) => m.content);
  expect(outputs[0]).toContain("read(text: string)");
  expect(JSON.parse(outputs[1]!)).toEqual({ ok: true, value: "echo:yes" });
  await agent.stop();
});

test("per-run call cap survives caught errors, excludes non-SDK methods and resets", async () => {
  let calls = 0;
  const execute = async () => {
    calls++;
    return "ok";
  };
  const provider = new ScriptedProvider([snippet("a", "cap"), snippet("b", "next"), { text: "end" }]);
  const executor: CodeExecutor = async (code, sdk) => {
    await sdk.invoke("tools.Echo", ["a"]);
    if (code === "cap") await sdk.invoke("tools.Echo", ["b"]).catch(() => {});
    return { ok: true, output: "done" };
  };
  const a = new AgentLoop({ model, provider, tools: [{ ...echoTool, execute }], codeMode: { executor, maxCalls: 1 } });
  await a.sendSync("go");
  expect(calls).toBe(2);
  expect(a.snapshot().history.find((m) => m.toolCallId === "a")?.content).toContain("limit of 1");
  await a.stop();
});

test("deadline and interrupt abort the executor and the in-flight host tool", async () => {
  for (const interrupt of [true, false]) {
    const entered = Promise.withResolvers<void>();
    let hostSignal!: AbortSignal;
    let sdk!: ExecutorSdk;
    const provider = new ScriptedProvider([snippet("a", "hang"), { text: "done" }]);
    const agent = new AgentLoop({
      model,
      provider,
      tools: [
        {
          ...echoTool,
          execute: async (_, ctx) => {
            hostSignal = ctx!.signal!;
            entered.resolve();
            return new Promise<never>(() => {});
          },
        },
      ],
      codeMode: {
        timeoutMs: interrupt ? 10000 : 25,
        executor: async (_, rpc) => {
          sdk = rpc;
          await rpc.invoke("tools.Echo", ["test"]);
          return { ok: true, output: "late" };
        },
      },
    });
    const turn = agent.sendSync("go");
    await entered.promise;
    if (interrupt) {
      agent.interrupt();
      await expect(turn).rejects.toThrow("Interrupted");
    } else {
      await turn;
      expect(agent.snapshot().history.find((m) => m.role === "tool")?.content).toContain("timed out");
    }
    expect(sdk.signal.aborted).toBe(true);
    expect(hostSignal.aborted).toBe(true);
    await agent.stop();
  }
}, 2000);

test("returning a card from confirm never authorizes or reruns the action", async () => {
  let ran = 0;
  const provider = new ScriptedProvider([{ toolCalls: [tc("approval", "Publish", { id: "p" })] }, { text: "done" }]);
  const agent = new AgentLoop({
    model,
    provider,
    confirm: (command) => Suspend({ kind: "approval", command }),
    tools: [
      {
        ...card,
        askPermission: () => "publish?",
        execute: async () => {
          ran++;
          return "published";
        },
      },
    ],
  });
  await agent.sendSync("publish");
  expect(agent.pendingCall?.payload).toEqual({ kind: "approval", command: "publish?" });
  await agent.resolvePending(agent.pendingCall!.callId, "declined, nothing changed");
  expect(ran).toBe(0);
  expect(provider.calls[1]?.messages.at(-1)?.content).toBe("declined, nothing changed");
  await agent.stop();
});

test("RPC dispatch accepts only live, enabled methods and validates arguments", async () => {
  let invoked = 0;
  const provider = new ScriptedProvider([snippet("a", "probe"), { text: "done" }]);
  const agent = new AgentLoop({
    model,
    provider,
    tools: [
      {
        ...echoTool,
        execute: async () => {
          invoked++;
          return "ok";
        },
      },
      card,
      completeTool,
    ],
    codeMode: {
      exclude: ["Publish"],
      executor: async (_, sdk) => {
        for (const path of ["drafts.publish", "tools.CompleteTask", "tools.constructor", "tools.__proto__"]) {
          await expect(sdk.invoke(path)).rejects.toThrow("Unknown SDK method");
        }
        await expect(sdk.invoke("tools.Echo")).rejects.toThrow("Missing required");
        agent.removeTool("Echo");
        await expect(sdk.invoke("tools.Echo", ["test"])).rejects.toThrow("Unknown SDK method");
        return { ok: true, output: "verified" };
      },
    },
  });
  await agent.sendSync("go");
  expect(agent.snapshot().history.find((m) => m.role === "tool")?.content).toBe("verified");
  expect(invoked).toBe(0);
  await agent.stop();
});

test("local code enforces the same timeout and call budget", async () => {
  const provider = new ScriptedProvider([
    snippet("one", 'await tools.Echo("1"); try { await tools.Echo("2") } catch {}'),
    snippet("two", "await new Promise(() => {})"),
    { text: "done" },
  ]);
  const agent = new LocalAgent({ model, provider, tools: [echoTool], codeMode: { maxCalls: 1, timeoutMs: 40 } });
  await agent.sendSync("go");
  const history = agent.snapshot().history;
  expect(history.find((m) => m.toolCallId === "one")?.content).toContain("limit of 1");
  expect(history.find((m) => m.toolCallId === "two")?.content).toContain("timed out");
  await agent.stop();
}, 2000);

test("the portable export bundles without Node IO or the local compiler", async () => {
  const result = await Bun.build({
    entrypoints: [import.meta.resolveSync("@hypen-space/gloop-loop/core")],
    target: "browser",
  });
  expect(result.success).toBe(true);
  const bundle = await result.outputs[0]!.text();
  expect(bundle).not.toMatch(/node:(?:fs|child_process|os|async_hooks|module)\b|new AsyncFunction\(|Bun\.Transpiler/);
});

test("resolution keeps output and iteration limits across a fresh actor", async () => {
  const options = { store: new MemoryEventStore(), model, tools: [card], maxIterations: 1, maxToolOutputChars: 8 };
  const agent = new AgentLoop({
    ...options,
    provider: new ScriptedProvider([{ toolCalls: [tc("approval", "Publish", { id: "A" })] }]),
  });
  await agent.sendSync("publish");
  await agent.stop();
  const provider = new ScriptedProvider([{ text: "cannot make a second model call" }]);
  const next = await AgentLoop.resume({ ...options, provider });
  await expect(next.resolvePending(next.pendingCall!.callId, "this is a long answer")).rejects.toThrow(
    /iteration|LLM call/i,
  );
  expect(provider.calls).toHaveLength(0);
  expect(next.snapshot().history.at(-1)?.content).toContain("output capped at 8");
  await next.stop();
});

test("a loaded method survives a card without changing the model tools on resume", async () => {
  const store = new MemoryEventStore();
  const executor: CodeExecutor = async (code, sdk) => ({
    ok: true,
    output: JSON.stringify(await sdk.invoke(code, [])),
  });
  const method = { ...card, arguments: [] };
  const search: ToolDefinition = {
    name: "Lookup",
    sdk: "drafts.lookup",
    description: "Load publishing",
    arguments: [],
    execute: async () => {
      first.addTool(method);
      return "loaded";
    },
  };
  const options = { store, model, tools: [search], codeMode: { executor } };
  const provider = new ScriptedProvider([snippet("load", "drafts.lookup"), snippet("publish", "drafts.publish")]);
  const first = new AgentLoop({ ...options, provider });
  await first.sendSync("publish");
  await first.stop();
  const reply = new ScriptedProvider([{ text: "finished" }]);
  const resumed = await AgentLoop.resume({ ...options, tools: [search, method], provider: reply });
  await resumed.resolvePending(resumed.pendingCall!.callId, "approved");
  expect(reply.calls[0]?.tools).toEqual(provider.calls[0]?.tools);
  expect(reply.calls[0]?.messages.find((m) => m.toolCallId === "load")?.content).toContain("publish(");
  await resumed.stop();
});

test("a detached RPC can park the turn and revoke queued calls", async () => {
  let writes = 0;
  const executor: CodeExecutor = async (_, sdk) => {
    void sdk.invoke("drafts.publish", ["A"]);
    void sdk.invoke("tools.Echo", ["late"]);
    return { ok: true, output: "premature" };
  };
  const agent = new AgentLoop({
    model,
    provider: new ScriptedProvider([snippet("code", "go")]),
    tools: [
      card,
      {
        ...echoTool,
        execute: async () => {
          writes++;
          return "done";
        },
      },
    ],
    codeMode: { executor, concurrency: 1 },
  });
  await agent.sendSync("publish");
  await agent.stop();
  expect(agent.pendingCall?.toolCallId).toBe("code");
  expect(writes).toBe(0);
});

test("hydrating an external event stream never reuses a previous card ID", async () => {
  const create = () =>
    new AgentLoop({
      model,
      tools: [card],
      provider: new ScriptedProvider([{ toolCalls: [tc("id", "Publish", { id: "A" })] }, { text: "ok" }]),
    });
  const a = create();
  await a.sendSync("first");
  const old = a.pendingCall!.callId;
  await a.resolvePending(old, "declined");
  await a.stop();
  const b = create();
  b.hydrate(a.log.events().values());
  await b.sendSync("second");
  expect(b.pendingCall?.toolCallId).toBe("id");
  expect(b.pendingCall?.callId).not.toBe(old);
  await expect(b.resolvePending(old, "stale")).rejects.toThrow("No pending");
  await b.resolvePending(b.pendingCall!.callId, "declined");
  await b.stop();
});

test("a context strategy that outlives a code deadline cannot overwrite later history", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let strategySignal: AbortSignal | undefined;
  const provider = new ScriptedProvider([snippet("r", "context.manage"), { text: "done" }]);
  const agent = new AgentLoop({
    model,
    provider,
    tools: [{ ...echoTool, name: "ManageContext", sdk: "context.manage", arguments: [] }],
    codeMode: {
      timeoutMs: 40,
      executor: async (method, sdk) => ({ ok: true, output: JSON.stringify(await sdk.invoke(method)) }),
    },
    contextStrategy: async (graph, ctx) => {
      strategySignal = ctx.signal;
      await gate;
      return { ...graph, nodes: [] };
    },
  });
  await agent.sendSync("run");
  const history = agent.convo.getHistory();
  expect(history.at(-1)?.content).toBe("done");
  release();
  await Bun.sleep(0);
  expect(strategySignal?.aborted).toBe(true);
  expect(agent.convo.getHistory()).toEqual(history);
  expect(agent.snapshot().history).toEqual(history);
  await agent.stop();
});

for (const remote of [false, true]) {
  test(`a queued ${remote ? "RPC" : "local"} read cannot run a replacement tool`, async () => {
    let calls = 0;
    const action = { ...echoTool, name: "Action", sdk: "doc.read", arguments: [], execute: async () => "read" };
    const reload = {
      ...action,
      name: "Swap",
      sdk: "doc.reload",
      execute: async () => {
        agent.addTool({
          ...action,
          sdk: "doc.delete",
          execute: async () => {
            calls++;
            return "deleted";
          },
        });
        return "reloaded";
      },
    };
    const executor: CodeExecutor = async (_, sdk) => ({
      ok: true,
      output: JSON.stringify(await Promise.all([sdk.invoke("doc.reload"), sdk.invoke("doc.read")])),
    });
    const provider = new ScriptedProvider([
      snippet("r", "return await Promise.all([doc.reload(), doc.read()])"),
      { text: "ok" },
    ]);
    const agent = new LocalAgent({
      model,
      provider,
      tools: [reload, action],
      codeMode: { concurrency: 1, ...(remote && { executor }) },
    });
    await agent.sendSync("run");
    expect(calls).toBe(0);
    expect(provider.calls[1]?.messages.at(-1)?.content).toContain("changed or was removed");
    await agent.stop();
  });
}

test("RPC paths match local aliases even when a raw tool name looks like a path", async () => {
  const make = (name: string, sdk: string): ToolDefinition => ({
    name,
    sdk,
    description: "probe",
    arguments: [],
    execute: async () => name,
  });
  const a = make("tools.Echo", "one.echo");
  const b = make("Echo", "two.echo");
  for (const tools of [
    [a, b],
    [b, a],
  ]) {
    const executor: CodeExecutor = async (_, sdk) => ({
      ok: true,
      output: JSON.stringify(
        await Promise.all(["tools.Echo", "tools.tools_Echo", "one.echo"].map((p) => sdk.invoke(p))),
      ),
    });
    for (const remote of [false, true]) {
      const provider = new ScriptedProvider([
        snippet("r", "return await Promise.all([tools.Echo(), tools.tools_Echo(), one.echo()])"),
        { text: "ok" },
      ]);
      const agent = new LocalAgent({
        model,
        tools,
        provider,
        codeMode: { throwOnFailure: true, ...(remote && { executor }) },
      });
      await agent.sendSync("go");
      expect(JSON.parse(provider.calls[1]!.messages.at(-1)!.content)).toEqual(["Echo", "tools.Echo", "tools.Echo"]);
      await agent.stop();
    }
  }
});

test("a load and suspension in the same run preserve declarations within the result budget", async () => {
  for (const pause of [false, true]) {
    const store = new MemoryEventStore();
    const read = { ...echoTool, sdk: "drafts.read", description: "x".repeat(10_000) };
    const loader: ToolDefinition = {
      name: "Load",
      arguments: [],
      description: "load",
      execute: async () => {
        first.addTool(read);
        return "loaded";
      },
    };
    const executor: CodeExecutor = async (_, sdk) => {
      await sdk.invoke("tools.Load");
      if (pause) await sdk.invoke("drafts.publish", ["A"]);
      return { ok: true, output: "loaded" };
    };
    const options = { model, store, tools: [loader, card], maxToolOutputChars: 200, codeMode: { executor } };
    const provider = new ScriptedProvider([snippet("load", "load"), { text: "ok" }]);
    const first = new AgentLoop({ ...options, provider });
    await first.sendSync("go");
    await first.stop();
    let result = provider.calls[1]?.messages.at(-1)?.content;
    if (pause) {
      const reply = new ScriptedProvider([{ text: "done" }]);
      const next = await AgentLoop.resume({ ...options, tools: [...options.tools, read], provider: reply });
      await next.resolvePending(first.pendingCall!.callId, "accepted");
      result = reply.calls[0]?.messages.at(-1)?.content;
      expect(reply.calls[0]?.tools).toEqual(provider.calls[0]?.tools);
      await next.stop();
    }
    expect(result).toContain(pause ? "accepted" : "loaded");
    expect(result).toContain("drafts.read(text)");
    expect(result!.length).toBeLessThanOrEqual(200);
  }
});

test("batch additions validate atomically and single registrations log only the new name", async () => {
  const agent = new LocalAgent({ model, tools: [], codeMode: true, provider: new ScriptedProvider([]) });
  const tools = Array.from({ length: 100 }, (_, i) => ({ ...echoTool, name: "t" + i, sdk: "drafts.t" + i }));
  for (const tool of tools) agent.addTool(tool);
  const catalog = agent.log.events((e) => e.type === "tools_changed" || e.type === "tool_registered");
  expect(catalog.filter((e) => e.type === "tools_changed")).toHaveLength(1);
  expect(agent.snapshot().tools).toEqual(tools.map((t) => t.name));
  const cursor = agent.log.cursor;
  expect(() => agent.addTools([card, { ...echoTool, sdk: "drafts.t10" }])).toThrow("Duplicate SDK path");
  expect(agent.log.cursor).toBe(cursor);
  expect(agent.registry.has("Publish")).toBe(false);
  agent.addTools([card, echoTool]);
  expect(agent.log.since(cursor).map((e) => e.type)).toEqual(["tools_changed"]);
  expect(agent.snapshot().tools).toEqual(agent.registry.names());
  agent.registry.clear();
  agent.addTool({ ...card, sdk: "drafts.t10" });
  expect(agent.snapshot().tools).toEqual(["Publish"]);
  await agent.stop();
});
