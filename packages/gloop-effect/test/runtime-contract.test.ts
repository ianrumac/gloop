import { describe, expect, it } from "bun:test"
import { Cause, Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { truncateOutput } from "@hypen-space/gloop-loop"
import { tc } from "@hypen-space/gloop-loop/testing"
import {
  Agent,
  AgentInterruptedError,
  AIProvider,
  FatalAgentError,
  MemoryError,
  ToolExecutionError,
  toEffectTool,
  type Tool,
} from "../src/index.js"
import { makeStubProvider, runTest, StubProviderLayer } from "./helpers.js"

const tool = (execute: Tool["execute"]): Tool => ({
  name: "Check",
  description: "Check",
  arguments: [],
  execute,
})

const check = { chunks: [], toolCalls: [tc("id", "Check", {})] }
const done = { chunks: ["done"] }
const checkLayer = () => StubProviderLayer([check, done])

const assertClosed = (agent: Agent) =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(agent.send("late"))).toBeInstanceOf(AgentInterruptedError)
    expect(yield* Effect.flip(agent.sendSync("late"))).toBeInstanceOf(AgentInterruptedError)
    yield* agent.awaitIdle
    expect(yield* agent.pending).toBe(0)
  })

describe("native agent lifecycle", () => {
  it("uses the advertised tools throughout a turn and picks up replacements on the next turn", () => {
    const stub = makeStubProvider({ script: [check, done, check, done] })
    const ready = Effect.runSync(Deferred.make<void>())
    const resume = Effect.runSync(Deferred.make<void>())
    const invoked: string[] = []
    const version = (description: string): Tool => ({
      ...tool(() =>
        Effect.sync(() => {
          invoked.push(description)
          return description
        }),
      ),
      description,
    })
    return runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "test", tools: [version("preview")] })
        const turn = yield* Effect.forkChild(agent.sendSync("first"))
        yield* Deferred.await(ready)
        yield* agent.addTool(version("apply"))
        yield* Deferred.succeed(resume, undefined)
        yield* Fiber.join(turn)
        yield* agent.sendSync("second")
        expect(invoked).toEqual(["preview", "apply"])
        expect(stub.calls().map((req) => req.tools?.[0]?.function.description)).toEqual([
          "preview",
          "preview",
          "apply",
          "apply",
        ])
      }),
      Layer.succeed(AIProvider, {
        ...stub,
        stream: (req) => {
          const response = stub.stream(req)
          return {
            ...response,
            result: Deferred.succeed(ready, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(response.result),
            ),
          }
        },
      }),
    )
  })

  it("keeps fatal failures from siblings and finalizers even after recoverable errors", async () => {
    const fatal = new FatalAgentError({ message: "fatal" })
    const error = new ToolExecutionError({ name: "Check", message: "recoverable" })
    for (const work of [
      Effect.failCause(Cause.combine(Cause.fail(error), Cause.fail(fatal))),
      Effect.fail(error).pipe(Effect.ensuring(Effect.die(fatal))),
      Effect.fail(fatal).pipe(Effect.ensuring(Effect.die(new Error("cleanup failed")))),
      Effect.die(new Error("broken")).pipe(Effect.ensuring(Effect.die(fatal))),
    ]) {
      const stub = makeStubProvider({ script: [check, done] })
      await runTest(
        Effect.gen(function* () {
          const agent = yield* Agent.make({ model: "test", tools: [tool(() => work)] })
          expect(yield* Effect.flip(agent.sendSync("go"))).toBe(fatal)
          expect(stub.callCount()).toBe(1)
          yield* assertClosed(agent)
        }),
        Layer.succeed(AIProvider, stub),
      )
    }
  })

  it("aborts the external driver before tool cleanup waits for it", () =>
    runTest(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const trace: string[] = []
        const agent = yield* Agent.make({
          model: "test",
          tools: [
            tool((_, ctx) =>
              Effect.gen(function* () {
                const driver = new Promise<string>((resolve) => {
                  ctx?.signal?.addEventListener(
                    "abort",
                    () => {
                      trace.push("abort")
                      resolve("cancelled")
                    },
                    { once: true },
                  )
                })
                return yield* Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.promise(() => driver)),
                  Effect.ensuring(
                    Effect.promise(async () => {
                      trace.push("cleanup")
                      await Promise.race([driver, Bun.sleep(200)])
                    }),
                  ),
                )
              }),
            ),
          ],
        })
        const turn = yield* Effect.forkChild(Effect.flip(agent.sendSync("go")))
        yield* Deferred.await(started)
        yield* agent.interrupt
        expect(yield* Fiber.join(turn)).toBeInstanceOf(AgentInterruptedError)
        expect(trace).toEqual(["abort", "cleanup"])
        yield* agent.sendSync("next")
      }),
      checkLayer(),
    ))

  for (const [failAfter, expected] of [
    [0, ["Error", "TurnEnd"]],
    [1, ["StreamChunk", "StreamDone", "Error", "TurnEnd"]],
    [undefined, ["StreamChunk", "StreamChunk", "StreamDone", "TurnEnd"]],
  ] as const) {
    it(`closes only open streams once before turn end (fail after ${failAfter ?? "never"})`, () =>
      runTest(
        Effect.gen(function* () {
          const agent = yield* Agent.make({ model: "test", eventBufferSize: 1 })
          const events = yield* Effect.forkChild(
            agent.events.pipe(
              Stream.takeUntil((event) => event._tag === "TurnEnd"),
              Stream.runCollect,
            ),
          )
          yield* Effect.yieldNow
          yield* Effect.result(agent.sendSync("go"))
          const tags = (yield* Fiber.join(events)).map((event) => event._tag)
          expect(tags.slice(tags.indexOf("TurnStart") + 1)).toEqual([...expected])
        }),
        StubProviderLayer([{ chunks: ["part", "end"], chunksThenError: failAfter }]),
      ))
  }

  it("rejects sends with a typed error after repeated stop", () =>
    runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "test" })
        yield* agent.stop
        yield* agent.stop
        yield* assertClosed(agent)
      }),
    ))

  it("preserves the failing turn's fatal error and rejects queued and subsequent sends", () =>
    runTest(
      Effect.gen(function* () {
        const fatal = new FatalAgentError({ message: "fatal tool failure" })
        const started = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const agent = yield* Agent.make({
          model: "test",
          tools: [
            tool(() =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(Effect.fail(fatal)),
              ),
            ),
          ],
        })
        const first = yield* Effect.forkChild(Effect.flip(agent.sendSync("first")))
        yield* Deferred.await(started)
        const second = yield* Effect.forkChild(Effect.flip(agent.sendSync("second")))
        while ((yield* agent.pending) === 0) yield* Effect.yieldNow
        yield* Deferred.succeed(resume, undefined)
        expect(yield* Fiber.join(first)).toMatchObject({ _tag: fatal._tag, message: fatal.message })
        expect(yield* Fiber.join(second)).toBeInstanceOf(AgentInterruptedError)
        yield* assertClosed(agent)
      }),
      checkLayer(),
    ))

  it("preserves fatal errors from adapted tools in history and on the error channel", () =>
    runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({
          model: "test",
          tools: [
            toEffectTool({
              name: "Check",
              description: "Check",
              arguments: [],
              execute: async () => {
                throw new FatalAgentError({ message: "fatal adapter error" })
              },
            }),
          ],
        })
        expect((yield* Effect.flip(agent.sendSync("go")))._tag).toBe("FatalAgentError")
        const history = yield* agent.conversation.getHistory
        expect(history.at(-1)?.content).toBe("Error: fatal adapter error")
        yield* assertClosed(agent)
      }),
      checkLayer(),
    ))

  it("honors the host's fatal classification for tool errors", () =>
    runTest(
      Effect.gen(function* () {
        let classifications = 0
        const error = new ToolExecutionError({ name: "Check", message: "session expired" })
        const agent = yield* Agent.make({
          model: "test",
          tools: [tool(() => Effect.fail(error))],
          isFatal: (err) => {
            classifications++
            return err._tag === "ToolExecutionError"
          },
        })
        expect(yield* Effect.flip(agent.sendSync("go"))).toMatchObject({ _tag: error._tag, message: error.message })
        expect(classifications).toBe(1)
        yield* assertClosed(agent)
      }),
      checkLayer(),
    ))

  it("checks later failures for a host-classified fatal error exactly once", () =>
    runTest(
      Effect.gen(function* () {
        const recoverable = new ToolExecutionError({ name: "Check", message: "retry" })
        const expired = new ToolExecutionError({ name: "Check", message: "session expired" })
        const seen: string[] = []
        const agent = yield* Agent.make({
          model: "test",
          tools: [tool(() => Effect.failCause(Cause.combine(Cause.fail(recoverable), Cause.fail(expired))))],
          isFatal: (error) => {
            seen.push(error.message)
            return error === expired
          },
        })
        expect(yield* Effect.flip(agent.sendSync("go"))).toBe(expired)
        expect(seen).toEqual(["retry", "session expired"])
        yield* assertClosed(agent)
      }),
      checkLayer(),
    ))

  it("allows recovery when a tool throws before returning an Effect", () =>
    runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({
          model: "test",
          tools: [
            tool(() => {
              throw new Error("broken tool")
            }),
          ],
        })
        yield* agent.sendSync("go")
        const history = yield* agent.conversation.getHistory
        expect(history.find((msg) => msg.role === "tool")?.content).toBe("Error: broken tool")
        expect(history.at(-1)?.content).toBe("done")
      }),
      checkLayer(),
    ))

  it("aborts the tool and pairs ToolDone before Interrupted on the same turn", () =>
    runTest(
      Effect.gen(function* () {
        const started = yield* Deferred.make<AbortSignal | undefined>()
        const agent = yield* Agent.make({
          model: "test",
          tools: [tool((_, ctx) => Deferred.succeed(started, ctx?.signal).pipe(Effect.andThen(Effect.never)))],
        })
        const events = yield* Effect.forkChild(
          agent.events.pipe(
            Stream.takeUntil((event) => event._tag === "TurnEnd"),
            Stream.runCollect,
          ),
        )
        yield* Effect.yieldNow
        const turn = yield* Effect.forkChild(Effect.flip(agent.sendSync("go")))
        const signal = yield* Deferred.await(started)
        yield* agent.interrupt
        expect(yield* Fiber.join(turn)).toBeInstanceOf(AgentInterruptedError)
        expect(signal?.aborted).toBe(true)
        const log = [...(yield* Fiber.join(events))]
        const start = log.find((event) => event._tag === "ToolStart")
        expect(start).toBeDefined()
        expect(log.slice(-3)).toEqual([
          expect.objectContaining({ _tag: "ToolDone", id: start?.id, name: "Check", ok: false }),
          { _tag: "Interrupted" },
          { _tag: "TurnEnd" },
        ])
        yield* agent.sendSync("next")
      }),
      checkLayer(),
    ))

  it("closes partial output when a bounded subscriber interrupts on StreamChunk", () =>
    runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "test", eventBufferSize: 1 })
        const events = yield* Effect.forkChild(
          agent.events.pipe(
            Stream.tap((event) => (event._tag === "StreamChunk" ? agent.interrupt : Effect.void)),
            Stream.takeUntil((event) => event._tag === "TurnEnd"),
            Stream.runCollect,
          ),
        )
        yield* Effect.yieldNow
        expect(yield* Effect.flip(agent.sendSync("go"))).toBeInstanceOf(AgentInterruptedError)
        const tags = (yield* Fiber.join(events)).map((event) => event._tag)
        expect(tags.slice(-3)).toEqual(["StreamDone", "Interrupted", "TurnEnd"])
        expect(tags.filter((tag) => tag === "StreamDone")).toHaveLength(1)
      }).pipe(Effect.timeout("2 seconds")),
      StubProviderLayer([{ chunks: ["part", "end"], chunkDelayMillis: 10 }]),
    ))

  it("pairs events when a bounded subscriber interrupts directly on ToolStart", () =>
    runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({
          model: "test",
          eventBufferSize: 1,
          tools: [tool(() => Effect.never)],
        })
        const events = yield* Effect.forkChild(
          agent.events.pipe(
            Stream.tap((event) => (event._tag === "ToolStart" ? agent.interrupt : Effect.void)),
            Stream.takeUntil((event) => event._tag === "TurnEnd"),
            Stream.runCollect,
          ),
        )
        yield* Effect.yieldNow
        expect(yield* Effect.flip(agent.sendSync("go"))).toBeInstanceOf(AgentInterruptedError)
        const log = [...(yield* Fiber.join(events))]
        expect(log.slice(-4).map((event) => event._tag)).toEqual(["ToolStart", "ToolDone", "Interrupted", "TurnEnd"])
      }).pipe(Effect.timeout("2 seconds")),
      checkLayer(),
    ))

  it("releases bounded producers on stop when a subscriber stalls", () =>
    runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "test", eventBufferSize: 1 })
        const stalled = yield* Deferred.make<void>()
        yield* Effect.forkChild(
          Stream.runForEach(agent.events, () =>
            Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        )
        yield* Effect.yieldNow
        const turn = yield* Effect.forkChild(Effect.flip(agent.sendSync("go")))
        yield* Deferred.await(stalled)
        yield* agent.stop
        expect(yield* Fiber.join(turn)).toBeInstanceOf(AgentInterruptedError)
        yield* assertClosed(agent)
      }).pipe(Effect.timeout("2 seconds")),
    ))
})

describe("native agent compatibility", () => {
  it("keeps loaded skills on queued system updates", () =>
    runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({
          model: "test",
          system: "initial",
          skills: [{ name: "search-docs", description: "Search docs", dir: "/docs", body: "Find" }],
        })
        yield* agent.sendSync({ role: "system", content: "updated" })
        const prompt = yield* agent.conversation.getSystem
        expect(prompt).toContain("updated")
        expect(prompt).toContain("search-docs")
        expect(prompt).not.toContain("initial")
      }),
    ))

  it("passes typed input and honors positive and disabled per-tool output limits", () =>
    runTest(
      Effect.gen(function* () {
        const output = "abcdefghijk"
        const agent = yield* Agent.make({ model: "test", maxToolOutputChars: 4 })
        let input: unknown
        yield* agent.addTools([
          {
            ...tool((_, ctx) => {
              input = ctx?.input
              return Effect.succeed(output)
            }),
            arguments: [{ name: "count", description: "Count", type: "number" }],
            maxOutputChars: 2,
          },
          { ...tool(() => Effect.succeed(output)), name: "Full", maxOutputChars: 0 },
          { ...tool(() => Effect.succeed(output)), name: "Default" },
        ])
        yield* agent.sendSync("go")
        expect(input).toEqual({ count: 42 })
        const history = yield* agent.conversation.getHistory
        expect(history.filter((msg) => msg.role === "tool").map((msg) => msg.content)).toEqual([
          truncateOutput(output, 2),
          output,
          truncateOutput(output, 4),
        ])
      }),
      StubProviderLayer([
        { chunks: [], toolCalls: [tc("a", "Check", { count: "42" }), tc("b", "Full", {}), tc("c", "Default", {})] },
        done,
      ]),
    ))

  it("passes recoverable typed memory failures back to the model", () =>
    runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({
          model: "test",
          tools: ["Remember", "Forget"].map((name) => ({
            ...tool(() => Effect.die("unexpected dispatch")),
            name,
            arguments: [{ name: "content", description: "Content" }],
          })),
          remember: () => Effect.fail(new MemoryError({ op: "remember", message: "write failed" })),
          forget: () => Effect.fail(new MemoryError({ op: "forget", message: "delete failed" })),
        })
        yield* agent.sendSync("go")
        const history = yield* agent.conversation.getHistory
        expect(history.filter((msg) => msg.role === "tool").map((msg) => msg.content)).toEqual([
          "Error: write failed",
          "Error: delete failed",
        ])
      }),
      StubProviderLayer([
        { chunks: [], toolCalls: [tc("a", "Remember", { content: "one" }), tc("b", "Forget", { content: "two" })] },
        done,
      ]),
    ))

  it("filters provider heartbeats without losing chunks under backpressure", () =>
    runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "test", eventBufferSize: 1 })
        const events = yield* Effect.forkChild(
          agent.events.pipe(
            Stream.takeUntil((event) => event._tag === "TurnEnd"),
            Stream.runCollect,
          ),
        )
        yield* Effect.yieldNow
        yield* agent.sendSync("go")
        const log = [...(yield* Fiber.join(events))]
        expect(log.flatMap((e) => (e._tag === "StreamChunk" ? [e.text] : []))).toEqual(["one", "two", "three"])
      }),
      StubProviderLayer([{ chunks: ["", "one", "", "two", "three"] }]),
    ))

  it("passes initial and updated reasoning options to the provider", async () => {
    const provider = makeStubProvider({ script: [done] })
    await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "test", reasoning: { effort: "low" } })
        yield* agent.sendSync("first")
        yield* agent.setReasoning({ effort: "high" })
        yield* agent.sendSync("second")
        expect((yield* agent.getUsage).totalTokens).toBe(0)
      }),
      Layer.succeed(AIProvider, provider),
    )
    expect(provider.calls().map((req) => req.reasoning?.effort)).toEqual(["low", "high"])
  })
})
