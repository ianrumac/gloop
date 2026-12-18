// Wrangler runs this entry point locally in CI. The application example
// already asserts the read, approval pause and continuation on a new actor.
import example from "./index.js";
import { AgentLoop, createDynamicWorkerExecutor, type DynamicWorkerLoader } from "@hypen-space/gloop-loop/core";
import { ScriptedProvider, tc } from "@hypen-space/gloop-loop/testing";

export default {
  async fetch(request: Request, env: { LOADER: DynamicWorkerLoader }) {
    const response = await example.fetch(request, env);
    if (!response.ok) throw new Error("Approval example failed");
    const calls: string[] = [];
    const snippets = [
      'console.log("start"); globalThis.previous = 1; return await drafts.read("A")',
      "return [typeof globalThis.previous, typeof globalThis.LOADER]",
      'await drafts.read("B"); return await drafts.read("over budget")',
      'await new Promise(r => setTimeout(r, 2000)); return await drafts.read("late")',
      'return await drafts.read("C")',
    ];
    const provider = new ScriptedProvider([
      ...snippets.map((code, i) => ({
        toolCalls: [tc(String(i), "RunCode", { code })],
      })),
      { text: "finished" },
    ]);
    const agent = new AgentLoop({
      provider,
      model: "fixture",
      tools: [
        {
          name: "Read",
          sdk: "drafts.read",
          description: "Read draft",
          arguments: [{ name: "id", description: "Draft ID" }],
          execute: async ({ id }) => {
            calls.push(id!);
            return id!;
          },
        },
      ],
      codeMode: {
        executor: createDynamicWorkerExecutor(env.LOADER),
        maxCalls: 1,
        timeoutMs: 500,
        throwOnFailure: true,
      },
    });
    try {
      await agent.sendSync("run");
      const outputs = agent
        .snapshot()
        .history.filter((m) => m.role === "tool")
        .map((m) => m.content);
      if (
        outputs[0] !== "start\nA" ||
        outputs[1] !== '["undefined","undefined"]' ||
        !outputs[2]?.includes("limit of 1") ||
        !outputs[3]?.includes("timed out") ||
        outputs[4] !== "C" ||
        calls.join() !== "A,B,C"
      ) {
        throw new Error(JSON.stringify({ outputs, calls }));
      }
      return new Response("worker smoke passed");
    } finally {
      await agent.stop();
    }
  },
};
