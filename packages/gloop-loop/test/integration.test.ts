/**
 * Integration test — runs a real agent loop against a live LLM via OpenRouter.
 *
 * The agent is pointed at the pizza-delivery project (tests/src/pizza-delivery.ts)
 * which has bugs that cause several test failures.  The agent must read the
 * code, diagnose the bugs, fix them, and verify with `bun test`.
 *
 * After the test, the original file is restored from memory (no git).
 *
 * Requires OPENROUTER_API_KEY in environment. Skipped otherwise.
 * Run with: GLOOP_LIVE_TEST=1 bun test test/integration.test.ts
 */

import { test, expect, describe } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AgentLoop, type AgentEvent } from "../src/agent.js";
import { OpenRouterProvider } from "../src/ai/provider.js";
import { createNodeIO } from "../src/defaults/io.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const API_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.GLOOP_TEST_MODEL ?? "moonshotai/kimi-k3.1-pro";
const TIMEOUT = 180_000; // 3 minutes — real LLM + tool calls

// Paths relative to repo root
const PIZZA_DIR = resolve(import.meta.dir, "../../../tests");
const SOURCE_FILE = resolve(PIZZA_DIR, "src/pizza-delivery.ts");
const TEST_FILE = resolve(PIZZA_DIR, "src/pizza-delivery.test.ts");

// ---------------------------------------------------------------------------
// Integration tests
// ---------------------------------------------------------------------------

describe("integration — pizza delivery", () => {
  if (process.env.GLOOP_LIVE_TEST !== "1" || !API_KEY) {
    test.skip("requires GLOOP_LIVE_TEST=1 and OPENROUTER_API_KEY", () => {});
    return;
  }

  test(
    "agent fixes pizza-delivery.ts bugs and tests pass",
    async () => {
      const io = createNodeIO();

      // 1. Remember the original file content before the agent touches it
      const originalSource = await readFile(SOURCE_FILE, "utf-8");

      // 2. Verify tests currently fail (sanity check)
      const beforeResult = await io.exec(
        `cd ${PIZZA_DIR} && bun test src/pizza-delivery.test.ts 2>&1`,
        30_000,
      );
      expect(beforeResult.exitCode).not.toBe(0);

      // 3. Build the actor
      const provider = new OpenRouterProvider({ apiKey: API_KEY! });
      const agent = new AgentLoop({
        provider,
        model: MODEL,
        system:
          "You are a precise bug-fixing assistant. " +
          "Read the failing tests, trace failures to root causes in the source, fix only what's broken, " +
          "and verify your fix by running the tests. Be surgical — minimal changes only. " +
          "Do NOT modify test files. Always use ABSOLUTE file paths. " +
          "When done, ALWAYS call the CompleteTask tool with a summary.",
        io,
        // The library default (256k) equals some endpoints' TOTAL context
        // window, which makes OpenRouter reject input+output > context.
        // 32k completion tokens is plenty for this task.
        maxTokens: 32_000,
        // Non-interactive: auto-approve any confirmations.
        confirm: async () => true,
      });

      // Stream assistant text to stderr so the test log shows agent activity.
      agent.onEvent((event: AgentEvent) => {
        if (event.type === "stream_chunk") process.stderr.write(event.text);
        else if (event.type === "stream_done") process.stderr.write("\n");
        else if (event.type === "tool_start") process.stderr.write(`  [${event.name}] ${event.preview}\n`);
        else if (event.type === "tool_done") {
          process.stderr.write(`  [${event.name}] ${event.ok ? "done" : `error: ${event.output.slice(0, 100)}`}\n`);
        }
        // Why a turn stopped is the first question when this test fails —
        // an empty model response ends the loop with no other trace.
        else if (event.type === "llm_response") {
          process.stderr.write(`  [llm] finish=${event.finishReason} text=${event.text.length}ch toolCalls=${event.toolCalls.length}\n`);
        } else if (event.type === "error" || event.type === "fatal") {
          process.stderr.write(`  [${event.type}] ${event.error.message}\n`);
        } else if (event.type === "turn_end") {
          process.stderr.write(`  [turn_end] ${event.status}\n`);
        }
      });

      try {
        // 4. Drive one turn through the actor and wait for it to terminate.
        await agent.sendSync(
          `The project at ${PIZZA_DIR} has failing tests. Run \`cd ${PIZZA_DIR} && bun test src/pizza-delivery.test.ts\` ` +
          `to see the failures, then read ${SOURCE_FILE} to find and fix the bugs. ` +
          `The test file is at ${TEST_FILE} — do NOT modify it. ` +
          `After fixing, run the tests again to verify, then call CompleteTask.`,
        );

        // 5. Run tests independently to confirm the fix
        const afterResult = await io.exec(
          `cd ${PIZZA_DIR} && bun test src/pizza-delivery.test.ts 2>&1`,
          30_000,
        );

        expect(afterResult.exitCode).toBe(0);
        expect(afterResult.stdout + afterResult.stderr).toMatch(/\bpass\b/i);
      } finally {
        await agent.stop();
        // 6. Restore original (broken) file — no git, just rewrite from memory
        await writeFile(SOURCE_FILE, originalSource, "utf-8");
      }
    },
    TIMEOUT,
  );
});
