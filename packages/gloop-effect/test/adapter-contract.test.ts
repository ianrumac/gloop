import { expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Suspend, ToolRegistry as LoopRegistry, type ToolDefinition } from "@hypen-space/gloop-loop"
import { tc } from "@hypen-space/gloop-loop/testing"
import { Deferred, Effect, Fiber, Option, Schema } from "effect"
import {
  AgentConfig,
  AgentEventSchema,
  ToolExecutionError,
  Message,
  ModelId,
  SpawnResultSchema,
  ToolArgumentSchema,
  ToolCallSchema,
  ToolResultSchema,
  fileMemory,
  jsonToolCallsToToolCalls,
  legacyBashConfirm,
  makeToolRegistry,
  primitiveTools,
  toEffectTool,
  toJsonTool,
  type AIMessage,
} from "../src/index.js"

it("restores typed failures and event tags across the Effect 4 JSON codec", () => {
  const codec = Schema.fromJsonString(AgentEventSchema)
  const error = new ToolExecutionError({ name: "Read", message: "file missing" })
  const json = Schema.encodeSync(codec)({ _tag: "Error", error })
  const event = Schema.decodeUnknownSync(codec)(json)
  expect(event._tag).toBe("Error")
  if (event._tag !== "Error") throw new Error("Expected an error event")
  expect(event.error).toBeInstanceOf(ToolExecutionError)
  expect(event.error).toMatchObject({ _tag: "ToolExecutionError", name: "Read", message: "file missing" })
})

it("round-trips model signatures and tool call/reply pairs through the public message schema", () => {
  const messages: AIMessage[] = [
    {
      role: "assistant",
      content: "",
      reasoning: "checking",
      toolCalls: [tc("id", "Go", { n: "2" })],
      reasoningDetails: [{ type: "reasoning.encrypted", data: "opaque", signature: { key: "value" } }],
    },
    { role: "tool", content: "ok", toolCallId: "id" },
  ]
  const codec = Schema.fromJsonString(Schema.mutable(Schema.Array(Message)))
  const decoded: AIMessage[] = Schema.decodeUnknownSync(codec)(JSON.stringify(messages))
  expect(decoded).toEqual(messages)
  expect(JSON.parse(Schema.encodeSync(codec)(decoded))).toEqual(messages)
})

it("preserves typed arguments, result metadata, spawned agent logs and config limits", () => {
  const argument = {
    name: "n",
    description: "count",
    type: "number" as const,
    optional: true,
    schema: { type: "integer", minimum: 3 },
  }
  const call = { id: "c", name: "Go", args: { n: "2" }, input: { n: 2 }, parseError: "bad input" }
  const result = { id: "c", name: "Go", output: "", success: true, data: [1, 2], deferCompletion: true }
  const spawn = { success: true, summary: "", exitCode: 0, stdout: "", stderr: "", agent: "child", log: "log" }
  const config = {
    model: ModelId.make("test"),
    maxIterations: 4,
    maxToolOutputChars: 50,
    eventBufferSize: 1,
    llmIdleTimeoutMs: 100,
    reasoning: { effort: "medium" as const, summary: "auto" },
  }
  expect(Schema.decodeUnknownSync(ToolArgumentSchema)(argument)).toEqual(argument)
  expect(Schema.decodeUnknownSync(ToolCallSchema)(call)).toEqual(call)
  expect(Schema.decodeUnknownSync(ToolResultSchema)(result)).toEqual(result)
  expect(Schema.decodeUnknownSync(SpawnResultSchema)(spawn)).toEqual(spawn)
  expect(Schema.decodeUnknownSync(AgentConfig)(config)).toEqual(config)
  expect(Schema.is(AgentConfig)({ ...config, eventBufferSize: 0 })).toBe(false)
})

const def: ToolDefinition = {
  name: "Go",
  description: "go",
  sdk: "actions.go",
  returns: "string",
  retryable: false,
  maxOutputChars: 5,
  arguments: [{ name: "n", description: "count", optional: true, schema: { type: "integer", minimum: 1 } }],
  execute: async (_, ctx) => JSON.stringify(ctx?.input),
}

it("adapts metadata, JSON schemas and typed inputs and keeps registry snapshots stable", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const tool = toEffectTool(def)
      expect(tool).toMatchObject({ sdk: "actions.go", returns: "string", retryable: false, maxOutputChars: 5 })
      expect(toJsonTool(tool)).toEqual(new LoopRegistry([def]).toJsonTools()[0])
      expect(yield* tool.execute({ n: "2" })).toBe('{"n":2}')
      const registry = yield* makeToolRegistry()
      const before = yield* registry.snapshotLookup
      yield* registry.registerMany([tool, { ...tool, name: "Other" }])
      expect(Option.isNone(before("Go"))).toBe(true)
      expect(yield* registry.names).toEqual(["Go", "Other"])
      yield* registry.unregister("Other")
      expect(yield* registry.toJsonTools).toEqual([toJsonTool(tool)])
      yield* registry.clear
      expect(yield* registry.all).toEqual([])
    }),
  ))

it("preserves builtin permission callbacks when registering one adapted tool", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* makeToolRegistry()
      const shell = primitiveTools().find((tool) => tool.name === "Bash")!
      yield* registry.register(shell)
      const current = Option.getOrThrow(yield* registry.get(shell.name))
      expect(current.askPermission?.({ command: "rm file" })).toEqual(Option.some("rm file"))
      expect(current.askPermission?.({ command: "echo ok" })).toEqual(Option.none())
    }),
  ))

it("includes the provider's token limit in malformed argument feedback only after truncation", () => {
  const call = tc("1", def.name, {})
  call.function.arguments = '{"n":'
  const lookup = () => Option.some(toEffectTool(def))
  expect(jsonToolCallsToToolCalls([call], lookup)[0]?.parseError).not.toContain("max_tokens")
  expect(jsonToolCallsToToolCalls([call], lookup, true)[0]?.parseError).toContain("max_tokens")
})

it("uses the shared removal guard and keeps the additional disk guard", () => {
  const guarded = (command: string) => Option.isSome(legacyBashConfirm({ name: "Bash", args: { command } }))
  expect(guarded("rm file")).toBe(true)
  expect(guarded("mkfs.ext4 /dev/example")).toBe(true)
  expect(guarded("echo ok")).toBe(false)
})

it("links cancellation to both the caller signal and the executing fiber", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal>()
      const tool = toEffectTool({
        ...def,
        execute: (_, ctx) =>
          new Promise<string>((resolve) => {
            const signal = ctx!.signal!
            signal.addEventListener("abort", () => resolve("cancelled"), { once: true })
            Effect.runSync(Deferred.succeed(started, signal))
          }),
      })
      const controller = new AbortController()
      const task = yield* Effect.forkChild(tool.execute({}, { signal: controller.signal }))
      const signal = yield* Deferred.await(started)
      yield* Fiber.interrupt(task)
      expect(signal.aborted).toBe(true)
      expect(controller.signal.aborted).toBe(false)
      controller.abort(new Error("host stopped"))
      const error = yield* Effect.flip(tool.execute({}, { signal: controller.signal }))
      expect(error.message).toBe("host stopped")
    }).pipe(Effect.timeout("2 seconds")),
  ))

it("does not stringify suspension requests into successful Effect tool outputs", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const execute of [
        async () => Suspend({ prompt: "approve" }),
        async () => {
          throw Suspend({})
        },
      ]) {
        const error = yield* Effect.flip(toEffectTool({ ...def, execute }).execute({}))
        expect(error._tag).toBe("ToolExecutionError")
        expect(error.message).toContain("suspension")
      }
    }),
  ))

it("persists and removes file memory, surfacing file failures as MemoryError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gloop-effect-memory-"))
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const memory = fileMemory({ dir, file: "notes.md" })
        yield* memory.remember("first")
        yield* memory.remember("second")
        expect(yield* memory.read).toBe("first\nsecond")
        yield* memory.forget("first")
        expect(yield* memory.read).toBe("second")
        const invalid = fileMemory({ dir: join(dir, "notes.md") })
        const error = yield* Effect.flip(invalid.remember("third"))
        expect(error._tag).toBe("MemoryError")
        expect(error.op).toBe("remember")
      }),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
