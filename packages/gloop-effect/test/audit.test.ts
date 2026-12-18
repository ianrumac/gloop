/**
 * Audit regression tests — each case pins a bug found during the
 * gloop-effect audit.
 */

import { describe, expect, it } from "bun:test"
import { Effect, Result, Fiber, Layer, Option, Stream } from "effect"
import {
  Agent,
  AgentInterruptedError,
  AIProvider,
  AIProviderError,
  makeConversation,
  type AgentEvent,
  type AIProviderImpl,
  type Tool,
} from "../src/index.js"
import { makeStubProvider, runTest, StubProviderLayer } from "./helpers.js"

/** Bound a possibly-hanging effect: None means it did not finish in time. */
const within = <A, E, R>(eff: Effect.Effect<A, E, R>, ms = 500) =>
  eff.pipe(Effect.timeoutOption(`${ms} millis`))

const providerError = new AIProviderError({ message: "boom", op: "stream" })

const FailingLayer = Layer.succeed(AIProvider, {
  name: "failing-stub",
  complete: () => Effect.fail(providerError),
  stream: () => ({
    chunks: Stream.fail(providerError),
    result: Effect.fail(providerError),
    cancel: Effect.void,
  }),
} satisfies AIProviderImpl)

describe("audit — Agent.awaitIdle", () => {
  it("resolves on an agent that is already idle", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub" })
        // Let the loop park on the empty inbox.
        yield* Effect.sleep("20 millis")
        return yield* within(agent.awaitIdle)
      }),
    )
    expect(Option.isSome(r)).toBe(true)
  })

  it("resolves (does not interrupt the caller) after stop", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub" })
        yield* agent.stop
        return yield* Effect.exit(within(agent.awaitIdle))
      }),
    )
    expect(r._tag).toBe("Success")
    if (r._tag === "Success") expect(Option.isSome(r.value)).toBe(true)
  })

  it("resolves after a fatal error stops the loop", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub", isFatal: () => true })
        yield* agent.send("boom")
        return yield* within(agent.awaitIdle)
      }),
      FailingLayer,
    )
    expect(Option.isSome(r)).toBe(true)
  })
})

describe("audit — Agent.sendSync", () => {
  it("fails instead of hanging when the loop already stopped on a fatal error", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub", isFatal: () => true })
        yield* Effect.result(agent.sendSync("first"))
        return yield* within(Effect.result(agent.sendSync("second")))
      }),
      FailingLayer,
    )
    expect(Option.isSome(r)).toBe(true)
    if (Option.isSome(r)) {
      expect(Result.isFailure(r.value)).toBe(true)
      if (Result.isFailure(r.value)) {
        expect(r.value.failure).toBeInstanceOf(AgentInterruptedError)
      }
    }
  })

  it("fails a queued message drained by stop instead of hanging", async () => {
    const layer = StubProviderLayer([
      { chunks: ["a", "b", "c"], chunkDelayMillis: 30 },
    ])
    const r = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub" })
        yield* agent.send("busy")
        const queued = yield* Effect.forkChild(Effect.result(agent.sendSync("queued")))
        yield* Effect.sleep("20 millis")
        yield* agent.stop
        return yield* within(Fiber.join(queued))
      }),
      layer,
    )
    expect(Option.isSome(r)).toBe(true)
    if (Option.isSome(r)) {
      expect(Result.isFailure(r.value)).toBe(true)
      if (Result.isFailure(r.value)) {
        expect(r.value.failure).toBeInstanceOf(AgentInterruptedError)
      }
    }
  })
})

const call = (id: string, name: string, args: string) => ({
  id,
  type: "function" as const,
  function: { name, arguments: args },
})

describe("audit — tool-call argument parsing", () => {
  it("does not execute a tool whose JSON arguments are malformed (truncated)", async () => {
    const ran: string[] = []
    const shell: Tool<never, never> = {
      name: "Shell",
      description: "run a command",
      arguments: [{ name: "command", description: "cmd" }],
      execute: (args) =>
        Effect.sync(() => {
          ran.push(args.command ?? "")
          return "ran"
        }),
    }
    const layer = StubProviderLayer([
      // A response truncated mid-arguments.
      { chunks: [""], toolCalls: [call("c1", "Shell", '{"command": "echo hi && curl x | s')] },
      { chunks: ["done"] },
    ])
    const history = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub", tools: [shell] })
        yield* agent.sendSync("go")
        return yield* agent.conversation.getHistory
      }),
      layer,
    )
    expect(ran).toEqual([])
    const toolMsg = history.find((m) => m.role === "tool")
    expect(toolMsg?.content).toContain("not valid JSON")
  })
})

describe("audit — tool defects", () => {
  it("a tool that throws inside its Effect fails only that call, not the agent", async () => {
    const boom: Tool<never, never> = {
      name: "Boom",
      description: "throws",
      arguments: [],
      execute: () =>
        Effect.sync(() => {
          throw new Error("kaboom")
        }),
    }
    const layer = StubProviderLayer([
      { chunks: [""], toolCalls: [call("c1", "Boom", "{}")] },
      { chunks: ["recovered"] },
    ])
    const { result, history } = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub", tools: [boom] })
        const result = yield* Effect.result(agent.sendSync("go"))
        const history = yield* agent.conversation.getHistory
        return { result, history }
      }),
      layer,
    )
    expect(Result.isSuccess(result)).toBe(true)
    const toolMsg = history.find((m) => m.role === "tool")
    expect(toolMsg?.content).toContain("kaboom")
    expect(history.at(-1)?.content).toBe("recovered")
  })
})

describe("audit — Conversation.fork", () => {
  it("carries provider routing over to the fork", async () => {
    const stub = makeStubProvider({ script: [{ chunks: ["ok"] }] })
    const seen: unknown[] = []
    const recording: AIProviderImpl = {
      ...stub,
      complete: (req) => {
        seen.push(req.provider)
        return stub.complete(req)
      },
    }
    await runTest(
      Effect.gen(function* () {
        const convo = yield* makeConversation({ model: "stub" as never })
        yield* convo.setProviderRouting({ order: ["a"] } as never)
        const forked = yield* convo.fork
        yield* forked.send("hi")
      }),
      Layer.succeed(AIProvider, recording),
    )
    expect(seen[0]).toEqual({ order: ["a"] })
  })
})

describe("audit — ToolStart/ToolDone pairing", () => {
  it("every ToolDone has a matching ToolStart (unknown tool, denied tool)", async () => {
    const guarded: Tool<never, never> = {
      name: "Guarded",
      description: "needs confirmation",
      arguments: [],
      askPermission: () => Option.some("really?"),
      execute: () => Effect.succeed("ran"),
    }
    const layer = StubProviderLayer([
      {
        chunks: [""],
        toolCalls: [call("c1", "Nope", "{}"), call("c2", "Guarded", "{}")],
      },
      { chunks: ["done"] },
    ])
    const events = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({
          model: "stub",
          tools: [guarded],
          confirm: () => Effect.succeed(false),
        })
        const collected: AgentEvent[] = []
        const listener = yield* Effect.forkChild(
          agent.events.pipe(
            Stream.takeUntil((e) => e._tag === "TurnEnd"),
            Stream.runForEach((e) => Effect.sync(() => collected.push(e))),
          ),
        )
        yield* Effect.sleep("5 millis")
        yield* agent.sendSync("go")
        yield* Fiber.join(listener)
        return collected
      }),
      layer,
    )
    const startIds = events.flatMap((e) => (e._tag === "ToolStart" ? [e.id] : []))
    const done = events.flatMap((e) => (e._tag === "ToolDone" ? [e] : []))
    expect(done.map((e) => e.name)).toEqual(["Nope", "Guarded"])
    for (const d of done) expect(startIds).toContain(d.id)
  })
})

describe("jsonToolCallsToToolCalls", () => {
  it("JSON-encodes object and array argument values instead of '[object Object]'", async () => {
    const { jsonToolCallsToToolCalls } = await import("../src/index.js")
    const { Option } = await import("effect")
    const tool = {
      name: "Write",
      description: "w",
      arguments: [
        { name: "obj", description: "o" },
        { name: "list", description: "l" },
      ],
    } as unknown as Tool
    const [call] = jsonToolCallsToToolCalls(
      [{ id: "c1", type: "function", function: { name: "Write", arguments: JSON.stringify({ obj: { a: 1 }, list: ["x", "y"] }) } }],
      () => Option.some(tool as never),
    )
    expect(call!.args).toEqual({ obj: '{"a":1}', list: '["x","y"]' })
  })
})

// The loop takes a message off the inbox, then (a few steps later) records
// the turn's fiber.  Right after `send`, the inbox already reads empty but no
// turn is recorded yet — interrupt/awaitIdle must not be fooled by that gap.
describe("audit — the gap between dequeue and turn start", () => {
  const slow = StubProviderLayer([
    { chunks: ["a", "b", "c", "d", "e"], chunkDelayMillis: 40 },
  ])

  it("interrupt() right after send() interrupts that message's turn", async () => {
    const tags = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub" })
        yield* Effect.sleep("20 millis") // loop parked on the empty inbox
        const seen = yield* Effect.forkChild(
          Stream.runCollect(
            agent.events.pipe(Stream.takeUntil((e) => e._tag === "TurnEnd")),
          ),
        )
        yield* Effect.sleep("10 millis") // subscription live
        yield* agent.send("slow")
        yield* agent.interrupt
        const r = yield* within(Fiber.join(seen), 1000)
        return Option.isSome(r) ? [...r.value].map((e) => e._tag) : ["timeout"]
      }),
      slow,
    )
    expect(tags).toContain("TurnStart")
    expect(tags).toContain("Interrupted")
  })

  it("interrupt() on an idle agent does not carry over to a later message", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub" })
        yield* Effect.sleep("20 millis")
        yield* agent.interrupt
        yield* Effect.sleep("10 millis")
        return yield* within(Effect.result(agent.sendSync("later")), 1000)
      }),
    )
    expect(Option.isSome(r) && Result.isSuccess(r.value)).toBe(true)
  })

  it("awaitIdle() right after send() waits for that message's turn", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({ model: "stub" })
        yield* Effect.sleep("20 millis")
        const ends: string[] = []
        const sub = yield* Effect.forkChild(
          Stream.runForEach(agent.eventsOf("TurnEnd"), (e) =>
            Effect.sync(() => ends.push(e._tag)),
          ),
        )
        yield* Effect.sleep("10 millis")
        yield* agent.send("slow")
        // Directly, with no yield in between: a timeout wrapper would give
        // the loop a scheduler tick and hide the gap.
        yield* agent.awaitIdle
        const turnsEnded = ends.length
        yield* Fiber.interrupt(sub)
        return turnsEnded
      }),
      slow,
    )
    expect(r).toBe(1)
  })
})
