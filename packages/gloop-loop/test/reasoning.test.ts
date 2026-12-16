/**
 * Reasoning: the effort option goes out, the model's reasoning comes back,
 * is kept on the assistant message, survives the event log, and is sent to
 * the model again with later requests — checked on the wire against a local
 * OpenAI-compatible server.
 */

import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { OpenRouterProvider, mergeReasoningDetails } from "../src/ai/provider.js";
import { AgentLoop } from "../src/agent.js";
import { MemoryEventStore } from "../src/log.js";
import { ScriptedProvider, tc, echoTool } from "./mock-provider.js";
import type { ReasoningDetail } from "../src/ai/types.js";

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const bodies: Array<Record<string, any>> = [];

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Record<string, any>;
      bodies.push(body);
      const last = body.messages.at(-1);
      if (!body.stream) {
        return Response.json({
          id: "c1", object: "chat.completion", created: 1, model: "m",
          choices: [{
            index: 0,
            message: { role: "assistant", content: "42", refusal: null, reasoning: "six times seven", reasoning_details: [{ type: "reasoning.text", text: "six times seven", signature: "sig", index: 0 }] },
            finish_reason: "stop", logprobs: null,
          }],
        });
      }
      // After the tool result: a plain answer.
      const sse = last.role === "tool"
        ? chunk({ content: "done" }) + chunk({}, "stop")
        // First: think (in pieces, signature last), then call a tool — no text.
        : chunk({ reasoning: "I should ", reasoning_details: [{ type: "reasoning.text", text: "I should ", index: 0, format: "anthropic-claude-v1" }] }) +
          chunk({ reasoning: "echo.", reasoning_details: [{ type: "reasoning.text", text: "echo.", index: 0 }] }) +
          chunk({ reasoning_details: [{ type: "reasoning.text", signature: "sig-abc", index: 0 }] }) +
          chunk({ reasoning_details: [{ type: "reasoning.encrypted", data: "opaque", index: 1 }] }) +
          chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Echo", arguments: '{"text":"hi"}' } }] }) +
          chunk({}, "tool_calls");
      return new Response(sse + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  baseUrl = `http://localhost:${server.port}/v1`;
});

afterAll(() => server.stop(true));

const THOUGHT: ReasoningDetail[] = [
  { type: "reasoning.text", text: "I should echo.", index: 0, format: "anthropic-claude-v1", signature: "sig-abc" },
  { type: "reasoning.encrypted", data: "opaque", index: 1 },
];

describe("mergeReasoningDetails", () => {
  test("stitches fragments by type and index", () => {
    const acc: ReasoningDetail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "a", index: 0 }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "b", index: 0 }, { type: "reasoning.summary", summary: "s", index: 0 }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "c", index: 1 }, { type: "reasoning.text", signature: "x", index: 0 }, null]);
    expect(acc).toEqual([
      { type: "reasoning.text", text: "ab", index: 0, signature: "x" },
      { type: "reasoning.summary", summary: "s", index: 0 },
      { type: "reasoning.text", text: "c", index: 1 },
    ]);
  });
});

describe("reasoning on the wire", () => {
  test("effort is sent; streamed reasoning is kept and sent back next to the tool call", async () => {
    bodies.length = 0;
    const store = new MemoryEventStore();
    const agent = new AgentLoop({
      provider: new OpenRouterProvider({ apiKey: "k", baseUrl }),
      model: "m",
      tools: [echoTool],
      reasoning: { effort: "high" },
      store,
    });
    const responses: Array<string | undefined> = [];
    agent.on("llm_response", (e) => { responses.push(e.reasoning); });
    await agent.sendSync("go");

    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.reasoning).toEqual({ effort: "high" });
    expect(bodies[1]!.reasoning).toEqual({ effort: "high" });

    // The second request carries the assistant's tool call WITH its reasoning.
    const assistant = bodies[1]!.messages.find((m: any) => m.role === "assistant");
    expect(assistant.tool_calls).toHaveLength(1);
    expect(assistant.reasoning_details).toEqual(THOUGHT);

    expect(agent.convo.getHistory()[1]).toMatchObject({ role: "assistant", content: "", reasoningDetails: THOUGHT });
    expect(responses).toEqual(["I should echo.", undefined]);

    // …and it survives the log: a resumed agent sends it again.
    await agent.stop();
    const resumed = await AgentLoop.resume({ provider: new OpenRouterProvider({ apiKey: "k", baseUrl }), model: "m", tools: [echoTool], store });
    expect(resumed.convo.getHistory()[1]).toMatchObject({ role: "assistant", reasoningDetails: THOUGHT });
    await resumed.stop();
  });

  test("without the option no reasoning field is sent; setReasoning changes it", async () => {
    bodies.length = 0;
    const agent = new AgentLoop({ provider: new OpenRouterProvider({ apiKey: "k", baseUrl }), model: "m", tools: [echoTool] });
    await agent.sendSync("go");
    expect("reasoning" in bodies[0]!).toBe(false);
    agent.setReasoning({ effort: "low" });
    await agent.sendSync("again");
    expect(bodies.at(-1)!.reasoning).toEqual({ effort: "low" });
    await agent.stop();
  });

  test("complete() returns reasoning", async () => {
    const r = await new OpenRouterProvider({ apiKey: "k", baseUrl }).complete({ model: "m", messages: [{ role: "user", content: "6*7" }], reasoning: { effort: "low" } });
    expect(r.reasoning).toEqual({ text: "six times seven", details: [{ type: "reasoning.text", text: "six times seven", signature: "sig", index: 0 }] });
  });
});

test("reasoning that comes with text stays on that message when tool calls are merged in", async () => {
  const details: ReasoningDetail[] = [{ type: "reasoning.text", text: "thinking", index: 0 }];
  const provider = new ScriptedProvider([
    { text: "Let me check.", toolCalls: [tc("c1", "Echo", { text: "x" })], reasoning: { text: "thinking", details } },
    { text: "done", reasoning: { text: "plain only" } },
  ]);
  const agent = new AgentLoop({ provider, model: "m", tools: [echoTool] });
  await agent.sendSync("go");
  const [, first, , last] = agent.convo.getHistory();
  expect(first).toMatchObject({ role: "assistant", content: "Let me check.", reasoningDetails: details });
  expect(first!.toolCalls).toHaveLength(1);
  expect(last).toEqual({ role: "assistant", content: "done", reasoning: "plain only" });
  // What the provider is handed on the second call includes it.
  expect(provider.calls[1]!.messages.find((m) => m.role === "assistant")!.reasoningDetails).toEqual(details);
  await agent.stop();
});
