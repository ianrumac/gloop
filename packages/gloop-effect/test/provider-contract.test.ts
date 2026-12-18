import { expect, it } from "bun:test"
import { tc } from "@hypen-space/gloop-loop/testing"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { makeStubProvider } from "./helpers.js"
import {
  AIProvider,
  AIProviderError,
  ModelId,
  OpenRouterProviderLive,
  consumeStream,
  makeConversation,
  type AIProviderImpl,
  type AIRequestConfig,
} from "../src/index.js"

const model = ModelId.make("test")

it("keeps hidden tool calls out of subsequent requests after a text-only send", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const provider = makeStubProvider({
        script: [{ chunks: ["checking"], toolCalls: [tc("id", "Go", {})] }, { chunks: ["done"] }],
      })
      const convo = yield* makeConversation({ model }).pipe(Effect.provideService(AIProvider, provider))
      expect(yield* convo.send("hello")).toBe("checking")
      yield* convo.send("continue")
      expect(provider.calls()[1]?.messages).toEqual([
        { role: "user", content: "hello" },
        { role: "assistant", content: "checking" },
        { role: "user", content: "continue" },
      ])
    }),
  ))

const usage = { promptTokens: 10, completionTokens: 4, totalTokens: 14, cachedTokens: 3, reasoningTokens: 1 }

it("returns a full completion and continues from its tool reply with reasoning and routing intact", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const calls = [tc("id", "Go", {})]
      const details = [{ type: "reasoning.encrypted", data: "opaque" }]
      const reply = { role: "tool", toolCallId: "id", content: "ok" } as const
      const routing = { only: ["local"] }
      const requests: AIRequestConfig[] = []
      const convo = yield* makeConversation({ model }).pipe(
        Effect.provideService(AIProvider, {
          name: "test",
          complete: () =>
            Effect.succeed({
              id: "1",
              model,
              content: null,
              finishReason: "tool_calls",
              usage,
              toolCalls: calls,
              reasoning: { details },
            }),
          stream: (req) => {
            requests.push(req)
            return {
              chunks: Stream.make("done"),
              result: Effect.succeed({ id: "2", model, content: "done", finishReason: "stop" }),
              cancel: Effect.void,
            }
          },
        }),
      )
      yield* convo.setProviderRouting(routing)
      const response = yield* convo.sendResponse("hello")
      expect(response.toolCalls).toEqual(calls)
      expect(response.usage).toEqual(usage)
      yield* convo.append(reply)
      yield* consumeStream(yield* convo.streamContinue, () => Effect.void)
      expect(requests[0]?.messages).toEqual([
        { role: "user", content: "hello" },
        { role: "assistant", content: "", reasoningDetails: details, toolCalls: calls },
        reply,
      ])
      expect(requests[0]?.provider).toEqual(routing)
      const fork = yield* convo.fork
      expect(yield* fork.getProviderRouting).toEqual(routing)
    }),
  ))

it("retains the provider without environment requirements, passes reasoning and counts each result once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const requests: AIRequestConfig[] = []
      const provider: AIProviderImpl = {
        name: "test",
        complete: (req) => {
          requests.push(req)
          return Effect.succeed({
            id: "1",
            model,
            content: "ok",
            finishReason: "stop",
            usage,
            reasoning: { text: "checking" },
          })
        },
        stream: (req) => {
          requests.push(req)
          return {
            chunks: Stream.empty,
            result: Effect.succeed({
              id: "2",
              model,
              content: null,
              finishReason: "tool_calls",
              usage,
              toolCalls: [tc("id", "Go", {})],
            }),
            cancel: Effect.void,
          }
        },
      }
      const convo = yield* makeConversation({ model, reasoning: { effort: "medium" }, maxTokens: 20 }).pipe(
        Effect.provideService(AIProvider, provider),
      )
      yield* convo.send("hello")
      yield* convo.setReasoning({ effort: "high" })
      yield* convo.setMaxTokens(undefined)
      const stream = yield* convo.stream("go")
      yield* consumeStream(stream, () => Effect.void)
      yield* stream.result
      expect(yield* convo.getUsage).toEqual({
        promptTokens: 20,
        completionTokens: 8,
        totalTokens: 28,
        cachedTokens: 6,
        reasoningTokens: 2,
      })
      expect(requests[1]?.messages[1]?.reasoning).toBe("checking")
      const fork = yield* convo.fork
      expect((yield* fork.getUsage).totalTokens).toBe(0)
      yield* fork.send("new")
      expect(requests.map((req) => [req.reasoning?.effort, req.maxTokens])).toEqual([
        ["medium", 20],
        ["high", undefined],
        ["high", undefined],
      ])
    }),
  ))

it("on a typed stream error cancels once and preserves partial text in history", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const error = new AIProviderError({ message: "provider failed" })
      let cancelled = 0
      const convo = yield* makeConversation({ model }).pipe(
        Effect.provideService(AIProvider, {
          name: "test",
          complete: () => Effect.fail(error),
          stream: () => ({
            chunks: Stream.make("part").pipe(Stream.concat(Stream.fail(error))),
            result: Effect.die("result must not run"),
            cancel: Effect.sync(() => {
              cancelled++
            }),
          }),
        }),
      )
      const stream = yield* convo.stream("go")
      expect(yield* Effect.flip(consumeStream(stream, () => Effect.void))).toBe(error)
      expect(cancelled).toBe(1)
      expect(yield* convo.getHistory).toEqual([
        { role: "user", content: "go" },
        { role: "assistant", content: "part" },
      ])
    }),
  ))

it("cancels the stream if reading the final result fails", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const error = new AIProviderError({ message: "bad result" })
      let cancelled = 0
      const task = consumeStream(
        {
          chunks: Stream.empty,
          result: Effect.fail(error),
          cancel: Effect.sync(() => {
            cancelled++
          }),
        },
        () => Effect.void,
      )
      expect(yield* Effect.flip(task)).toBe(error)
      expect(cancelled).toBe(1)
    }),
  ))

const request: AIRequestConfig = { model, messages: [{ role: "user", content: "hello" }] }

async function withLocalProvider<A, E>(
  fetch: (request: Request) => Response | Promise<Response>,
  program: Effect.Effect<A, E, AIProvider>,
) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch })
  try {
    const layer = OpenRouterProviderLive({ apiKey: "test", baseUrl: server.url.origin })
    return await Effect.runPromise(program.pipe(Effect.provide(layer), Effect.timeout("2 seconds")))
  } finally {
    await server.stop(true)
  }
}

for (const op of ["stream", "complete"] as const) {
  it(`aborts the underlying HTTP request on ${op} interruption`, async () => {
    const ready = Effect.runSync(Deferred.make<void>())
    const aborted = Effect.runSync(Deferred.make<void>())
    await withLocalProvider(
      (req) =>
        new Promise<Response>((resolve) => {
          req.signal.addEventListener(
            "abort",
            () => {
              Effect.runSync(Deferred.succeed(aborted, undefined))
              resolve(new Response())
            },
            { once: true },
          )
          Effect.runSync(Deferred.succeed(ready, undefined))
        }),
      Effect.gen(function* () {
        const provider = yield* AIProvider
        const signal = new AbortController().signal
        const task =
          op === "complete"
            ? provider.complete({ ...request, signal })
            : consumeStream(provider.stream({ ...request, signal }), () => Effect.void)
        const fiber = yield* Effect.forkChild(task)
        yield* Deferred.await(ready)
        yield* Fiber.interrupt(fiber)
        yield* Deferred.await(aborted)
        expect(signal.aborted).toBe(false)
      }),
    )
  })
}

it("adapts streamed provider responses including text and token totals", async () => {
  const data = {
    id: "test",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
  }
  const response = await withLocalProvider(
    () =>
      new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      }),
    Effect.gen(function* () {
      const provider = yield* AIProvider
      return yield* consumeStream(provider.stream(request), () => Effect.void)
    }),
  )
  expect(response.content).toBe("hi")
  expect(response.usage?.totalTokens).toBe(5)
  expect(response.finishReason).toBe("stop")
})

it("encodes provider failures in the typed error channel with operation and model", () =>
  withLocalProvider(
    () => Response.json({ error: { message: "invalid request", code: 400 } }, { status: 400 }),
    Effect.gen(function* () {
      const provider = yield* AIProvider
      const result = yield* Effect.flip(provider.complete(request))
      expect(result).toMatchObject({ _tag: "AIProviderError", op: "complete", model, provider: "openrouter" })
      expect(result.cause).toBeDefined()
    }),
  ))
