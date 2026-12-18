// Local smoke test. Both the provider and the two application tools are
// fixtures. Wrangler executes the snippets in real separate workerd isolates.
import {
  AgentLoop,
  MemoryEventStore,
  Suspend,
  createDynamicWorkerExecutor,
  type DynamicWorkerLoader,
  type ToolDefinition,
} from "@hypen-space/gloop-loop/core";
import { ScriptedProvider, tc } from "@hypen-space/gloop-loop/testing";

const tools: ToolDefinition[] = [
  {
    name: "Read",
    sdk: "drafts.read",
    description: "Read a draft",
    arguments: [{ name: "id", description: "Draft ID" }],
    execute: async ({ id }) => "draft " + id,
  },
  {
    name: "Publish",
    sdk: "drafts.publish",
    description: "Request publication",
    arguments: [{ name: "id", description: "Draft ID" }],
    execute: ({ id }) => Suspend({ kind: "approval", id }),
  },
];

export default {
  async fetch(_request: Request, env: { LOADER: DynamicWorkerLoader }) {
    const store = new MemoryEventStore();
    const codeMode = {
      executor: createDynamicWorkerExecutor(env.LOADER),
      maxCalls: 5,
      timeoutMs: 2000,
      throwOnFailure: true,
    };
    const provider = new ScriptedProvider([
      { toolCalls: [tc("read", "RunCode", { code: 'return await drafts.read("A")' })] },
      { toolCalls: [tc("publish", "RunCode", { code: 'await drafts.publish("A"); return "unreachable"' })] },
    ]);
    const first = new AgentLoop({ tools, codeMode, store, model: "fixture", provider });
    await first.sendSync("Read and publish draft A");
    const card = first.pendingCall;
    await first.stop();
    if (!card) throw new Error("Missing approval card");

    // In production the next request can arrive hours later. Pass the same
    // durable store and re-register tools, including any loaded by search.
    const next = await AgentLoop.resume({
      tools,
      codeMode,
      store,
      model: "fixture",
      provider: new ScriptedProvider([{ text: "Draft A is unchanged." }]),
    });
    await next.resolvePending(card.callId, "declined, nothing changed");
    await next.stop();
    const history = next.snapshot().history;
    const results = history.filter((m) => m.role === "tool").map((m) => m.content);
    if (results[0] !== "draft A" || results[1] !== "declined, nothing changed") {
      throw new Error("Unexpected RPC or continuation result");
    }
    return Response.json({ card: card.payload, results, answer: history.at(-1)?.content });
  },
};
