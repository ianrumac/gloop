/**
 * Background jobs — the JobManager itself, and code mode's `jobs` /
 * `.start()` running through an AgentLoop.
 */

import { test, expect, describe } from "bun:test";
import { AgentLoop, type AgentEvent } from "../src/agent.js";
import { JobManager, JobCancelledError, formatJobReport, type Job } from "../src/jobs.js";
import type { ToolDefinition } from "../src/tools/types.js";
import { ScriptedProvider, tc, echoTool, completeTool, bashTool, spawnPrefixClassifier, flush } from "./mock-provider.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A promise plus its resolver — lets a test decide when a tool finishes. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open };
}

describe("JobManager", () => {
  test("start, result, summary, hooks", async () => {
    const seen: string[] = [];
    const m = new JobManager({ onStart: (j) => seen.push(`start:${j.id}`), onDone: (j) => seen.push(`done:${j.id}:${j.status}`) });
    const job = m.start({ kind: "code", title: "  add\n numbers ", run: async () => ({ sum: 3 }) });
    expect(job).toMatchObject({ id: "j1", kind: "code", title: "add numbers", status: "running" });
    expect(await job.result).toEqual({ sum: 3 });
    expect(job.status).toBe("done");
    expect(job.summary).toBe('{\n  "sum": 3\n}');
    expect(seen).toEqual(["start:j1", "done:j1:done"]);
  });

  test("a failed job rejects without an unhandled rejection", async () => {
    const m = new JobManager();
    const job = m.start({ kind: "x", title: "boom", run: async () => { throw new Error("kaboom"); } });
    await expect(job.result).rejects.toThrow("kaboom");
    expect(job).toMatchObject({ status: "failed", summary: "kaboom" });
  });

  test("cancel aborts the signal and settles at once", async () => {
    const m = new JobManager();
    let aborted = false;
    const job = m.start({
      kind: "x",
      title: "slow",
      run: (ctx) => new Promise((_r, reject) => ctx.signal.addEventListener("abort", () => { aborted = true; reject(new Error("stopped")); })),
    });
    expect(m.cancel(job.id)).toBe(true);
    await expect(job.result).rejects.toBeInstanceOf(JobCancelledError);
    expect(aborted).toBe(true);
    expect(job.status).toBe("cancelled");
    expect(m.cancel(job.id)).toBe(false);
  });

  test("log: written text, or a supplied tail", async () => {
    const m = new JobManager();
    const g = gate();
    const a = m.start({ kind: "x", title: "a", run: async (ctx) => { ctx.write("one\n"); ctx.write("two\n"); await g.promise; } });
    const b = m.start({ kind: "x", title: "b", run: async (ctx) => { ctx.setTail(() => "from file"); await g.promise; } });
    await flush();
    expect(await a.log()).toBe("one\ntwo\n");
    expect(await b.log()).toBe("from file");
    g.open();
    await m.idle();
    expect(m.running()).toEqual([]);
  });

  test("takeUnreported hands out each uncollected finished job once", async () => {
    const m = new JobManager();
    const a = m.start({ kind: "x", title: "a", run: async () => 1 });
    const b = m.start({ kind: "x", title: "b", run: async () => 2 });
    const g = gate();
    m.start({ kind: "x", title: "c", run: () => g.promise });
    await Promise.all([a.result, b.result]);
    b.collect();
    expect(m.takeUnreported().map((j) => j.id)).toEqual(["j1"]);
    expect(m.takeUnreported()).toEqual([]);
    g.open();
  });

  test("formatJobReport", async () => {
    const m = new JobManager();
    const done = m.start({ kind: "agents.run", title: "count files", run: async () => "6 files" });
    const g = gate();
    const running = m.start({ kind: "shell.run", title: "bun test", run: () => g.promise });
    await done.result;
    const text = formatJobReport([done], [running as Job]);
    expect(text).toContain("not a message from the user");
    expect(text).toContain("Job j1 (agents.run: count files) finished after 0s:\n6 files");
    expect(text).toContain("Still running: j2 (shell.run: bun test).");
    g.open();
  });
});

// ---------------------------------------------------------------------------
// Through the loop
// ---------------------------------------------------------------------------

function agentWith(responses: ConstructorParameters<typeof ScriptedProvider>[0], extra: Partial<ConstructorParameters<typeof AgentLoop>[0]> = {}) {
  const provider = new ScriptedProvider(responses);
  const events: AgentEvent[] = [];
  const agent = new AgentLoop({ provider, model: "m", tools: [echoTool, completeTool], codeMode: { throwOnFailure: true }, ...extra });
  agent.log.subscribe((e) => { events.push(e); });
  return { agent, provider, events };
}

const run = (id: string, code: string) => ({ toolCalls: [tc(id, "RunCode", { code })] });
const toolMessages = (agent: AgentLoop) => agent.convo.getHistory().filter((m) => m.role === "tool").map((m) => m.content);
const userMessages = (agent: AgentLoop) => agent.convo.getHistory().filter((m) => m.role === "user").map((m) => m.content);

/** A tool that finishes when the test says so. */
function slowTool(name = "Slow") {
  const gates = new Map<string, { promise: Promise<void>; open: () => void }>();
  const started: string[] = [];
  const tool: ToolDefinition = {
    name,
    sdk: "work.slow",
    description: "slow",
    arguments: [{ name: "label", description: "l" }],
    returns: "{ label: string }",
    execute: async (a, ctx) => {
      started.push(a.label!);
      ctx?.job?.write(`working on ${a.label}\n`);
      const g = gate();
      gates.set(a.label!, g);
      await Promise.race([g.promise, new Promise((_r, reject) => ctx?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))]);
      ctx?.setData?.({ label: a.label });
      return `finished ${a.label}`;
    },
  };
  return { tool, started, finish: (label: string) => gates.get(label)!.open() };
}

describe("AgentLoop — background jobs in code mode", () => {
  test("the code tool declares jobs", async () => {
    const { agent, provider } = agentWith([{ text: "hi" }]);
    await agent.sendSync("hello");
    const description = provider.calls[0]!.tools![0]!.function.description;
    expect(description).toContain("declare const jobs: {");
    expect(description).toContain("interface Job<T = unknown>");
    await agent.stop();
  });

  test("method.start returns at once; the jobs run in parallel and are collected in the same run", async () => {
    const slow = slowTool();
    const { agent, events } = agentWith(
      [
        run("c1", `const a = work.slow.start("a"); const b = work.slow.start("b");
                   state.ids = [a.id, b.id];
                   await tools.Echo("both started");
                   return { a: await a.result, b: await b.result, status: a.status };`),
        { text: "done" },
      ],
      { tools: [slow.tool, echoTool] },
    );
    const turn = agent.sendSync("go");
    await sleep(20);
    // Both are running at the same time — neither waited for the other.
    expect(slow.started).toEqual(["a", "b"]);
    slow.finish("b");
    slow.finish("a");
    await turn;
    expect(JSON.parse(toolMessages(agent)[0]!)).toEqual({ a: { label: "a" }, b: { label: "b" }, status: "done" });
    // Collected → no notification turn.
    expect(userMessages(agent)).toEqual(["go"]);
    const jobEvents = events.filter((e) => e.type === "job_start" || e.type === "job_done").map((e) => `${e.type}:${(e as { id: string }).id}`);
    expect(jobEvents).toEqual(["job_start:j1", "job_start:j2", "job_done:j2", "job_done:j1"]);
    // Tool events are paired by id and tagged with their job.
    const starts = events.filter((e) => e.type === "tool_start" && e.name === "Slow") as Array<{ id: string; job?: string }>;
    const dones = events.filter((e) => e.type === "tool_done" && e.name === "Slow") as Array<{ id: string; job?: string }>;
    expect(starts.map((e) => e.job)).toEqual(["j1", "j2"]);
    expect(dones.map((e) => [e.id, e.job])).toEqual([[starts[1]!.id, "j2"], [starts[0]!.id, "j1"]]);
    await agent.stop();
  });

  test("a job that outlives the turn reports back in a new turn", async () => {
    const slow = slowTool();
    const { agent, provider } = agentWith(
      [
        run("c1", `const j = work.slow.start("report"); return j;`),
        { text: "started it" },
        { text: "thanks, noted" },
      ],
      { tools: [slow.tool] },
    );
    await agent.sendSync("go");
    expect(JSON.parse(toolMessages(agent)[0]!)).toEqual({ id: "j1", title: "work.slow: report", status: "running" });
    expect(provider.calls.length).toBe(2);
    expect(await agent.jobs.get("j1")!.log()).toBe("working on report\n");

    slow.finish("report");
    await sleep(20);
    await agent.awaitIdle();
    expect(provider.calls.length).toBe(3);
    const report = userMessages(agent)[1]!;
    expect(report).toContain("[Background job update");
    expect(report).toContain("Job j1 (work.slow: report) finished after");
    expect(report).toContain("finished report");
    await agent.stop();
  });

  test("a later run collects an earlier job by id; jobs.wait reports outcomes", async () => {
    const slow = slowTool();
    const { agent } = agentWith(
      [
        run("c1", `work.slow.start("x"); work.slow.start("y"); return jobs.list().map((j) => j.id);`),
        run("c2", `const early = await jobs.wait(undefined, 10);
                   return { early: early.map((o) => o.status), log: await jobs.get("j1").log() };`),
        run("c3", `const out = await jobs.wait(["j1", jobs.get("j2")]); return out;`),
        { text: "done" },
      ],
      { tools: [slow.tool] },
    );
    const turn = agent.sendSync("go");
    await sleep(60);
    slow.finish("x");
    slow.finish("y");
    await turn;
    const [ids, mid, out] = toolMessages(agent).map((m) => JSON.parse(m));
    expect(ids).toEqual(["j1", "j2"]);
    expect(mid).toEqual({ early: ["running", "running"], log: "working on x\n" });
    expect(out).toEqual([
      { id: "j1", title: "work.slow: x", status: "done", value: { label: "x" } },
      { id: "j2", title: "work.slow: y", status: "done", value: { label: "y" } },
    ]);
    expect(userMessages(agent)).toEqual(["go"]);
    await agent.stop();
  });

  test("jobs.start runs a function whose SDK calls belong to the job", async () => {
    const slow = slowTool();
    const { agent, events } = agentWith(
      [
        run("c1", `const j = jobs.start(async () => {
                     const first = await work.slow("p");
                     const echoed = await tools.Echo(first.label);
                     return echoed + "!";
                   });
                   return [j.title.slice(0, 17), j.status];`),
        { text: "ok" },
        { text: "got it" },
      ],
      { tools: [slow.tool, echoTool] },
    );
    await agent.sendSync("go");
    expect(JSON.parse(toolMessages(agent)[0]!)).toEqual(["code: async () =>", "running"]);
    slow.finish("p");
    await sleep(20);
    await agent.awaitIdle();
    expect(userMessages(agent)[1]).toContain("Job j1 (code: async () => {");
    expect(userMessages(agent)[1]).toContain("echo:p!");
    const tagged = events.filter((e) => e.type === "tool_start" && e.job === "j1").map((e) => (e as { name: string }).name);
    expect(tagged).toEqual(["Slow", "Echo"]);
    await agent.stop();
  });

  test("console.log inside jobs.start goes to the job's log, not the run's output", async () => {
    const slow = slowTool();
    const { agent } = agentWith(
      [
        run("c1", `console.log("from the run");
                   const j = jobs.start(async () => { console.log("step", 1); await work.slow("q"); console.warn("careful"); return "ok"; });
                   state.id = j.id;
                   await tools.Echo("x");
                   return await j.log();`),
        run("c2", `await jobs.get(state.id).result; return await jobs.get(state.id).log();`),
        { text: "done" },
      ],
      { tools: [slow.tool, echoTool] },
    );
    const turn = agent.sendSync("go");
    await sleep(40);
    slow.finish("q");
    await turn;
    const [first, second] = toolMessages(agent);
    expect(first).toBe("from the run\nstep 1\nworking on q\n");
    expect(second).toBe("step 1\nworking on q\n[warn] careful\n");
    await agent.stop();
  });

  test("a subagent job publishes its log location and a readable log", async () => {
    const g = gate();
    const { agent } = agentWith(
      [
        run("c1", `const j = tools.Bash.start("spawn:dig"); await tools.Echo("x");
                   const during = { info: j.info, log: await j.log(), shown: JSON.parse(JSON.stringify(j)) };
                   state.during = during; return during;`),
        { text: "done" },
        { text: "noted" },
      ],
      {
        tools: [bashTool, echoTool],
        classifySpawn: spawnPrefixClassifier,
        spawn: async (task, call) => {
          call.job?.setInfo({ log: "/logs/child.jsonl", agent: "child-1" });
          call.job?.setTail(() => `── ${task}\nassistant: digging`);
          await g.promise;
          return { success: true, summary: "dug", exitCode: 0, stdout: "", stderr: "" };
        },
      },
    );
    await agent.sendSync("go");
    expect(JSON.parse(toolMessages(agent)[0]!)).toEqual({
      info: { log: "/logs/child.jsonl", agent: "child-1" },
      log: "── dig\nassistant: digging",
      shown: { id: "j1", title: "tools.Bash: spawn:dig", status: "running", info: { log: "/logs/child.jsonl", agent: "child-1" } },
    });
    g.open();
    await sleep(20);
    await agent.awaitIdle();
    expect(userMessages(agent)[1]).toContain('To see what a job did, run `return await jobs.get("<id>").log()`.');
    // Still readable after it finished.
    expect(await agent.jobs.get("j1")!.log()).toBe("── dig\nassistant: digging");
    await agent.stop();
  });

  test("failures and cancellation", async () => {
    const slow = slowTool();
    const boom: ToolDefinition = { name: "Boom", description: "b", arguments: [], execute: async () => { throw new Error("kaboom"); } };
    const { agent } = agentWith(
      [
        run("c1", `const bad = tools.Boom.start(); const long = work.slow.start("z");
                   let error; try { await bad.result; } catch (e) { error = e.name + ": " + e.output.split("\\n")[0]; }
                   long.cancel();
                   const [outcome] = await jobs.wait([long]);
                   return { error, bad: bad.status, outcome };`),
        { text: "done" },
      ],
      { tools: [slow.tool, boom] },
    );
    await agent.sendSync("go");
    expect(JSON.parse(toolMessages(agent)[0]!)).toEqual({
      error: "ToolError: kaboom",
      bad: "failed",
      outcome: { id: "j2", title: "work.slow: z", status: "cancelled", error: "cancelled" },
    });
    await agent.stop();
  });

  test("interrupting the turn leaves jobs running; stop() cancels them", async () => {
    const slow = slowTool();
    const { agent } = agentWith(
      [run("c1", `work.slow.start("bg"); await work.slow("fg"); return 1;`)],
      { tools: [slow.tool] },
    );
    const turn = agent.sendSync("go").catch(() => {});
    await sleep(20);
    agent.interrupt();
    await turn;
    expect(agent.jobs.get("j1")!.status).toBe("running");
    await agent.stop();
    expect(agent.jobs.get("j1")!.status).toBe("cancelled");
  });

  test("a subagent can be started as a job", async () => {
    const g = gate();
    const { agent } = agentWith(
      [
        run("c1", `const j = tools.Bash.start("spawn:explore the repo"); return (await j.result).summary;`),
        { text: "done" },
      ],
      {
        tools: [bashTool],
        classifySpawn: spawnPrefixClassifier,
        spawn: async (task) => { await g.promise; return { success: true, summary: `did: ${task}`, exitCode: 0, stdout: "", stderr: "" }; },
      },
    );
    const turn = agent.sendSync("go");
    await sleep(20);
    expect(agent.jobs.running().map((j) => `${j.kind}: ${j.title}`)).toEqual(["tools.Bash: spawn:explore the repo"]);
    g.open();
    await turn;
    expect(toolMessages(agent)).toEqual(["did: explore the repo"]);
    await agent.stop();
  });

  test("interrupting the turn withdraws the turn's prompt, not a job's", async () => {
    const guarded: ToolDefinition = {
      name: "Danger",
      description: "d",
      arguments: [{ name: "what", description: "w" }],
      askPermission: (a) => `Danger: ${a.what}`,
      execute: async (a) => `did ${a.what}`,
    };
    const { agent, events } = agentWith(
      [run("c1", `tools.Danger.start("job"); await tools.Danger("turn"); return 1;`)],
      { tools: [guarded] },
    );
    const turn = agent.sendSync("go").catch(() => {});
    await sleep(20);
    // The job's prompt is open; the turn's waits behind it.
    const requests = () => events.filter((e) => e.type === "confirm_request") as Array<{ id: string; command: string }>;
    expect(requests().map((r) => r.command)).toEqual(["Danger: job"]);
    agent.interrupt();
    await turn;
    await sleep(10);
    // The turn's prompt was never shown, and the job's is still waiting.
    expect(requests().map((r) => r.command)).toEqual(["Danger: job"]);
    expect(events.filter((e) => e.type === "confirm_response").length).toBe(0);
    expect(agent.jobs.get("j1")!.status).toBe("running");
    agent.respondToConfirm(requests()[0]!.id, true);
    expect(await agent.jobs.get("j1")!.result).toBe("did job");
    await agent.stop();
  });

  test("confirm prompts from concurrent jobs are asked one at a time", async () => {
    const guarded: ToolDefinition = {
      name: "Danger",
      description: "d",
      arguments: [{ name: "what", description: "w" }],
      askPermission: (a) => `Danger: ${a.what}`,
      execute: async (a) => `did ${a.what}`,
    };
    const { agent, events } = agentWith(
      [
        run("c1", `const js = ["a", "b"].map((w) => tools.Danger.start(w)); return (await jobs.wait(js)).map((o) => o.value);`),
        { text: "done" },
      ],
      { tools: [guarded] },
    );
    let open = 0;
    let maxOpen = 0;
    agent.on("confirm_request", (e) => {
      open += 1;
      maxOpen = Math.max(maxOpen, open);
      setTimeout(() => { open -= 1; agent.respondToConfirm(e.id, true); }, 10);
    });
    await agent.sendSync("go");
    expect(JSON.parse(toolMessages(agent)[0]!)).toEqual(["did a", "did b"]);
    expect(maxOpen).toBe(1);
    expect(events.filter((e) => e.type === "confirm_request").length).toBe(2);
    await agent.stop();
  });
});
