import { expect, test } from "bun:test";
import { ScriptedProvider } from "@hypen-space/gloop-loop/testing";
import { executionBudget } from "./execution-budget";

test("shared budget accounts for sibling admissions, provider calls, and reported tokens", async () => {
  const saved = { ...process.env };
  const restore = ["GLOOP_MAX_CALLS", "GLOOP_MAX_TOKENS", "GLOOP_MAX_JOBS", "GLOOP_DEPTH", "GLOOP_MAX_DEPTH"];
  Object.assign(process.env, {
    GLOOP_MAX_CALLS: "2",
    GLOOP_MAX_TOKENS: "10",
    GLOOP_MAX_JOBS: "1",
    GLOOP_MAX_DEPTH: "1",
  });
  const root = executionBudget("");
  process.env.GLOOP_DEPTH = root.childEnv().GLOOP_DEPTH;
  const child = executionBudget(root.path);
  try {
    expect(() => child.childEnv()).toThrow("depth");
    const release = root.acquire();
    expect(() => child.acquire()).toThrow("concurrent");
    release();
    child.acquire()();
    const req = { model: "m", messages: [] };
    const provider = new ScriptedProvider([
      { text: "yes", usage: { promptTokens: 9, completionTokens: 1, totalTokens: 10 } },
    ]);
    await child.wrap(provider).complete(req);
    expect(() => root.wrap(provider).stream(req)).toThrow("token limit");
    process.env.GLOOP_MAX_TOKENS = "0";
    const sibling = executionBudget(root.path);
    try {
      await sibling.wrap(provider).complete(req);
      expect(() => sibling.wrap(provider).stream(req)).toThrow("call limit");
    } finally {
      sibling.close();
    }
  } finally {
    child.close();
    root.close();
    for (const key of restore) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
