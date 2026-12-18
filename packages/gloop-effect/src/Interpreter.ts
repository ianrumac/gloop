/**
 * gloop-effect/Interpreter — Effect-native Form evaluator.
 *
 * Reuses the pure `Form` ADT from `@hypen-space/gloop-loop` (Think, Invoke,
 * Confirm, Ask, Remember, Forget, Emit, Refresh, Done, Seq, Nil, Install,
 * ListTools, Spawn) and walks it recursively in an `Effect.gen` block.
 *
 * Differences from gloop-loop's async interpreter:
 *   - Control-flow aborts use fiber interruption, not a thrown AbortError.
 *   - Side-effects are routed through an `AgentHooks` service instead of a
 *     plain options bag.
 *   - Tool execution honors the Effect error channel, so tool errors can
 *     propagate as `ToolExecutionError` when the host wants — or be caught
 *     and folded into `ToolResult { success: false }` to continue the turn.
 */

import { Cause, Context, Duration, Effect, Exit, Fiber, Match, Option, Schema, Stream } from "effect"
import type { Form, SpawnResult } from "@hypen-space/gloop-loop"
import {
  parseInput as loopParseInput,
  normalizeToolCallIds,
  truncateOutput, DEFAULT_MAX_TOOL_OUTPUT_CHARS, typedInput,
  toolCallsToForm,
  formatResults,
} from "@hypen-space/gloop-loop"
import type {
  JsonToolCall,
  LoopConfig as LoopConfigInternal,
  Message,
  ToolCall,
  ToolResult,
} from "@hypen-space/gloop-loop"
import { reasoningFields, type ConversationHandle } from "./Conversation.js"
import { consumeStream, type StreamResponse } from "./AIProvider.js"
import type { AnyTool, ToolRegistry } from "./Tool.js"
import { jsonToolCallsToToolCalls, legacyBashConfirm, toJsonTool } from "./Tool.js"
import { AgentErrorSchema } from "./Schema.js"
import {
  selectFailure,
  AIProviderError,
  FatalAgentError,
  ToolExecutionError,
  type AgentError,
  type MemoryError,
} from "./Errors.js"

// ============================================================================
// Hooks — the side-effect surface the interpreter depends on
// ============================================================================

export interface AgentHooks {
  readonly streamChunk: (text: string) => Effect.Effect<void>
  readonly streamDone: Effect.Effect<void>
  readonly toolStart: (name: string, preview: string) => Effect.Effect<void>
  readonly toolDone: (
    name: string,
    ok: boolean,
    output: string,
  ) => Effect.Effect<void>
  readonly confirm: (command: string) => Effect.Effect<boolean>
  readonly ask: (question: string) => Effect.Effect<string>
  readonly remember: (content: string) => Effect.Effect<void, MemoryError>
  readonly forget: (content: string) => Effect.Effect<void, MemoryError>
  readonly refreshSystem: Effect.Effect<void>
  readonly manageContext: (instructions: string) => Effect.Effect<string>
  readonly complete: (summary: string) => Effect.Effect<void>
  readonly installTool: (source: string) => Effect.Effect<string>
  readonly listTools: Effect.Effect<string>
  readonly spawn: (task: string) => Effect.Effect<SpawnResult>
  readonly log: (label: string, content: string) => Effect.Effect<void>
}

export class AgentHooksTag extends Context.Service<AgentHooksTag, AgentHooks>()("gloop/AgentHooks") {}

// ============================================================================
// World
// ============================================================================

export interface World {
  readonly convo: ConversationHandle
  readonly registry: ToolRegistry
  /** Running count of tool calls this turn — used for auto-prune cadence. */
  toolCalls: number
  /** LLM calls made in the current `run()` — checked against `LoopConfig.maxIterations`. */
  llmCalls: number
  /**
   * The assistant response whose tool calls are about to be invoked.
   * Set by `evalThink` when the model returns id-bearing tool calls;
   * consumed by `evalInvoke`, which records the assistant `toolCalls`
   * message and its `role: "tool"` responses into history atomically.
   */
  pendingToolCalls: { metadata: Partial<Message>; text: string; calls: ReadonlyArray<JsonToolCall> } | null
}

export const mkWorld = (
  convo: ConversationHandle,
  registry: ToolRegistry,
): World => ({ convo, registry, toolCalls: 0, llmCalls: 0, pendingToolCalls: null })

// ============================================================================
// Loop config
// ============================================================================

export interface LoopConfig {
  readonly classifySpawn?: LoopConfigInternal["classifySpawn"]
  readonly contextPruneInterval?: number
  readonly maxToolOutputChars?: number
  readonly isFatal?: (error: AgentError) => boolean
  /**
   * Maximum LLM calls per `run()` (one user turn).  When set (> 0), a
   * runaway think→invoke loop fails with a `FatalAgentError` instead of
   * spinning forever.  Default: 0 (disabled) — opt in per host.
   */
  readonly maxIterations?: number
  /**
   * Idle timeout for a single LLM stream, in milliseconds.  If the provider
   * produces no chunk for this long, the stream is cancelled and the turn
   * fails with an `AIProviderError` instead of hanging the whole request.
   * 0 disables.  Default: 120000 (2 minutes).
   */
  readonly llmIdleTimeoutMs?: number
  readonly skills?: LoopConfigInternal["skills"]
}

// ============================================================================
// Entry points
// ============================================================================

/** Parse raw user input into a Form (delegates to gloop-loop's pure parser). */
export const parseInput = (input: string, config?: LoopConfig): Form =>
  loopParseInput(input, { skills: config?.skills })

/** Run raw user input through parseInput + evalForm. */
export const run = (
  input: string,
  world: World,
  config?: LoopConfig,
): Effect.Effect<void, AgentError, AgentHooksTag> =>
  Effect.suspend(() => {
    world.llmCalls = 0
    world.pendingToolCalls = null
    return evalForm(parseInput(input, config), world, config)
  })

// ============================================================================
// Interpreter
// ============================================================================

interface TurnConfig extends LoopConfig {
  readonly tools: ReadonlyMap<string, AnyTool>
  readonly declarations: ReadonlyArray<ReturnType<typeof toJsonTool>>
}

// Every provider request, argument check, permission check and invocation
// in this turn must refer to the same definitions, even during a reload.
export const evalForm = (
  form: Form,
  world: World,
  config?: LoopConfig,
): Effect.Effect<void, AgentError, AgentHooksTag> =>
  Effect.flatMap(world.registry.all, tools => evalStep(form, world, {
    ...config,
    tools: new Map(tools.map(tool => [tool.name, tool])),
    declarations: tools.map(toJsonTool),
  }))

const evalStep: (
  form: Form,
  world: World,
  config: TurnConfig,
) => Effect.Effect<void, AgentError, AgentHooksTag> = Effect.fn(
  "Interpreter.evalForm",
)(function* (form: Form, world: World, config: TurnConfig) {
  yield* Effect.annotateCurrentSpan("form", form.tag)
  const hooks = yield* AgentHooksTag

  const step = Match.type<Form>().pipe(
    Match.discriminators("tag")({
      nil: () => Effect.void,
      done: (f) => hooks.complete(f.summary),
      emit: (f) =>
        hooks
          .streamChunk(f.text)
          .pipe(
            Effect.andThen(hooks.streamDone),
            Effect.andThen(evalStep(f.then, world, config)),
          ),
      remember: (f) =>
        hooks.remember(f.content).pipe(
          Effect.andThen(evalStep(f.then, world, config)),
        ),
      forget: (f) =>
        hooks.forget(f.content).pipe(
          Effect.andThen(evalStep(f.then, world, config)),
        ),
      confirm: (f) =>
        Effect.flatMap(hooks.confirm(f.command), (ok) =>
          evalStep(f.then(ok), world, config),
        ),
      ask: (f) =>
        Effect.flatMap(hooks.ask(f.question), (answer) =>
          evalStep(f.then(answer), world, config),
        ),
      refresh: () => hooks.refreshSystem,
      seq: (f) =>
        Effect.forEach(f.forms, (child) => evalStep(child, world, config), {
          discard: true,
        }),
      think: (f) => evalThink(f.input, world, config),
      invoke: (f) => evalInvoke(f.calls, f.then, world, config),
      install: (f) =>
        Effect.flatMap(hooks.installTool(f.source), (result) =>
          hooks.streamChunk(result).pipe(Effect.andThen(hooks.streamDone)),
        ),
      "list-tools": () =>
        Effect.flatMap(hooks.listTools, (text) =>
          hooks.streamChunk(text).pipe(Effect.andThen(hooks.streamDone)),
        ),
      spawn: (f) =>
        Effect.flatMap(hooks.spawn(f.task), (result) =>
          evalStep(f.then(result), world, config),
        ),
    }),
    Match.exhaustive,
  )

  yield* step(form)
})

// ============================================================================
// Think — stream LLM response, follow up with any tool calls
// ============================================================================

/** Apply an idle timeout to a StreamResponse.  0 or negative ms disables. */
const withIdleTimeout = (
  stream: StreamResponse,
  ms: number,
): StreamResponse => {
  if (ms <= 0) return stream
  const onTimeout = () =>
    new AIProviderError({
      message: `LLM stream produced no output for ${ms}ms — cancelled to avoid hanging the request`,
      op: "stream",
    })
  return {
    chunks: stream.chunks.pipe(
      Stream.timeoutOrElse({ duration: Duration.millis(ms), orElse: () => Stream.fail(onTimeout()) }),
    ),
    result: stream.result.pipe(
      Effect.timeoutOrElse({ duration: Duration.millis(ms), orElse: () => Effect.fail(onTimeout()) }),
    ),
    cancel: stream.cancel,
  }
}

const evalThink: (
  input: string | null,
  world: World,
  config: TurnConfig,
) => Effect.Effect<void, AgentError, AgentHooksTag> = Effect.fn(
  "Interpreter.evalThink",
)(function* (input: string | null, world: World, config: TurnConfig) {
  const hooks = yield* AgentHooksTag
  yield* hooks.log("LLM_INPUT", input ?? "<continue from history>")

  // A previous think's pending tool calls are consumed by evalInvoke; any
  // leftover here belongs to a response whose calls never reached invoke —
  // drop it so it can't leak into a later invoke's history writes.
  world.pendingToolCalls = null

  // Runaway-loop guard: cap LLM calls per turn (opt-in, disabled by default).
  const maxIterations = config.maxIterations ?? 0
  world.llmCalls += 1
  if (maxIterations > 0 && world.llmCalls > maxIterations) {
    return yield* new FatalAgentError({
      message: `Agent loop exceeded ${maxIterations} LLM calls in a single turn — aborting to prevent a runaway loop`,
      phase: "interpreter",
    })
  }

  yield* world.convo.setJsonTools(config.declarations)

  const rawStream = yield* (input === null
    ? world.convo.streamContinue
    : world.convo.stream(input))
  const stream = withIdleTimeout(rawStream, config.llmIdleTimeoutMs ?? 120_000)

  let fullText = ""
  const response = yield* consumeStream(stream, (chunk) => {
    if (!chunk) return Effect.void
    fullText += chunk
    return hooks.streamChunk(chunk)
  }).pipe(Effect.tapError(() => fullText ? hooks.streamDone : Effect.void))

  yield* hooks.streamDone
  yield* hooks.log("LLM_OUTPUT", fullText)

  const rawCalls = response.toolCalls ?? []
  const hasIds = rawCalls.every((c) => c.id)
  const jsonCalls = hasIds ? normalizeToolCallIds(rawCalls) : rawCalls
  if (response.finishReason === "content_filter" ||
    (response.finishReason === "length" && (!jsonCalls.length || jsonCalls.some(c => c.function.name === "CompleteTask")))) {
    return yield* new AIProviderError({ message: `Incomplete model response (${response.finishReason})`, op: "stream" })
  }
  if (jsonCalls.length === 0) return

  const lookup = (name: string) => Option.fromUndefinedOr(config.tools.get(name))
  const toolCalls = jsonToolCallsToToolCalls(jsonCalls, lookup, response.finishReason === "length")

  yield* hooks.log("TOOL_CALLS", JSON.stringify(toolCalls))
  // Stash the response so evalInvoke can record the assistant's tool calls
  // and their results natively in history.  Only when every call has a
  // provider id — otherwise there is nothing to correlate results against.
  if (hasIds) {
    world.pendingToolCalls = { text: fullText, calls: jsonCalls, metadata: reasoningFields(response.reasoning) }
  }
  const nextForm = yield* Effect.try({
    try: () => toolCallsToForm([...toolCalls], undefined, Option.isSome(lookup("CompleteTask"))),
    catch: cause => new AIProviderError({ message: String(cause), op: "stream", cause }),
  })
  if (nextForm.tag === "done") {
    const history = [...(yield* world.convo.getHistory)]
    const last = history.at(-1)
    if (fullText && last?.role === "assistant") {
      if (nextForm.summary !== fullText) history[history.length - 1] = { ...last, content: fullText + "\n\n" + nextForm.summary }
    } else history.push({ role: "assistant", content: nextForm.summary, ...reasoningFields(response.reasoning) })
    yield* world.convo.setHistory(history)
    world.pendingToolCalls = null
  }
  yield* evalStep(nextForm, world, config)
})

// ============================================================================
// Invoke — execute tools (with confirmation), then continue via continuation
// ============================================================================

const evalInvoke: (
  calls: ReadonlyArray<ToolCall>,
  then: (results: ToolResult[]) => Form,
  world: World,
  config: TurnConfig,
) => Effect.Effect<void, AgentError, AgentHooksTag> = Effect.fn(
  "Interpreter.evalInvoke",
)(function* (
  calls: ReadonlyArray<ToolCall>,
  then: (results: ToolResult[]) => Form,
  world: World,
  config: TurnConfig,
) {
  yield* Effect.annotateCurrentSpan("toolCount", calls.length)
  const hooks = yield* AgentHooksTag

  const results: ToolResult[] = []
  yield* Effect.forEach(calls, (call) => Effect.gen(function* () {
    const tool = config.tools.get(call.name)
    let result: ToolResult
    const outcome = yield* Effect.exit(dispatchCall(call, tool, hooks, config.classifySpawn))
    let terminal: AgentError | undefined
    if (Exit.isSuccess(outcome)) {
      result = outcome.value
    } else {
      const failure = selectFailure(outcome.cause, config.isFatal)
      if (!failure || (!failure.fatal && Cause.hasInterrupts(outcome.cause))) {
        return yield* Effect.failCause(outcome.cause)
      }
      if (failure.fatal) terminal = failure.error
      yield* hooks.toolDone(call.name, false, failure.error.message)
      result = { name: call.name, output: failure.error.message, success: false }
    }
    const limit = tool?.maxOutputChars ?? config.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS
    results.push({ ...result, id: call.id, output: truncateOutput(result.output, limit) })
    if (terminal) return yield* Effect.fail(terminal)
  }), { discard: true }).pipe(
    Effect.onExit(exit => recordNativeToolMessages(world, results, exit._tag === "Failure")),
  )

  if (results.some((r) => r.name === "Reload" && r.success)) yield* hooks.refreshSystem

  // Auto-prune cadence — mirrors gloop-loop's behavior.
  const interval = config.contextPruneInterval ?? 0
  world.toolCalls += calls.length
  if (interval > 0 && world.toolCalls >= interval) {
    world.toolCalls = 0
    yield* hooks.toolStart(
      "ManageContext",
      `auto-pruning after ${interval} tool calls`,
    )
    const pruneResult = yield* hooks.manageContext(
      "Prune old tool results and intermediate outputs. Keep the current task goal, recent results, and any information the agent is actively using.",
    )
    yield* hooks.toolDone("ManageContext", true, pruneResult)
  }

  const next = then(results)
  if (next.tag === "done") yield* world.convo.appendAssistant(next.summary)
  yield* evalStep(next, world, config)
})

// ============================================================================
// Native tool-call history recording
// ============================================================================

/**
 * Record the assistant's pending tool calls and their results as native
 * history messages: one assistant message carrying `toolCalls`, followed by
 * one `role: "tool"` response per call id.
 *
 * The conversation's stream commit has already pushed the assistant's TEXT
 * (when non-empty); the toolCalls are merged into that message so the
 * response stays a single assistant turn.  Calls handled outside evalInvoke
 * (CompleteTask, spawn-classified tasks) get a synthetic response so the
 * provider never sees an unanswered tool call id.
 */
const recordNativeToolMessages = (
  world: World,
  results: ReadonlyArray<ToolResult>,
  interrupted = false,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const pending = world.pendingToolCalls
    if (!pending) return
    world.pendingToolCalls = null

    const h: Message[] = [...(yield* world.convo.getHistory)]
    const last = h[h.length - 1]
    if (
      last &&
      last.role === "assistant" &&
      last.content === pending.text &&
      !last.toolCalls
    ) {
      h[h.length - 1] = { ...last, toolCalls: [...pending.calls] }
    } else {
      h.push({ ...pending.metadata, role: "assistant", content: pending.text, toolCalls: [...pending.calls] })
    }

    const byId = new Map(results.filter((r) => r.id).map((r) => [r.id!, r]))
    const deferred = results.some(r => !r.success || r.deferCompletion)
    for (const call of pending.calls) {
      const r = byId.get(call.id)
      h.push({
        role: "tool",
        toolCallId: call.id,
        content: r
          ? (r.success ? r.output : `Error: ${r.output}`)
          : interrupted ? "Interrupted before this tool call completed."
          : deferred ? "Completion deferred because a tool failed or requires review." : "(handled by the host — no tool output)",
      })
    }
    yield* world.convo.setHistory(h)
  })

// ============================================================================
// Dispatch a single tool call. evalInvoke handles recoverable failures.
// ============================================================================

const isAgentError = Schema.is(AgentErrorSchema)
const BUILTIN_TOOLS = new Set(["AskUser", "ManageContext", "Remember", "Forget"])

const dispatchCall: (
  call: ToolCall,
  tool: AnyTool | undefined,
  hooks: AgentHooks,
  classifySpawn?: LoopConfig["classifySpawn"],
) => Effect.Effect<ToolResult, AgentError> = Effect.fn(
  "Interpreter.dispatchCall",
)(function* (call: ToolCall, tool: AnyTool | undefined, hooks: AgentHooks, classifySpawn?: LoopConfig["classifySpawn"]) {
  yield* Effect.annotateCurrentSpan("tool", call.name)
  yield* Effect.annotateCurrentSpan(
    "kind",
    BUILTIN_TOOLS.has(call.name) ? "builtin" : "registry",
  )

  // Arguments that were not valid JSON are never executed — guessing could
  // e.g. run half a JSON object as a shell command.
  if (call.parseError !== undefined) {
    const output =
      `The arguments for ${call.name} were not valid JSON (${call.parseError}), so the tool was not run. ` +
      `Re-issue the call with complete, valid JSON arguments.`
    yield* hooks.toolStart(call.name, "(malformed arguments)")
    yield* hooks.toolDone(call.name, false, output)
    yield* Effect.annotateCurrentSpan("success", false)
    return { name: call.name, output, success: false }
  }

  if (!tool) {
    yield* hooks.toolStart(call.name, "(unknown tool)")
    yield* hooks.toolDone(call.name, false, `Unknown tool: ${call.name}`)
    yield* Effect.annotateCurrentSpan("success", false)
    return {
      name: call.name,
      output: `Unknown tool: ${call.name}`,
      success: false,
    }
  }

  // Permission gating — heuristic first, then tool's own askPermission.
  const reason = Option.orElse(legacyBashConfirm(call), () =>
    tool.askPermission ? tool.askPermission(call.args) : Option.none(),
  )
  if (Option.isSome(reason)) {
    const ok = yield* hooks.confirm(reason.value)
    if (!ok) {
      yield* hooks.toolStart(call.name, "(denied)")
      yield* hooks.toolDone(call.name, false, "denied by user")
      yield* Effect.annotateCurrentSpan("success", false)
      yield* Effect.annotateCurrentSpan("denied", true)
      return {
        name: call.name,
        output: "User denied execution",
        success: false,
      }
    }
  }

  const task = classifySpawn?.(call)
  if (task != null) {
    yield* hooks.toolStart(call.name, `spawn: ${task.slice(0, 50)}`)
    const child = yield* hooks.spawn(task)
    const result = { name: call.name, success: child.success, output: child.success
      ? `Subagent task completed.\n${child.summary}`
      : `Subagent task failed (exit code: ${child.exitCode}).\n${child.summary}` }
    yield* hooks.toolDone(call.name, result.success, result.success ? "ok" : result.output)
    return result
  }

  // Only dispatch enabled built-ins.
  const builtin = Match.value(call.name).pipe(
    Match.when("AskUser", () =>
      dispatchBuiltin(call, hooks, {
        previewFrom: (c) => c.args.question ?? "What would you like to do?",
        run: (c) =>
          hooks.ask(c.args.question ?? "What would you like to do?").pipe(
            Effect.map((answer): ToolResult => ({
              name: "AskUser",
              output: `User answered: ${answer}`,
              success: true,
            })),
          ),
        doneOutput: "answered",
      }),
    ),
    Match.when("ManageContext", () =>
      dispatchBuiltin(call, hooks, {
        previewFrom: (c) => c.args.instructions ?? "Prune stale messages",
        run: (c) =>
          hooks
            .manageContext(c.args.instructions ?? "Prune stale messages")
            .pipe(
              Effect.map((out): ToolResult => ({
                name: "ManageContext",
                output: out,
                success: true,
              })),
            ),
        doneOutputFrom: (r) => r.output,
      }),
    ),
    Match.when("Remember", () =>
      dispatchBuiltin(call, hooks, {
        previewFrom: (c) => c.args.content ?? "",
        run: (c) => {
          const content = c.args.content ?? ""
          return hooks.remember(content).pipe(
            Effect.as<ToolResult>({
              name: "Remember",
              output: `Remembered: ${content}`,
              success: true,
            }),
          )
        },
        doneOutput: "remembered",
      }),
    ),
    Match.when("Forget", () =>
      dispatchBuiltin(call, hooks, {
        previewFrom: (c) => c.args.content ?? "",
        run: (c) => {
          const content = c.args.content ?? ""
          return hooks.forget(content).pipe(
            Effect.as<ToolResult>({
              name: "Forget",
              output: `Forgot: ${content}`,
              success: true,
            }),
          )
        },
        doneOutput: "forgotten",
      }),
    ),
    Match.option,
  )

  if (Option.isSome(builtin)) {
    const result = yield* builtin.value
    yield* Effect.annotateCurrentSpan("success", result.success)
    return result
  }

  // Preview = ordered arg values, truncated.
  const preview = Object.values(call.args)
    .map((v) => `"${v.substring(0, 40)}${v.length > 40 ? "..." : ""}"`)
    .join(", ")
  yield* hooks.toolStart(call.name, preview)

  // Suspend construction too, so a synchronous throw follows the same
  // error path as a defect inside the returned Effect.
  const controller = new AbortController()
  let deferCompletion = false
  let data: unknown
  const execute = Effect.suspend(() => tool.execute(call.args, {
    input: typedInput(tool.arguments, call.input ?? call.args),
    signal: controller.signal,
    setData: (value) => { data = value },
    deferCompletion: () => { deferCompletion = true },
  }))
  // The parent owns cancellation. Notify the external driver before waiting
  // for child finalizers, which may themselves be waiting on that driver.
  const output = yield* Effect.acquireUseRelease(
    Effect.forkChild(execute),
    Fiber.join,
    (fiber, exit) => Exit.hasInterrupts(exit)
      ? Effect.sync(() => controller.abort()).pipe(Effect.andThen(Fiber.interrupt(fiber)))
      : Effect.void,
  ).pipe(
    // Preserve all reasons. Effect can promote typed failures to defects
    // when an additional defect occurs during cleanup.
    Effect.catchCause(cause => Effect.failCause(Cause.fromReasons(cause.reasons.map(reason => {
      if (!Cause.isDieReason(reason)) return reason
      const defect = reason.defect
      return Cause.makeFailReason(isAgentError(defect) ? defect : new ToolExecutionError({
        name: call.name,
        message: defect instanceof Error ? defect.message : String(defect),
        cause: defect,
      }))
    })))),
    Effect.tapError(() => Effect.annotateCurrentSpan("success", false)),
  )

  yield* hooks.toolDone(call.name, true, "ok")
  yield* Effect.annotateCurrentSpan("success", true)
  return {
    name: call.name, output, success: true,
    ...(deferCompletion ? { deferCompletion: true } : {}),
    ...(data !== undefined && { data }),
  }
})

// ----------------------------------------------------------------------------
// Built-in tool dispatch helper — keeps the toolStart / toolDone pairing
// consistent across the 4 inline builtins (AskUser, ManageContext,
// Remember, Forget).
// ----------------------------------------------------------------------------

interface BuiltinDispatch {
  readonly previewFrom: (call: ToolCall) => string
  readonly run: (call: ToolCall) => Effect.Effect<ToolResult, AgentError>
  readonly doneOutput?: string
  readonly doneOutputFrom?: (result: ToolResult) => string
}

const dispatchBuiltin = (
  call: ToolCall,
  hooks: AgentHooks,
  dispatch: BuiltinDispatch,
): Effect.Effect<ToolResult, AgentError> =>
  Effect.gen(function* () {
    const preview = dispatch.previewFrom(call).substring(0, 60)
    yield* hooks.toolStart(call.name, preview)
    const result = yield* dispatch.run(call)
    const doneText =
      dispatch.doneOutputFrom?.(result) ?? dispatch.doneOutput ?? "ok"
    yield* hooks.toolDone(call.name, result.success, doneText)
    return result
  })

// Re-export for consumers composing Forms.
export { formatResults, toolCallsToForm }
