# @hypen-space/gloop-loop

A recursive, actor-style, **event-sourced** agent loop for LLMs. Every input, output, tool call and memory write is an event in an append-only log; the agent's state is a fold over that log, so it can be persisted, replayed, resumed after a crash, inspected as a causal graph, and hooked by other agents. Typed events, chainable builder, batteries-included for Node/Bun, portable to the browser.

## Install

```bash
bun add @hypen-space/gloop-loop
# or: npm install / pnpm add
```

You also need an `OPENROUTER_API_KEY` in the environment.

## Quick start — a deploy bot with 3 tools

```ts
import { AgentLoop, OpenRouterProvider } from "@hypen-space/gloop-loop";

const agent = new AgentLoop({
  provider: new OpenRouterProvider({ apiKey: process.env.OPENROUTER_API_KEY! }),
  model: "anthropic/claude-sonnet-5.5",
  system: "You are a deploy bot. Use the tools to help the user.",

  tools: [
    {
      name: "ListEnvironments",
      description: "List all deployment environments.",
      arguments: [],
      execute: async () => "staging, prod, canary",
    },
    {
      name: "GetStatus",
      description: "Get the current deployment status of an environment.",
      arguments: [{ name: "env", description: "Environment name" }],
      execute: async (args) => `${args.env}: healthy, 3 instances`,
    },
    {
      name: "Deploy",
      description: "Deploy the current build to an environment.",
      arguments: [
        { name: "env", description: "Target environment" },
        { name: "version", description: "Version tag" },
      ],
      askPermission: (args) => `Deploy ${args.version} to ${args.env}?`,
      execute: async (args) => `Deployed ${args.version} to ${args.env}`,
    },
  ],

  confirm: async () => true, // auto-approve for a script; drop for TUIs
});

agent
  .on("stream_chunk",   (e) => process.stdout.write(e.text))
  .on("tool_start",     (e) => console.log(`  → ${e.name}(${e.preview})`))
  .on("tool_done",      (e) => console.log(`  ${e.ok ? "✓" : "✗"} ${e.name}`))
  .on("task_complete",  (e) => console.log(`\n[done] ${e.summary}`));

await agent.sendSync("deploy v2.1.0 to staging and tell me the status");
await agent.stop();
```

Everything you need to know:

- **`ToolDefinition`** is a plain object. No decorators, no Zod, no codegen.
- **`askPermission`** returns a string → agent pauses, UI confirms, then runs. Returns `null` → just runs.
- **`agent.on(type, handler)`** — handler is type-narrowed, no `switch`, no casts.
- **`sendSync(msg)`** auto-starts the loop, runs one turn, resolves/rejects when that turn finishes.

If you don't pass `tools`, you get the full built-in set — `ReadFile`, `WriteFile`, `Patch_file`, `Bash`, `AskUser`, `Remember`, `Forget`, `ManageContext`, `CompleteTask` — for free.

### Skills (Agent Skills / `SKILL.md`)

Skills are markdown playbooks discovered by **your app** (the library does not read the filesystem for them). You pass an array of **`Skill`** objects (`name`, `description`, `dir`, `body` — usually from parsing each `<dir>/SKILL.md`).

**Agent DX**

- Pass **`skills?: Skill[]`** on **`AgentLoop`**. Names and descriptions are merged into the system prompt so the model knows what exists; the full body is not inlined until invoked.
- Optionally register **`createInvokeSkillTool(skills)`** so the model can call **`InvokeSkill(name, arguments)`** and receive the same rendered text as a slash invocation.
- **`refreshSystem`** should return a base prompt string; the loop re-applies the skills block automatically when refreshing — as do `setSystem(prompt)` and `{ role: "system" }` inbox messages (a prompt that already contains the block is left alone).

**REPL / `run()` DX** (when `LoopConfig.skills` is set — `AgentLoop` wires this for you)

| Input | Effect |
| --- | --- |
| `/skills` | Print a short list of skills (names + descriptions). |
| `/skill <name> [args]` | Load that skill’s body with `$ARGUMENTS` / `$0`… substitutions (same as `/<name> [args]`). |
| `/<name> [args]` | Same as above when `name` matches a skill (takes precedence over `/install` if a skill collides). |
| `/tools`, `/install <src>` | Built-in commands. |
| Plain text — or any other `/…` (e.g. `/etc/hosts looks wrong`) | Normal user turn. |

Helpers (all exportable from the package): **`parseSkillMarkdown`**, **`mergeSkillsIntoSystem`**, **`formatSkillsListing`**, **`findSkill`**, **`applySkillSubstitutions`**, **`thinkInputFromSkillSubcommand`**, **`matchSkillSlash`**, **`skillInvocationToThinkInput`**, **`createInvokeSkillTool`**.

**Gloop CLI** (downstream) discovers `SKILL.md` under `.claude/skills`, `.agent/skills`, and `.gloop/skills` by default and passes the result into the loop + builtins.

## Features

### Three shapes for driving the loop

**Script — one message, await it:**

```ts
await agent.sendSync("do the thing");
await agent.stop();
```

**Pipeline — stage messages then go:**

```ts
agent.send("read the spec").send("write the code").send("run the tests").start();
await agent.awaitIdle();   // all three turns done
await agent.stop();
```

`send()` deliberately does **not** auto-start so you can stage a batch.

**Interactive — event stream drives the UI:**

```ts
const agent = new AgentLoop({ provider, model, system, tools })
  .on("stream_chunk",    (e) => ui.appendStream(e.text))
  .on("tool_start",      (e) => ui.showTool(e.id, e.name, e.preview))
  .on("tool_done",       (e) => ui.finishTool(e.id, e.ok, e.output))
  .on("confirm_request", (e) => ui.openConfirm(e.id, e.command))
  .on("ask_request",     (e) => ui.openAsk(e.id, e.question))
  .start();

onUserSubmit = (text)       => agent.send(text);
onEscape     = ()           => agent.interrupt();
onConfirm    = (id, ok)     => agent.respondToConfirm(id, ok);
onAsk        = (id, answer) => agent.respondToAsk(id, answer);
```

### Typed events with no `switch` ladder

```ts
import { type StreamChunkEvent, type ToolDoneEvent } from "@hypen-space/gloop-loop";

const logChunk = (e: StreamChunkEvent) => process.stdout.write(e.text);
const logTool  = (e: ToolDoneEvent)    => log({ tool: e.name, ok: e.ok });

agent.on("stream_chunk", logChunk).on("tool_done", logTool);
```

A per-variant alias is exported for every event (`TurnStartEvent`, `ToolDoneEvent`, `LlmResponseEvent`, `RestoredEvent`, …), plus `LogEvent<"tool_done">` when you want the envelope included.

One-shot promise helper for "wait for next X":

```ts
const done = await agent.nextEvent("task_complete");
console.log(done.summary);   // typed as string

const bashOk = await agent.nextEvent((e) =>
  e.type === "tool_done" && e.name === "Bash" && e.ok,
);
```

### Four ways to set the system prompt

| When | Use |
|---|---|
| At startup | Constructor `system` option |
| Immediately, right now | `agent.setSystem(prompt)` — chainable |
| Between queued messages (inbox-ordered) | `agent.send({ role: "system", content: prompt })` |
| Rebuild from external state | `refreshSystem: async () => buildPrompt()` option |

Why four? Because "change the prompt between message A and message B" and "change the prompt immediately" are different operations. `setSystem` is immediate and races with the inbox; `send({role: "system", ...})` slots into the inbox at a precise position:

```ts
agent
  .send("list the files")                              // original prompt
  .send({ role: "system", content: "now be harsh" })   // swaps mid-pipeline
  .send("review the first one")                        // new prompt
  .start();
```

### Mutating the tool set between turns

All chainable, all take effect on the next turn:

```ts
agent.addTool(newTool);          // add one
agent.addTools(newTools);        // merge a batch atomically
agent.removeTool("OldTool");     // remove one
agent.setTools([...newTools]);   // replace everything atomically
```

Native mode reads the registry on each model request. In code mode the initial tool description stays fixed. Use `addTools` in a search tool to publish all matches in one update. If a method is replaced or removed while a call waits in the queue, that call fails. Look up the method again to use the current definition.

### File-backed memory (opt-in)

**The default is no-op** — the library never writes to disk unless you ask. To opt in:

```ts
import { createFileMemory } from "@hypen-space/gloop-loop";

const memory = createFileMemory();                   // .gloop/memory.md in cwd
const memory = createFileMemory({ dir: ".notes" });  // .notes/memory.md
const memory = createFileMemory({
  dir: ".notes",
  file: "agent.md",
  maxEntryLength: 1000,
});

const agent = new AgentLoop({
  provider, model,
  remember: memory.remember,
  forget:   memory.forget,
});

// Read the current contents anywhere:
const notes = await memory.read();
```

`createFileMemory` returns `{ remember, forget, read }` — closures captured over the config. **Two instances with different `dir`s are fully independent.** Entries longer than `maxEntryLength` are collapsed to a single line and truncated with `[truncated] ...` so the file stays tidy.

If you don't opt in, the `memory` event still fires so your UI can react — but nothing hits disk. Bring your own persistence:

```ts
remember: async (content) => db.insert("memories", { content }),
forget:   async (content) => db.delete("memories", { content }),
```

### Event sourcing — the log is the state

Everything the actor does goes through `agent.log`, an append-only `EventLog`. Each event is the payload you already know (`tool_done`, `stream_chunk`, …) plus an envelope:

```ts
{
  type: "tool_done", id: "tool_3", name: "Bash", ok: true, output: "ok",
  seq: 41,               // position in the log
  eventId: "k3f9a1-41",  // unique: `${run}-${seq}`
  ts: 1757062800123,
  run: "k3f9a1",         // this process / EventLog instance
  agent: "agent",        // which agent (logs can be shared)
  turn: "msg_2",         // the message whose turn produced it, or null
  parent: "k3f9a1-38",   // causal edge → the log is a graph
}
```

Besides the UI events, the log records every state change: `message_queued`, `user_message`, `assistant_message`, `assistant_tool_calls`, `tool_message`, `history_replaced`, `history_cleared`, `system_set`, `tools_changed`, `memory`, `llm_request` / `llm_response` / `llm_error`, `confirm_response` / `ask_response`, `spawn_start` / `spawn_done`, `retry`, `hook_error`, `restored`, and `turn_end` now carries a `status`.

**Rebuild state from the log:**

```ts
const state = agent.snapshot();     // projectState(agent.log.events(), agent.id)
state.history                        // === agent.convo.getHistory()
state.system, state.memory, state.tools
state.turns                          // [{ id, message, status, llmCalls, toolCalls, summary }]
state.inbox, state.currentTurn       // work queued / in flight
state.committedHistory               // history as of the last turn boundary
```

`projectState` is a pure reducer (`reduce(state, event)`), exported so you can fold any slice of events yourself.

**Persist and resume:**

```ts
import { AgentLoop, createJsonlEventStore, isEphemeralEvent } from "@hypen-space/gloop-loop";

const store = createJsonlEventStore(".gloop/session.jsonl", {
  filter: (e) => !isEphemeralEvent(e),   // skip stream_chunk / busy / idle / queue_changed
});

const agent = await AgentLoop.resume({ provider, model, system, tools, store });
agent.start();
```

`resume` loads the store, replays it into the conversation, and keeps appending to it. If the previous process died mid-turn, the half-finished turn's writes are rolled back to the last `turn_end` (a `committedHistory`), the turn is closed as `abandoned`, and its message — plus anything still in the inbox — is re-queued so it simply runs again. Pass `history: "latest"` to keep the partial writes instead, or `requeue: false` to only restore. Use `recovery: "review"` to reject a resume when the interrupted turn started tools. Inspect the log and reconcile external effects before explicitly choosing `requeue: false` or `recovery: "retry"`. The host owns configuration on resume: the `system` and `tools` you pass are what the agent runs with; history and queued work come from the log. `resume` refuses a log written by a different agent `id`.

A `sendSync` promise settles only after that turn's events have been handed to the store, and `stop()` flushes before returning. Store failures never stop the agent (`onStoreError` on `EventLog` sees them).

Pass an optional `signal` to `AgentLoop.resume` to cancel loading. The log passes it to `store.load(signal)` and ignores late results after cancellation. Subsequent turns use their own signals.

A custom store implements two methods.

```ts
const store: EventStore = {
  append: (e) => db.insert("events", e),      // called in order, awaited
  load:   () => db.select("events").orderBy("seq"),
};
```

`MemoryEventStore` is included for tests. Share one log between agents with `eventLog: sharedLog` so a parent and the sub-agents it forks (the context manager runs as `${id}/context`) end up in one graph; `projectState(events, agentId)` picks one agent back out.

**Walk the graph:**

```ts
agent.log.get(eventId)
agent.log.ancestors(eventId)     // causes, back to the user message that started it all
agent.log.children(eventId)      // direct effects — incl. messages this event sent to other agents
agent.log.descendants(eventId)   // everything that (transitively) followed from it
```

Within a turn each event's `parent` is the previous event (a causal chain); pairs point at each other explicitly (`tool_done → tool_start`, `llm_response → llm_request`, `confirm_response → confirm_request`), and `turn_start → message_queued`. Across agents, a message carries `cause: { agent, eventId }`: `ancestors` and `children` follow it, so the graph is not one chain per agent but one graph per log. Fan-out — one event sending messages to two agents — is simply two `message_queued` children of that event.

**Spawned subprocesses (separate logs):** a spawn handler receives the `spawn_start` event as `call.cause`. Hand it to the child (the gloop CLI passes `--cause <agent>@<eventId>@<parentLog>` to `gloop --task`), have the child record it on its first message, and return the child's `agent` and `log` locator in the `SpawnResult` so `spawn_done.child` carries them. `linkedLogs(events)` lists the logs a log points at in either direction; concatenate their events and `projectGraph` / `ancestors` cross the process boundary as if it were one log.

**Read-only consumers** (viewers, analysers, tests) can import just the pure half — events, `EventLog`, reducer, graph — from `@hypen-space/gloop-loop/replay`; it has no provider or Node dependencies and bundles for the browser as-is. The gloop CLI's `gloop graph --html` viewer is built on it.

**Who talked to whom:**

```ts
import { projectGraph, graphToMermaid } from "@hypen-space/gloop-loop";

const g = projectGraph(sharedLog.events());
g.nodes   // turns: { agent, turn, status, message, summary }
g.edges   // { from: "coder:msg_1", to: "reviewer:msg_1", causeType: "task_complete" }
g.roots   // turns nobody caused (user input)
console.log(graphToMermaid(g));
```

### Context trimming — graph in, trimmed graph out

When the model calls `ManageContext` (or an automatic trigger fires — see `context` below), the agent projects its context into a graph and hands it to a `ContextStrategy`. Nodes are the messages of the live history, each tied to the log event and turn that wrote it; edges pair an assistant's tool calls with their `role: "tool"` responses. The strategy returns the trimmed graph — drop nodes, rewrite `node.message`, or add nodes with `contextNode` — and the result becomes the new history, logged as one `history_replaced` event. The log itself is never trimmed.

```ts
import { AgentLoop, contextGraph, contextNode, foldTurns, keepLastTurns, type ContextStrategy } from "@hypen-space/gloop-loop";

// Built-in, model-free: keep only what the last 5 turns wrote.
new AgentLoop({ provider, model, context: { strategy: keepLastTurns(5) } });

// Built-in, model-free: fold finished turns. Each turn older than the last
// `keep` becomes its user message plus one assistant message holding the
// highest-value lines of its tool output (errors, hashes, paths, test
// summaries) and the turn's final reply. Folding happens in one batch once
// the older turns pass `budget` tokens, so the prompt prefix — and the
// provider's prompt cache — only changes at a fold.
new AgentLoop({
  provider, model,
  context: { strategy: foldTurns({ keep: 3 }), compactAtTokens: 120_000 },
});

// Your own: elide big tool outputs from every turn but the current one.
const elideOldToolOutput: ContextStrategy = (graph) => {
  const current = graph.nodes.at(-1)?.turn;
  return contextGraph(graph.agent, graph.nodes.map((n) =>
    n.turn !== current && n.message.role === "tool" && n.message.content.length > 2000
      ? { ...n, message: { ...n.message, content: "[output elided]" } }
      : n));
};
```

`ctx` carries `instructions`, `trigger` (`"tool"` | `"auto"`), `tokens` (the current context size — see below), `targetTokens` (where a token-triggered run with a range should bring it — see below), the whole log as `events` (feed it to `projectGraph` — `node.turn` joins to `TurnNode.turn` — or `projectState`), `eventLog`, the agent's `provider` / `model`, and the turn's abort `signal`. A tool-call group the result only partly keeps is dropped as a unit, so a strategy can never leave an unanswered tool call behind. The default is `llmContextStrategy()`: a forked agent (`${id}/context` on the same log) marks stale messages and writes a summary. `projectContext(events, agent)` gives you the same graph outside a prune.

**When it runs automatically** — the `context` option groups the strategy with its triggers:

```ts
new AgentLoop({
  provider, model,
  context: {
    strategy: llmContextStrategy(),   // default
    compactAtTokens: 150_000,         // compact once the context reaches ~150k tokens
    everyToolCalls: 0,                // …and/or every N tool calls (0 = off)
  },
});

// A range: compact at 150k, down toward 90k — the context settles in between.
new AgentLoop({
  provider, model,
  context: { strategy: foldTurns(), compactAtTokens: { trigger: 150_000, target: 90_000 } },
});
```

The token trigger checks new inputs and completed tool batches. It combines reported prompt usage with estimated growth since the last request, including tool arguments, results and reasoning. Without usage it estimates one token per four characters. A strategy that makes no change can run again after meaningful growth or a drop below the threshold.

`compactAtTokens` also takes a range, `{ trigger, target }` (type `CompactAtTokens`; `target` must be below `trigger` or the constructor throws). It fires at `trigger` and passes `targetTokens: target` to the strategy alongside `tokens` — only on runs the token trigger started, not on `everyToolCalls` runs or the model's own `ManageContext` calls. After a run that changed the history it fires again only once the context next reaches `trigger`. `foldTurns` honours the target: it skips its `budget` gate, folds with `keep`, and while its estimate of the result (its estimator over the remaining messages, scaled by `tokens` / its estimate of the input, so the system prompt and tokenizer differences count) is still above the target, it folds with `keep - 1`, `keep - 2`, … down to 1. Under automatic token pressure it can also summarize older tool groups inside the active turn while keeping the user input and newest group. `llmContextStrategy` tells the fork agent the current size and the target. A bare number is a trigger with no target, as before.

A strategy that throws is reported as a failed `ManageContext` `tool_done` (or a failed tool result, when the model called it) and the turn goes on. `contextStrategy` and `contextPruneInterval` still work as deprecated aliases for `context.strategy` / `context.everyToolCalls`.

### Token usage

When the provider reports usage (`OpenRouterProvider` does, and asks OpenAI-compatible servers for it), every `llm_response` event carries `usage: { promptTokens, completionTokens, totalTokens, cachedTokens?, reasoningTokens? }`. The actor keeps running totals:

```ts
await agent.sendSync("Summarise the repo");
agent.usage();                     // { promptTokens: 18210, completionTokens: 912, totalTokens: 19122 }
agent.snapshot().turns.at(-1)?.usage;   // just that turn
```

Totals are folded from the log (`AgentState.usage`), so they survive `resume`. A provider that reports nothing leaves them at zero.

### Tool output cap

Every tool result is capped before the model sees it — built-ins and your own tools alike. Long output keeps its head and tail around a marker:

```
…first 25,000 characters…
… [184211 characters omitted — output capped at 50000; narrow the command or read a range] …
…last 25,000 characters…
```

```ts
new AgentLoop({ provider, model, maxToolOutputChars: 20_000 });   // default 50_000; 0 disables
agent.addTool({ name: "Dump", /* … */ maxOutputChars: 200_000, execute: dump });   // per-tool override
```

`truncateOutput(text, max)` is exported if you want the same policy elsewhere. Events (`tool_done`) and the log record the capped output.

### Hooks — attach behaviour (and other agents)

Interceptors sit *in* the call path and can rewrite, short-circuit or retry a boundary. Hooks sit *on the log*: they see every event after it happened, may be async, and can never break the loop — a throw or rejection becomes a `hook_error` event.

```ts
const detach = agent.attach({
  name: "audit",
  types: ["tool_done", "task_complete"],   // default: all
  scope: "self",                           // "all" = every agent on a shared log
  handle: async (event, agent) => { await audit.write(event); },
});
```

Wire two agents together through the log:

```ts
import { bridgeAgents } from "@hypen-space/gloop-loop";

// Whenever the coder completes a task, the reviewer gets a message
// whose `cause` points at the coder's task_complete event.
bridgeAgents(coder, reviewer, {
  on: "task_complete",
  map: (e) => `Review this work: ${e.summary}`,   // return null to skip
});
```

`hooks: [...]` in the constructor attaches at build time.

To link a message to the event it reacts to, pass the event as its cause — that single, explicit edge is what the whole cross-agent graph is built from:

```ts
coder.attach({
  types: ["task_complete"],
  handle: async (e) => {
    reviewer.send(`Review: ${e.summary}`,  { cause: e });   // fan-out: two edges
    docs.send(`Document: ${e.summary}`,    { cause: e });   // out of one event
  },
});
```

`onEvent`, `on(type)` and `attach(hook)` are the same mechanism: every subscriber is a hook on the log, and a subscriber that throws produces a `hook_error` event rather than breaking the loop.

### Retry — safe, opt-in, logged

```ts
const agent = new AgentLoop({
  provider, model,
  retry: {
    llm:  { attempts: 3, backoffMs: 500, maxBackoffMs: 10_000 },
    tool: { attempts: 2 },   // only tools that declare `retryable: true`
  },
});
```

Every retry is a `retry` event (`boundary`, `attempt`, `delayMs`, `error`). An LLM call is never retried once it has streamed output (that would duplicate text), and an `AbortError` is never retried. `retryIf(error, attempt)` narrows further. Retry is off unless you pass a policy.

### Fatal errors and process-level restart (reboot pattern)

Some errors mean the host should tear down and restart the whole process (e.g. a self-modifying agent that has updated its own code and needs to reload). Classify them:

```ts
class RebootError extends Error {
  constructor(public readonly reason: string) {
    super(`Reboot: ${reason}`);
    this.name = "RebootError";
  }
}

const agent = new AgentLoop({
  provider, model, system, tools,
  isFatal: (err) => err instanceof RebootError,
});

agent.on("fatal", async (e) => {
  await saveState();
  await agent.stop();
  process.exit(75);   // let your launcher respawn
});
```

When `isFatal` returns `true`, the actor:

1. Stops the loop (no more turns)
2. Clears the inbox — queued `sendSync` calls reject with the fatal error, `awaitIdle()` resolves
3. Emits `fatal` **instead of** `error`
4. `sendSync` rejects with the fatal error

This applies to errors thrown from a tool's `execute` too (the usual place for a `Reboot` tool): a fatal tool error is never turned into a failed tool result, and never retried.

Non-fatal errors keep the loop alive — the next queued message is processed normally. This is the difference between "the current turn failed" and "the whole agent needs to die".

### Cancellation

```ts
const pending = agent.sendSync("Refactor the whole codebase");

// Later — user hits escape:
agent.interrupt();

try {
  await pending;
} catch (err) {
  if (err.name === "AbortError") console.log("Interrupted");
}

// Loop is still alive — keep sending:
await agent.sendSync("Never mind, just a small refactor");
```

`interrupt()` aborts the current turn; the loop keeps running. To tear everything down: `await agent.stop()`.

What an interrupt reaches:

- **The model request** — the HTTP request is aborted (`OpenRouterProvider` gives every stream its own `AbortController`), even when the server never answered. The `llmIdleTimeoutMs` timeout uses the same path.
- **Tools** — `execute(args, { signal })` receives the turn's `AbortSignal`. The built-in `Bash` passes it to `io.exec(command, timeoutMs, signal)`, and `createNodeIO()` kills the command's whole process group. The turn unwinds immediately even for a tool that ignores the signal.
- **Subagents** — `spawn(task, { cause, signal })`; kill the child when `signal` fires.
- **History** — tools that already finished keep their results; the others are answered `Interrupted by the user before this tool call completed.`, so the next request is valid and the model knows what happened.

### Custom tools with permission prompts

```ts
agent.addTool({
  name: "Deploy",
  description: "Deploy to a target environment.",
  arguments: [{ name: "env", description: "Target env" }],
  askPermission: (args) => `Deploy to ${args.env}?`,
  execute: async (args) => `Deployed to ${args.env}`,
});
```

`askPermission` returning a string makes the loop emit a `confirm_request` event (or call your `confirm` option if you passed one). The tool's `execute` only runs after the user answers yes via `agent.respondToConfirm(id, ok)`.

More `ToolDefinition` knobs:

```ts
agent.addTool({
  name: "Search",
  description: "Search the codebase.",
  arguments: [
    { name: "query", description: "What to look for" },
    { name: "limit", description: "Max results", optional: true },   // not in the schema's `required`
  ],
  retryable: true,          // retried under `retry.tool`
  maxOutputChars: 10_000,   // overrides `maxToolOutputChars`
  execute: async (args, { signal } = {}) => search(args.query!, Number(args.limit ?? 20), signal),
});
```

If the model sends arguments that are not valid JSON (typically a response cut off by `max_tokens`), the tool is **not** run; the model gets a failed result saying so (and that the response was truncated, when it was).

### Code mode — tools and skills as an SDK

With `codeMode: true` the model no longer gets a function per tool. It gets one tool, `RunCode`, whose description carries TypeScript declarations generated from your tools and skills, and it writes code against them:

```ts
const agent = new AgentLoop({ provider, model, codeMode: true, skills });

// what the model can now send as one tool call:
//   const files = (await shell.run("git ls-files '*.ts'")).value.stdout.trim().split("\n");
//   const texts = await Promise.all(files.map((f) => fs.read(f)));
//   return files.filter((_, i) => texts[i].ok && texts[i].value.includes("TODO"));
```

One model call does what would otherwise be a round trip per file, and only the returned value lands in the context.

**Where a tool lands.** `ToolDefinition.sdk` is its path, `"object.method"`; tools without one go under `tools.<Name>`. The built-ins are `fs.read` / `fs.write` / `fs.patch`, `shell.run`, `user.ask`, `memory.remember` / `memory.forget`, `context.manage`.

```ts
const deployTool: ToolDefinition = {
  name: "Deploy",
  sdk: "deploy.run",          // → await deploy.run("api", "prod")
  description: "Deploy a service",
  arguments: [
    { name: "service", description: "Service name" },
    { name: "env", description: "Target environment", optional: true },
    { name: "replicas", description: "Instance count", optional: true, type: "number" },
  ],
  returns: "{ url: string; version: number }",   // what code gets back
  execute: async (args, ctx) => {
    const { url, version } = await deployService(args.service, args.env);
    ctx?.setData?.({ url, version });             // the structured value, for code
    return `deployed ${args.service} v${version} at ${url}`;   // the text, for native mode / logs / UI
  },
};
```

**SDK paths must be unique.** Code mode checks paths at startup and on each registry update. Each exposed tool also reserves its `tools.<Name>` alias, so `read-file` and `read_file` both claim `tools.read_file`. A conflict reports the path and both tool names and leaves the previous registry unchanged. Re-registering the same tool name replaces its definition. Native and excluded tools reserve no SDK paths. Standalone `buildSdk()` checks the same paths.

The model reads this (`agent.sdk().declarations`, also what `/tools` prints in code mode):

```ts
declare const deploy: {
  /**
   * Deploy a service
   * @param service Service name
   * @param env Target environment
   * @param replicas Instance count
   */
  run(service: string, env?: string, replicas?: number): Promise<{ url: string; version: number }>;
};
```

- **Parallel.** Calls the code starts together run together — `await Promise.all(files.map((f) => fs.read(f)))` — all at once, unless `codeMode: { concurrency: n }` caps how many are in flight; calls awaited one after another run in order.
- **Calls.** Up to three arguments are positional (in declared order); more become one named-args object. Either form is accepted at run time, non-string values are coerced (objects as JSON), and a wrong call fails with the usage: `Missing required argument "service" — usage: deploy.run(service, env?, replicas?)`.
- **Structured results.** A result's `value` is the value the tool attached with `ctx.setData(value)`, typed by `returns` (a TypeScript type as a string); for a tool that attaches nothing it is its text. The built-ins: `shell.run` → `{ stdout, stderr, exitCode, timedOut, backgrounded }` (a non-zero exit is a result, not an error; `backgrounded` with `exitCode: null` when the IO left the command running), `fs.write` → `{ path, bytes }`, `fs.patch` → `{ files }`, `fs.read` → the content, `user.ask` → the answer; a spawn-classified call → the `SpawnResult`. `ToolArgument.type` (`"number"` / `"boolean"`) types a parameter in the declarations — the tool still receives strings. Native tool calling, the event log and `tool_done` are unchanged: they carry the text.
- **Argument types.** An argument's `type` (`"number"`, `"integer"`, `"boolean"`, `"array"`, `"object"`) or JSON Schema (`schema`) becomes its TypeScript type in the declarations — `patterns: string[]`, `mode?: "regex" | "literal"`, `options?: { deep: boolean }` — and code passes real arrays and objects. See "Custom tools with permission prompts" for the tool side.
- **Results, not exceptions.** Every method resolves to `{ ok: true, value }` or `{ ok: false, error }`; a tool that fails does not throw, so it does not end the run and does not reject a `Promise.all`. `value` is the structured value (or the text). Reading `.value` of a failed result throws its `ToolError` — code that skips the check stops at the tool's error rather than at an `undefined` further down. A run that does fail lists the tool calls it made and which went through. Wrong arguments still throw (a `TypeError` with the usage). `codeMode: { throwOnFailure: true }` gives the other style: methods resolve to the bare value and throw `ToolError`.
- **Skills** are objects: `skills.deployApp` has `name`, `description`, `dir` and `load(args?)`, which returns the `SKILL.md` body with `$ARGUMENTS` filled in. (`skills["deploy-app"]` works too; `InvokeSkill` is left out of the SDK.)
- **`state`** is an object that persists between runs for the life of the agent (in memory — not restored by `resume`). `console.log` output is returned ahead of the return value.
- **Forgiving of how models write code.** A final expression is returned without `return` (so is an un-returned `(async () => { … })()` wrapper); leading `import … from` statements become dynamic imports and `require` exists on Node / Bun; `globalThis.fs` / `global.fs` resolve to the SDK; a syntax error names the line; calling `CompleteTask` inside code fails with a pointer to call it as a tool.
- **The tool boundary still applies.** Every method call goes through the interpreter like a native call: `askPermission` / confirm, interceptors, `classifySpawn`, retries, and `tool_start` / `tool_done` events (nested inside `RunCode`'s). Confirm / ask prompts from overlapping calls are asked one at a time. A fatal error (`isFatal`) or an interrupt unwinds the turn even if the code catches it.
- **Output cap.** Results handed to code are not capped — only what the run returns is (`maxToolOutputChars`).
- `CompleteTask` stays a native function call. The first model request fixes the provider's tools array for the session, including the initial SDK description. The event log preserves it across resume. When a tool such as `tool_search` registers methods, its result includes the new declarations. If the same snippet pauses, the declarations travel with the pending call and appear alongside the answer. Both share the output budget. Long descriptions may be reduced to signatures. Dispatch always uses the live registry. A new namespace becomes available in the next snippet. Within the loading snippet use `tools.<Name>`.

Use `toolName` to rename `RunCode`, `nativeTools` to keep selected tools outside code mode, `exclude` to hide tools from the SDK and `guide` to add instructions. The default Node/Bun executor runs **in process** and can access the host, including any extra `globals`. Only use it with trusted code. Bun can strip types locally. On Node write JavaScript. An in-process timeout cannot interrupt a synchronous infinite loop.

Standalone exports include `buildSdk(tools, skills)` and, on Node/Bun, `runCode(code, globals)`.

### Workers and custom executors

Import from `@hypen-space/gloop-loop/core` for the portable actor. Supply the tools explicitly and provide an executor when enabling code mode. The [Worker example](examples/worker/index.ts) uses a [Cloudflare Worker Loader binding](https://developers.cloudflare.com/dynamic-workers/api-reference/) named `LOADER`.

```ts
import { AgentLoop, createDynamicWorkerExecutor, Suspend } from "@hypen-space/gloop-loop/core";

const options = {
  provider, model, store,
  tools: [{
    name: "Publish", sdk: "drafts.publish", description: "Request publication",
    arguments: [{ name: "id", description: "Draft ID" }],
    execute: ({ id }: Record<string, string>) => Suspend({ kind: "approval", id }),
  }],
  codeMode: {
    executor: createDynamicWorkerExecutor(env.LOADER),
    maxCalls: 20, timeoutMs: 10_000, concurrency: 4,
  },
};
const agent = new AgentLoop(options);
```

The adapter loads a fresh Dynamic Worker for each snippet with outbound networking disabled and no application bindings. Each `drafts.*` call goes over RPC to the host's registered tool. The model writes plain JavaScript with an explicit `return`. The TypeScript declarations describe the available calls. Local features such as persistent `state`, imports, skill objects, extra globals and background jobs are unavailable.

To use another runtime, implement `executor(code, sdk) => Promise<RunCodeResult>`. Return `{ ok, output }` with the console output and final value formatted as text. Use `sdk.methods` to discover the initial method paths. Forward calls to `await sdk.invoke("drafts.publish", ["A"])` or pass named arguments such as `{ id: "A" }`. Check `result.ok` before reading `result.value`, or enable `throwOnFailure` for bare values. Keep the registry and credentials on the host.

Custom executors default to 100 SDK calls and 30 seconds per run. Local execution defaults to unlimited calls and no deadline. `maxCalls: 0` blocks all SDK calls. `timeoutMs: 0` disables the deadline. The deadline includes tool execution. Use `sdk.timeoutMs` and listen to `sdk.signal` to terminate remote work on interruption, timeout, suspension or completion. The host rejects subsequent calls. Already started effects may still complete, so tools should honor cancellation.

To run the example from the package directory with Wrangler installed, run `bun run build`, then `cd examples/worker` and `wrangler dev --local`. Request the displayed URL. The example uses a scripted provider and an in-memory log to demonstrate a read, a pause and a declined publication on a new actor.

### Pausing for a person

Return or throw `Suspend(payload)` from a foreground tool, `confirm` or `ask`. Use the same path for approvals, `ask_user_question`, forms, publish requests and API-key cards. Store only JSON-safe display data and opaque references. Tool arguments, payloads and answers can persist in the log. Keep keys in a separate secret store.

```ts
await agent.sendSync("Publish draft A");
const card = agent.pendingCall;
await agent.stop();
if (card) await showCard(card.callId, card.payload);

// In a later request, reconstruct options with the same durable EventStore,
// agent ID and tool implementations, including tools loaded by search.
const next = await AgentLoop.resume(options);
await next.resolvePending(callId, "declined, nothing changed");
const nextCard = next.pendingCall;
await next.stop();
```

Each new card has its own `callId`. Use that value when answering the card. The separate `toolCallId` belongs to the provider and can repeat. The waiting turn ends with `turn_end.status === "waiting"` and a persisted `pending` call. `sendSync` resolves after the log flushes. Queued work waits behind the card. Another `sendSync` while waiting rejects. Use one writer per session and validate the user's authority and the current `pendingCall.callId` before acting. For an approval, perform the authorized action once, using the session and call ID for idempotency, then pass its actual response to `resolvePending`. A decline can return a short explanation. The actor rejects stale IDs, logs the text or JSON answer before the next model request and continues the same turn until it completes or waits again.

A suspension ends the entire snippet. The answer becomes the outer `RunCode` result. The actor never reruns the paused tool or resumes JavaScript after the suspended call. The first suspension wins. Keep dependent actions sequential and avoid starting unrelated writes in parallel with a card.

### Background jobs

A job is work that runs outside the turn that started it — a subagent, a shell command, a block of code. Every `AgentLoop` has a `JobManager` at `agent.jobs`; code mode is its main client.

```ts
// what the model can write in code mode:
const tests  = shell.run.start("bun test");                 // returns a Job at once
const review = agents.run.start("review the diff in src/"); // any SDK method has .start()
const scan   = jobs.start(async () => {                     // or any block of code
  const files = (await shell.run("git ls-files")).value.stdout.split("\n");
  return files.filter((f) => f.endsWith(".ts")).length;
});

const outcomes = await jobs.wait();     // everything running, or jobs.wait([tests], 30_000)
const { exitCode } = await tests.result; // one job; rejects if it failed or was cancelled
await tests.log();                       // what it has done so far (and after it ends)
review.info.log;                         // details the job published — here the subagent's session log
tests.cancel();
```

- **Outside the run.** Direct calls can overlap too (`Promise.all`), but the run waits for them; jobs run concurrently with each other and with the turn, and the run does not wait.
- **They outlive the run and the turn.** A handle taken in one run is found again with `jobs.get(id)` / `jobs.list()` in a later one. `interrupt()` stops the turn, not its jobs; `job.cancel()`, `agent.jobs.cancel(id)` and `agent.stop()` stop jobs.
- **Collected or reported.** Reading `job.result` (or `jobs.wait`) collects a job. A job that finishes without having been collected is reported to the model as a message — `[Background job update …] Job j2 (agents.run: review the diff…) finished after 41s: …` — which starts a turn if none is running, or is delivered when the current turn ends.
- **Same tool boundary.** A job's tool calls get permission prompts, interceptors, spawn classification and `tool_start` / `tool_done` events like any other; those events carry `job: "<id>"` and sit outside the running turn's causal chain. Confirm / ask prompts are asked one at a time. `ManageContext` is refused inside a job.
- **Events.** `job_start { id, kind, title }` and `job_done { id, kind, title, status, summary, durationMs }`.
- **Retention.** After reporting, the latest 100 completed jobs remain available by ID. `agent.jobs.dispose(id)` releases a completed job sooner. A retained handle still owns its result.
- **Inspectable.** `job.log()` is readable while the job runs and after it ends. What it shows depends on the work: a command's output, a function's `console.log` lines (`jobs.start(fn)` routes them there), a subagent's transcript when the host supplies one. `job.info` holds details the work published — a `pid`, a subagent's log path.
- **Tools can cooperate.** A tool run as a job gets `ctx.job` (`id`, `write(text)`, `setTail(read)`, `setInfo(info)`) to publish output and details while it runs, and `ctx.signal` is the job's own signal. The built-in `Bash` passes it to `BuiltinIO.exec(command, timeoutMs, signal, { job })`: as a job, a command has no default timeout and streams its output to the job's log. A `spawn` handler gets the same channel as `call.job`.
- **Transcripts.** `formatTranscript(events)` / `formatTranscriptFromJsonl(text)` render an event log as text — messages, tool calls (code included), failures, results — keeping the end when over `maxChars`. Use it as a subagent job's log: `call.job?.setTail(() => formatTranscriptFromJsonl(readFileSync(childLog, "utf8")))`.
- **Hosts can start jobs too**: `agent.jobs.start({ kind: "index", title: "rebuild search index", run: async (ctx) => { … } })` — the same reporting applies.
- `jobs.start(fn)` needs `node:async_hooks` (Node, Bun) to know which job an SDK call inside `fn` belongs to; `<method>.start()` works everywhere. Jobs live in memory: they do not survive a process restart, and `resume` does not bring them back.

### Reasoning

```ts
const agent = new AgentLoop({ provider, model, reasoning: { effort: "high" } });
agent.setReasoning({ effort: "low" });   // from the next model call
agent.on("llm_response", (e) => e.reasoning && console.log("thinking:", e.reasoning));
```

`reasoning.effort` (`"none"` … `"xhigh"`) is sent with every request; leave it unset for the model's default. Whatever reasoning a model returns — plain text, summaries, signed or encrypted blocks — is kept on its assistant message (`reasoningDetails`), recorded in the log, and sent back unchanged with later requests. Models that reason across tool calls need that to continue their line of thought, and some reject a tool-call message that arrives without it. This happens with or without the option.

### Typed tool arguments

Arguments are strings unless they say otherwise:

```ts
const search: ToolDefinition = {
  name: "Search",
  description: "Search files",
  arguments: [
    { name: "patterns", description: "What to look for", schema: { type: "array", items: { type: "string" } } },
    { name: "mode", description: "How", optional: true, schema: { enum: ["regex", "literal"] } },
    { name: "limit", description: "Max hits", optional: true, type: "integer" },
  ],
  execute: async (args, ctx) => {
    const { patterns, mode = "literal", limit } = ctx!.input as { patterns: string[]; mode?: string; limit?: number };
    // args.patterns is the same value as JSON text: '["a","b"]'
    return `searched ${patterns.length} pattern(s)`;
  },
};
```

`schema` is any JSON Schema; `type` is shorthand for the simple cases. It is what the model is shown (JSON Schema natively, a TypeScript type in code mode). `ctx.input` holds the typed values — coerced when a model sends `"5"` for a number or JSON text for an object, not validated.

With zod, `defineTool` does the rest — schema, validation, types:

```ts
import * as z from "zod";
import { defineTool } from "@hypen-space/gloop-loop";

const deploy = defineTool({
  name: "Deploy",
  description: "Deploy services",
  input: z.object({
    services: z.array(z.string()).min(1).describe("Service names"),
    env: z.enum(["staging", "prod"]).default("staging"),
    options: z.object({ dryRun: z.boolean() }).optional(),
  }),
  execute: async ({ services, env, options }) => ({
    output: `deployed ${services.join(", ")} to ${env}`,   // text for the model
    data: { services, env },                                 // value for code-mode code
  }),
});
```

Invalid arguments never reach `execute`: the model gets `Invalid arguments for Deploy: …` with the offending fields.

### Common one-liners

| I want to… | Code |
|---|---|
| Subscribe to everything | `agent.onEvent((e) => {...})` |
| Subscribe to one event type (narrowed) | `agent.on("tool_done", (e) => ...)` |
| Unsubscribe | `agent.off("tool_done", handler)` or `agent.offEvent(listener)` |
| Wait for a specific event | `await agent.nextEvent("task_complete")` |
| Wait for the inbox to drain | `await agent.awaitIdle()` |
| Send and wait for THIS turn to finish | `await agent.sendSync(msg)` |
| Send and forget | `agent.send(msg)` |
| Interrupt current turn | `agent.interrupt()` |
| Stop everything | `await agent.stop()` |
| Reset conversation | `agent.clear()` |
| Change system prompt now | `agent.setSystem(prompt)` |
| Change system prompt inbox-ordered | `agent.send({ role: "system", content: prompt })` |
| Pin to one OpenRouter provider | `agent.convo.setProviderRouting({ only: ["anthropic"] })` |
| Get conversation history | `agent.convo.getHistory()` |
| Restore conversation history | `agent.setHistory([...])` (logged) |
| Rebuild state from the log | `agent.snapshot()` |
| Persist / resume a session | `AgentLoop.resume({ ..., store })` |
| Wait for running jobs and their follow-up turns | `await agent.drain()` |
| Wait until the log is durable | `await agent.flush()` |
| Attach a hook / another agent | `agent.attach(hook)`, `bridgeAgents(a, b, {...})` |
| Read the raw log | `agent.log.events()` |

### Built-in tools (when you don't pass `tools`)

| Tool | Does |
|---|---|
| `ReadFile` | Read a file |
| `WriteFile` | Write literal content to a file (with safety checks) |
| `Patch_file` | Apply a unified-diff patch |
| `Bash` | Run a shell command |
| `AskUser` | Prompt the user |
| `Remember` / `Forget` | Call your memory callbacks |
| `ManageContext` | Prune conversation history when it gets long |
| `CompleteTask` | Signal task completion with a summary |

### Browser / custom IO

`primitiveTools()` uses `node:fs` and `node:child_process`. Pass your own:

```ts
const agent = new AgentLoop({
  provider, model, system,
  io: {
    readFile:   async (path) => fetch(`/api/read?p=${path}`).then((r) => r.text()),
    fileExists: async (path) => true,
    writeFile:  async (path, content) => { /* POST to server */ },
    exec:       async (command, timeoutMs, signal) => ({ stdout: "", stderr: "no shell here", exitCode: 1 }),
  },
});
```

A complete browser example lives in `examples/browser.html`.

## API Reference

### AgentLoop

| Method | Returns | Chainable | Auto-starts |
|---|---|---|---|
| `new AgentLoop(opts)` | `AgentLoop` | — | no |
| `.start()` | `this` | ✓ | (is the start) |
| `.stop()` | `Promise<void>` | — | — |
| `.send(msg)` | `this` | ✓ | **no** |
| `.sendSync(msg)` | `Promise<void>` | — | **yes** |
| `.interrupt()` | `this` | ✓ | — |
| `.awaitIdle()` | `Promise<void>` | — | — |
| `.nextEvent(type \| filter)` | `Promise<event>` | — | — |
| `.on(type, handler)` | `this` | ✓ | — |
| `.off(type, handler)` | `this` | ✓ | — |
| `.onEvent(listener)` | `this` | ✓ | — |
| `.offEvent(listener)` | `this` | ✓ | — |
| `.addTool(tool)` | `this` | ✓ | — |
| `.addTools(tools)` | `this` | ✓ | — |
| `.removeTool(name)` | `this` | ✓ | — |
| `.setTools(tools)` | `this` | ✓ | — |
| `.setSystem(prompt)` | `this` | ✓ | — |
| `.clear()` | `this` | ✓ | — |
| `.respondToConfirm(id, ok)` | `this` | ✓ | — |
| `.respondToAsk(id, answer)` | `this` | ✓ | — |
| `.setHistory(messages, reason?)` | `this` | ✓ | — |
| `.attach(hook)` | `() => void` (detach) | — | — |
| `.snapshot()` | `AgentState` | — | — |
| `.hydrate(events?, opts?)` | `AgentState` | — | — |
| `.flush()` | `Promise<void>` | — | — |
| `AgentLoop.resume(opts)` | `Promise<AgentLoop>` | — | no |
| `.isRunning()` | `boolean` | — | — |
| `.pending()` | `number` | — | — |
| `.usage()` | `Usage` | — | — |

Readable state: `agent.id`, `agent.log`, `agent.convo`, `agent.registry`, `agent.world`.

### AgentEvent

Discriminated union on `.type`. Every delivered event also carries the envelope (`seq`, `eventId`, `ts`, `run`, `agent`, `turn`, `parent`) — the `LogEvent` type.

| Type | Payload | When |
|---|---|---|
| `message_queued` | `{ message }` | A message entered the inbox |
| `turn_start` | `{ message }` | About to process a message |
| `turn_end` | `{ status }` | Turn finished: `ok` / `error` / `interrupted` / `fatal` |
| `busy` / `idle` | — | Loop state |
| `queue_changed` | `{ pending }` | Inbox size changed |
| `stream_chunk` | `{ text }` | Assistant text chunk |
| `stream_done` | — | Stream finished (tools may follow) |
| `tool_start` | `{ id, name, preview, job? }` | Tool invocation started (`job`: the background job it belongs to) |
| `tool_done` | `{ id, name, ok, output, job? }` | Tool invocation finished |
| `job_start` | `{ id, kind, title }` | A background job started |
| `job_done` | `{ id, kind, title, status, summary, durationMs }` | A background job finished, failed or was cancelled |
| `user_message` | `{ content }` | A user message was appended to history |
| `assistant_message` | `{ content, toolCalls?, partial? }` | An assistant message was appended |
| `assistant_tool_calls` | `{ toolCalls }` | Tool calls attached to the last assistant message (after its tools ran) |
| `tool_message` | `{ toolCallId, content }` | A native tool response was appended |
| `history_replaced` | `{ history, reason }` | History replaced (context prune, `setHistory`) |
| `history_cleared` | — | `clear()` |
| `system_set` | `{ system }` | System prompt changed |
| `tools_changed` | `{ names }` | Complete catalog snapshot |
| `tool_registered` | `{ name }` | One new tool appended to the catalog |
| `llm_request` | `{ model, input, historyLength, toolCount }` | About to call the model |
| `llm_response` | `{ text, toolCalls, finishReason, usage? }` | Model responded |
| `llm_error` | `{ error, attempt }` | Model call failed |
| `retry` | `{ boundary, name?, attempt, maxAttempts, delayMs, error }` | A boundary will be retried |
| `memory` | `{ op, content }` | Agent called Remember / Forget |
| `system_refreshed` | — | System prompt was updated |
| `confirm_response` | `{ id, ok }` | A confirmation was answered |
| `ask_response` | `{ id, answer }` | A question was answered |
| `spawn_start` / `spawn_done` | `{ task }` / `{ ok, exitCode, summary, child? }` | Subagent lifecycle; `child` = `{ agent, log }` of the child's own log |
| `hook_error` | `{ hook, eventType, error }` | An attached hook threw |
| `restored` | `{ fromSeq, turns, requeued, history, system? }` | State rebuilt from the log |
| `task_complete` | `{ summary }` | `CompleteTask` was called |
| `interrupted` | — | Current turn aborted |
| `error` | `{ error: Error }` | Turn failed (non-fatal) |
| `fatal` | `{ error: Error }` | Turn failed; loop has stopped itself |
| `confirm_request` | `{ id, command }` | Answer with `respondToConfirm` |
| `ask_request` | `{ id, question }` | Answer with `respondToAsk` |

### Options

| Option | Default | Purpose |
|---|---|---|
| `provider` | **required** | `AIProvider` (e.g. `new OpenRouterProvider({apiKey})`) |
| `model` | **required** | Model id (e.g. `"anthropic/claude-sonnet-5.5"`) |
| `system` | — | Initial system prompt |
| `skills` | — | `Skill[]` — merged into system prompt; powers `/…` parsing and should pair with `createInvokeSkillTool` if you want **`InvokeSkill`** |
| `tools` | `primitiveTools()` | Tool set |
| `codeMode` | off | `true` or `CodeModeConfig` — one `RunCode` tool and an SDK generated from tools + skills instead of a function per tool (see "Code mode") |
| `reasoning` | the model's default | `{ effort }` for models that reason; returned reasoning is always kept and sent back (see "Reasoning") |
| `io` | `createNodeIO()` | Custom fs/shell adapter for `primitiveTools()` |
| `confirm` | emit `confirm_request` event | Direct answer to a permission prompt |
| `ask` | emit `ask_request` event | Direct answer to a free-form question |
| `remember` | no-op | Persistence for the Remember tool |
| `forget` | no-op | Persistence for the Forget tool |
| `refreshSystem` | no-op | Rebuild the system prompt on request |
| `installTool` | not available stub | Runtime tool install |
| `listTools` | registry names | Human-readable tool list |
| `spawn` | not configured stub | `(task, { cause, signal })` — delegate to a subagent; return `agent` / `log` to link its log; kill it on `signal` |
| `isFatal` | — | Classify an error as fatal (stops the loop) — from the provider or a tool |
| `maxTokens` | unset (no `max_tokens` sent) | Completion-token cap per request |
| `maxToolOutputChars` | `50_000` | Cap on each tool result the model sees (head + tail kept); `0` disables |
| `maxIterations` | 0 (off) | LLM calls per turn before `MaxIterationsError` |
| `llmIdleTimeoutMs` | `120_000` | Cancel a stream that produces nothing (no text, tool-call or reasoning delta) for this long |
| `id` | `"agent"` | Agent id stamped on every event |
| `store` | — | `EventStore` to persist the log (see `createJsonlEventStore`) |
| `eventLog` | fresh `EventLog` | Share a log with other agents |
| `hooks` | — | `AgentHook[]` attached at construction |
| `retry` | off | `{ llm?, tool? }` retry policies |
| `retainChunks` | true | Set to false to deliver streaming chunks without indexing them in memory. |
| `strictPersistence` | true | Reject flush after a failed append. With a supplied EventLog use its `strict` option. An explicit `onStoreError` handler defaults to best effort. |
| `acquireJob` | — | Acquire a shared slot and return its release function, or throw to refuse a job. |
| `context` | — | `{ strategy?, compactAtTokens?, everyToolCalls? }` — `compactAtTokens` is a number or `{ trigger, target? }`; see *Context trimming* |
| `contextPruneInterval` | 0 (off) | *Deprecated* — `context.everyToolCalls` |
| `contextStrategy` | `llmContextStrategy()` | *Deprecated* — `context.strategy` |
| `classifySpawn` | — | Classify tool calls as spawn tasks |
| `log` | — | Debug logger |

### Other exports

- **Providers**: `OpenRouterProvider`, `AI`, `AIBuilder`, `AIConversation`
- **Tools**: `ToolDefinition`, `ToolContext`, `ToolCall`, `ToolResult`, `ToolRegistry`, `primitiveTools`, `registerBuiltins`, `truncateOutput`, `DEFAULT_MAX_TOOL_OUTPUT_CHARS`
- **Usage**: `Usage`, `AgentState.usage`, `TurnRecord.usage`
- **Memory**: `createFileMemory`, `FileMemory`, `FileMemoryOptions`, `appendMemory`, `removeMemory`, `readMemory`
- **Event sourcing**: `EventLog`, `MemoryEventStore`, `createJsonlEventStore`, `parseJsonlEvents`, `EventStore`, `LogEvent`, `EventEnvelope`, `isEphemeralEvent`, `serializeEvent`, `toErrorInfo`
- **State**: `projectState`, `reduce`, `initialState`, `messagesToRequeue`, `AgentState`, `TurnRecord`
- **Hooks**: `AgentHook`, `bridgeAgents`, `HookTarget`, `SendOptions`
- **Context**: `ContextOptions`, `CompactAtTokens`, `normalizeCompactAt`, `projectContext`, `contextFromHistory`, `contextGraph`, `contextNode`, `closeToolGroups`, `trimContext`, `describeTrim`, `keepLastTurns`, `foldTurns`, `FoldTurnsOptions`, `scoreEvidenceLine`, `llmContextStrategy`, `ContextStrategy`, `ContextStrategyContext`, `ContextGraph`, `ContextNode`, `ContextEdge`, `ContextTrim`, `ContextTrigger`
- **Graph**: `projectGraph`, `graphToMermaid`, `linkedLogs`, `mergeEvents`, `AgentGraph`, `TurnNode`, `MessageEdge`, `LinkedLog`
- **Testing** (`@hypen-space/gloop-loop/testing`): `ScriptedProvider` (scripted responses may set `usage` / `finishReason`), `tc`, `tcNoId`, `echoTool`, `completeTool`, `bashTool`, `spawnPrefixClassifier`
- **Retry**: `withRetry`, `RetryPolicy`, `RetryConfig`, `backoffDelay`, `defaultRetryIf`
- **Errors**: `AbortError`
- **Skills**: `Skill`, `parseSkillMarkdown`, `mergeSkillsIntoSystem`, `formatSkillsListing`, `findSkill`, `applySkillSubstitutions`, `thinkInputFromSkillSubcommand`, `matchSkillSlash`, `skillInvocationToThinkInput`, `createInvokeSkillTool`, `ParsedSkillMarkdown`, `SkillSlashMatch`
- **Low-level interpreter** (advanced): `run`, `eval_`, `mkWorld`, Form constructors (`Think`, `Invoke`, `Done`, ...), `Effects`, `World`, `LoopConfig` (includes optional `skills` for `parseInput`)

## Runtime compatibility

- **Bun** and **Node.js ≥ 18**
- For Workers use [the portable core](#workers-and-custom-executors) and supply application tools and storage.
- The main entry point includes local execution, filesystem and shell tools, file memory and JSONL storage.

## License

MIT
