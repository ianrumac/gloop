import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedProvider, tc } from "@hypen-space/gloop-loop/testing";
import type { AIProvider } from "@hypen-space/gloop-loop";
import { runAstral, startAstral, type Astral } from "../src/astral.js";
import { DemoProvider, EXPERIMENT_TREE_SOURCE } from "../src/demo.js";
import { Store, setPath } from "../src/store.js";
import { toBlocks } from "../src/messages.js";
import { checkAppName } from "../src/workspace.js";

let astral: Astral | null = null;
let dirs: string[] = [];
let dir = "";
let port = 4900;

const tmp = () => { const d = mkdtempSync(join(tmpdir(), "astral-")); dirs.push(d); return d; };

async function boot(extra: Partial<Parameters<typeof startAstral>[0]> = {}): Promise<Astral> {
  dir ||= tmp();
  astral = await startAstral({
    projectDir: dir, provider: new DemoProvider(), model: "demo", port: port++,
    registryFile: join(dir, "registry.json"), ...extra,
  });
  return astral;
}

async function say(a: Astral, text: string): Promise<void> {
  a.send(text);
  await a.idle();
}

function tool(a: Astral, name: string) {
  const found = a.tools.find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

const kinds = (a: Astral) => a.store.state.messages.map((m) => m.kind);

afterEach(async () => {
  await astral?.stop();
  astral = null;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  dir = "";
});

describe("replies", () => {
  test("a plain answer shows as an assistant message with display blocks", async () => {
    const a = await boot();
    await say(a, "hello");
    expect(kinds(a)).toEqual(["user", "assistant"]);
    const reply = a.store.state.messages[1]!;
    expect(reply.blocks.map((b) => b.type)).toEqual(["p", "h", "li", "li", "li", "p", "code"]);
    expect(reply.blocks[0]!.text).toStartWith("This is demo mode"); // ** stripped
    expect(a.store.state.busy).toBe(false);
  });

  test("a model that ends with CompleteTask instead of words still gets a visible end", async () => {
    // What real models did before the tool was taken away from them — and
    // what a resumed log or another provider may still do.
    const provider = new ScriptedProvider([{ toolCalls: [tc("c1", "CompleteTask", { summary: "All sorted." })] }]);
    const a = await boot({ provider });
    await say(a, "do the thing");
    expect(a.store.state.messages.at(-1)).toMatchObject({ kind: "assistant", text: "Done." });
  });

  test("a turn with no words is not silent", async () => {
    const a = await boot({ provider: new ScriptedProvider([{ text: "" }]) });
    await say(a, "anyone there?");
    expect(a.store.state.messages.at(-1)).toMatchObject({ kind: "note", text: "No reply." });
  });

  test("a question from the agent is shown, and the next message answers it", async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [tc("c1", "RunCode", { code: 'return await user.ask("Which branch?")' })] },
      { text: "Using main." },
    ]);
    const a = await boot({ provider });
    a.send("deploy");
    const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); };
    await until(() => a.store.state.messages.some((m) => m.text === "Which branch?"));
    expect(a.store.state.status).toBe("Waiting for your answer");
    await say(a, "main");
    expect(a.store.state.messages.at(-1)).toMatchObject({ kind: "assistant", text: "Using main." });
    expect(JSON.stringify(provider.calls.at(-1)!.messages)).toContain("main");
  });

  test("the agent's shell and files are rooted in the project, not where Astral was launched", async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [tc("c1", "RunCode", { code: 'await fs.write("note.txt", "hi"); return (await shell.run("pwd && cat note.txt")).stdout' })] },
      { text: "ok" },
    ]);
    const a = await boot({ provider });
    await say(a, "where are you?");
    expect(readFileSync(join(dir, "note.txt"), "utf8")).toBe("hi");
    const result = JSON.stringify(provider.calls.at(-1)!.messages);
    expect(result).toContain(dir.split("/").pop()!);
    expect(result).not.toContain(process.cwd() + "\\n");
  });

  test("a provider error is shown", async () => {
    const a = await boot({ provider: new ScriptedProvider([{ failBefore: new Error("401 No auth credentials found") }]) });
    await say(a, "hi");
    expect(a.store.state.messages.some((m) => m.kind === "error" && m.text.includes("401"))).toBe(true);
  });

  test("markdown becomes blocks; an unfinished code fence is still code", () => {
    expect(toBlocks("# T\n\nA *b* `c`\nd\n\n1. one\n- two\n> q\n```\nx = 1\n").map((b) => [b.type, b.text])).toEqual([
      ["h", "T"], ["p", "A b c d"], ["li", "one"], ["li", "two"], ["quote", "q"], ["code", "x = 1"],
    ]);
  });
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

    expect(kinds(a)).toEqual(["user", "steps", "ref", "assistant"]);
    const steps = a.store.state.messages[1]!;
    expect(steps).toMatchObject({ state: "ok", text: "3 steps", open: false });
    expect(steps.steps.map((s) => [s.nested, s.label.split("(")[0]])).toEqual([[false, expect.any(String)], [true, "ui.list"], [true, "ui.render"]]);
    expect(a.store.state.apps.map((x) => x.name)).toEqual(["ExperimentTree"]);
    expect((a.store.state.data.ExperimentTree as any).rows).toHaveLength(7);
  });

  test("UI source never enters the main conversation", async () => {
    const a = await boot();
    await say(a, "show experiments");
    const history = JSON.stringify(await a.threads.active.history());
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
    // Already on the board: raised, not announced a second time.
    expect(kinds(a).filter((k) => k === "ref")).toHaveLength(1);
    expect(a.store.state.pinned.map((p) => p.app)).toEqual(["ExperimentTree"]);
  });

  test("apps are cards on a board; the chat joins it as a card, and either can be hidden or moved", async () => {
    const a = await boot();
    const act = (name: string, payload: unknown = {}) =>
      (a.server as any)._module.handlers.onAction.get(name)({ action: { payload }, state: a.store.state, context: undefined });
    expect(a.store.state.view).toMatchObject({ chat: true, chatWide: true, canvas: false, canvasEmpty: true });
    expect(a.store.state.cards).toEqual([]);

    await say(a, "show experiments");
    expect(a.store.state.view).toMatchObject({ canvas: true, chatWide: false, canvasEmpty: false });
    expect(a.store.state.cards.map((c) => [c.id, c.kind])).toEqual([["chat", "chat"], ["card-ExperimentTree", "app"]]);
    expect(kinds(a)).not.toContain("app"); // nothing embedded in the conversation
    const [chat, app] = a.store.state.cards;
    expect(app!.x).toBeGreaterThan(chat!.x + chat!.w); // placed beside the chat, not on it

    // Dropping a card moves it, for good.
    act("cardMoved", { item: "card-ExperimentTree", x: 700.4, y: 310 });
    act("cardMoved", { item: "chat", x: 40, y: 60 });
    expect(a.store.state.cards.find((c) => c.kind === "app")).toMatchObject({ x: 700, y: 310 });
    expect(a.store.state.cards.find((c) => c.kind === "chat")).toMatchObject({ x: 40, y: 60 });
    const saved = JSON.parse(readFileSync(join(a.threads.active.dir, "ui.json"), "utf8"));
    expect(saved.pinned[0]).toMatchObject({ app: "ExperimentTree", x: 700, y: 310 });

    act("toggleChat");
    expect(a.store.state.view).toMatchObject({ chat: false, chatHidden: true, canvas: true });
    expect(a.store.state.cards.map((c) => c.kind)).toEqual(["app"]);
    await say(a, "hello"); // still usable with the chat hidden
    expect(a.store.state.messages.at(-1)!.kind).toBe("assistant");

    act("closeApp", { name: "ExperimentTree" });
    // With the chat hidden the board stays, showing its empty state.
    expect(a.store.state.view).toMatchObject({ canvas: true, canvasEmpty: true });
    act("toggleChat");
    expect(a.store.state.view).toMatchObject({ chatWide: true, canvas: false });

    act("openApp", { name: "ExperimentTree" }); // opened by hand: no line in the chat
    expect(kinds(a).filter((k) => k === "ref")).toHaveLength(1);
    act("toggleSidebar");
    expect(a.store.state.view).toMatchObject({ sidebar: false, sidebarHidden: true });
  });

  test("an app can still be placed inline when it belongs in the answer", async () => {
    const a = await boot();
    await say(a, "show experiments");
    expect(await tool(a, "ShowApp").execute({ name: "ExperimentTree", placement: "inline" })).toBe("Showing ExperimentTree.");
    expect(a.store.state.messages.at(-1)).toMatchObject({ kind: "app", app: "ExperimentTree" });
  });

  test("a ui event reaches the agent without appearing as a user message", async () => {
    const a = await boot();
    await say(a, "show experiments");
    a.threads.active.send('[ui event] {"event":"refresh","app":"ExperimentTree"}', false);
    await a.idle();
    expect((a.store.state.data.ExperimentTree as any).summary).toContain("refreshed 1×");
    expect(kinds(a).filter((k) => k === "user")).toHaveLength(1);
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
    expect(a.store.state.theme).toMatchObject({ name: "paper", bg: "#f7f6f2" });
    expect(await tool(a, "SetTheme").execute({ theme: '{"accent":"#f59e0b","radius":4}' })).toBe("Theme set to paper*.");
    expect(await tool(a, "SetTheme").execute({ theme: '{"acent":"#fff"}' })).toStartWith('Error: unknown token "acent"');
    for (const part of ["App", "Sidebar", "Chat", "Message", "Composer", "Canvas", "Voice"] as const) {
      expect(a.workspace.readShell(part)).not.toMatch(/#[0-9a-f]{6}/i);
    }
    await a.stop();
    const again = await boot();
    expect(again.store.state.theme).toMatchObject({ accent: "#f59e0b", radius: 4, name: "paper*" });
  });

  test("a render agent that keeps producing broken source fails the job and saves nothing", async () => {
    const broken = new ScriptedProvider(
      Array.from({ length: 6 }, (_, i) => ({ toolCalls: [tc(`c${i}`, "Save", { source: 'Column { Text("oops" }' })] })),
    );
    const a = await boot({ renderProvider: broken as AIProvider });
    const out = await tool(a, "RenderApp").execute({ name: "Broken", brief: "anything", data: "{}" });
    expect(out).toStartWith("Error: Broken was not built — the source does not parse");
    expect(existsSync(join(dir, ".astral", "ui", "apps", "Broken.hypen"))).toBe(false);
    expect(a.store.state.messages).toHaveLength(0);
  });

  test("a shell change that would remove the input is refused", async () => {
    const a = await boot();
    expect(a.workspace.shellProblem("Composer", 'Row { Text("no input here") }')).toContain("lose an input bound");
    expect(a.workspace.shellProblem("Composer", a.workspace.readShell("Composer"))).toBeNull();
    expect(a.workspace.shellProblem("Composer", "// Input().bind(@state.input) @actions.send\nRow { }")).not.toBeNull();
  });
});

describe("threads and projects", () => {
  test("threads are separate conversations with their own agents", async () => {
    const a = await boot();
    await say(a, "show experiments");
    const first = a.threads.active;
    expect(a.store.state.threads).toMatchObject([{ title: "show experiments", active: true }]);

    a.threads.startNew();
    expect(a.store.state.messages).toHaveLength(0);
    expect(a.store.state.empty).toBe(true);
    await say(a, "hello");
    expect(a.store.state.threads.map((t) => [t.title, t.active])).toEqual([["hello", true], ["show experiments", false]]);
    expect(JSON.stringify(await a.threads.active.history())).not.toContain("show experiments");

    a.threads.open(first.id);
    expect(kinds(a)).toEqual(["user", "steps", "ref", "assistant"]);
    expect(a.store.state.title).toBe("show experiments");
  });

  test("an untouched new thread is not kept, and asking for another reuses it", async () => {
    const a = await boot();
    const blank = a.threads.active;
    expect(a.threads.startNew()).toBe(blank);
    await say(a, "one");
    const one = a.threads.active;
    a.threads.startNew();
    a.threads.open(one.id);
    expect(a.threads.list().map((t) => t.title)).toEqual(["one"]);
  });

  test("a thread running in the background does not write into the one on screen", async () => {
    const a = await boot();
    const first = a.threads.active;
    first.send("show experiments");
    a.threads.startNew();
    await first.idle();
    expect(a.store.state.messages).toHaveLength(0);
    expect(first.messages.map((m) => m.kind)).toEqual(["user", "steps", "ref", "assistant"]);
  });

  test("threads and their history come back on resume; apps belong to the project", async () => {
    const a = await boot();
    await say(a, "show experiments");
    const id = a.threads.active.id;
    await a.stop();

    const resumed = await boot({ resume: true });
    expect(resumed.threads.active.id).toBe(id);
    expect(kinds(resumed)).toEqual(["user", "steps", "ref", "assistant"]);
    expect(JSON.stringify(await resumed.threads.active.history())).toContain("show experiments");
    await resumed.stop();

    const fresh = await boot();
    expect(fresh.store.state.messages).toHaveLength(0);
    expect(fresh.store.state.threads.map((t) => t.title)).toContain("show experiments");
    expect(fresh.store.state.apps.map((x) => x.name)).toEqual(["ExperimentTree"]);
  });

  test("opening another project swaps everything, and the list of projects remembers both", async () => {
    const one = tmp();
    const two = tmp();
    const registryFile = join(one, "registry.json");
    const running = await runAstral({ projectDir: one, provider: new DemoProvider(), model: "demo", port: port++, registryFile });
    const first = running.current();
    await say(first, "show experiments");

    // A path that is not a folder is refused in place.
    const open = (path: string) => (first.server as any)._module.handlers.onAction.get("openProject")({ action: { payload: { path } }, state: first.store.state });
    open(join(one, "missing"));
    expect(first.store.state.nav.error).toContain("does not exist");
    expect(running.current()).toBe(first);

    open(two);
    for (let i = 0; i < 300 && running.current() === first; i++) await new Promise((r) => setTimeout(r, 10));
    const second = running.current();
    expect(second.projectDir).toBe(two);
    expect(second.store.state.apps).toEqual([]);
    expect(second.store.state.messages).toHaveLength(0);
    expect(second.store.state.projects.map((p) => [p.path, p.active])).toEqual([[two, true], [one, false]]);
    await running.stop();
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
    expect(checkAppName("Sidebar")).not.toBeNull();
    expect(checkAppName("../Evil")).not.toBeNull();
  });
});
