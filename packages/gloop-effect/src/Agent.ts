/**
 * gloop-effect/Agent — Effect-native replacement for `AgentLoop`.
 *
 * Actor model:
 *   - `TxQueue<AgentMessage>` is the inbox.  Taking a message and marking it
 *     in flight is one STM transaction, so `interrupt` / `awaitIdle` never
 *     see a message that has left the inbox but has no turn yet.
 *   - `TxPubSub<AgentEvent>` is the event bus; `events` is a Stream over it.
 *   - A single loop fiber drains the inbox, one turn at a time.
 *   - Each turn forks a child fiber so `interrupt` can target just that turn.
 *
 * Lifecycle:
 *   - Run `Agent.make(opts)` inside `Effect.scoped` so closing the scope
 *     interrupts the loop fiber and releases its subscriptions.
 *   - `interrupt` fires the current turn's fiber; the loop keeps running.
 *   - `stop` interrupts the loop and drains the inbox.
 */

import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Ref,
  Scope,
  Stream,
  TxPubSub,
  TxQueue,
  TxRef,
} from "effect"
import type { ReasoningConfig, Skill, SpawnResult } from "@hypen-space/gloop-loop"
import {
  createInvokeSkillTool,
  mergeSkillsIntoSystem,
} from "@hypen-space/gloop-loop"
import { toEffectTool } from "./defaults/Builtins.js"
import { AIProvider } from "./AIProvider.js"
import {
  makeConversation,
  type ConversationHandle,
} from "./Conversation.js"
import {
  makeToolRegistry,
  type AnyTool,
  type Tool,
  type ToolRegistry,
} from "./Tool.js"
import {
  AgentHooksTag,
  type AgentHooks,
  type LoopConfig,
  mkWorld,
  run as runInterpreter,
} from "./Interpreter.js"
import {
  AgentInterruptedError,
  FatalAgentError,
  selectFailure,
  type AgentError,
  type MemoryError,
} from "./Errors.js"
import type { MessageId, ModelId, RequestId, ToolCallId } from "./Schema.js"

// ============================================================================
// Message + Event types — re-exported from Schema.ts (single source of truth)
// ============================================================================

import type {
  AgentEvent,
  AgentEventOf,
  AgentMessage,
  AgentMessageRole,
  EnqueuedAgentMessage,
} from "./Schema.js"

export type {
  AgentEvent,
  AgentEventOf,
  AgentMessage,
  AgentMessageRole,
  EnqueuedAgentMessage,
}

// ============================================================================
// Options
// ============================================================================

export interface AgentMakeOptions {
  readonly model: ModelId | string
  readonly system?: string
  readonly skills?: ReadonlyArray<Skill>
  readonly tools?: ReadonlyArray<AnyTool>
  readonly maxTokens?: number
  readonly reasoning?: ReasoningConfig
  readonly maxToolOutputChars?: number
  /** A positive integer applies backpressure to producers until each subscriber
   * catches up. Defaults to unbounded. Stop releases blocked publishers. */
  readonly eventBufferSize?: number
  readonly contextPruneInterval?: number
  readonly classifySpawn?: LoopConfig["classifySpawn"]
  /**
   * Maximum LLM calls per turn — when set (> 0), stops a runaway
   * think→invoke loop with a `FatalAgentError` instead of spinning forever.
   * Default: 0 (disabled) — opt in per host.
   */
  readonly maxIterations?: number
  /**
   * Idle timeout for a single LLM stream (ms).  If the provider produces no
   * chunk for this long the stream is cancelled and the turn fails with an
   * `AIProviderError` instead of hanging the request.  0 disables.
   * Default: 120000 (2 minutes).
   */
  readonly llmIdleTimeoutMs?: number

  /** Override the default `confirm_request` + `respondToConfirm` handshake. */
  readonly confirm?: (command: string) => Effect.Effect<boolean>
  /** Override the default `ask_request` + `respondToAsk` handshake. */
  readonly ask?: (question: string) => Effect.Effect<string>
  readonly remember?: (content: string) => Effect.Effect<void, MemoryError>
  readonly forget?: (content: string) => Effect.Effect<void, MemoryError>
  /**
   * Rebuild the base system prompt. The returned string is fed back through
   * `mergeSkillsIntoSystem` before being applied. Return `void` to keep the
   * existing prompt and just re-emit `system_refreshed`.
   */
  readonly refreshSystem?: () => Effect.Effect<string | void>
  readonly manageContext?: (
    instructions: string,
  ) => Effect.Effect<string>
  readonly installTool?: (source: string) => Effect.Effect<string>
  readonly listTools?: () => Effect.Effect<string>
  readonly spawn?: (task: string) => Effect.Effect<SpawnResult>
  /** Classify an error as fatal. Fatal errors stop the loop. */
  readonly isFatal?: (error: AgentError) => boolean
  readonly log?: (label: string, content: string) => Effect.Effect<void>
}

// ============================================================================
// Public Agent handle
// ============================================================================

export interface Agent {
  /** Enqueue a message, or fail with AgentInterruptedError if the inbox is closed. */
  readonly send: (
    msg: AgentMessage | string,
  ) => Effect.Effect<MessageId, AgentInterruptedError>

  /**
   * Enqueue and await the turn's completion. Fails with the turn's
   * `AgentError`, or `AgentInterruptedError` if the turn was interrupted.
   */
  readonly sendSync: (
    msg: AgentMessage | string,
  ) => Effect.Effect<void, AgentError>

  /** Full event firehose. Each call creates a fresh subscription. */
  readonly events: Stream.Stream<AgentEvent>

  /** Filtered stream of a single event tag. */
  readonly eventsOf: <T extends AgentEvent["_tag"]>(
    tag: T,
  ) => Stream.Stream<AgentEventOf<T>>

  /** Interrupt the current turn. The loop keeps running. */
  readonly interrupt: Effect.Effect<void>

  /** Stop the loop, drain the inbox. */
  readonly stop: Effect.Effect<void>

  /** Resolves when the inbox is empty *and* no turn is running. */
  readonly awaitIdle: Effect.Effect<void>

  readonly pending: Effect.Effect<number>

  /** Register / update a tool; takes effect next turn. */
  readonly addTool: <E extends import("./Errors.js").AgentError>(
    tool: Tool<E>,
  ) => Effect.Effect<void>
  readonly addTools: (tools: ReadonlyArray<AnyTool>) => Effect.Effect<void>
  readonly removeTool: (name: string) => Effect.Effect<void>
  readonly setTools: (
    tools: ReadonlyArray<AnyTool>,
  ) => Effect.Effect<void>
  readonly setSystem: (prompt: string) => Effect.Effect<void>
  readonly setReasoning: ConversationHandle["setReasoning"]
  readonly getUsage: ConversationHandle["getUsage"]
  readonly clear: Effect.Effect<void>

  /** Resolve a pending `ConfirmRequest`. */
  readonly respondToConfirm: (
    id: RequestId,
    ok: boolean,
  ) => Effect.Effect<void>
  /** Resolve a pending `AskRequest`. */
  readonly respondToAsk: (
    id: RequestId,
    answer: string,
  ) => Effect.Effect<void>

  /** Snapshot access for advanced callers. */
  readonly registry: ToolRegistry
  readonly conversation: ConversationHandle
}

// ============================================================================
// Factory
// ============================================================================

export const make = (
  options: AgentMakeOptions,
): Effect.Effect<Agent, never, AIProvider | Scope.Scope> =>
  Effect.gen(function* () {
    // --- Core resources --------------------------------------------------

    type Waiter = Deferred.Deferred<void, AgentError>
    const inbox = yield* TxQueue.unbounded<{
      message: AgentMessage & { id: MessageId }
      done?: Waiter
    }>()
    const capacity = options.eventBufferSize ?? 0
    const bounded = Number.isSafeInteger(capacity) && capacity > 0
    const pubsub = yield* (bounded ? TxPubSub.bounded<AgentEvent>(capacity) : TxPubSub.unbounded<AgentEvent>())
    const closing = yield* TxRef.make(false)

    const skillsArr = [...(options.skills ?? [])]
    const userTools = options.tools ?? []

    // Auto-register InvokeSkill when skills are provided so the model can
    // call them as a tool. Users can override by passing their own tool
    // named "InvokeSkill" — explicit wins.
    const userHasInvokeSkill = userTools.some((t) => t.name === "InvokeSkill")
    const invokeSkillDef =
      !userHasInvokeSkill && skillsArr.length > 0
        ? createInvokeSkillTool(skillsArr)
        : null
    const initialTools = invokeSkillDef
      ? [toEffectTool(invokeSkillDef), ...userTools]
      : userTools

    const registry = yield* makeToolRegistry(initialTools)
    const conversation = yield* makeConversation({
      model: options.model as ModelId,
      system: mergeSkillsIntoSystem(options.system, skillsArr),
      maxTokens: options.maxTokens,
      reasoning: options.reasoning,
    })
    const world = mkWorld(conversation, registry)

    // --- Per-turn state --------------------------------------------------

    // The in-flight turn.  `inFlight` is set in the same transaction that
    // takes the message off the inbox; `fiber` follows once the turn is
    // forked.  An `interrupt` with no fiber to hit — the message was just
    // dequeued, or is next in line while no turn runs — sets
    // `interruptRequested`, which the loop honours as soon as it records
    // the fiber.  The slot is reset when the turn ends.
    interface TurnSlot {
      readonly inFlight: boolean
      readonly fiber: Option.Option<Fiber.Fiber<void, AgentError>>
      readonly interruptRequested: boolean
    }
    const noTurn: TurnSlot = {
      inFlight: false,
      fiber: Option.none(),
      interruptRequested: false,
    }
    const turnSlot = yield* TxRef.make<TurnSlot>(noTurn)
    const pendingConfirms = yield* Ref.make(
      new Map<RequestId, Deferred.Deferred<boolean>>(),
    )
    const pendingAsks = yield* Ref.make(
      new Map<RequestId, Deferred.Deferred<string>>(),
    )
    const messageCounter = yield* Ref.make(0)
    const toolIdCounter = yield* Ref.make(0)
    const requestCounter = yield* Ref.make(0)

    // Public IDs may repeat. The queue entry owns its own completion.
    const stopped = new AgentInterruptedError({
      message: "Agent stopped before the message was processed",
    })
    // Completed once the loop fiber has exited.
    const loopDone = yield* Deferred.make<void>()

    // --- Helpers ---------------------------------------------------------

    // Normal delivery is lossless. On shutdown a stalled subscriber must
    // release blocked producers so stop() can join the loop.
    const offer = (event: AgentEvent) => Effect.gen(function* () {
      if (bounded && (yield* TxRef.get(closing)) && (yield* TxPubSub.isFull(pubsub))) return
      yield* TxPubSub.publish(pubsub, event)
    })
    const publish = (event: AgentEvent) => Effect.tx(offer(event))

    const nextMessageId = Ref.updateAndGet(messageCounter, (n) => n + 1).pipe(
      Effect.map((n) => `msg_${n}` as MessageId),
    )
    const nextToolId = Ref.updateAndGet(toolIdCounter, (n) => n + 1).pipe(
      Effect.map((n) => `tool_${n}` as ToolCallId),
    )
    const nextRequestId = Ref.updateAndGet(requestCounter, (n) => n + 1).pipe(
      Effect.map((n) => `req_${n}` as RequestId),
    )

    const normalize = (
      msg: AgentMessage | string,
    ): Effect.Effect<AgentMessage & { id: MessageId }> =>
      Effect.gen(function* () {
        if (typeof msg === "string") {
          const id = yield* nextMessageId
          return { id, role: "user" as const, content: msg }
        }
        const id = msg.id ?? (yield* nextMessageId)
        return { ...msg, id }
      })

    // Track published starts so the parent can close partial output and
    // pair each serial ToolStart with a ToolDone if the turn is interrupted.
    const streamOpen = yield* TxRef.make(false)
    const activeTool = yield* TxRef.make<{ id: ToolCallId; name: string } | null>(null)

    // --- Hooks -----------------------------------------------------------

    const hooks: AgentHooks = {
      streamChunk: (text) => Effect.tx(offer({ _tag: "StreamChunk", text }).pipe(
        Effect.andThen(TxRef.set(streamOpen, true)),
      )),
      streamDone: Effect.tx(offer({ _tag: "StreamDone" }).pipe(
        Effect.andThen(TxRef.set(streamOpen, false)),
      )),

      toolStart: (name, preview) =>
        Effect.flatMap(nextToolId, (id) => Effect.tx(Effect.gen(function* () {
          yield* offer({ _tag: "ToolStart", id, name, preview })
          yield* TxRef.set(activeTool, { id, name })
        }))),

      toolDone: (name, ok, output) =>
        Effect.tx(Effect.gen(function* () {
          const active = yield* TxRef.modify(activeTool, (tool) => [tool, null])
          if (active) yield* offer({ _tag: "ToolDone", id: active.id, name, ok, output })
        })),

      confirm: (command) =>
        options.confirm
          ? options.confirm(command)
          : Effect.acquireUseRelease(
              Effect.gen(function* () {
                const id = yield* nextRequestId
                const deferred = yield* Deferred.make<boolean>()
                yield* Ref.update(pendingConfirms, (m) =>
                  new Map(m).set(id, deferred),
                )
                return { id, deferred }
              }),
              ({ id, deferred }) => publish({ _tag: "ConfirmRequest", id, command }).pipe(
                Effect.andThen(Deferred.await(deferred)),
              ),
              ({ id }) =>
                Ref.update(pendingConfirms, (m) => {
                  if (!m.has(id)) return m
                  const next = new Map(m)
                  next.delete(id)
                  return next
                }),
            ),

      ask: (question) =>
        options.ask
          ? options.ask(question)
          : Effect.acquireUseRelease(
              Effect.gen(function* () {
                const id = yield* nextRequestId
                const deferred = yield* Deferred.make<string>()
                yield* Ref.update(pendingAsks, (m) =>
                  new Map(m).set(id, deferred),
                )
                return { id, deferred }
              }),
              ({ id, deferred }) => publish({ _tag: "AskRequest", id, question }).pipe(
                Effect.andThen(Deferred.await(deferred)),
              ),
              ({ id }) =>
                Ref.update(pendingAsks, (m) => {
                  if (!m.has(id)) return m
                  const next = new Map(m)
                  next.delete(id)
                  return next
                }),
            ),

      remember: (content) =>
        Effect.gen(function* () {
          if (options.remember) yield* options.remember(content)
          yield* publish({ _tag: "Memory", op: "remember", content })
        }),

      forget: (content) =>
        Effect.gen(function* () {
          if (options.forget) yield* options.forget(content)
          yield* publish({ _tag: "Memory", op: "forget", content })
        }),

      refreshSystem: Effect.gen(function* () {
        if (options.refreshSystem) {
          const next = yield* options.refreshSystem()
          if (typeof next === "string") {
            yield* conversation.setSystem(
              mergeSkillsIntoSystem(next, skillsArr),
            )
          }
        }
        yield* publish({ _tag: "SystemRefreshed" })
      }),

      manageContext: (instructions) =>
        options.manageContext
          ? options.manageContext(instructions)
          : Effect.succeed("Context management not configured"),

      complete: (summary) => publish({ _tag: "TaskComplete", summary }),

      installTool: (source) =>
        options.installTool
          ? options.installTool(source)
          : Effect.succeed("Tool installation not available"),

      listTools: options.listTools
        ? options.listTools()
        : registry.names.pipe(
            Effect.map(
              (names) =>
                `${names.length} tools available: ${names.join(", ")}`,
            ),
          ),

      spawn: (task) =>
        options.spawn
          ? options.spawn(task)
          : Effect.succeed<SpawnResult>({
              success: false,
              summary:
                "Spawn not configured — provide a spawn handler in options",
              exitCode: 1,
              stdout: "",
              stderr: "",
            }),

      log: (label, content) =>
        Effect.logDebug(label, { content }).pipe(
          Effect.andThen(
            options.log ? options.log(label, content) : Effect.void,
          ),
        ),
    }

    // --- Turn runner -----------------------------------------------------

    const runTurn = (
      msg: AgentMessage & { id: MessageId },
      isFatal: (error: AgentError) => boolean,
    ): Effect.Effect<void, AgentError> => {
      const work =
        msg.role === "system"
          ? conversation
              .setSystem(mergeSkillsIntoSystem(msg.content, skillsArr))
              .pipe(Effect.andThen(publish({ _tag: "SystemRefreshed" })))
          : runInterpreter(msg.content, world, {
              classifySpawn: options.classifySpawn,
              contextPruneInterval: options.contextPruneInterval,
              maxIterations: options.maxIterations,
              maxToolOutputChars: options.maxToolOutputChars,
              isFatal,
              llmIdleTimeoutMs: options.llmIdleTimeoutMs,
              skills: skillsArr,
            }).pipe(Effect.provideService(AgentHooksTag, hooks))

      return work.pipe(
        Effect.withSpan("Agent.runTurn", {
          attributes: {
            messageId: msg.id,
            role: msg.role,
            contentLength: msg.content.length,
          },
        }),
      )
    }

    // --- Main loop -------------------------------------------------------

    // The queue's shutdown bit is the single source of truth for admission.
    // STM retries a racing offer if the loop has begun shutting down.
    const closeInbox = TxQueue.shutdown(inbox)
    const queueSize = Effect.flatMap(TxQueue.isShutdown(inbox), (closed) =>
      closed ? Effect.succeed(0) : TxQueue.size(inbox),
    )
    const pending = Effect.tx(queueSize)

    const settleWaiter = (done: Waiter | undefined, error: AgentError | undefined) =>
      !done ? Effect.void : error ? Deferred.fail(done, error) : Deferred.succeed(done, undefined)

    const shutdown = Effect.tx(TxQueue.shutdown(inbox).pipe(Effect.andThen(TxRef.set(closing, true))))
    const closeLoop = shutdown.pipe(
      Effect.andThen(Deferred.succeed(loopDone, undefined)),
    )

    const runLoop: Effect.Effect<void> = Effect.gen(
      function* () {
        yield* publish({ _tag: "Idle" })

        while (true) {
          const entry = yield* Effect.tx(Effect.gen(function* () {
            if (yield* TxQueue.isShutdown(inbox)) return null
            const item = yield* TxQueue.take(inbox)
            yield* TxRef.update(turnSlot, (s) => ({ ...s, inFlight: true }))
            yield* offer({ _tag: "QueueChanged", pending: yield* TxQueue.size(inbox) })
            return item
          }))
          if (!entry) break
          const { message: msg, done } = entry
          yield* publish({ _tag: "Busy" })
          yield* publish({ _tag: "TurnStart", message: msg })

          // A fatal tool failure escapes the interpreter. Reuse its decision
          // when handling the failed turn so the host sees each error once.
          let fatal = false
          const isFatal = (error: AgentError) => {
            fatal ||= error._tag === "FatalAgentError" || options.isFatal?.(error) === true
            return fatal
          }
          const fiber = yield* Effect.forkChild(runTurn(msg, isFatal))
          const interruptRequested = yield* TxRef.modify(turnSlot, (s) => [
            s.interruptRequested,
            { ...s, fiber: Option.some(fiber), interruptRequested: false },
          ])
          if (interruptRequested) yield* Fiber.interrupt(fiber)
          const exit = yield* Fiber.await(fiber)

          const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
          const error = Exit.isSuccess(exit) ? undefined
            : interrupted ? new AgentInterruptedError({ message: "Turn interrupted" })
            : selectFailure(exit.cause, isFatal)?.error ?? new FatalAgentError({
                message: "Unknown turn error",
                cause: Cause.pretty(exit.cause),
              })
          if (error?._tag === "FatalAgentError") fatal = true
          if (fatal) yield* closeInbox

          // Close partial output from the parent, outside the interrupted
          // fiber. Its subscriber may be waiting for interrupt to return.
          if (yield* TxRef.get(streamOpen)) yield* hooks.streamDone
          const unfinished = yield* TxRef.modify(activeTool, (tool) => [tool, null])
          if (unfinished) {
            yield* publish({ _tag: "ToolDone", ...unfinished, ok: false, output: error?.message ?? "Tool failed" })
          }
          if (interrupted) yield* publish({ _tag: "Interrupted" })
          else if (error) {
            yield* publish(fatal ? { _tag: "Fatal", error } : { _tag: "Error", error })
          }
          yield* publish({ _tag: "TurnEnd" })
          yield* settleWaiter(done, error)

          yield* TxRef.set(turnSlot, noTurn)
          yield* Effect.tx(Effect.gen(function* () {
            if (!(yield* TxQueue.isShutdown(inbox)) && (yield* TxQueue.isEmpty(inbox))) {
              yield* offer({ _tag: "Idle" })
            }
          }))
        }
      },
    )

    // --- Fork the loop ---------------------------------------------------

    const loopFiber = yield* Effect.forkScoped(
      runLoop.pipe(Effect.ensuring(closeLoop)),
    )

    // Tear everything down when the outer scope closes.
    yield* Effect.addFinalizer(() =>
      shutdown.pipe(
        Effect.andThen(TxPubSub.shutdown(pubsub)),
        Effect.andThen(Fiber.interrupt(loopFiber)),
      ),
    )

    // --- Public API ------------------------------------------------------

    const enqueue = (message: AgentMessage & { id: MessageId }, done?: Waiter) =>
      Effect.tx(Effect.gen(function* () {
        if (yield* TxQueue.isShutdown(inbox)) return yield* Effect.fail(stopped)
        yield* TxQueue.offer(inbox, { message, done })
        yield* offer({ _tag: "QueueChanged", pending: yield* TxQueue.size(inbox) })
      }))

    const send: Agent["send"] = Effect.fn("Agent.send")(function* (raw) {
      const msg = yield* normalize(raw)
      yield* Effect.annotateCurrentSpan("messageId", msg.id)
      yield* enqueue(msg)
      return msg.id
    })

    const sendSync: Agent["sendSync"] = Effect.fn("Agent.sendSync")(function* (raw) {
      const msg = yield* normalize(raw)
      yield* Effect.annotateCurrentSpan("messageId", msg.id)
      const done = yield* Deferred.make<void, AgentError>()
      yield* enqueue(msg, done)
      // A stopped loop cannot settle entries it never dequeued. If both
      // deferreds are ready, preserve the actual outcome of the last turn.
      yield* Effect.raceFirst(
        Deferred.await(done),
        Deferred.await(loopDone).pipe(
          Effect.andThen(Deferred.poll(done)),
          Effect.flatMap(Option.getOrElse(() => Effect.fail(stopped))),
        ),
      )
    })

    const events: Stream.Stream<AgentEvent> = Stream.unwrap(
      Effect.map(TxPubSub.subscribe(pubsub), sub => Stream.fromEffectRepeat(TxQueue.take(sub))),
    )

    const eventsOf = <T extends AgentEvent["_tag"]>(tag: T) =>
      events.pipe(
        Stream.filter(
          (e): e is AgentEventOf<T> => e._tag === tag,
        ),
      )

    const interrupt: Agent["interrupt"] = Effect.fn("Agent.interrupt")(
      function* () {
        // No fiber yet but work about to start (just dequeued, or next in
        // the inbox while no turn runs): flag it, and the loop interrupts
        // that turn the moment it records the fiber.
        const maybe = yield* Effect.tx(
          Effect.gen(function* () {
            const s = yield* TxRef.get(turnSlot)
            if (Option.isSome(s.fiber)) return s.fiber
            const queued = yield* queueSize
            if (s.inFlight || queued > 0) {
              yield* TxRef.set(turnSlot, { ...s, interruptRequested: true })
            }
            return s.fiber
          }),
        )
        if (Option.isSome(maybe)) {
          yield* Fiber.interrupt(maybe.value)
        }
      },
    )()

    const stop: Agent["stop"] = Effect.fn("Agent.stop")(function* () {
      yield* shutdown
      yield* interrupt
      yield* Fiber.await(loopFiber)
    })()

    const awaitIdle: Agent["awaitIdle"] = Effect.fn("Agent.awaitIdle")(
      function* () {
        // Idle = empty inbox and no turn in flight, read in one transaction
        // (STM retries until that holds).  A stopped loop (stop / fatal
        // error / scope close) counts as idle: it will never run more work.
        const idle = Effect.tx(
          Effect.gen(function* () {
            const size = yield* queueSize
            const slot = yield* TxRef.get(turnSlot)
            if (size > 0 || slot.inFlight) return yield* Effect.txRetry
          }),
        )
        if (yield* Deferred.isDone(loopDone)) return
        yield* Effect.raceFirst(idle, Deferred.await(loopDone))
      },
    )()

    const addTool: Agent["addTool"] = (tool) => registry.register(tool)
    const removeTool: Agent["removeTool"] = (name) => registry.unregister(name)
    const setTools: Agent["setTools"] = (tools) => registry.replace(tools)
    const setSystem: Agent["setSystem"] = (prompt) =>
      conversation.setSystem(mergeSkillsIntoSystem(prompt, skillsArr))
    const clear: Agent["clear"] = conversation.clear

    const respondToConfirm: Agent["respondToConfirm"] = Effect.fn(
      "Agent.respondToConfirm",
    )(function* (id, ok) {
      yield* Effect.annotateCurrentSpan("requestId", id)
      const m = yield* Ref.get(pendingConfirms)
      const d = m.get(id)
      if (!d) return
      yield* Ref.update(pendingConfirms, (prev) => {
        const next = new Map(prev)
        next.delete(id)
        return next
      })
      yield* Deferred.succeed(d, ok)
    })

    const respondToAsk: Agent["respondToAsk"] = Effect.fn(
      "Agent.respondToAsk",
    )(function* (id, answer) {
      yield* Effect.annotateCurrentSpan("requestId", id)
      const m = yield* Ref.get(pendingAsks)
      const d = m.get(id)
      if (!d) return
      yield* Ref.update(pendingAsks, (prev) => {
        const next = new Map(prev)
        next.delete(id)
        return next
      })
      yield* Deferred.succeed(d, answer)
    })

    return {
      send,
      sendSync,
      events,
      eventsOf,
      interrupt,
      stop,
      awaitIdle,
      pending,
      addTool,
      addTools: registry.registerMany,
      removeTool,
      setTools,
      setSystem,
      setReasoning: conversation.setReasoning,
      getUsage: conversation.getUsage,
      clear,
      respondToConfirm,
      respondToAsk,
      registry,
      conversation,
    } satisfies Agent
  })

// ============================================================================
// Namespace export for ergonomic `Agent.make(...)`
// ============================================================================

export const Agent = { make }
