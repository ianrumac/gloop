/** Scoped access to the shared engine, including its durable log and code executor.
 * This uses AgentLoop's provider, tools and events. Agent.make owns the native
 * Effect interpreter and its services.
 */
import { Effect, Queue, Schema, Stream, type Scope } from "effect"
import {
  AgentLoop,
  type AgentLoopOptions,
  type AgentMessage,
  type AgentState,
  type ResumeOptions,
  type LogEvent,
  type PendingCall,
  type SendOptions,
} from "@hypen-space/gloop-loop"

export class LoopError extends Schema.TaggedError<LoopError>()("LoopError", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Unknown,
}) {}

export interface LoopHandle {
  /** Access to the underlying registry, jobs, interceptors and conversation. */
  readonly actor: AgentLoop
  readonly events: Stream.Stream<LogEvent>
  readonly snapshot: Effect.Effect<AgentState>
  readonly pendingCall: Effect.Effect<PendingCall | undefined>
  readonly start: Effect.Effect<void, LoopError>
  readonly sendSync: (message: AgentMessage | string, options?: SendOptions) => Effect.Effect<void, LoopError>
  readonly resolvePending: (callId: string, result: unknown) => Effect.Effect<void, LoopError>
  readonly interrupt: Effect.Effect<void>
  readonly drain: Effect.Effect<void, LoopError>
  readonly flush: Effect.Effect<void, LoopError>
}

const failure = (operation: string) => (cause: unknown) =>
  new LoopError({ operation, message: cause instanceof Error ? cause.message : String(cause), cause })

function session(actor: AgentLoop) {
  // A strict log repeats its first persistence failure on every flush,
  // including stop(). Report it once through the operation that observed it.
  let reported: Error | undefined
  const release = Effect.tryPromise({ try: () => actor.stop(), catch: failure("stop") }).pipe(
    Effect.catch((error) => (reported && error.cause === reported ? Effect.void : Effect.die(error))),
  )
  // The actor owns the queue. Interrupting a waiting sender must never
  // cancel another sender's turn. Closing this scope stops the whole actor.
  const call = (operation: string, run: () => Promise<void>) =>
    Effect.tryPromise({ try: run, catch: failure(operation) }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (error.cause === actor.log.persistenceError) reported = actor.log.persistenceError
        }),
      ),
      Effect.withSpan(`Loop.${operation}`),
    )

  const handle: LoopHandle = {
    actor,
    events: Stream.callback<LogEvent>(
      (queue) => {
        const listener = (event: LogEvent) => {
          Queue.offerUnsafe(queue, event)
        }
        return Effect.acquireRelease(
          Effect.sync(() => actor.onEvent(listener)),
          () =>
            Effect.sync(() => {
              actor.offEvent(listener)
            }),
        )
      },
      { bufferSize: Infinity },
    ),
    snapshot: Effect.sync(() => actor.snapshot()),
    pendingCall: Effect.sync(() => actor.pendingCall),
    start: Effect.try({
      try: () => {
        actor.start()
      },
      catch: failure("start"),
    }),
    sendSync: (message, options) => call("sendSync", () => actor.sendSync(message, options)),
    resolvePending: (id, result) => call("resolvePending", () => actor.resolvePending(id, result)),
    interrupt: Effect.sync(() => {
      actor.interrupt()
    }),
    drain: call("drain", () => actor.drain()),
    flush: call("flush", () => actor.flush()),
  }
  return { handle, release }
}

/** Create a new session. The actor is stopped and flushed on scope exit. */
export const makeLoop = (options: AgentLoopOptions): Effect.Effect<LoopHandle, LoopError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({ try: () => session(new AgentLoop(options)), catch: failure("make") }),
    (s) => s.release,
  ).pipe(Effect.map((s) => s.handle))

/** Restore a session. Inspect pendingCall before starting queued work. */
export const resumeLoop = (options: ResumeOptions): Effect.Effect<LoopHandle, LoopError, Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const controller = new AbortController()
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
      const opening = AgentLoop.resume({ ...options, signal }).then(session)
      // Only the wait is interruptible. On cancellation join the loader's
      // cleanup, or release a completed actor if it won the handoff race.
      const acquired = yield* restore(Effect.tryPromise({ try: () => opening, catch: failure("resume") })).pipe(
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            controller.abort()
            const late = yield* Effect.promise(() => opening.catch(() => undefined))
            if (late) yield* late.release
          }),
        ),
      )
      yield* Effect.addFinalizer(() => acquired.release)
      return acquired.handle
    }),
  )
