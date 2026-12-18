/**
 * Code mode — SDK generation, the code runner, and the loop integration
 * (one RunCode tool; tool methods go through the normal tool boundary).
 */

import { test, expect, describe } from "bun:test";
import { AgentLoop, type AgentEvent } from "../src/agent.js";
import { runCode } from "../src/codemode/run.js";
import { buildSdk, ToolError, type SdkInvoke } from "../src/codemode/index.js";
import { primitiveTools } from "../src/tools/builtins.js";
import type { ToolDefinition } from "../src/tools/types.js";
import type { Skill } from "../src/skills.js";
import { ScriptedProvider, tc, echoTool, completeTool, bashTool, spawnPrefixClassifier } from "./mock-provider.js";

/** Most of this file exercises the SDK with methods that return the bare value and throw on failure. */
const THROWS = { throwOnFailure: true };

const fsRead: ToolDefinition = {
  name: "ReadFile",
  sdk: "fs.read",
  description: "Read a file",
  arguments: [{ name: "path", description: "The path" }],
  execute: async (a) => `contents of ${a.path}`,
};

const wide: ToolDefinition = {
  name: "Search",
  description: "Search things",
  arguments: [
    { name: "query", description: "What to look for" },
    { name: "dir", description: "Where", optional: true },
    { name: "glob", description: "File filter", optional: true },
    { name: "max-results", description: "Limit", optional: true },
  ],
  execute: async (a) => JSON.stringify(a),
};

const failing: ToolDefinition = {
  name: "Boom",
  description: "Always fails",
  arguments: [],
  execute: async () => {
    throw new Error("kaboom");
  },
};

const deploy: Skill = {
  name: "deploy-app",
  description: "Deploy the app",
  dir: "/skills/deploy-app",
  body: "Deploy $ARGUMENTS carefully.",
};

/** An `invoke` that runs the tools directly. */
function direct(tools: ToolDefinition[]): SdkInvoke {
  return async (name, args) => {
    const tool = tools.find((t) => t.name === name)!;
    try {
      const output = await tool.execute(args);
      if (typeof output !== "string") throw output;
      return { success: true, output };
    } catch (err) {
      return { success: false, output: (err as Error).message };
    }
  };
}

describe("buildSdk — declarations", () => {
  test("places tools by sdk path, the rest under tools", () => {
    const sdk = buildSdk([fsRead, echoTool, wide], [], THROWS);
    expect(sdk.methods.map((m) => `${m.object}.${m.method}`)).toEqual(["fs.read", "tools.Echo", "tools.Search"]);
    expect(sdk.declarations).toContain("declare const fs: {");
    expect(sdk.declarations).toContain("read(path: string): Promise<string>;");
    expect(sdk.declarations).toContain("@param path The path");
    expect(sdk.declarations).toContain("Echo(text: string): Promise<string>;");
  });

  test("more than three arguments become one named-args object", () => {
    const { declarations } = buildSdk([wide], [], THROWS);
    expect(declarations).toContain("Search(args: {");
    expect(declarations).toContain("query: string;");
    expect(declarations).toContain("dir?: string;");
    expect(declarations).toContain('"max-results"?: string;');
  });

  test("builtins get object names", () => {
    const paths = buildSdk(primitiveTools(), [], { exclude: ["CompleteTask"] }).methods.map((m) => `${m.object}.${m.method}`);
    expect(paths).toEqual([
      "fs.read", "fs.write", "fs.patch", "shell.run", "user.ask",
      "memory.remember", "memory.forget", "context.manage",
    ]);
  });

  test("only exposed methods reserve paths and reserved namespaces still fall back", () => {
    const clash: ToolDefinition = { ...echoTool, name: "Other", sdk: "fs.read" };
    const reserved: ToolDefinition = { ...echoTool, name: "Sneaky", sdk: "state.set" };
    const sdk = buildSdk([fsRead, clash, reserved, completeTool], [], { exclude: ["Other", "CompleteTask"] });
    expect(sdk.methods.map((m) => `${m.object}.${m.method}`)).toEqual(["fs.read", "tools.Sneaky"]);
  });

  test("rejects duplicate declarations, normalized names and hidden aliases in either order", () => {
    const cases: [ToolDefinition, ToolDefinition, string][] = [
      [fsRead, { ...echoTool, sdk: "fs.read" }, "fs.read"],
      [{ ...echoTool, name: "read-file" }, { ...echoTool, name: "read_file" }, "tools.read_file"],
      [fsRead, { ...echoTool, sdk: "tools.ReadFile" }, "tools.ReadFile"],
      [{ ...fsRead, name: "read-file" }, { ...echoTool, name: "read_file", sdk: "text.echo" }, "tools.read_file"],
    ];
    for (const [a, b, path] of cases) {
      expect(() => buildSdk([a, b])).toThrow(`Duplicate SDK path "${path}" for tools "${a.name}" and "${b.name}"`);
      expect(() => buildSdk([b, a])).toThrow(`Duplicate SDK path "${path}" for tools "${b.name}" and "${a.name}"`);
    }
    expect(buildSdk([{ ...echoTool, sdk: "tools.Echo" }]).methods).toHaveLength(1);
  });

  test("a rejected registration leaves the current methods and event log intact", async () => {
    const other = { ...echoTool, sdk: "fs.read" };
    const options = { provider: new ScriptedProvider([]), model: "test", codeMode: true };
    expect(() => new AgentLoop({ ...options, tools: [fsRead, other] })).toThrow('Duplicate SDK path "fs.read"');
    const agent = new AgentLoop({ ...options, tools: [fsRead, echoTool] });
    const cursor = agent.log.cursor;
    expect(() => agent.addTool(other)).toThrow('Duplicate SDK path "fs.read"');
    expect(() => agent.registry.register({ ...other, name: "Third" })).toThrow('Duplicate SDK path "fs.read"');
    expect(() => agent.setTools([wide, fsRead, other])).toThrow('Duplicate SDK path "fs.read"');
    expect(agent.log.cursor).toBe(cursor);
    expect(agent.registry.getAll()).toEqual([fsRead, echoTool]);
    const globals = agent.sdk().bind(direct(agent.registry.getAll())) as any;
    expect(await globals.fs.read("A")).toEqual({ ok: true, value: "contents of A" });
    agent.addTool({ ...fsRead, sdk: "fs.open" });
    agent.addTool(other);
    expect(agent.registry.get("Echo")).toBe(other);
    agent.removeTool("Echo").addTool({ ...other, name: "Third" });
    expect(agent.sdk().methods.map(m => m.method)).toEqual(["open", "read"]);
    await agent.stop();
  });

  test("native and excluded tools do not claim SDK paths at registration", async () => {
    const agent = new AgentLoop({
      model: "test", provider: new ScriptedProvider([]),
      tools: [fsRead, { ...echoTool, sdk: "fs.read" }, { ...wide, sdk: "fs.read" }],
      codeMode: { nativeTools: ["Echo"], exclude: ["Search"] },
    });
    expect(agent.sdk().methods.map(m => m.tool.name)).toEqual(["ReadFile"]);
    await agent.stop();
  });

  test("skills are declared as objects", () => {
    const { declarations } = buildSdk([], [deploy]);
    expect(declarations).toContain("deployApp: Skill;");
    expect(declarations).toContain("/** Deploy the app */");
    expect(declarations).toContain("load(args?: string | string[]): Promise<string>;");
  });
});

describe("buildSdk — runtime", () => {
  const tools = [fsRead, echoTool, wide, failing];
  const g = buildSdk(tools, [deploy], THROWS).bind(direct(tools)) as any;

  test("positional and named arguments", async () => {
    expect(await g.fs.read("a.txt")).toBe("contents of a.txt");
    expect(await g.fs.read({ path: "b.txt" })).toBe("contents of b.txt");
    expect(JSON.parse(await g.tools.Search({ query: "x", "max-results": 5 }))).toEqual({ query: "x", "max-results": "5" });
  });

  test("non-string values are coerced", async () => {
    expect(await g.tools.Echo(42)).toBe("echo:42");
    expect(await g.tools.Echo({ a: 1 })).toBe('echo:{"a":1}');
  });

  test("bad calls explain the usage", async () => {
    await expect(g.fs.read()).rejects.toThrow('Missing required argument "path" — usage: fs.read(path)');
    await expect(g.fs.read("a", "b")).rejects.toThrow("Too many arguments");
    const typed = buildSdk([{ ...echoTool, name: "Wait", arguments: [{ name: "ms", description: "m", type: "number" }] }], [], THROWS).bind(direct([])) as any;
    await expect(typed.tools.Wait("soon")).rejects.toThrow('Argument "ms" must be a number, got "soon" — usage: tools.Wait(ms)');
    await expect(g.tools.Search({ query: "x", nope: 1 })).rejects.toThrow('Unknown argument "nope"');
    expect(() => g.fs.nope).toThrow("fs.nope does not exist. Available: fs.read");
  });

  test("a failing tool throws ToolError", async () => {
    const err = await g.tools.Boom().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).tool).toBe("tools.Boom");
    expect((err as ToolError).output).toBe("kaboom");
  });

  test("skills load with arguments, by either name", async () => {
    expect(await g.skills.deployApp.load("prod")).toBe("Deploy prod carefully.");
    expect(await g.skills["deploy-app"].load(["staging", "now"])).toBe("Deploy staging now carefully.");
    expect(g.skills.deployApp.dir).toBe("/skills/deploy-app");
  });
});

describe("structured results", () => {
  const stat: ToolDefinition = {
    name: "Stat",
    sdk: "fs.stat",
    description: "Stat a file",
    arguments: [
      { name: "path", description: "The path" },
      { name: "follow", description: "Follow links", optional: true, type: "boolean" },
    ],
    returns: "{ path: string; size: number }",
    execute: async (a, ctx) => {
      ctx?.setData?.({ path: a.path, size: 12 });
      return `${a.path}: 12 bytes`;
    },
  };

  test("declared return and argument types", () => {
    const { declarations } = buildSdk([stat, ...primitiveTools()], [], THROWS);
    expect(declarations).toContain("stat(path: string, follow?: boolean): Promise<{ path: string; size: number }>;");
    expect(declarations).toContain("run(command: string, timeoutMs?: number): Promise<{ stdout: string; stderr: string; /** null when backgrounded */ exitCode: number | null; timedOut: boolean;");
    expect(declarations).toContain("write(path: string, content: string): Promise<{ path: string; bytes: number }>;");
    expect(declarations).toContain("read(path: string, offsetBytes?: number, maxBytes?: number): Promise<string>;");
  });

  test("code gets the object; the model, natively, gets the text", async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [tc("c1", "RunCode", { code: `const s = await fs.stat("a.txt"); return s.size + 1;` })] },
      { text: "done" },
    ]);
    const coded = new AgentLoop({ provider, model: "m", tools: [stat], codeMode: THROWS });
    await coded.sendSync("go");
    expect(coded.convo.getHistory().find((m) => m.role === "tool")!.content).toBe("13");
    await coded.stop();

    const native = new AgentLoop({
      provider: new ScriptedProvider([{ toolCalls: [tc("c1", "Stat", { path: "a.txt" })] }, { text: "done" }]),
      model: "m",
      tools: [stat],
    });
    await native.sendSync("go");
    expect(native.convo.getHistory().find((m) => m.role === "tool")!.content).toBe("a.txt: 12 bytes");
    await native.stop();
  });

  test("builtins: shell.run and fs.write return objects, user.ask the answer", async () => {
    const files = new Map<string, string>();
    const io = {
      readFile: async (p: string) => files.get(p) ?? "",
      fileExists: async (p: string) => files.has(p),
      writeFile: async (p: string, c: string) => { files.set(p, c); },
      exec: async (command: string) => ({ stdout: `ran ${command}\n`, stderr: "warn", exitCode: 3 }),
    };
    const provider = new ScriptedProvider([
      { toolCalls: [tc("c1", "RunCode", { code: `
        const w = await fs.write("a.txt", "hello");
        const r = await shell.run("false", 1000);
        const answer = await user.ask("ok?");
        return { w, r, answer, text: await fs.read("a.txt") };` })] },
      { text: "done" },
    ]);
    const agent = new AgentLoop({ provider, model: "m", io, codeMode: THROWS, ask: async () => "yes" });
    await agent.sendSync("go");
    expect(JSON.parse(agent.convo.getHistory().find((m) => m.role === "tool")!.content)).toEqual({
      w: { path: "a.txt", bytes: 5 },
      r: { stdout: "ran false\n", stderr: "warn", exitCode: 3, timedOut: false, backgrounded: false },
      answer: "yes",
      text: "hello",
    });
    await agent.stop();
  });
});

test("a command the IO left running reads as backgrounded, not as exit code 0", async () => {
  const io = {
    readFile: async () => "",
    fileExists: async () => false,
    writeFile: async () => {},
    exec: async () => ({ stdout: "Still running in the background (PID 1)", stderr: "", exitCode: 0, backgrounded: true }),
  };
  const agent = new AgentLoop({
    provider: new ScriptedProvider([{ toolCalls: [tc("c1", "RunCode", { code: `return await shell.run("sleep 999");` })] }, { text: "done" }]),
    model: "m",
    io,
    codeMode: THROWS,
  });
  await agent.sendSync("go");
  expect(JSON.parse(agent.convo.getHistory().find((m) => m.role === "tool")!.content)).toMatchObject({ exitCode: null, backgrounded: true });
  await agent.stop();
});

describe("runCode", () => {
  test("returns the value after console output", async () => {
    const r = await runCode(`console.log("a", { b: 1 }); return [1, 2];`);
    expect(r.ok).toBe(true);
    expect(r.output).toBe('a {\n  "b": 1\n}\n[\n  1,\n  2\n]');
  });

  test("TypeScript syntax and top-level await", async () => {
    const r = await runCode(`const n: number = await Promise.resolve(2); return (n as number) * x;`, { x: 21 });
    expect(r).toEqual({ ok: true, output: "42" });
  });

  test("a trailing expression is the result", async () => {
    expect((await runCode(`const a = 2;\na * 21;`)).output).toBe("42");
    expect((await runCode(`const a = 2;\nawait Promise.resolve(a + 1)\n// done`)).output).toBe("3");
    // an un-returned async IIFE — a common way models wrap their code
    expect((await runCode(`const a = 2;\n(async () => {\n  const b = await Promise.resolve(a);\n  return { b };\n})();`)).output).toBe('{\n  "b": 2\n}');
    // multi-line call
    expect((await runCode(`const xs = [1, 2];\nxs.map((x) => {\n  return x * 2;\n}).join(",")`)).output).toBe("2,4");
  });

  test("code that does not end in an expression is left alone", async () => {
    expect((await runCode(`if (true) { return "early"; }\nconst unused = 1;`)).output).toBe("early");
    expect((await runCode(`let a = 1\n+ 2;\nconsole.log(a);`)).output).toBe("3");
    expect((await runCode(`for (const x of [1]) { console.log(x); }`)).output).toBe("1");
    expect((await runCode(`return 7;`)).output).toBe("7");
  });

  test("a brace-less loop or branch body is not mistaken for the result", async () => {
    expect((await runCode(`let n = 0\nfor (const f of [1, 2, 3])\n  n += f\nconsole.log(n)`)).output).toBe("6");
    expect((await runCode(`const out = []\nfor (const f of [1, 2, 3])\n  out.push(f)`, { })).ok).toBe(true);
    expect((await runCode(`state.n = 0\nwhile (state.n < 5)\n  state.n++\nreturn state.n`, { state: {} })).output).toBe("5");
    const s = { hits: 0 };
    await runCode(`for (const f of [1, 2, 3])\n  state.hits++`, { state: s });
    expect(s.hits).toBe(3);
    expect((await runCode(`if (false)\n  1\nelse\n  2`)).ok).toBe(true);
  });

  test("type-only imports are dropped", async () => {
    const r = await runCode(`import type { Foo } from "./types-only";\nimport { join, type ParsedPath } from "node:path";\nreturn join("a", "b");`);
    expect(r).toEqual({ ok: true, output: "a/b" });
  });

  test("globalThis and global see the run's globals", async () => {
    expect((await runCode(`return [globalThis.x, global.x, typeof globalThis.setTimeout];`, { x: 1 })).output).toBe('[\n  1,\n  1,\n  "function"\n]');
  });

  test("static imports and require work", async () => {
    const r = await runCode(
      `import { join, basename as base } from "node:path";\nimport * as os from "node:os";\nimport path from "node:path";\nconst fs = require("node:fs");\nreturn [join("a", "b"), base("/x/y.ts"), typeof os.tmpdir, path.sep, typeof fs.readFileSync];`,
    );
    expect(JSON.parse(r.output)).toEqual(["a/b", "y.ts", "function", "/", "function"]);
    const multi = await runCode(`import {\n  join,\n  sep,\n} from "node:path";\nreturn join("a", "b") + sep;`);
    expect(multi.output).toBe("a/b/");
    // an import line inside a string further down is content, not code
    const file = await runCode('const src = `\nimport x from "y";\nexport default x;`;\nreturn src;');
    expect(file.output).toBe('\nimport x from "y";\nexport default x;');
  });

  test("nothing returned", async () => {
    expect((await runCode(`const a = 1;`)).output).toContain("no output");
  });

  test("thrown errors keep the logs", async () => {
    const r = await runCode(`console.log("before"); throw new RangeError("nope");`);
    expect(r.ok).toBe(false);
    expect(r.output).toBe("before\nRangeError: nope");
  });

  test("syntax errors do not run anything", async () => {
    const r = await runCode(`const = ;`);
    expect(r.ok).toBe(false);
    expect(r.output).toContain("The code was not run.");
    const raw = await runCode(`const a = 1;\nconst s = 'x\ny';`);
    expect(raw.output).toContain("Unterminated string literal (line 2: const s = 'x)");
    expect(raw.output).toContain("raw line break");
  });
});

describe("results by default: { ok, value } | { ok, error }", () => {
  const tools = [fsRead, echoTool, failing];

  test("declarations and the tool description say so", () => {
    const { declarations } = buildSdk(tools);
    expect(declarations).toContain("read(path: string): Promise<Result<string>>;");
    expect(declarations).toContain("type Result<T> = { ok: true; value: T } | { ok: false; error: string };");
    expect(buildSdk(tools, [], THROWS).declarations).not.toContain("Result<");
  });

  test("a method resolves to a result and never throws for a tool failure", async () => {
    const g = buildSdk(tools).bind(direct(tools)) as any;
    expect(await g.fs.read("a.txt")).toEqual({ ok: true, value: "contents of a.txt" });
    const failed = await g.tools.Boom();
    expect(failed.ok).toBe(false);
    expect(failed.error).toBe("kaboom");
    expect(JSON.parse(JSON.stringify(failed))).toEqual({ ok: false, error: "kaboom" });
    // Using a failed result without checking stops at the tool's error.
    expect(() => failed.value).toThrow("tools.Boom failed: kaboom");
    // A wrong call is still a programming error.
    await expect(g.fs.read()).rejects.toThrow('Missing required argument "path"');
  });

  test("a failed tool does not end the run; Promise.all does not reject", async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [tc("c1", "RunCode", { code: `
        const [a, b, c] = await Promise.all([fs.read("x"), tools.Boom(), tools.Echo("hi")]);
        const after = await tools.Echo(a.ok ? "still running" : "no");
        return { a: a.value, b, c: c.value, after: after.value };` })] },
      { toolCalls: [tc("c2", "RunCode", { code: `const r = await tools.Boom(); return r.value.length;` })] },
      { text: "done" },
    ]);
    const agent = new AgentLoop({ provider, model: "m", tools, codeMode: true });
    await agent.sendSync("go");
    const [first, second] = agent.convo.getHistory().filter((m) => m.role === "tool").map((m) => m.content);
    expect(JSON.parse(first!)).toEqual({
      a: "contents of x",
      b: { ok: false, error: "kaboom" },
      c: "echo:hi",
      after: "echo:still running",
    });
    // Unchecked use of a failed result fails the run with the tool's error and the call list.
    expect(second).toContain("ToolError: tools.Boom failed: kaboom");
    expect(second).toContain("✗ Boom() — kaboom");
    expect(provider.calls[0]!.tools![0]!.function.description).toContain("Tool methods never throw because the tool failed");
    await agent.stop();
  });

  test("structured values sit in value", async () => {
    const io = {
      readFile: async () => "",
      fileExists: async () => false,
      writeFile: async () => {},
      exec: async (command: string) => ({ stdout: `ran ${command}`, stderr: "", exitCode: 0 }),
    };
    const provider = new ScriptedProvider([
      { toolCalls: [tc("c1", "RunCode", { code: `const r = await shell.run("ls"); return [r.ok, r.value.stdout, r.value.exitCode];` })] },
      { text: "done" },
    ]);
    const agent = new AgentLoop({ provider, model: "m", io, codeMode: true });
    await agent.sendSync("go");
    expect(JSON.parse(agent.convo.getHistory().find((m) => m.role === "tool")!.content)).toEqual([true, "ran ls", 0]);
    await agent.stop();
  });
});

// ---------------------------------------------------------------------------
// Loop integration
// ---------------------------------------------------------------------------

function agentWith(responses: ConstructorParameters<typeof ScriptedProvider>[0], extra: Partial<ConstructorParameters<typeof AgentLoop>[0]> = {}) {
  const provider = new ScriptedProvider(responses);
  const events: AgentEvent[] = [];
  const agent = new AgentLoop({
    provider,
    model: "m",
    tools: [fsRead, echoTool, failing, completeTool],
    codeMode: THROWS,
    ...extra,
  });
  agent.log.subscribe((e) => { events.push(e); });
  return { agent, provider, events };
}

const toolMessages = (agent: AgentLoop) => agent.convo.getHistory().filter((m) => m.role === "tool").map((m) => m.content);

describe("AgentLoop — codeMode", () => {
  test("offers RunCode (carrying the SDK) and CompleteTask only", async () => {
    const { agent, provider } = agentWith([{ text: "hi" }], { skills: [deploy] });
    await agent.sendSync("hello");
    const tools = provider.calls[0]!.tools!;
    expect(tools.map((t) => t.function.name)).toEqual(["RunCode", "CompleteTask"]);
    const description = tools[0]!.function.description;
    expect(description).toContain("read(path: string): Promise<string>;");
    expect(description).toContain("deployApp: Skill;");
    expect(description).not.toContain("CompleteTask(");
    expect(description).toContain("CompleteTask is a separate function call");
    expect(provider.calls[0]!.messages[0]!.content).toContain("skills.<name>.load");
    await agent.stop();
  });

  test("code calls tools through the tool boundary", async () => {
    const { agent, events } = agentWith([
      { toolCalls: [tc("c1", "RunCode", { code: `const a = await fs.read("x.txt"); const b = await tools.Echo(a); return b.toUpperCase();` })] },
      { text: "done" },
    ]);
    await agent.sendSync("go");
    expect(toolMessages(agent)).toEqual(["ECHO:CONTENTS OF X.TXT"]);
    const trace = events
      .filter((e) => e.type === "tool_start" || e.type === "tool_done")
      .map((e) => `${e.type}:${(e as { name: string }).name}`);
    expect(trace).toEqual([
      "tool_start:RunCode",
      "tool_start:ReadFile", "tool_done:ReadFile",
      "tool_start:Echo", "tool_done:Echo",
      "tool_done:RunCode",
    ]);
    await agent.stop();
  });

  test("a tool failure is catchable; an uncaught one fails the run", async () => {
    const { agent } = agentWith([
      { toolCalls: [tc("c1", "RunCode", { code: `try { await tools.Boom(); } catch (e) { return "caught " + e.name + ": " + e.output.split("\\n")[0]; }` })] },
      { toolCalls: [tc("c2", "RunCode", { code: `console.log("step 1"); await tools.Boom();` })] },
      { text: "done" },
    ]);
    await agent.sendSync("go");
    const [first, second] = toolMessages(agent);
    expect(first).toBe("caught ToolError: kaboom");
    expect(second).toStartWith("Error: step 1\nToolError: tools.Boom failed: kaboom");
    await agent.stop();
  });

  test("state persists between runs", async () => {
    const { agent } = agentWith([
      { toolCalls: [tc("c1", "RunCode", { code: `state.files = await Promise.all(["a", "b"].map((p) => fs.read(p))); return state.files.length;` })] },
      { toolCalls: [tc("c2", "RunCode", { code: `return state.files;` })] },
      { text: "done" },
    ]);
    await agent.sendSync("go");
    expect(toolMessages(agent)).toEqual(["2", '[\n  "contents of a",\n  "contents of b"\n]']);
    await agent.stop();
  });

  test("calls started together run together, up to the concurrency limit; awaited calls run in order", async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const slow: ToolDefinition = {
      name: "Slow",
      description: "s",
      arguments: [{ name: "label", description: "l" }],
      execute: async (a) => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(`start:${a.label}`);
        await new Promise((r) => setTimeout(r, 15));
        order.push(`end:${a.label}`);
        active -= 1;
        return a.label!;
      },
    };
    const parallel = agentWith(
      [
        { toolCalls: [tc("c1", "RunCode", { code: `return (await Promise.all([1, 2, 3, 4, 5].map((n) => tools.Slow(n)))).join("");` })] },
        { text: "done" },
      ],
      { tools: [slow], codeMode: { concurrency: 3, ...THROWS } },
    );
    await parallel.agent.sendSync("go");
    expect(toolMessages(parallel.agent)).toEqual(["12345"]);
    expect(peak).toBe(3);
    expect(parallel.provider.calls[0]!.tools![0]!.function.description).toContain("(up to 3 at a time)");
    // Every start has its own done, whatever the overlap.
    const starts = parallel.events.filter((e) => e.type === "tool_start" && e.name === "Slow").map((e) => (e as { id: string }).id);
    const dones = parallel.events.filter((e) => e.type === "tool_done" && e.name === "Slow").map((e) => (e as { id: string }).id);
    expect([...dones].sort()).toEqual([...starts].sort());
    await parallel.agent.stop();

    // No option, no cap: everything started together runs together.
    peak = 0;
    const uncapped = agentWith(
      [
        { toolCalls: [tc("c1", "RunCode", { code: `return (await Promise.all(Array.from({ length: 20 }, (_, n) => tools.Slow(n)))).length;` })] },
        { text: "done" },
      ],
      { tools: [slow] },
    );
    await uncapped.agent.sendSync("go");
    expect(toolMessages(uncapped.agent)).toEqual(["20"]);
    expect(peak).toBe(20);
    expect(uncapped.provider.calls[0]!.tools![0]!.function.description).not.toContain("at a time");
    await uncapped.agent.stop();

    peak = 0;
    order.length = 0;
    const serial = agentWith(
      [
        { toolCalls: [tc("c1", "RunCode", { code: `await tools.Slow("a"); await tools.Slow("b"); return 1;` })] },
        { text: "done" },
      ],
      { tools: [slow] },
    );
    await serial.agent.sendSync("go");
    expect(order).toEqual(["start:a", "end:a", "start:b", "end:b"]);
    expect(peak).toBe(1);
    await serial.agent.stop();
  });

  test("a run that fails part-way lists the calls it made; Promise.allSettled keeps the rest", async () => {
    const { agent } = agentWith([
      { toolCalls: [tc("c1", "RunCode", { code: `await tools.Echo("first");\nawait tools.Boom();\nawait tools.Echo("never");` })] },
      { toolCalls: [tc("c2", "RunCode", { code: `const r = await Promise.allSettled([tools.Echo("ok"), tools.Boom(), fs.read("f")]);\nreturn r.map((x) => x.status === "fulfilled" ? x.value : x.reason.name);` })] },
      { text: "done" },
    ]);
    await agent.sendSync("go");
    const [failed, settled] = toolMessages(agent);
    expect(failed).toContain("ToolError: tools.Boom failed: kaboom");
    expect(failed).toContain('Tool calls this run made before it failed (the ✓ ones took effect and were not undone):\n  ✓ Echo("first")\n  ✗ Boom() — kaboom');
    expect(failed).not.toContain("never");
    expect(JSON.parse(settled!)).toEqual(["echo:ok", "ToolError", "contents of f"]);
    await agent.stop();
  });

  test("permission prompts apply to calls made from code", async () => {
    const guarded: ToolDefinition = {
      name: "Danger",
      description: "d",
      arguments: [{ name: "what", description: "w" }],
      askPermission: (a) => `Danger: ${a.what}`,
      execute: async (a) => `did ${a.what}`,
    };
    const asked: string[] = [];
    const { agent } = agentWith(
      [
        { toolCalls: [tc("c1", "RunCode", { code: `try { return await tools.Danger("it"); } catch (e) { return e.output; }` })] },
        { text: "done" },
      ],
      { tools: [guarded], confirm: async (c) => { asked.push(c); return false; } },
    );
    await agent.sendSync("go");
    expect(asked).toEqual(["Danger: it"]);
    expect(toolMessages(agent)).toEqual(["User denied execution"]);
    await agent.stop();
  });

  test("results handed to code are not capped; the run's own output is", async () => {
    const big: ToolDefinition = {
      name: "Big",
      description: "b",
      arguments: [],
      execute: async () => "x".repeat(5000),
    };
    const { agent } = agentWith(
      [
        { toolCalls: [tc("c1", "RunCode", { code: `return (await tools.Big()).length;` })] },
        { toolCalls: [tc("c2", "RunCode", { code: `return await tools.Big();` })] },
        { text: "done" },
      ],
      { tools: [big], maxToolOutputChars: 100 },
    );
    await agent.sendSync("go");
    const [length, dumped] = toolMessages(agent);
    expect(length).toBe("5000");
    expect(dumped).toContain("characters omitted");
    await agent.stop();
  });

  test("spawn classification applies to calls made from code", async () => {
    const tasks: string[] = [];
    const { agent } = agentWith(
      [
        { toolCalls: [tc("c1", "RunCode", { code: `return await tools.Bash("spawn:explore");` })] },
        { text: "done" },
      ],
      {
        tools: [bashTool],
        classifySpawn: spawnPrefixClassifier,
        spawn: async (task) => { tasks.push(task); return { success: true, summary: "explored", exitCode: 0, stdout: "", stderr: "" }; },
      },
    );
    await agent.sendSync("go");
    expect(tasks).toEqual(["explore"]);
    expect(toolMessages(agent)[0]).toContain("explored");
    await agent.stop();
  });

  test("a fatal error from a tool unwinds the turn even if the code catches it", async () => {
    class Fatal extends Error {}
    const reboot: ToolDefinition = {
      name: "Reboot",
      description: "r",
      arguments: [],
      execute: async () => { throw new Fatal("reboot"); },
    };
    const { agent, events } = agentWith(
      [{ toolCalls: [tc("c1", "RunCode", { code: `try { await tools.Reboot(); } catch {} return "swallowed";` })] }],
      { tools: [reboot], isFatal: (e) => e instanceof Fatal },
    );
    await agent.sendSync("go").catch(() => {});
    expect(events.some((e) => e.type === "fatal")).toBe(true);
  });

  test("a tool registered during a run is callable in the same run", async () => {
    const { agent } = agentWith(
      [
        { toolCalls: [tc("c1", "RunCode", { code: `const before = Object.keys(tools);\nawait tools.Install();\nreturn [before, await tools.Echo("late")];` })] },
        { text: "done" },
      ],
      { tools: [] },
    );
    agent.addTool({
      name: "Install",
      description: "registers Echo",
      arguments: [],
      execute: async () => { agent.addTool(echoTool); return "installed"; },
    });
    await agent.sendSync("go");
    const [value, declarations] = toolMessages(agent)[0]!.split("\n\nLoaded SDK methods:\n");
    expect(JSON.parse(value!)).toEqual([["Install"], "echo:late"]);
    expect(declarations).toContain("Echo(text: string)");
    await agent.stop();
  });

  test("a tool loaded mid-run with its own sdk path is reachable as tools.<Name>; an unloaded object reads as empty", async () => {
    const placed: ToolDefinition = { ...echoTool, name: "Shout", sdk: "text.shout" };
    const { agent } = agentWith(
      [
        { toolCalls: [tc("c1", "RunCode", { code: `await tools.Swap();\nconst viaAlias = await tools.Shout("x");\nlet gone;\ntry { await old.echo("y"); } catch (e) { gone = e.message; }\nreturn { viaAlias, gone, listed: Object.keys(tools) };` })] },
        { text: "done" },
      ],
      { tools: [{ ...echoTool, name: "Old", sdk: "old.echo" }] },
    );
    agent.addTool({
      name: "Swap",
      description: "swap tools",
      arguments: [],
      execute: async () => { agent.removeTool("Old"); agent.addTool(placed); return "swapped"; },
    });
    await agent.sendSync("go");
    const out = JSON.parse(toolMessages(agent)[0]!.split("\n\nLoaded SDK methods:\n")[0]!);
    expect(out.viaAlias).toBe("echo:x");
    expect(out.gone).toContain("old.echo is not available any more");
    expect(out.listed).toEqual(["Swap"]);
    await agent.stop();
  });

  test("using a new SDK object in the run that loaded it explains where the tool is", async () => {
    const { agent } = agentWith(
      [
        { toolCalls: [tc("c1", "RunCode", { code: `await tools.Load();\nreturn await text.shout("x");` })] },
        { text: "done" },
      ],
      { tools: [] },
    );
    agent.addTool({
      name: "Load",
      description: "loads Shout",
      arguments: [],
      execute: async () => { agent.addTool({ ...echoTool, name: "Shout", sdk: "text.shout" }); return "loaded"; },
    });
    await agent.sendSync("go");
    const out = toolMessages(agent)[0]!;
    expect(out).toContain("ReferenceError: text is not defined");
    expect(out).toContain("`text` was loaded during this run, so it is not a global here yet: in the same run use tools.Shout");
    await agent.stop();
  });

  test("a native tool called from code says how to call it", async () => {
    const { agent } = agentWith([
      { toolCalls: [tc("c1", "RunCode", { code: `await CompleteTask({ summary: "x" });` })] },
      { text: "done" },
    ]);
    await agent.sendSync("go");
    expect(toolMessages(agent)[0]).toContain("CompleteTask is not part of the SDK — it is a separate function call");
    await agent.stop();
  });

  test("CompleteTask still ends the turn; sdk() exposes the declarations", async () => {
    const { agent, events } = agentWith([
      { toolCalls: [tc("c1", "RunCode", { code: `return 1;` }), tc("c2", "CompleteTask", { summary: "all good" })] },
    ]);
    await agent.sendSync("go");
    expect(events.find((e) => e.type === "task_complete")).toMatchObject({ summary: "all good" });
    expect(agent.sdk().declarations).toContain("declare const fs: {");
    await agent.stop();
  });
});
