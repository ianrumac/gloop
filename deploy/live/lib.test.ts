import { describe, expect, test } from "bun:test";
import { backoffMs, chooseModel, countToolStarts, hitCallLimit, idleDelayMs, lastPromptTokens, shouldRotate, fromSessionEvent, keepFromStreamFile, redact, shouldRevert, splitLines, toStreamEvent, truncate } from "./lib.ts";

describe("redact", () => {
  test("scrubs known secrets and key shapes", () => {
    const out = redact("key=supersecretvalue123 and sk-or-v1-abcdefghijklmnopqrstuvwxyz0123", ["supersecretvalue123"]);
    expect(out).not.toContain("supersecretvalue123");
    expect(out).not.toContain("sk-or-v1-");
    expect(out.match(/\[redacted\]/g)?.length).toBe(2);
  });
  test("ignores short secrets", () => {
    expect(redact("abc def", ["abc"])).toBe("abc def");
  });
});

describe("toStreamEvent", () => {
  test("maps known headless events", () => {
    const ev = toStreamEvent(JSON.stringify({ ts: 5, type: "tool_start", name: "Bash", preview: "ls -la" }));
    expect(ev).toEqual({ ts: 5, type: "tool_start", name: "Bash", text: "ls -la" });
  });
  test("keeps unknown events as JSON", () => {
    const ev = toStreamEvent(JSON.stringify({ ts: 1, type: "dream", about: "sheep" }));
    expect(ev?.type).toBe("dream");
    expect(ev?.text).toBe('{"about":"sheep"}');
  });
  test("non-JSON lines become raw events", () => {
    expect(toStreamEvent("hello")?.type).toBe("raw");
    expect(toStreamEvent("   ")).toBeNull();
  });
  test("redacts and truncates", () => {
    const ev = toStreamEvent(JSON.stringify({ type: "tool_done", output: "TOKEN=hunter2hunter2 " + "x".repeat(10_000) }), ["hunter2hunter2"]);
    expect(ev!.text).not.toContain("hunter2hunter2");
    expect(ev!.text.length).toBeLessThan(4100);
  });
});

test("truncate keeps head and tail", () => {
  const s = "a".repeat(50) + "b".repeat(50);
  const t = truncate(s, 20);
  expect(t.startsWith("a")).toBe(true);
  expect(t.endsWith("b")).toBe(true);
});

test("splitLines keeps the partial line", () => {
  expect(splitLines("a\nb\nc")).toEqual({ lines: ["a", "b"], rest: "c" });
  expect(splitLines("a\n")).toEqual({ lines: ["a"], rest: "" });
});

describe("shouldRevert", () => {
  const fastFail = { exitCode: 1, durationMs: 1000 };
  test("reverts after three fast failures with a changed harness", () => {
    expect(shouldRevert([fastFail, fastFail, fastFail], true)).toBe(true);
  });
  test("never reverts an unchanged harness", () => {
    expect(shouldRevert([fastFail, fastFail, fastFail], false)).toBe(false);
  });
  test("slow failures or reboots do not count", () => {
    expect(shouldRevert([fastFail, fastFail, { exitCode: 1, durationMs: 120_000 }], true)).toBe(false);
    expect(shouldRevert([fastFail, fastFail, { exitCode: 75, durationMs: 10 }], true)).toBe(false);
  });
});

test("idle delay grows to hourly and resets at zero", () => {
  expect(idleDelayMs(0)).toBe(2000);
  expect(idleDelayMs(1)).toBe(60_000);
  expect(idleDelayMs(2)).toBe(300_000);
  expect(idleDelayMs(3)).toBe(1_800_000);
  expect(idleDelayMs(4)).toBe(3_600_000);
  expect(idleDelayMs(99)).toBe(3_600_000);
});

test("countToolStarts", () => {
  const chunk = [
    JSON.stringify({ type: "assistant", content: "hi" }),
    JSON.stringify({ type: "tool_start", name: "Bash" }),
    JSON.stringify({ type: "tool_done", name: "Bash" }),
    JSON.stringify({ type: "tool_start", name: "ReadFile" }),
  ].join("\n");
  expect(countToolStarts(chunk)).toBe(2);
  const compactOnly = [
    JSON.stringify({ type: "tool_start", name: "ManageContext", preview: "auto-compacting at ~247976 tokens" }),
    JSON.stringify({ type: "assistant", content: "Rest state holds" }),
  ].join("\n");
  expect(countToolStarts(compactOnly)).toBe(0);
  expect(countToolStarts("")).toBe(0);
});

test("hitCallLimit spots the per-turn limit and nothing else", () => {
  expect(hitCallLimit(JSON.stringify({ type: "error", message: "Agent loop exceeded 100 LLM calls in a single turn — aborting to prevent a runaway loop" }))).toBe(true);
  expect(hitCallLimit(JSON.stringify({ type: "error", message: "No API key in the Authorization header" }))).toBe(false);
});

test("lastPromptTokens takes the latest call", () => {
  const tail = ['{"type":"llm_response","usage":{"promptTokens":100}}', '{"type":"llm_response","usage":{"promptTokens":250}}'].join("\n");
  expect(lastPromptTokens(tail)).toBe(250);
  expect(lastPromptTokens("nothing")).toBeNull();
});

test("shouldRotate", () => {
  const limits = { maxPromptTokens: 200_000, maxLogBytes: 200e6 };
  expect(shouldRotate({ promptTokens: 150_000, logBytes: 1e6 }, limits)).toBeNull();
  expect(shouldRotate({ promptTokens: 1_048_253, logBytes: 1e6 }, limits)).toBe("context");
  expect(shouldRotate({ promptTokens: null, logBytes: 863e6 }, limits)).toBe("log");
});

test("backoff grows and caps", () => {
  expect(backoffMs(0)).toBe(2000);
  expect(backoffMs(1)).toBe(5000);
  expect(backoffMs(3)).toBe(20000);
  expect(backoffMs(50)).toBe(1_800_000);
});

describe("chooseModel", () => {
  const allowed = ["a/one", "b/two"];
  test("honours an allowed agent choice", () => {
    expect(chooseModel(allowed, "b/two", 0)).toBe("b/two");
  });
  test("ignores a disallowed choice", () => {
    expect(chooseModel(allowed, "evil/expensive", 0)).toBe("a/one");
  });
  test("falls back after repeated failures", () => {
    expect(chooseModel(allowed, null, 1)).toBe("a/one");
    expect(chooseModel(allowed, null, 2)).toBe("b/two");
  });
});

describe("fromSessionEvent", () => {
  test("assistant message with reasoning gives thinking then text", () => {
    const evs = fromSessionEvent(JSON.stringify({ type: "assistant_message", ts: 1, content: "Hello", reasoningDetails: [{ type: "reasoning.text", text: "hmm" }] }));
    expect(evs.map((e) => e.type)).toEqual(["thinking", "assistant"]);
    expect(evs[0]!.text).toBe("hmm");
  });
  test("tool start shows the full command", () => {
    const [ev] = fromSessionEvent(JSON.stringify({ type: "tool_start", name: "Bash", args: { command: "ls -la /very/long/path" }, preview: "\"ls -la /very...\"" }));
    expect(ev).toMatchObject({ type: "tool_start", name: "Bash", text: "ls -la /very/long/path" });
  });
  test("patches show the diff", () => {
    const [ev] = fromSessionEvent(JSON.stringify({ type: "tool_start", name: "Patch_file", args: { patch: "--- a\n+++ b" } }));
    expect(ev!.text).toBe("--- a\n+++ b");
  });
  test("file tools show path then content", () => {
    const [ev] = fromSessionEvent(JSON.stringify({ type: "tool_start", name: "WriteFile", args: { path: "a.ts", content: "x = 1" } }));
    expect(ev!.text).toBe("a.ts\nx = 1");
  });
  test("tool output, memory, tools", () => {
    expect(fromSessionEvent(JSON.stringify({ type: "tool_message", content: "out" }))[0]).toMatchObject({ type: "tool_output", text: "out" });
    expect(fromSessionEvent(JSON.stringify({ type: "memory", op: "remember", content: "x" }))[0]!.type).toBe("remember");
    expect(fromSessionEvent(JSON.stringify({ type: "tools_changed", names: ["A", "B"] }))[0]!.text).toBe("A, B");
  });
  test("drops bookkeeping and successful tool_done", () => {
    expect(fromSessionEvent(JSON.stringify({ type: "llm_request" }))).toEqual([]);
    expect(fromSessionEvent(JSON.stringify({ type: "tool_done", ok: true }))).toEqual([]);
    expect(fromSessionEvent("garbage")).toEqual([]);
  });
});

test("keepFromStreamFile", () => {
  expect(keepFromStreamFile("sup_commit")).toBe(true);
  expect(keepFromStreamFile("error")).toBe(true);
  expect(keepFromStreamFile("assistant")).toBe(false);
  expect(keepFromStreamFile("tool_done")).toBe(false);
});
