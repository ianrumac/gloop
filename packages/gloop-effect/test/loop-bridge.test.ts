import { expect, test } from "bun:test"
import { Deferred, Effect, Result, Fiber, Stream } from "effect"
import { EventLog, MemoryEventStore, Suspend, type AgentLoopOptions, type LogEvent } from "@hypen-space/gloop-loop"
import { ScriptedProvider, tc } from "@hypen-space/gloop-loop/testing"
import { makeLoop, resumeLoop } from "../src/index.js"

test("timing out a resume releases its writer and ignores a late read after retry", async () => {
  let settle!: (events: LogEvent[]) => void
  const slow = new Promise<LogEvent[]>((resolve) => {
    settle = resolve
  })
  const stale = new EventLog()
  stale.append({ type: "user_message", content: "stale" }, { agent: "agent", turn: "old" })
  let firstSignal: AbortSignal | undefined
  let writers = 0
  let reads = 0
  const eventLog = new EventLog({
    store: {
      acquireWriter() {
        writers++
        return () => {
          writers--
        }
      },
      load(signal) {
        if (++reads > 1) return []
        firstSignal = signal
        return slow
      },
      append() {},
    },
  })
  const options = { eventLog, model: "test", tools: [], provider: new ScriptedProvider([]) }
  const fallback = setTimeout(() => settle(stale.events()), 1000)
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const timed = yield* resumeLoop(options).pipe(Effect.timeoutOption("30 millis"))
          expect(timed._tag).toBe("None")
          expect(firstSignal?.aborted).toBe(true)
          expect(writers).toBe(0)
          yield* resumeLoop(options)
          expect(reads).toBe(2)
          settle(stale.events())
          yield* Effect.yieldNow
          expect(eventLog.events().some((e) => e.type === "user_message")).toBe(false)
          expect(writers).toBe(1)
        }),
      ),
    )
    expect(writers).toBe(0)
  } finally {
    clearTimeout(fallback)
  }
})

test("scope exit parks a code approval and a second scoped loop resumes the same log", async () => {
  const store = new MemoryEventStore()
  let calls = 0
  const options: AgentLoopOptions = {
    store,
    model: "test",
    provider: new ScriptedProvider([{ toolCalls: [tc("publish", "RunCode", { code: "drafts.publish" })] }]),
    codeMode: {
      executor: async (method, sdk) => ({ ok: true, output: JSON.stringify(await sdk.invoke(method)) }),
    },
    tools: [
      {
        name: "Publish",
        sdk: "drafts.publish",
        arguments: [],
        description: "Approve a draft",
        execute: () => {
          calls++
          return Suspend({ kind: "approval" })
        },
      },
    ],
  }
  const first = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const loop = yield* makeLoop(options)
        yield* loop.sendSync("publish")
        return loop.actor
      }),
    ),
  )
  expect(first.isRunning()).toBe(false)
  const reply = new ScriptedProvider([{ text: "ok" }])
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const loop = yield* resumeLoop({ ...options, provider: reply })
        const pending = yield* loop.pendingCall
        expect(pending?.payload).toEqual({ kind: "approval" })
        const stale = yield* Effect.result(loop.resolvePending("wrong", "stale"))
        expect(Result.isFailure(stale) && stale.failure.operation).toBe("resolvePending")
        yield* loop.resolvePending(pending!.callId, "declined")
        expect(yield* loop.pendingCall).toBeUndefined()
        expect((yield* loop.snapshot).turns.at(-1)?.status).toBe("ok")
      }),
    ),
  )
  expect(calls).toBe(1)
  expect(reply.calls[0]?.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "publish", content: "declined" })
})

test("loop events unsubscribe after consumption and explicit interruption fails just the active turn", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const loop = yield* makeLoop({
          model: "test",
          tools: [],
          provider: new ScriptedProvider([{ text: "slow", delayMs: 1000 }, { text: "recovered" }]),
        })
        const request = loop.actor.nextEvent("llm_request")
        const first = yield* Effect.forkChild(Effect.result(loop.sendSync("first")))
        yield* Effect.promise(() => request)
        yield* loop.interrupt
        const interrupted = yield* Fiber.join(first)
        expect(Result.isFailure(interrupted) && interrupted.failure._tag).toBe("LoopError")
        const ready = yield* Deferred.make<void>()
        const subscribe = loop.actor.onEvent.bind(loop.actor)
        const unsubscribe = loop.actor.offEvent.bind(loop.actor)
        let removed = false
        loop.actor.onEvent = (handler) => {
          const result = subscribe(handler)
          Effect.runSync(Deferred.succeed(ready, undefined))
          return result
        }
        loop.actor.offEvent = (handler) => {
          removed = true
          return unsubscribe(handler)
        }
        const listener = yield* Effect.forkChild(
          loop.events.pipe(
            Stream.takeUntil((e) => e.type === "turn_end"),
            Stream.runCollect,
          ),
        )
        yield* Deferred.await(ready)
        yield* loop.sendSync("again")
        const events = yield* Fiber.join(listener)
        expect(removed).toBe(true)
        expect(Array.from(events).at(-1)).toMatchObject({ type: "turn_end", status: "ok" })
        yield* loop.drain
        expect((yield* loop.snapshot).history.at(-1)?.content).toBe("recovered")
      }),
    ),
  )
})

test("handling a store error does not rethrow the same failure as a defect at scope exit", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const loop = yield* makeLoop({
          model: "test",
          tools: [],
          provider: new ScriptedProvider([{ text: "done" }]),
          store: {
            load: () => [],
            append: () => {
              throw new Error("storage unavailable")
            },
          },
        })
        return yield* Effect.flip(loop.sendSync("first"))
      }),
    ),
  )
  expect(result.operation).toBe("sendSync")
  expect(result.message).toContain("storage unavailable")
})
