# Changelog

All notable changes to `@hypen-space/gloop-loop` are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning follows [SemVer](https://semver.org/).

## [0.10.0]

### Added
- Pass an `AbortSignal` to `AgentLoop.resume` to cancel a store read. Custom stores can use the optional signal in `load(signal)` to stop the underlying work.

### Fixed
- Cancelled reads release the writer lease and late results cannot overwrite a retried session.
- Resuming a paused tool batch preserves deferred reloads, context compaction, token accounting and the outer code tool’s output limit across restarts.
- Tool results stay visible when a batch includes missing or repeated call IDs. Truncated calls with empty arguments cannot run with unintended defaults.
- Failed streams retain partial text and cancel the provider once. The Dynamic Worker executor releases RPC handles on cancellation and rejects malformed results.

## [0.9.0]

### Added
- The portable `@hypen-space/gloop-loop/core` entry point supports custom code executors, including a Dynamic Worker adapter. Configure SDK call limits, deadlines and concurrency per run.
- Foreground tools can return or throw `Suspend(payload)`. Resume the session and pass the card’s `pendingCall.callId` and result to `resolvePending` to continue the turn.
- `addTools()` registers a batch atomically. Individual additions use an incremental SDK path index.

### Changed
- Code mode keeps the initial tool description stable. Newly loaded methods appear in the tool result, including after a pause.
- Duplicate SDK paths and aliases now fail registration. Event consumers should handle `tool_registered` for individual additions and `tools_changed` for catalog snapshots.

### Fixed
- Late context updates cannot overwrite history after a timeout. Queued SDK calls reject stale bindings after a tool reload.
- Approval cards have independent IDs. Reused provider call IDs cannot authorize a later card.
- Session replay preserves queued work and file-backed stores coordinate writers.

## [0.8.0]

### Fixed
- Stopped messages no longer reappear on resume. Duplicate message IDs get unique turn IDs, typed listeners can share a callback, and each synchronous sender waits for its own durable turn.
- Interrupting a turn revokes its foreground SDK calls and cancels reasoning and context waits. Fatal shutdown cancels outstanding jobs.
- Invalid completions and incomplete text fail explicitly. A failed tool in a batch defers completion. Completion summaries survive replay.
- Compaction accounts for new results, schemas and reasoning, can fold earlier tool groups inside a long turn, and propagates provider routing and limits into the context agent.
- File patches check destinations and concurrent changes, stage replacements and roll back earlier writes on failure. Memory updates serialize across processes.

### Added
- `drain()`, `recovery: "review"`, `strictPersistence`, `retainChunks`, job admission and disposal, and optional byte ranges for ReadFile.
- JSONL writes batch adjacent events and isolate a torn last record. Log consumers can use cursors to process new events incrementally.

### Changed
- Persistence failures reject flush by default. Clear requires an idle agent. Completed jobs retain the 100 most recent reported results by default.
- ReadFile rejects binary input and reads up to 4 MiB at a time. Code mode finds a trailing expression in the parsed syntax tree.

## [0.7.0]

### Added
- **Reasoning.** `reasoning: { effort }` on `AgentLoopOptions` (also `agent.setReasoning`, `AIConversation.setReasoning`, `AIBuilder.reasoning`, `AIRequestConfig.reasoning`) is sent to the provider. The model's reasoning is read from responses and streams (`AIResponse.reasoning`, `StreamResult.reasoning`: plain text plus the provider's structured blocks, stitched from stream fragments), kept on the assistant message (`Message.reasoningDetails` / `reasoning`), recorded in `assistant_message` events so replay and `resume` restore it, and sent back with later requests — including on a tool-call message that has no text. `llm_response` events carry the readable reasoning text. Previously reasoning was neither requested nor returned to the model.
- **Tool arguments beyond strings.** `ToolArgument.schema` takes a JSON Schema (enums, arrays, objects, nested shapes, unions); `type` now also accepts `"integer"`, `"array"` and `"object"`. The schema is what the model sees — as JSON Schema in native tool calling (arguments were all declared `string` before) and as a TypeScript type in code mode. Tools read typed values from the new `ToolContext.input`; `args` keeps the string form. `ToolCall.input` carries the values as the caller sent them.
- **`defineTool`** — a tool whose input is a zod object: the schema is generated from it, arguments are validated (a readable error goes back to the model) and typed for `execute`, which may return `{ output, data }` instead of calling `ctx.setData`.
- Code mode: `CodeModeConfig.concurrency` caps how many calls one run has in flight. Default: no cap.

### Changed
- **Code mode runs calls in parallel.** Calls the code starts together (`Promise.all`) run together (all of them, unless `concurrency` is set); calls it awaits one after another still run in order. (They were queued one at a time.)
- **Code-mode methods return results instead of throwing.** Every method resolves to `{ ok: true, value }` or `{ ok: false, error }`; a failing tool no longer ends the run or rejects `Promise.all`. Reading `.value` of a failed result throws its `ToolError`. `CodeModeConfig.throwOnFailure: true` (also `BuildSdkOptions.throwOnFailure`) keeps the previous style — the bare value, `ToolError` thrown. **This changes what 0.6.0 code-mode programs get back** (`await fs.read(p)` is now a result, not a string). Job results are unchanged: `job.result` is the value and rejects on failure; `jobs.wait()` reports outcomes.
- A code run that fails part-way lists the tool calls it made and which succeeded, so the next attempt does not repeat them blindly. A failure's message no longer carries stack frames.
- Code mode: a lone object argument is the first argument itself when that argument is an object (or untyped); wrong argument types fail with the usage for arrays, objects and integers too.

## [0.6.0]

### Added
- **Code mode** (`codeMode: true | CodeModeConfig`). The model is offered one tool, `RunCode`, whose description carries TypeScript declarations generated from the registry and the skills; the code it sends calls tools as methods (`await fs.read(path)`) and skills as objects (`await skills.deployApp.load()`). Each method call goes through the normal tool boundary (permission, interceptors, spawn classification, retries, nested `tool_start` / `tool_done`), one at a time; a failing tool throws `ToolError`; results handed to code are not capped, the run's own output is. `state` persists between runs. `CompleteTask` stays native. Leading `import` statements and `require` work. A final expression is the run's result, `globalThis` exposes the SDK, syntax errors name the line, and a tool registered mid-run is callable in the same run. See the README's "Code mode" section.
- `ToolDefinition.sdk` — the tool's `"object.method"` path in the code-mode SDK; the built-ins have one (`fs.read`, `fs.write`, `fs.patch`, `shell.run`, `user.ask`, `memory.remember`, `memory.forget`, `context.manage`). Tools without one are `tools.<Name>`.
- **Background jobs.** `JobManager` (`agent.jobs`): `start({ kind, title, run })` → a `Job` with `status`, `result`, `log()`, `cancel()` and its own abort signal. Jobs outlive the turn that started them, are cancelled by `stop()`, and — when they finish without their result having been collected — are reported to the model as a message. New events `job_start` / `job_done`; `tool_start` / `tool_done` carry `job` for calls made by a job. In code mode every SDK method has `.start(…)` and there is a `jobs` global (`start(fn)`, `get`, `list`, `wait`). `ToolContext.job` and `ExecOptions.job` let a tool (and `BuiltinIO.exec`) publish output while running. Exports: `JobManager`, `JobCancelledError`, `formatJobReport`, `jobLabel` and the `Job*` types.
- **Job logs and transcripts.** `job.log()` stays readable after a job ends; `JobContext.setInfo` / `Job.info` publish details (a pid, a log path); `console.log` inside `jobs.start(fn)` goes to that job's log; `SpawnCall.job` hands a spawn handler the job's channel. `formatTranscript` / `formatTranscriptFromJsonl` render an event log as a readable transcript. The job report sent to the model says how to read a job's log.
- `Effects.toolStart` may return an invocation id, which the interpreter passes to `toolDone` (new optional 4th argument) — tool events pair by id, so overlapping tools are safe. Confirm / ask prompts are now asked one at a time, and `Effects.confirm` / `ask` take the asker's `signal`: a prompt is withdrawn when its own asker stops, so `interrupt()` no longer answers a background job's prompt.
- Code mode checks `type: "number"` / `"boolean"` arguments and fails with the usage when they do not fit.
- **Structured tool results.** `ToolContext.setData(value)` attaches a value to a call's result and `ToolDefinition.returns` declares its TypeScript type; code-mode code receives that value instead of the text (`ToolResult.data`, and `data` on a successful `ToolCallResult` for interceptors). `ToolArgument.type` types a parameter in the SDK. Built-ins: `shell.run` → `{ stdout, stderr, exitCode, timedOut, backgrounded }` (`exitCode: null` when an IO reports `ShellResult.backgrounded`), `fs.write` → `{ path, bytes }`, `fs.patch` → `{ files }`, `user.ask` → the answer. Native tool calling and events still carry the text.
- `agent.sdk()`, and exports `buildSdk`, `runCode`, `ToolError`, `formatValue`, `supportsTypeScript`.
- `mergeSkillsIntoSystem(base, skills, { codeMode })` — words the listing for `skills.<name>.load()` instead of `InvokeSkill`. In code mode `/tools` also prints the SDK.

## [0.5.1]

### Added
- `messages_dropped` log event (`{ ids, reason: "stop" | "fatal" }`, type `MessagesDroppedEvent`). `stop()` and the fatal-error path record the queued messages they discard; the fold removes them from `inbox`, so `AgentLoop.resume` no longer re-runs them.
- `AIBuilder.frequencyPenalty()` / `presencePenalty()` setters (the values were already sent, but could not be set).
- `DeleteMessages` (LLM context strategy) accepts ranges and lists — `"1-3, 5"`, `a..b`, `#n` — via the exported `parseIndexes`.

### Fixed
- **Interrupt.** `interrupt()` right after `send()` aborts that message's turn (it ran to completion). Interrupt also cuts short the waits on `toolCalls` / `finishReason` / `usage` after the text stream and host-supplied `confirm` / `ask` callbacks (answered `false` / `""`, like the built-in flow).
- **Leaks.** `raceAbort` removes its abort listener once the promise settles (one listener leaked per streamed chunk). Breaking out of `textStream` aborts the HTTP request. A stream that fails before being read removes its listener from the caller's signal. An aborted retry backoff clears its timer.
- `stream_done` is emitted exactly once when a stream fails or is interrupted after chunks were shown, so UIs close the streaming bubble.
- `EventLog` delivers events appended from inside a subscriber after the current event has reached every subscriber (later subscribers saw them out of order).
- `resume({ requeue: false })` never reuses a message id.
- `createNodeIO().exec`: returns when the shell exits even if a backgrounded child (`server &`) holds the pipes open (150 ms grace; previously blocked until the timeout); decodes UTF-8 across chunk boundaries; clamps `timeoutMs` above 2^31-1 (it fired after ~1 ms).
- Tool-call arguments that are objects or arrays are JSON-encoded instead of `"[object Object]"`.
- Skills: `$` sequences in arguments are inserted literally, an argument that looks like a placeholder is not substituted again, a frontmatter-only `SKILL.md` without a trailing newline is parsed, and InvokeSkill's `arguments` is optional in the JSON schema.
- File memory: an absolute `dir` is used as-is; concurrent writes are serialised (entries were lost); forget removes whole matching entries, case-insensitively, without index shifts on characters like "İ".
- `streamFromHistory` records the assistant reply once even if `return()` is called after the stream finished.
- `Patch_file` refuses a patch that deletes a file (`+++ /dev/null`) instead of reporting it applied to `/dev/null`.
- `truncateOutput` never splits a surrogate pair.
- LLM context strategy: no longer assumes #0 is a system message (`AIConversation` keeps the system prompt outside history); the summary is inserted where the deleted messages were.

### Performance
- `projectState` / `projectContext` fold in place: about 10–19x faster at 2,000 turns.
- `EventLog` keeps a child index: `descendants()` 3.4 s → 5 ms at 20k events; `children()` is a lookup.
- `projectGraph`: per-turn attempt index, events grouped per agent once (200 agents: 120 ms → 21 ms).
- Patch hunk-count normalisation is linear on long runs of blank lines (20k: 342 ms → 1.5 ms).

## [0.5.0]

### Changed
- **`maxTokens` has no default.** `max_tokens` is only sent when the host sets `maxTokens` (the previous 262144 default was rejected by low-balance OpenRouter accounts and some OpenAI-compatible servers). `AIConversation.setMaxTokens` accepts `undefined`.
- **Only known slash commands are commands.** Input starting with `/` is a command only when its first token is `/skills`, `/skill`, `/install`, `/tools` or a skill name; anything else (`/etc/hosts looks wrong`) is a normal message to the model. Previously it produced `Unknown command: …` without calling the model.
- **Malformed tool-call JSON is never executed.** `jsonToolCallsToToolCalls` no longer binds unparsable arguments to the tool's first argument (a response truncated by `max_tokens` could run raw JSON as a shell command); it sets `ToolCall.parseError` and leaves `args` empty. The interpreter answers such a call with a failed result asking for valid JSON — mentioning truncation when `finishReason === "length"`.
- **Tool output is capped centrally** at 50,000 characters (head + tail kept, with a marker) — see `maxToolOutputChars`. `createNodeIO` no longer truncates (head-only, 100 KB); it keeps a 10 MB hard cap per command and kills the command beyond it.
- `createNodeIO().exec` runs the command with `spawn` in its own process group: a timeout or abort kills the whole tree and returns at once (with the output so far), stdin is `/dev/null` instead of an open pipe, and the exit code is the real one (it was `1` for every failure). Timeouts still report `124`; an abort reports `130`.
- `Patch_file` is atomic across files: if any file fails, nothing is written and the error says so. A blank context line whose leading space was stripped is read as context (as jsdiff does) instead of ending the hunk.
- `OpenRouterProvider.stream()`'s `textStream` yields `""` as a heartbeat for chunks without text (tool-call / reasoning deltas, the usage chunk). Code that concatenates text is unaffected; the interpreter counts it as activity for `llmIdleTimeoutMs` without emitting it.
- `AskUser`, `Remember` and `Forget` calls from the model now go through the `ask` / `memory` interceptor chains (previously only the form-level paths did). The `memory` boundary's final handler honours `ctx.op`.
- Denied and unknown tool calls emit `tool_start` before their `tool_done`.
- `setSystem()` and `{ role: "system" }` inbox messages append the skills listing like the constructor and `refreshSystem` do (never twice).
- `Effects.manageContext` takes an optional third argument `{ tokens }`.

### Fixed
- A fatal error (`isFatal`) thrown by a **tool** now stops the loop with a `fatal` event; it used to become a failed tool result. It is never retried. `LoopConfig.isFatal` carries the predicate to the interpreter.
- `AgentLoop.resume({ system })` runs with the host's prompt as documented; the `restored` event and `snapshot().system` agree. Without `system` the logged prompt is restored. Direct `hydrate()` calls are unchanged.
- `llmIdleTimeoutMs` no longer fires on a stream that is busy sending tool-call arguments or reasoning.
- A request the server never answers can be cancelled: each `stream()` gets its own `AbortController` wired into the SDK request, `cancel()` aborts it without awaiting anything, and `toolCalls` / `finishReason` / `usage` settle (never reject) on completion, error or cancel. Both the idle timeout and `interrupt()` used to hang forever.
- `interrupt()` reaches running tools (see `ToolContext`) and the turn unwinds immediately even for tools that ignore the signal. History keeps the completed calls' results and answers the rest `Interrupted by the user before this tool call completed.`, so it stays provider-valid. An interrupted or failed tool now gets a failed `tool_done` instead of none.
- Queued `sendSync` calls reject when a fatal error stops the loop (they hung), and `awaitIdle()` resolves when the loop stops (stop / fatal).
- A failing context strategy no longer kills the turn: the model's `ManageContext` call gets a failed tool result, an automatic prune emits a failed `tool_done` and the turn continues. A throwing `remember` / `forget` becomes a failed tool result. Abort and fatal errors still propagate.
- `stop` and `seed` are forwarded to the provider.
- `foldTurns` keeps folding after an earlier fold.  A fold comes back from the log (`history_replaced`) attributed to the turn that ran the compaction, which made that turn look already folded — so it was never folded — and grouped it with the older turns. A fold right after a user message now counts as that message's turn.

### Added
- `ToolContext` — `ToolDefinition.execute(args, ctx?)` receives `{ signal }`, aborted when the turn is interrupted. `BuiltinIO.exec(command, timeoutMs?, signal?)`; the `Bash` builtin forwards it. `SpawnCall.signal` for spawn handlers. `AIRequestConfig.signal` (honoured by `complete()`, linked by `stream()`), `AIBuilder.signal()`, `AIConversation.request({ signal })`.
- `ToolArgument.optional` — left out of the JSON schema's `required` list. `Bash`'s `timeoutMs` is optional.
- `maxToolOutputChars` option / `LoopConfig.maxToolOutputChars` (default 50,000, `0` disables), `ToolDefinition.maxOutputChars` per-tool override, `truncateOutput(text, max)` and `DEFAULT_MAX_TOOL_OUTPUT_CHARS` exports.
- **Token usage.** `Usage` type (`promptTokens`, `completionTokens`, `totalTokens`, optional `cachedTokens` / `reasoningTokens`); `StreamResult.usage` (the OpenRouter provider requests it with `stream_options.include_usage`; `AIProviderConfig.streamUsage: false` opts out, for servers that send `usage: null` on non-final chunks); `usage` on `llm_response` and `LlmCallResult`; `AgentState.usage` and `TurnRecord.usage` folded from the log; `agent.usage()`. `ScriptedProvider` responses accept `usage` and `finishReason`.
- **`context` option** — `{ strategy?, compactAtTokens?, everyToolCalls? }` (`ContextOptions`). `compactAtTokens` runs the strategy when the last request's prompt tokens (or a chars/4 estimate) reach the threshold, without re-firing while a run cannot shrink the history. `ContextStrategyContext.tokens` carries the current figure. `contextStrategy` / `contextPruneInterval` are deprecated aliases. `LoopConfig.compactAtTokens`, `World.lastUsage` / `World.compactArmed`.
- **Compaction ranges.** `context.compactAtTokens` (and `LoopConfig.compactAtTokens`) also takes `{ trigger, target? }` (`CompactAtTokens` type; a bare number is a trigger with no target, as before). The constructor throws when `target >= trigger`; `normalizeCompactAt` is exported. A token-triggered run passes `ContextStrategyContext.targetTokens` (interval-triggered runs and the model's own `ManageContext` call do not); `Effects.manageContext`'s third argument carries it. After a run that changed the history the trigger fires again only when the context next reaches `trigger`; a run that changed nothing still disarms it until the context drops back under `trigger`.
  - `foldTurns` honours `targetTokens`: it skips the `budget` gate, folds with `keep`, and while its estimate of the result (its estimator over the remaining messages, scaled by `ctx.tokens` / its estimate of the input when `tokens` is given) is above the target, folds with `keep - 1`, … down to 1 — never the in-progress last turn or the first node. Deterministic, and idempotent on its own output.
  - `llmContextStrategy` tells the fork agent the current size and the target.

## [0.4.0]

### Breaking
- The `ManageContext` result string now reads `removed N messages, added M, K remaining` (was `…, injected summary, …`). `Effects.manageContext` takes an optional second argument, `trigger: "tool" | "auto"`.

### Added
- **Swappable context trimming.** `contextStrategy: (graph, ctx) => graph` replaces the built-in pruner. `projectContext(events, agent, history?)` projects the live history into a `ContextGraph` — one node per message with the `eventId` / `turn` that wrote it (provenance survives `history_replaced` / `restored`), `tool_result` edges from an assistant's tool calls to their responses. The returned graph becomes the new history (`history_replaced`, reason `context_pruned:<removed>`); partly kept tool-call groups are dropped as a unit (`closeToolGroups`). `ctx` carries `instructions`, `trigger`, the full log (`events`, `eventLog`), `provider` / `model` and the turn's abort `signal`. The previous behaviour is the default, `llmContextStrategy()`; `keepLastTurns(n)` is a model-free alternative. `trimContext` / `describeTrim` / `contextGraph` / `contextNode` / `contextFromHistory` are exported for hosts with their own interpreter; the projection is also in `/replay`.
- `keepLastTurns(n)` — a model-free strategy that keeps only what the last `n` turns wrote.

## [0.3.0]

### Breaking
- **Event-sourced actor.** Every input, output, tool call, memory write, prompt change and lifecycle transition is appended to an `EventLog` (`agent.log`). Subscribers (`on`, `onEvent`, `nextEvent`, `attach`) now receive `LogEvent`s: the same payloads as before plus an envelope — `seq`, `eventId`, `ts`, `run`, `agent`, `turn`, `parent`. `turn_end` now carries `status: "ok" | "error" | "interrupted" | "fatal"`. Existing handlers keep working with two exceptions: `error.error` / `fatal.error` are typed `Error | ErrorInfo` (an `ErrorInfo` after a round-trip through a store), so code that relied on the `Error` type must narrow; and all subscribers (`onEvent`, `on`, `attach`) are now one mechanism — a handler that throws produces a `hook_error` event instead of being silently swallowed.
- An `AbortError` thrown inside a tool's `execute` now propagates and interrupts the turn instead of being reported as a failed tool result.
- **Spawned subagent results reach the model.** A spawn-classified call (`classifySpawn`) is now executed inside `evalInvoke` like any tool: visible as `tool_start` / `tool_done`, its result recorded as a native `tool_message`. Previously an all-spawn response echoed the result to the UI and sent the model an empty user turn. `toolCallsToForm` keeps its optional `classifySpawn` parameter for hosts with their own interpreter; its spawn chain now feeds results back as a synthetic user message instead of dropping them.
- `Effects` gains an optional `record(event)` callback and `toolStart` takes optional `args` / `callId`; the interpreter now owns every history write (via `AIConversation.append` + `request()`) instead of relying on the conversation's streaming wrapper. Hosts that implement `Effects` by hand are unaffected unless they relied on `convo.stream()` pushing history for them.
- `manageContextFork` takes an optional 4th `options` argument (`eventLog`, `id`, `onReplaced`).
- `AbortError` / `raceAbort` moved to `core/abort.ts` (still re-exported from the package root and `core/core.ts`).

### Added
- `EventLog` — append-only, ordered, subscribable log with pluggable `EventStore` persistence, `flush()`, load-time dedupe, and graph helpers (`get`, `ancestors`, `children`). `MemoryEventStore` and `createJsonlEventStore(path, { filter })` (one JSON line per event, corrupt lines skipped) are included; `isEphemeralEvent` identifies the progress-only events a store may drop.
- New events: `message_queued`, `user_message`, `assistant_message`, `assistant_tool_calls`, `tool_message`, `history_replaced`, `history_cleared`, `system_set`, `tools_changed`, `llm_request`, `llm_response`, `llm_error`, `retry`, `confirm_response`, `ask_response`, `spawn_start`, `spawn_done`, `hook_error`, `restored`. `tool_start` now includes `args` and the provider `callId`.
- `projectState(events, agent?)` / `reduce` — a pure reducer that rebuilds `history`, `system`, `memory`, `tools`, `inbox`, `turns`, pending confirm/ask requests, and a `committedHistory` at the last turn boundary. `agent.snapshot()` is the convenience form.
- `AgentLoop.resume({ store, ... })` and `agent.hydrate(events?, { requeue, history })` — rebuild an actor from a log. The host owns the system prompt and tools on resume; history and queued work come from the log. A turn cut off by a crash is rolled back to the last turn boundary, closed as `abandoned`, and re-queued together with anything still in the inbox. `sendSync` settles only after the turn's events are handed to the store; `stop()` flushes.
- `agent.attach(hook)` / `hooks` option — observe the log without ever breaking the loop (failures become `hook_error` events); `scope: "all"` sees every agent on a shared log. `bridgeAgents(from, to, { on, map })` routes one agent's events into another's inbox with `cause: { agent, eventId }` recorded for cross-agent causality.
- `eventLog` option to share one log between agents; the context-manager fork now logs into the parent's log as `${id}/context`.
- `retry` option (`{ llm?, tool? }`) with `withRetry` / `RetryPolicy` — exponential backoff, `retryIf`, abort-aware, every attempt logged as a `retry` event. An LLM call is never retried after it has streamed output; tools are retried only when they declare `retryable: true`.
- `agent.setHistory(messages, reason)` (logged), `agent.id`, `agent.log`, `agent.flush()`, `AIConversation.request()` / `append()` / `getSystem()`.
- **Cross-agent graph.** `send(message, { cause })` links a message to the event it reacts to (any `LogEvent`, or an `EventRef` with a `log` locator). `EventLog.ancestors` / `children` follow `message.cause` as well as `parent`, `descendants(eventId)` collects everything an event led to, and `causeOf(event)` exposes the single step. Fan-out from one event to several agents is several `message_queued` children. `projectGraph(events)` turns a (possibly multi-log) event list into `{ agents, nodes (turn attempts), edges (messages with their causing turn/event), roots }` — nodes come from `projectState` per agent, so re-runs after a restore appear as separate attempts (`agent:msg_1`, `agent:msg_1#2`); `graphToMermaid` renders it; `mergeEvents` joins several logs. Inbox events (`message_queued`, `queue_changed`) and `hook_error` are logged outside the running turn so a message typed mid-turn is never claimed as caused by it.
- `parseJsonlEvents` is the single definition of a valid persisted line (used by the JSONL store and the viewer). `createJsonlEventStore().load()` treats only a missing file as empty; other read errors surface. A failed `EventLog.load()` can be retried.
- `@hypen-space/gloop-loop/testing` — `ScriptedProvider` and small tool doubles for driving an agent without a model.
- `AgentLoop.resume` throws when the log belongs to a different agent id, and only emits `restored` when there was something to restore. `hydrate()` throws once the agent has started. `stop()` rejects `sendSync` promises whose message never got a turn. `awaitIdle()` no longer resolves early between dequeue and `turn_start`.
- Interceptor rewrites of the LLM input are logged (`history_replaced`, reason `interceptor_rewrite`) so replay stays exact.
- `@hypen-space/gloop-loop/replay` — a second package entry exporting only the pure, dependency-free parts (events, `EventLog` / `MemoryEventStore`, `projectState` / `reduce`, `projectGraph` / `linkedLogs` / `graphToMermaid`) for viewers and analysers; bundles for the browser as-is.
- **Spawned subagents link their logs.** The `spawn` option/effect now receives `(task, { cause })` where `cause` references the `spawn_start` event; `SpawnResult` may return `agent` / `log`, which `spawn_done` records as `child`. `EventRef.log` names the other log's locator. `linkedLogs(events)` lists referenced child/parent logs; concatenating their events lets `projectGraph` and `ancestors` cross the process boundary.

### Fixed
- `confirm_request` / `ask_request` are now emitted after the resolver is registered, so a handler that answers synchronously from inside the event no longer hangs the turn.

## [0.2.0]

### Breaking
- **Native tool-call conversation history.** Tool results are no longer fed back to the model as a synthetic `role: "user"` message wrapped in `<tool_result>` XML. When the provider supplies tool call ids, the assistant's tool calls are recorded on the assistant message (`Message.toolCalls`) and each result is recorded as a `role: "tool"` message keyed by `toolCallId` — the OpenAI-compatible wire format. This fixes two long-standing failure modes: the model "forgetting" it acted after a tools-only turn (and repeating the call), and tool output degrading the model's voice by appearing user-authored. Calls without provider ids still use the legacy user-message path.
- `Message` gains `toolCalls?: JsonToolCall[]` (assistant) and `toolCallId?: string` (tool role); `MessageRole` adds `"tool"`. Hosts that render or persist history should handle the new role.
- The `think` form's `input` is now `string | null` — `null` (built via the new `Continue()` constructor) streams a continuation from history without appending a user message.

### Added
- `ToolCall.id` / `ToolResult.id` — provider tool call ids are preserved through parsing and execution so results can be correlated natively.
- `AIConversation.streamContinue()` — stream from the current history without pushing a new user message.
- `LoopConfig.maxIterations` / `AgentLoopOptions.maxIterations` — opt-in cap on LLM calls per turn; exceeding it fails the turn with `MaxIterationsError` instead of spinning forever. Disabled by default.
- `LoopConfig.llmIdleTimeoutMs` / `AgentLoopOptions.llmIdleTimeoutMs` — idle timeout for a single LLM stream (default 120 s, 0 disables); a provider that stops producing chunks now fails the turn with `LlmIdleTimeoutError` instead of hanging the whole request.
- Context pruning is tool-call-group aware: deleting an assistant `toolCalls` message also deletes its `role: "tool"` responses (and vice versa) so pruning can never produce a history the provider rejects.

### Fixed
- Tool arguments are mapped **by key name** against the tool's declared argument list — never positionally. (The `Object.values()` positional mapping shipped in 0.1.2 scrambled arguments whenever the model emitted keys out of order or omitted one; 0.1.3+ sources already mapped by name, and 0.2.0 also preserves call ids.) Downstream workarounds that rebuilt argument JSON at the provider boundary are no longer needed.

## [0.1.4]

### Added
- `Patch_file` normalizes miscounted hunk headers before calling `parsePatch`. LLMs commonly conflate "lines 1..5 of the file" with "5 hunk body lines" and emit `@@ -1,5 +1,5 @@` for a 4-line body; the new `normalizeHunkCounts` helper recounts the body and rewrites the header so the diff library no longer rejects the patch.
- `StreamResult.finishReason: Promise<FinishReason>` and `LlmCallResult.finishReason`. The real `finish_reason` from streaming chunks and the non-streaming `complete()` path is now read from the API rather than inferred from tool-call presence. Logged as a span attribute on `ai.stream`, so `debug.log` can distinguish `stop` / `length` / `content_filter` / `tool_calls`.
- Skill helpers re-exported for downstream consumers: `parseSkillMarkdown`, `findSkill`, `mergeSkillsIntoSystem`, `formatSkillsListing`, `applySkillSubstitutions`, `splitSkillArguments`, `matchSkillSlash`, `createInvokeSkillTool`, plus the `Skill` type.

### Changed
- `OpenRouterProvider.complete()` reads `choice.finishReason` from the response when present; the previous synthesized value remains only as a fallback when the API omits it.
- `OpenRouterProvider.stream()` keeps the latest non-null `finishReason` seen across chunks and resolves it once the stream terminates.

## [0.1.3]

### Breaking
- Gloop loop has improved DX for looping agent runs. Check README.md for new DX updates.
- Default tool call pruning set to 0 tool calls
- Max tokens by default set to 256k
- Remove hard memory file dependency

## [0.1.2] — prior

See git history (`packages/gloop-loop` commits up to `2da381d`) for pre-changelog development.
