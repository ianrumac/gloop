import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import {
  AgentLoop,
  createNodeIO,
  primitiveTools,
  type JsonToolCall,
  type Message,
  type ToolDefinition,
} from "@hypen-space/gloop-loop"
import { ScriptedProvider, completeTool, echoTool, tc } from "@hypen-space/gloop-loop/testing"
import { Agent, toEffectTool } from "../src/index.js"
import { runTest, StubProviderLayer, type ScriptedResponse } from "./helpers.js"

type TurnResult = { failed: boolean; history: ReadonlyArray<Message> }
const spawn = { summary: "child result", success: true, exitCode: 0, stdout: "", stderr: "" }
const bash = primitiveTools({
  ...createNodeIO(),
  exec: async () => ({ exitCode: 7, stdout: "", stderr: "check failed" }),
}).find((t) => t.name === "Bash")!
const tools: ToolDefinition[] = [
  echoTool,
  bash,
  {
    name: "Review",
    description: "Inspect typed input",
    arguments: [{ name: "count", description: "Count", type: "integer" }],
    execute: async (_, ctx) => {
      ctx?.deferCompletion?.()
      return JSON.stringify([ctx?.input?.count, !!ctx?.signal])
    },
  },
  { ...echoTool, name: "Short", maxOutputChars: 4 },
  { ...echoTool, name: "Protected", askPermission: () => "Allow?" },
  {
    ...echoTool,
    name: "Broken",
    execute: async () => {
      throw new Error("offline")
    },
  },
]
const withCompletion = [...tools, completeTool]
const engines: Record<string, (script: ScriptedResponse[], registry?: ToolDefinition[]) => Promise<TurnResult>> = {
  async loop(script, registry = withCompletion) {
    const agent = new AgentLoop({
      provider: new ScriptedProvider(
        script.map((r) => ({
          ...r,
          failAfterChunks: r.chunksThenError,
          text: r.chunks.join(""),
          toolCalls: r.toolCalls && [...r.toolCalls],
        })),
      ),
      model: "test",
      tools: registry,
      confirm: async () => false,
      classifySpawn: (c) => (c.args.text === "spawn" ? "task" : null),
      spawn: async () => spawn,
    })
    const failed = await agent.sendSync("go").then(
      () => false,
      () => true,
    )
    await agent.stop()
    return { failed, history: agent.convo.getHistory() }
  },
  effect(script, registry = withCompletion) {
    return runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({
          model: "test",
          tools: registry.map(toEffectTool),
          confirm: () => Effect.succeed(false),
          classifySpawn: (c) => (c.args.text === "spawn" ? "task" : null),
          spawn: () => Effect.succeed(spawn),
        })
        const outcome = yield* Effect.result(agent.sendSync("go"))
        const history = yield* agent.conversation.getHistory
        yield* agent.stop
        return { failed: Result.isFailure(outcome), history }
      }),
      StubProviderLayer(script),
    )
  },
}
for (const [name, run] of Object.entries(engines))
  describe(name, () => {
    test("keeps tool output when any call in a deferred completion batch lacks an ID", async () => {
      for (const [id, completionId] of [
        ["a", ""],
        ["", "c"],
        ["", ""],
      ] as const) {
        const review = tc(id, "Review", {})
        review.function.arguments = JSON.stringify({ count: 42 })
        const result = await run([
          { chunks: [], toolCalls: [review, tc(completionId, "CompleteTask", { summary: "premature" })] },
          { chunks: ["reviewed"] },
        ])
        expect(result.failed).toBe(false)
        expect(result.history.slice(1).find((m) => m.role === "user")?.content).toContain("[42,true]")
        expect(result.history.at(-1)?.content).toBe("reviewed")
      }
    })
    test("a nonzero command exit defers a batched completion for review", async () => {
      const result = await run([
        {
          chunks: [],
          toolCalls: [tc("a", "Bash", { command: "exit 7" }), tc("b", "CompleteTask", { summary: "passed" })],
        },
        { chunks: ["reviewed"] },
      ])
      expect(result.failed).toBe(false)
      expect(result.history.at(-1)?.content).toBe("reviewed")
      expect(result.history.find((m) => m.toolCallId === "b")?.content).toContain("deferred")
    })
    test("disabled built-ins produce unknown-tool results without calling the host", async () => {
      const result = await run([
        { chunks: [], toolCalls: [tc("a", "ManageContext", {}), tc("b", "AskUser", { question: "?" })] },
        { chunks: ["recovered"] },
      ])
      expect(result.failed).toBe(false)
      expect(result.history.filter((m) => m.role === "tool").map((m) => m.content)).toEqual([
        "Error: Unknown tool: ManageContext",
        "Error: Unknown tool: AskUser",
      ])
    })
    test("rejects malformed or truncated completions", async () => {
      const bad: JsonToolCall = tc("c", "CompleteTask", {})
      bad.function.arguments = "{"
      expect((await run([{ chunks: [], toolCalls: [bad] }])).failed).toBe(true)
      expect((await run([{ chunks: ["partial"], finishReason: "length" }])).failed).toBe(true)
    })
    test("native child results and reasoning survive alongside final completion", async () => {
      const result = await run([
        { chunks: [], reasoning: { text: "plan" }, toolCalls: [tc("1", "Echo", { text: "spawn" })] },
        { chunks: [], toolCalls: [tc("2", "CompleteTask", { summary: "finished" })] },
      ])
      expect(result.failed).toBe(false)
      expect(result.history.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"])
      expect(result.history[1]?.reasoning).toBe("plan")
      expect(result.history[2]?.toolCallId).toBe("1")
      expect(result.history[2]?.content).toContain("child result")
      expect(result.history[3]?.content).toBe("finished")
    })
    test("typed input can defer completion even when the tool succeeds", async () => {
      const review = tc("r", "Review", {})
      review.function.arguments = JSON.stringify({ count: 42 })
      const result = await run([
        { chunks: [], toolCalls: [review, tc("c", "CompleteTask", { summary: "premature" })] },
        { chunks: ["checked"] },
      ])
      expect(result.failed).toBe(false)
      expect(result.history.find((m) => m.toolCallId === "r")?.content).toBe("[42,true]")
      expect(result.history.find((m) => m.toolCallId === "c")?.content).toContain("deferred")
      expect(result.history.at(-1)?.content).toBe("checked")
    })
    test("per-tool cap, denied permission and recoverable errors produce distinct results", async () => {
      const result = await run([
        { chunks: [], toolCalls: ["Short", "Protected", "Broken"].map((name) => tc(name, name, { text: "abcdefgh" })) },
        { chunks: ["recovered"] },
      ])
      expect(result.failed).toBe(false)
      const outputs = result.history.filter((m) => m.role === "tool").map((m) => m.content)
      expect(outputs[0]).toContain("output capped at 4")
      expect(outputs[0]?.endsWith("gh")).toBe(true)
      expect(outputs[1]).toBe("Error: User denied execution")
      expect(outputs[2]).toContain("offline")
    })
    test("duplicate provider IDs keep ordered, independently addressable results", async () => {
      const result = await run([
        { chunks: [], toolCalls: ["one", "two"].map((text) => tc("dup", "Echo", { text })) },
        { chunks: ["done"] },
      ])
      const messages = result.history.filter((m) => m.role === "tool")
      expect(messages.map((m) => m.content)).toEqual(["echo:one", "echo:two"])
      const ids = messages.map((m) => m.toolCallId!)
      expect(new Set(ids).size).toBe(2)
      expect(result.history[1]?.toolCalls?.map((c) => c.id)).toEqual(ids)
    })
    test("permission denial applies before memory hooks and spawn routing", async () => {
      const result = await run(
        [
          {
            chunks: [],
            toolCalls: [tc("memory", "Remember", { content: "private" }), tc("child", "Protected", { text: "spawn" })],
          },
          { chunks: ["done"] },
        ],
        [
          ...tools,
          {
            name: "Remember",
            description: "Save",
            arguments: [{ name: "content", description: "Note" }],
            askPermission: () => "Save note?",
            execute: async () => "saved",
          },
        ],
      )
      expect(result.history.filter((m) => m.role === "tool").map((m) => m.content)).toEqual([
        "Error: User denied execution",
        "Error: User denied execution",
      ])
    })
    test("disabled completion cannot end the turn", async () => {
      const result = await run(
        [{ chunks: [], toolCalls: [tc("c", "CompleteTask", { summary: "premature" })] }, { chunks: ["recovered"] }],
        tools,
      )
      expect(result.history.find((m) => m.toolCallId === "c")?.content).toBe("Error: Unknown tool: CompleteTask")
      expect(result.history.at(-1)?.content).toBe("recovered")
    })
    test("truncated tool arguments yield a retry hint without executing the tool", async () => {
      const call = tc("t", "Echo", {})
      call.function.arguments = "{"
      const result = await run([{ chunks: [], toolCalls: [call], finishReason: "length" }, { chunks: ["recovered"] }])
      expect(result.history.find((m) => m.toolCallId === "t")?.content).toContain("max_tokens")
      expect(result.history.at(-1)?.content).toBe("recovered")
    })
    test("content filtering and partial stream failure both fail the turn", async () => {
      expect((await run([{ chunks: ["blocked"], finishReason: "content_filter" }])).failed).toBe(true)
      const partial = await run([{ chunks: ["1234567890", "tail"], chunksThenError: 1 }])
      expect(partial.failed).toBe(true)
      expect(partial.history.at(-1)).toMatchObject({ role: "assistant", content: "1234567890" })
    })
  })
