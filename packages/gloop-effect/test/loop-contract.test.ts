import { describe, expect, test } from "bun:test"
import { Effect, Either } from "effect"
import { AgentLoop, createNodeIO, primitiveTools, type JsonToolCall, type Message } from "@hypen-space/gloop-loop"
import { ScriptedProvider, completeTool, echoTool, tc } from "@hypen-space/gloop-loop/testing"
import { Agent, toEffectTool } from "../src/index.js"
import { runTest, StubProviderLayer, type ScriptedResponse } from "./helpers.js"

type Result = { failed: boolean; history: ReadonlyArray<Message> }
const spawn = { summary: "child result", success: true, exitCode: 0, stdout: "", stderr: "" }
const bash = primitiveTools({
  ...createNodeIO(),
  exec: async () => ({ exitCode: 7, stdout: "", stderr: "check failed" }),
}).find(t => t.name === "Bash")!
const engines: Record<string, (script: ScriptedResponse[]) => Promise<Result>> = {
  async loop(script) {
    const agent = new AgentLoop({
      provider: new ScriptedProvider(
        script.map((r) => ({ ...r, text: r.chunks.join(""), toolCalls: r.toolCalls && [...r.toolCalls] })),
      ),
      model: "test",
      tools: [completeTool, echoTool, bash],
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
  effect(script) {
    return runTest(
      Effect.gen(function* () {
        const agent = yield* Agent.make({
          model: "test",
          tools: [echoTool, completeTool, bash].map(toEffectTool),
          classifySpawn: (c) => (c.args.text === "spawn" ? "task" : null),
          spawn: () => Effect.succeed(spawn),
        })
        const outcome = yield* Effect.either(agent.sendSync("go"))
        const history = yield* agent.conversation.getHistory
        yield* agent.stop
        return { failed: Either.isLeft(outcome), history }
      }),
      StubProviderLayer(script),
    )
  },
}
for (const [name, run] of Object.entries(engines))
  describe(name, () => {
    test("a nonzero command exit defers a batched completion for review", async () => {
      const result = await run([
        { chunks: [], toolCalls: [
          tc("a", "Bash", { command: "exit 7" }),
          tc("b", "CompleteTask", { summary: "passed" }),
        ] },
        { chunks: ["reviewed"] },
      ])
      expect(result.failed).toBe(false)
      expect(result.history.at(-1)?.content).toBe("reviewed")
      expect(result.history.find(m => m.toolCallId === "b")?.content).toContain("deferred")
    })
    test("disabled built-ins produce unknown-tool results without calling the host", async () => {
      const result = await run([
        { chunks: [], toolCalls: [tc("a", "ManageContext", {}), tc("b", "AskUser", { question: "?" })] },
        { chunks: ["recovered"] },
      ])
      expect(result.failed).toBe(false)
      expect(result.history.filter(m => m.role === "tool").map(m => m.content)).toEqual([
        "Error: Unknown tool: ManageContext", "Error: Unknown tool: AskUser",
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
  })
