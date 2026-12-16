import { test, expect, describe } from "bun:test";
import { AgentLoop } from "../src/agent.js";
import { formatTranscript, formatTranscriptFromJsonl } from "../src/transcript.js";
import { ScriptedProvider, tc, echoTool, completeTool } from "./mock-provider.js";

describe("formatTranscript", () => {
  test("a code-mode session reads as messages, code, nested calls and results", async () => {
    const boom = { name: "Boom", description: "b", arguments: [], execute: async () => { throw new Error("kaboom"); } };
    const agent = new AgentLoop({
      provider: new ScriptedProvider([
        { text: "Let me look.", toolCalls: [tc("c1", "RunCode", { code: `const a = await tools.Echo("hi");\ntry { await tools.Boom(); } catch {}\nreturn a;` })] },
        { toolCalls: [tc("c2", "CompleteTask", { summary: "all done" })] },
      ]),
      model: "m",
      tools: [echoTool, boom, completeTool],
      codeMode: { throwOnFailure: true },
    });
    await agent.sendSync("say hi");
    const text = formatTranscript(agent.log.events());
    expect(text).toBe([
      "── say hi",
      "assistant: Let me look.",
      "→ RunCode:",
      '    const a = await tools.Echo("hi");',
      "    try { await tools.Boom(); } catch {}",
      "    return a;",
      '  → Echo("hi")',
      "  → Boom()",
      "  ✗ Boom: kaboom",
      "  = echo:hi",
      "done: all done",
    ].join("\n"));
    await agent.stop();
  });

  test("keeps the end when over maxChars; clips long pieces", () => {
    const events = Array.from({ length: 50 }, (_, i) => ({ type: "llm_response", text: `line ${i} ${"x".repeat(30)}`, toolCalls: [], finishReason: "stop" }));
    const text = formatTranscript(events, { maxChars: 200 });
    expect(text.startsWith("… [")).toBe(true);
    expect(text.endsWith(`line 49 ${"x".repeat(30)}`)).toBe(true);
    expect(text.length).toBeLessThan(280);
    expect(formatTranscript([{ type: "llm_response", text: "y".repeat(50) }], { clip: 10 })).toBe(`assistant: ${"y".repeat(10)} … [+40 chars]`);
  });

  test("from JSONL, skipping a half-written last line", () => {
    const jsonl = [
      JSON.stringify({ type: "turn_start", message: { role: "user", content: "count files" }, seq: 1 }),
      JSON.stringify({ type: "tool_start", id: "t1", name: "Bash", preview: '"ls"' }),
      JSON.stringify({ type: "tool_done", id: "t1", name: "Bash", ok: true, output: "ok" }),
      JSON.stringify({ type: "error", error: { name: "Error", message: "provider down\nstack" } }),
      '{"type":"llm_resp',
    ].join("\n");
    expect(formatTranscriptFromJsonl(jsonl)).toBe('── count files\n→ Bash("ls")\nerror: provider down');
  });
});
