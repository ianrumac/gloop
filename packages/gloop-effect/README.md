# @hypen-space/gloop-effect

Build an agent with Effect services, scoped fibers, typed errors and event streams. This package offers two ways to run a conversation.

| Entry point | Use it for | Contracts |
| --- | --- | --- |
| `Agent.make` | Native Effect tools, provider layers, interactive prompts, per-turn interruption | `Tool`, `AIProvider`, `AgentEvent` with `_tag` |
| `makeLoop` / `resumeLoop` | Code execution, durable approvals, replay, jobs and interceptors | [gloop-loop](../gloop-loop) options, tools, providers and log events with `type` |

Both handles live in an Effect scope. Closing the scope stops the actor. A native agent keeps its conversation in memory. Use the loop adapter with a persistent event store to continue in another process.

## Install

```bash
bun add @hypen-space/gloop-effect effect@^4.2.1
```

This version requires **Effect 4.2.1 or later in the 4.x series**. Effect is a peer dependency so the host and agent use the same runtime. Add `@hypen-space/gloop-loop` as a direct dependency if you import its providers, stores or testing utilities.

### Upgrading from Effect 3

Upgrade the host and its Effect layers together. `Agent.make` and `AIProvider` keep their names. The provider and interpreter services now use `Context.Service`. For callers that inspect typed failures, use `Effect.result` and `Result.isFailure` and read `.failure`. For child fibers use `Effect.forkChild`. If you serialize agent events as JSON, construct your codec with `Schema.fromJsonString(AgentEventSchema)`.

## Quick start

Set `OPENROUTER_API_KEY` and choose a model available to your account. The tool below is a local example.

```ts
import { Effect } from "effect"
import { Agent, OpenRouterProviderLive, type Tool } from "@hypen-space/gloop-effect"

const status: Tool<never> = {
  name: "GetStatus",
  description: "Get deployment status for an environment.",
  arguments: [{ name: "env", description: "Environment name" }],
  execute: ({ env }) => Effect.succeed(`${env} is healthy`),
}

const program = Effect.gen(function* () {
  const agent = yield* Agent.make({
    model: "anthropic/claude-opus-4.6",
    tools: [status],
    maxIterations: 8,
  })
  yield* agent.sendSync("Check staging and summarize its status.")
  const history = yield* agent.conversation.getHistory
  yield* Effect.log(history.at(-1)?.content, yield* agent.getUsage)
})

await Effect.runPromise(Effect.scoped(program).pipe(
  Effect.provide(OpenRouterProviderLive({ apiKey: process.env.OPENROUTER_API_KEY! })),
))
```

## Native agent lifecycle

- `send(message)` enqueues a string or `AgentMessage` and returns a `MessageId`. `sendSync(message)` waits on that entry's own completion. Sends after shutdown fail with `AgentInterruptedError`.
- `pending` reports the inbox size. `awaitIdle` also waits for the current turn. `interrupt` targets that turn and leaves the queue running. `stop` closes the inbox and interrupts outstanding work.
- `addTool`, `addTools`, `removeTool` and `setTools` update the registry for the next turn. Each turn uses the same tool definitions for provider requests, permission checks and execution. `setSystem` updates the base prompt and retains skill descriptions. `setReasoning` configures subsequent requests.
- `conversation.send` returns text and omits tool calls from history. To handle tools directly, use `conversation.sendResponse` for the full provider response and `append` for each tool reply. `getUsage` reports accumulated tokens.
- `llmIdleTimeoutMs` defaults to 120,000 ms. Set it to zero to disable the idle timeout. Set a positive `maxIterations` to limit provider calls per turn.

## Events and prompts

Each run of `agent.events` or `agent.eventsOf(tag)` subscribes to future events. Start consuming before sending if you need to observe the whole turn. The default buffer is unbounded. A positive integer `eventBufferSize` applies backpressure, so keep subscribers running independently of senders. During shutdown a full bounded buffer may omit terminal events so that a stalled subscriber cannot block `stop`.

```ts
import { Effect, Stream } from "effect"
import type { Agent } from "@hypen-space/gloop-effect"

const observe = (agent: Agent) => agent.events.pipe(
  Stream.runForEach(event => {
    switch (event._tag) {
      case "StreamChunk": return Effect.log(event.text)
      case "ToolDone": return Effect.log(event.name, event.ok)
      case "ConfirmRequest": return agent.respondToConfirm(event.id, false)
      case "AskRequest": return agent.respondToAsk(event.id, "Skip this step")
      default: return Effect.void
    }
  }),
  Effect.forkScoped,
)
```

The example denies confirmations. Pass `confirm` and `ask` callbacks to handle prompts directly. With the event handshake the agent waits for the matching request ID. Both mechanisms require a live process.

| Native events | Meaning |
| --- | --- |
| `TurnStart`, `TurnEnd`, `Busy`, `Idle`, `QueueChanged` | Turn and queue lifecycle |
| `StreamChunk`, `StreamDone` | Provider output. Partial output closes with `StreamDone` before an error or interruption. |
| `ToolStart`, `ToolDone` | Tool activity, paired by ID |
| `Memory`, `SystemRefreshed`, `TaskComplete` | Host changes and completion |
| `ConfirmRequest`, `AskRequest` | Interactive prompts |
| `Interrupted`, `Error`, `Fatal` | Cancellation and failure |

## Tools, memory and skills

Tool arguments arrive as strings. Use `ctx.input` for typed values, `ctx.signal` for cancellation, and `ctx.deferCompletion()` to have the model review a result before completing the task. A tool's `maxOutputChars` overrides the agent's `maxToolOutputChars`. Zero disables the cap.

```ts
import { Effect, Option } from "effect"
import { Agent, fileMemory, parseSkillMarkdown, primitiveTools, type Tool } from "@hypen-space/gloop-effect"

const schedule: Tool<never> = {
  name: "Schedule",
  description: "Preview a schedule",
  arguments: [{ name: "days", type: "integer", description: "Days from today" }],
  askPermission: args => Option.some(`Preview a schedule for day ${args.days}?`),
  execute: (_, ctx) => Effect.sync(() => {
    ctx?.deferCompletion?.()
    return JSON.stringify(ctx?.input)
  }),
}

const memory = fileMemory({ dir: ".gloop", file: "memory.md", maxEntryLength: 500 })
const makePlanner = (markdown: string) => Agent.make({
  model: "anthropic/claude-opus-4.6",
  tools: [schedule, ...primitiveTools().filter(t => ["Remember", "Forget"].includes(t.name))],
  skills: [{ ...parseSkillMarkdown(markdown, "planning"), dir: ".skills/planning" }],
  remember: memory.remember,
  forget: memory.forget,
  confirm: () => Effect.succeed(false),
})
```

The host discovers and reads skill files. Configured skills are listed in the system prompt and available through `InvokeSkill`, `/skills`, `/skill <name> [args]` and `/<name> [args]`.

`primitiveTools()` includes file and shell operations. Register only the tools your host intends to allow. Supply a custom `BuiltinIO` to control access. `toEffectTool` adapts Promise tools to the native interpreter. A returned or thrown `Suspend` becomes a `ToolExecutionError` there.

## Durable approvals and code mode

This offline example uses two scopes and an in-memory log. In production, supply a persistent store and restore the same tool definitions and session when the answer arrives.

```ts
import { Effect } from "effect"
import { makeLoop, resumeLoop } from "@hypen-space/gloop-effect"
import { MemoryEventStore, Suspend, type AgentLoopOptions } from "@hypen-space/gloop-loop"
import { ScriptedProvider, tc } from "@hypen-space/gloop-loop/testing"

const options: AgentLoopOptions = {
  model: "fixture",
  store: new MemoryEventStore(),
  provider: new ScriptedProvider([
    { toolCalls: [tc("request", "Publish", {})] },
    { text: "The draft is unchanged." },
  ]),
  tools: [{
    name: "Publish", description: "Request permission to publish", arguments: [],
    execute: () => Suspend({ kind: "approval" }),
  }],
}

const pending = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const loop = yield* makeLoop(options)
  yield* loop.sendSync("Publish the draft.")
  return yield* loop.pendingCall
})))

if (pending) {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const loop = yield* resumeLoop(options)
    yield* loop.resolvePending(pending.callId, "Declined. Nothing changed.")
    yield* Effect.log((yield* loop.snapshot).history.at(-1))
  })))
}
```

Use `codeMode.executor` on these same options to run snippets across a sandbox boundary. The default local executor runs trusted code in process. When an SDK tool suspends, its answer becomes the result of the entire snippet. The remaining JavaScript does not run. See the [Worker example](../gloop-loop/examples/worker).

Interrupting or timing out `resumeLoop` cancels the store read and releases the writer lease. If the store ignores the abort signal, the log discards the late result.

`loop.events` streams future log entries. `loop.actor` exposes the underlying registry and job APIs. Interrupting a fiber waiting for `sendSync` leaves the actor's queue intact. Use `loop.interrupt` to abort the active turn. Operations that reject fail with `LoopError`, which includes the operation and cause. Await `loop.flush` before leaving the scope to handle persistence failures in the typed error channel. An unobserved failure during final cleanup surfaces as a defect.

## Errors, tracing and tests

Recoverable tool failures become tool results for the model. Fail a native tool with `FatalAgentError` or classify a typed failure through `isFatal` to stop the agent. Handle turn failures with `Effect.catchTag` or `Effect.catchTags`. The provider layer maps request failures to `AIProviderError`. File memory operations can fail with `MemoryError`.

Agent, interpreter, conversation and provider operations emit Effect spans. Supply a tracer at the application root. The optional `log(label, content)` hook receives debug information, which can include prompts and tool data.

Provide an `AIProvider` layer to test a native agent without a network request.

```ts
import { Effect, Layer, Stream } from "effect"
import { Agent, AIProvider, type AIResponse } from "@hypen-space/gloop-effect"

const reply: AIResponse = { id: "1", model: "stub", content: "ok", finishReason: "stop" }
const provider = Layer.succeed(AIProvider, {
  name: "stub",
  complete: () => Effect.succeed(reply),
  stream: () => ({ chunks: Stream.make("ok"), result: Effect.succeed(reply), cancel: Effect.void }),
})
const test = Effect.gen(function* () {
  const agent = yield* Agent.make({ model: "stub" })
  yield* agent.sendSync("hello")
  return yield* agent.conversation.getHistory
})
await Effect.runPromise(Effect.scoped(test).pipe(Effect.provide(provider)))
```

## License

MIT
