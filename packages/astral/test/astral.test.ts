import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAstral, type Astral } from "../src/astral.js";
import { ScriptedProvider, tc } from "@hypen-space/gloop-loop/testing";
import { DemoProvider, EXPERIMENT_TREE_SOURCE } from "../src/demo.js";
import { Store, setPath } from "../src/store.js";
import { checkAppName } from "../src/workspace.js";

let astral: Astral | null = null;
let dir = "";
let port = 4900;

async function boot(): Promise<Astral> {
  dir = mkdtempSync(join(tmpdir(), "astral-"));
  astral = await startAstral({ projectDir: dir, provider: new DemoProvider(), model: "demo", port: port++ });
  return astral;
}

async function say(a: Astral, text: string): Promise<void> {
  a.send(text);
  await a.agent.awaitIdle();
}

function tool(a: Astral, name: string) {
  const found = a.tools.find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

afterEach(async () => {
  await astral?.stop();
  astral = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("canvas", () => {
  test("a request for a view becomes a cached, mounted app — drawn by the render agent", async () => {
    const a = await boot();
    await say(a, "show me a tree of all the experiments we are running");

    const apps = join(dir, ".astral", "ui", "apps");
    expect(readFileSync(join(apps, "ExperimentTree.hypen"), "utf8").trim()).toBe(EXPERIMENT_TREE_SOURCE);
    expect(readFileSync(join(dir, ".astral", "ui", "AppHost.hypen"), "utf8")).toContain('Case("ExperimentTree") { ExperimentTree() }');
    const meta = JSON.parse(readFileSync(join(apps, "ExperimentTree.json"), "utf8"));
    expect(meta.brief).toStartWith("Tree of the running experiments");
    expect(meta.shape).toContain("rows: Array<{ id: string");

    const s = a.store.state;
    expect(s.messages.filter((m) => m.kind === "app").map((m) => m.app)).toEqual(["ExperimentTree"]);
    expect(s.messages.at(-1)!.kind).toBe("assistant");
    expect(s.apps.map((x) => x.name)).toEqual(["ExperimentTree"]);
    expect((s.data.ExperimentTree as any).rows).toHaveLength(7);
    expect(s.busy).toBe(false);
  });

  test("UI source never enters the main conversation", async () => {
    const a = await boot();
    await say(a, "show experiments");
    const history = JSON.stringify(a.agent.snapshot().history);
    expect(history).toContain("ui.render");
    expect(history).not.toContain("ForEach");
    expect(history).not.toContain(".fontSize(");
  });

  test("asking again reuses the cached app instead of redrawing it", async () => {
    const a = await boot();
    await say(a, "show experiments");
    const file = join(dir, ".astral", "ui", "apps", "ExperimentTree.hypen");
    writeFileSync(file, readFileSync(file, "utf8") + "// marker\n");
    await say(a, "show experiments again");
    expect(readFileSync(file, "utf8")).toEndWith("// marker\n");
    expect(a.store.state.messages.filter((m) => m.kind === "app")).toHaveLength(2);
  });

  test("a ui event reaches the agent and data updates without touching the template", async () => {
    const a = await boot();
    await say(a, "show experiments");
    const before = readFileSync(join(dir, ".astral", "ui", "apps", "ExperimentTree.hypen"), "utf8");
    await say(a, '[ui event] {"event":"refresh","app":"ExperimentTree"}');
    expect((a.store.state.data.ExperimentTree as any).summary).toContain("refreshed 1×");
    expect(readFileSync(join(dir, ".astral", "ui", "apps", "ExperimentTree.hypen"), "utf8")).toBe(before);
    const saved = JSON.parse(readFileSync(join(dir, ".astral", "ui", "apps", "ExperimentTree.json"), "utf8"));
    expect(saved.data.summary).toContain("refreshed 1×");
  });

  test("the agent can restyle its own chat bubbles, and undo it", async () => {
    const a = await boot();
    const file = join(dir, ".astral", "ui", "Message.hypen");
    const stock = readFileSync(file, "utf8");
    await say(a, "make my chat bubbles green");
    expect(readFileSync(file, "utf8")).toContain("#065f46");
    expect(await tool(a, "RevertShell").execute({ part: "Message" })).toBe("Reverted Message.");
    expect(readFileSync(file, "utf8")).toBe(stock);
  });

  test("the theme restyles shell and apps through tokens, and is kept for the project", async () => {
    const a = await boot();
    await say(a, "switch to the paper theme");
    expect(a.store.state.theme.name).toBe("paper");
    expect(a.store.state.theme.bg).toBe("#f7f6f2");
    expect(await tool(a, "SetTheme").execute({ theme: '{"accent":"#f59e0b","radius":4}' })).toBe("Theme set to paper*.");
    expect(a.store.state.theme).toMatchObject({ accent: "#f59e0b", radius: 4, bg: "#f7f6f2" });
    expect(await tool(a, "SetTheme").execute({ theme: '{"acent":"#fff"}' })).toStartWith('Error: unknown token "acent"');
    expect(await tool(a, "SetTheme").execute({ theme: "neon" })).toStartWith('Error: no preset "neon"');
    // No literal colours left in the stock shell: everything follows the theme.
    for (const part of ["App", "Message", "Composer"] as const) {
      expect(a.workspace.readShell(part)).not.toMatch(/#[0-9a-f]{6}/i);
    }
    await a.stop();
    astral = await startAstral({ projectDir: dir, provider: new DemoProvider(), model: "demo", port: port++ });
    expect(astral.store.state.theme).toMatchObject({ accent: "#f59e0b", radius: 4, name: "paper*" });
  });

  test("a render agent that keeps producing broken source fails the job and saves nothing", async () => {
    dir = mkdtempSync(join(tmpdir(), "astral-"));
    const broken = new ScriptedProvider(
      Array.from({ length: 6 }, (_, i) => ({ toolCalls: [tc(`c${i}`, "Save", { source: 'Column { Text("oops" }' })] })),
    );
    astral = await startAstral({ projectDir: dir, provider: new DemoProvider(), renderProvider: broken, model: "demo", port: port++ });
    const out = await tool(astral, "RenderApp").execute({ name: "Broken", brief: "anything", data: "{}" });
    expect(out).toStartWith("Error: Broken was not built — the source does not parse");
    expect(existsSync(join(dir, ".astral", "ui", "apps", "Broken.hypen"))).toBe(false);
    expect(astral.store.state.messages).toHaveLength(0);
  });

  test("a shell change that would remove the input is refused", async () => {
    const a = await boot();
    expect(a.workspace.shellProblem("Composer", 'Row { Text("no input here") }')).toContain("lose an input bound");
    expect(a.workspace.shellProblem("Composer", a.workspace.readShell("Composer"))).toBeNull();
    // Commented-out code does not count as keeping it.
    expect(a.workspace.shellProblem("Composer", "// Input().bind(@state.input) @actions.send\nRow { }")).not.toBeNull();
  });

  test("apps are cached per project; a conversation resumes with its transcript and history", async () => {
    const a = await boot();
    await say(a, "show experiments");
    const id = a.conversation;
    const count = a.store.state.messages.length;
    await a.stop();

    astral = await startAstral({ projectDir: dir, provider: new DemoProvider(), model: "demo", port: port++, resume: true });
    expect(astral.conversation).toBe(id);
    expect(astral.store.state.messages).toHaveLength(count);
    expect(JSON.stringify(astral.agent.snapshot().history)).toContain("show experiments");
    await astral.stop();

    // A new conversation starts empty but still has the project's apps.
    astral = await startAstral({ projectDir: dir, provider: new DemoProvider(), model: "demo", port: port++ });
    expect(astral.conversation).not.toBe(id);
    expect(astral.store.state.messages).toHaveLength(0);
    expect(astral.store.state.apps.map((x) => x.name)).toEqual(["ExperimentTree"]);
  });
});

describe("store", () => {
  test("mirrors mutations into attached sessions and hydrates late joiners", () => {
    const store = new Store("t");
    store.push("user", "hi");
    const session = { ...structuredClone(store.state), messages: [], input: "draft" };
    const release = store.attach(session);
    expect(session.messages).toHaveLength(1);
    expect(session.input).toBe("draft"); // a surface keeps its own draft
    store.push("assistant", "hello");
    expect(session.messages.map((m: any) => m.text)).toEqual(["hi", "hello"]);
    release();
    store.push("user", "again");
    expect(session.messages).toHaveLength(2);
  });

  test("setPath creates intermediate objects", () => {
    const root: Record<string, unknown> = {};
    setPath(root, "data.Tree.selected", "a");
    expect(root).toEqual({ data: { Tree: { selected: "a" } } });
  });

  test("app names", () => {
    expect(checkAppName("ExperimentTree")).toBeNull();
    expect(checkAppName("tree")).not.toBeNull();
    expect(checkAppName("Text")).not.toBeNull();
    expect(checkAppName("../Evil")).not.toBeNull();
  });
});
