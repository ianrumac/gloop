import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAstral, type Astral } from "../src/astral.js";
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
  test("a request for a view becomes a saved, mounted app", async () => {
    const a = await boot();
    await say(a, "show me a tree of all the experiments we are running");

    const apps = join(dir, ".astral", "ui", "apps");
    expect(readFileSync(join(apps, "ExperimentTree.hypen"), "utf8").trim()).toBe(EXPERIMENT_TREE_SOURCE);
    expect(readFileSync(join(dir, ".astral", "ui", "AppHost.hypen"), "utf8")).toContain('Case("ExperimentTree") { ExperimentTree() }');

    const s = a.store.state;
    expect(s.messages.map((m) => m.kind)).toEqual(["user", "tool", "app", "assistant"]);
    expect(s.messages[2]!.app).toBe("ExperimentTree");
    expect(s.apps.map((x) => x.name)).toEqual(["ExperimentTree"]);
    expect((s.data.ExperimentTree as any).rows).toHaveLength(7);
    expect(s.busy).toBe(false);
  });

  test("a ui event reaches the agent and data updates without touching the template", async () => {
    const a = await boot();
    await say(a, "show experiments");
    const before = readFileSync(join(dir, ".astral", "ui", "apps", "ExperimentTree.hypen"), "utf8");
    await say(a, '[ui event] {"event":"refresh","app":"ExperimentTree"}');
    expect((a.store.state.data.ExperimentTree as any).summary).toContain("refreshed 1×");
    expect(readFileSync(join(dir, ".astral", "ui", "apps", "ExperimentTree.hypen"), "utf8")).toBe(before);
    // The data is saved with the app, so it survives a restart.
    const saved = JSON.parse(readFileSync(join(dir, ".astral", "ui", "apps", "ExperimentTree.json"), "utf8"));
    expect(saved.data.summary).toContain("refreshed 1×");
  });

  test("source that does not parse is refused and changes nothing", async () => {
    const a = await boot();
    const out = await tool(a, "RenderApp").execute({ name: "Broken", source: 'Column { Text("oops" }' });
    expect(out).toStartWith("Error: the Hypen source does not parse");
    expect(existsSync(join(dir, ".astral", "ui", "apps", "Broken.hypen"))).toBe(false);
    expect(a.store.state.messages).toHaveLength(0);
  });

  test("ReloadUI refuses a broken shell", async () => {
    const a = await boot();
    const shell = join(dir, ".astral", "ui", "App.hypen");
    const good = readFileSync(shell, "utf8");
    writeFileSync(shell, "Column { Text(");
    expect(await tool(a, "ReloadUI").execute({})).toStartWith("Error: not reloaded");
    writeFileSync(shell, good);
    expect(await tool(a, "ReloadUI").execute({})).toBe("UI reloaded.");
  });

  test("saved apps come back on the next start", async () => {
    const a = await boot();
    await say(a, "show experiments");
    await a.stop();
    astral = await startAstral({ projectDir: dir, provider: new DemoProvider(), model: "demo", port: port++ });
    expect(astral.store.state.apps.map((x) => x.name)).toEqual(["ExperimentTree"]);
    expect((astral.store.state.data.ExperimentTree as any).title).toBe("Experiments");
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
