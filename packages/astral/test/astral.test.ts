import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedProvider, tc } from "@hypen-space/gloop-loop/testing";
import type { AIProvider } from "@hypen-space/gloop-loop";
import { runAstral, startAstral, type Astral } from "../src/astral.js";
import { DemoProvider, EXPERIMENT_TREE_SOURCE } from "../src/demo.js";
import { Store, setPath } from "../src/store.js";
import { SettingsStore } from "../src/settings.js";
import { claudeProjectDir } from "../src/import.js";
import { mkdirSync, statSync } from "node:fs";
import { toBlocks } from "../src/messages.js";
import { checkAppName, SHELL_PARTS, Workspace } from "../src/workspace.js";

let astral: Astral | null = null;
let dirs: string[] = [];
let dir = "";
let port = 4900;

const tmp = () => { const d = mkdtempSync(join(tmpdir(), "astral-")); dirs.push(d); return d; };

async function boot(extra: Partial<Parameters<typeof startAstral>[0]> = {}): Promise<Astral> {
  dir ||= tmp();
  astral = await startAstral({
    projectDir: dir, provider: new DemoProvider(), model: "demo", port: port++,
    registryFile: join(dir, "registry.json"),
    // Nothing from the machine running the tests: its own settings and sessions stay out.
    settings: new SettingsStore(join(dir, "settings.json")),
    claudeHome: join(dir, "claude-home"), codexHome: join(dir, "codex-home"),
    ...extra,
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

    // A card has resize grips on every edge and corner. An app card is as tall as its app
    // until a grip that controls its height is used.
    const size = () => { const c = a.store.state.cards.find((c) => c.kind === "app")!; return [c.x, c.y, c.w, c.height]; };
    expect(size()).toEqual([700, 310, app!.w, "auto"]);
    act("cardResized", { item: "card-ExperimentTree", edge: "e", dx: 200, dy: 99, within: { w: app!.w, h: 400 } });
    expect(size()).toEqual([700, 310, app!.w + 200, "auto"]); // the right edge: width only
    act("cardResized", { item: "card-ExperimentTree", edge: "se", dx: 0, dy: -50, within: { w: app!.w + 200, h: 400 } });
    expect(size()).toEqual([700, 310, app!.w + 200, 350]);
    // The left and top grips move the card so that the opposite edge stays put.
    act("cardResized", { item: "card-ExperimentTree", edge: "nw", dx: -100, dy: 30, within: { w: app!.w + 200, h: 350 } });
    expect(size()).toEqual([600, 340, app!.w + 300, 320]);
    act("cardResized", { item: "chat", edge: "se", dx: -9999, dy: -9999, within: { w: 420, h: 656 } });
    expect(a.store.state.cards.find((c) => c.kind === "chat")).toMatchObject({ x: 40, y: 60, w: 280, height: 160 });
    act("cardResized", { item: "chat", edge: "w", dx: 9999, dy: 0, within: { w: 280, h: 160 } }); // already at its narrowest
    expect(a.store.state.cards.find((c) => c.kind === "chat")).toMatchObject({ x: 40, w: 280 });
    expect(JSON.parse(readFileSync(join(a.threads.active.dir, "ui.json"), "utf8"))).toMatchObject({
      pinned: [{ x: 600, y: 340, w: app!.w + 300, h: 320 }], chatAt: { w: 280, h: 160 },
    });

    // The board zooms in steps, and "back to start" undoes it.
    act("zoomIn"); expect(a.store.state.view.zoomLabel).toBe("125%");
    act("zoomOut"); act("zoomOut"); expect(a.store.state.pan[0]!.zoom).toBe(0.8);
    act("panReset"); expect(a.store.state.view).toMatchObject({ zoomLabel: "100%", panned: false });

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
    for (const part of ["App", "Sidebar", "Chat", "Message", "Composer", "Canvas", "Voice", "Settings"] as const) {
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
    const running = await runAstral({
      projectDir: one, provider: new DemoProvider(), model: "demo", port: port++, registryFile,
      settings: new SettingsStore(join(one, "settings.json")), claudeHome: join(one, "claude-home"), codexHome: join(one, "codex-home"),
    });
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

describe("settings, engines and import", () => {
  const act = (a: Astral, name: string, payload: unknown = {}, state: any = a.store.state) =>
    (a.server as any)._module.handlers.onAction.get(name)({ action: { payload }, state, context: undefined });

  test("without a key the settings screen opens, and sending says what is missing", async () => {
    const a = await boot({ provider: undefined, model: undefined });
    expect(a.store.state.settings).toMatchObject({ open: true, keySet: false });
    await new Promise<void>((done) => { a.send("hello"); setTimeout(done, 50); });
    expect(a.store.state.messages.at(-1)).toMatchObject({ kind: "error", text: "Add an OpenRouter key in Settings to use the Gloop engine." });
  });

  test("a saved key is kept privately and never reaches the window", async () => {
    const a = await boot();
    const session = structuredClone(a.store.state);
    session.draft.key = "sk-or-v1-secret-1234";
    act(a, "saveKey", {}, session);
    expect(session.draft.key).toBe(""); // the field is cleared
    expect(a.store.state.settings).toMatchObject({ keySet: true, keyHint: "saved · ends in 1234" });
    expect(JSON.stringify(a.store.state)).not.toContain("sk-or-v1-secret");
    const file = join(dir, "settings.json");
    expect(JSON.parse(readFileSync(file, "utf8")).openrouterKey).toBe("sk-or-v1-secret-1234");
    expect(statSync(file).mode & 0o077).toBe(0); // readable by the user only
    act(a, "clearKey");
    expect(a.store.state.settings.keySet).toBe(false);
  });

  test("the engine is chosen in settings, per thread until the thread starts", async () => {
    const a = await boot();
    expect(a.store.state.engine).toEqual({ id: "gloop", label: "Gloop", locked: false });
    act(a, "setEngine", { id: "claude" });
    expect(a.store.state.engine).toMatchObject({ id: "claude", label: "Claude Code" });
    expect(a.store.state.settings.engines.find((e) => e.active)!.id).toBe("claude");
    act(a, "cycleEngine");
    expect(a.threads.active.engine).toBe("codex");
    act(a, "cycleEngine");
    expect(a.threads.active.engine).toBe("gloop");
    await say(a, "hello");
    expect(a.store.state.engine.locked).toBe(true);
    act(a, "cycleEngine"); // a started thread stays where it is
    expect(a.threads.active.engine).toBe("gloop");
    // New threads use the default from settings.
    a.threads.startNew();
    expect(a.threads.active.engine).toBe("claude");
  });

  test("an engine whose SDK is missing says how to get it", async () => {
    const a = await boot();
    const thread = a.threads.active;
    thread.setEngine("codex");
    // Not installed in this package: the dynamic import fails.
    let installed = true;
    try { await import("@openai/codex-sdk" as string); } catch { installed = false; }
    if (installed) return;
    await new Promise<void>((done) => { thread.send("hi"); setTimeout(done, 100); });
    expect(thread.messages.at(-1)!.text).toContain("Codex is not installed. Run `bun add @openai/codex-sdk`");
  });

  test("Claude Code and Codex sessions of the project come in as threads that continue there", async () => {
    dir = tmp();
    const claude = claudeProjectDir(dir, join(dir, "claude-home"));
    mkdirSync(claude, { recursive: true });
    const line = (o: unknown) => JSON.stringify(o) + "\n";
    writeFileSync(join(claude, "11111111-aaaa.jsonl"),
      line({ type: "user", sessionId: "11111111-aaaa", cwd: dir, message: { role: "user", content: "fix the flaky test" } }) +
      line({ type: "user", sessionId: "11111111-aaaa", isMeta: true, message: { role: "user", content: "<local-command-stdout>noise</local-command-stdout>" } }) +
      line({ type: "assistant", sessionId: "11111111-aaaa", message: { role: "assistant", content: [
        { type: "text", text: "Looking at it." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } }] } }) +
      line({ type: "user", sessionId: "11111111-aaaa", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "1 fail" }] } }) +
      line({ type: "assistant", sessionId: "11111111-aaaa", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "subagent chatter" }] } }) +
      line({ type: "assistant", sessionId: "11111111-aaaa", message: { role: "assistant", content: [{ type: "text", text: "It was a timing issue; **fixed**." }] } }));
    const codex = join(dir, "codex-home", "sessions", "2026", "12", "01");
    mkdirSync(codex, { recursive: true });
    writeFileSync(join(codex, "rollout-2026-12-01T10-00-00-22222222-bbbb.jsonl"),
      line({ type: "session_meta", payload: { id: "22222222-bbbb", cwd: dir } }) +
      line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } }) +
      line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "add a changelog" }] } }) +
      line({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "shell", arguments: JSON.stringify({ command: ["git", "log"] }) } }) +
      line({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "{}" } }) +
      line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Added CHANGELOG.md." }] } }));
    // A session from another directory is not this project's.
    writeFileSync(join(codex, "rollout-2026-12-01T11-00-00-33333333-cccc.jsonl"),
      line({ type: "session_meta", payload: { id: "33333333-cccc", cwd: "/somewhere/else" } }) +
      line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "other project" }] } }));

    const a = await boot();
    expect(a.store.state.settings.imported).toBe("1 Claude Code and 1 Codex sessions for this project.");
    const listed = a.store.state.threads.filter((t) => t.badge);
    expect(listed.map((t) => [t.title, t.badge]).sort()).toEqual([["add a changelog", "Codex"], ["fix the flaky test", "Claude"]]);

    const claudeThread = a.threads.list().find((t) => t.source === "claude")!;
    expect(claudeThread).toMatchObject({ engine: "claude", sessionId: "11111111-aaaa", started: true });
    a.threads.open(claudeThread.id);
    expect(a.store.state.messages.map((m) => [m.kind, m.text])).toEqual([
      ["user", "fix the flaky test"], ["assistant", "Looking at it."], ["steps", "1 step · 1 failed"], ["assistant", "It was a timing issue; **fixed**."],
    ]);
    expect(a.store.state.messages[2]!.steps[0]).toMatchObject({ label: "Bash(bun test)", state: "failed" });
    expect(a.store.state.messages[3]!.blocks[0]!.text).toBe("It was a timing issue; fixed.");
    expect(a.store.state.engine).toEqual({ id: "claude", label: "Claude Code", locked: true });

    const codexThread = a.threads.list().find((t) => t.source === "codex")!;
    expect(codexThread.messages.map((m) => [m.kind, m.text])).toEqual([
      ["user", "add a changelog"], ["steps", "1 step"], ["assistant", "Added CHANGELOG.md."],
    ]);
    expect(codexThread.messages[1]!.steps[0]!.label).toBe("shell(git log)");

    // Importing again adds nothing; turning a source off stops counting it.
    act(a, "importNow");
    expect(a.threads.list().filter((t) => t.source)).toHaveLength(2);
    act(a, "toggleImport", { source: "codex" });
    act(a, "importNow");
    expect(a.store.state.settings.imported).toBe("1 Claude Code and 0 Codex session for this project.");
  });
});

describe("shell upgrades", () => {
  const seed = (text: string) => Object.fromEntries(SHELL_PARTS.map((p) => [p, `${text} ${p}\n`])) as Record<(typeof SHELL_PARTS)[number], string>;
  const read = (dir: string, part: string) => readFileSync(join(dir, ".astral", "ui", `${part}.hypen`), "utf8");

  test("an untouched shell part follows the package; a reshaped one is kept", () => {
    const dir = tmp();
    const first = new Workspace(dir, seed("// v1"));
    first.init();
    first.saveShell("Message", "// mine");
    new Workspace(dir, seed("// v2")).init();
    expect(read(dir, "Chat")).toBe("// v2 Chat\n");
    expect(read(dir, "Message")).toBe("// mine\n");
    // Reverting brings back the old seed, which then counts as untouched again.
    const third = new Workspace(dir, seed("// v3"));
    third.revertShell("Message");
    third.init();
    expect(read(dir, "Message")).toBe("// v3 Message\n");
  });

  test("a workspace from before the record updates what was never reshaped", () => {
    const dir = tmp();
    const first = new Workspace(dir, seed("// v1"));
    first.init();
    first.saveShell("Composer", "// mine");
    rmSync(join(dir, ".astral", "shell.json"));
    new Workspace(dir, seed("// v2")).init();
    expect(read(dir, "App")).toBe("// v2 App\n");
    expect(read(dir, "Composer")).toBe("// mine\n");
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

describe("pictures in app data", () => {
  test("an $image reference becomes the picture on screen and stays a reference on disk", async () => {
    const { resolveImages, shapeOf, sampleOf } = await import("../src/workspace.js");
    const dir = tmp();
    writeFileSync(join(dir, "plot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(dir, "notes.txt"), "not a picture");
    const data = { title: "Loss", plot: { $image: "plot.png" }, rows: [{ thumb: { $image: "plot.png" } }] };
    expect(resolveImages(data, dir)).toEqual({
      title: "Loss", plot: "data:image/png;base64,iVBORw==", rows: [{ thumb: "data:image/png;base64,iVBORw==" }],
    });
    // The render agent is told it is a picture, not handed megabytes of base64.
    expect(shapeOf(data)).toBe("{ title: string; plot: image; rows: Array<{ thumb: image }> }");
    expect(sampleOf(data)).toMatchObject({ plot: "data:image/png;base64,…" });
    // Nothing outside the project, nothing that is not a picture, nothing missing.
    expect(resolveImages({ $image: "../outside.png" }, dir)).toBe("");
    expect(resolveImages({ $image: "notes.txt" }, dir)).toBe("");
    expect(resolveImages({ $image: "gone.png" }, dir)).toBe("");
    // An object that merely has an $image key among others is ordinary data.
    expect(resolveImages({ $image: "plot.png", note: "x" }, dir)).toEqual({ $image: "plot.png", note: "x" });
  });
});

describe("panning the board", () => {
  test("dragging the surface moves it, within its limits, and it can be put back", async () => {
    const a = await boot();
    const act = (name: string, payload: unknown = {}) =>
      (a.server as any)._module.handlers.onAction.get(name)({ action: { payload }, state: a.store.state, context: undefined });
    expect(a.store.state.pan).toEqual([{ id: "surface", x: 0, y: 0, zoom: 1 }]);
    act("panMoved", { item: "surface", x: -240.4, y: -120 });
    expect(a.store.state.pan).toEqual([{ id: "surface", x: -240, y: -120, zoom: 1 }]);
    expect(a.store.state.view.panned).toBe(true);
    act("panMoved", { item: "surface", x: 300, y: -99999 }); // never right of / below its start, never off the end
    expect(a.store.state.pan[0]).toMatchObject({ x: 0, y: -3200 });
    act("panReset");
    expect(a.store.state.pan[0]).toMatchObject({ x: 0, y: 0 });
    // Trackpad: two fingers pan, a pinch zooms about the pointer.
    act("canvasWheel", { dx: 120, dy: 40, x: 300, y: 200 });
    expect(a.store.state.pan[0]).toMatchObject({ x: -120, y: -40, zoom: 1 });
    act("canvasPinch", { scale: 0.5, x: 300, y: 200 });
    // The board point under the pointer, (420, 240), is still under it: 300 - 420 * 0.5 = 90 → clamped to 0.
    expect(a.store.state.pan[0]).toMatchObject({ x: 0, y: 0, zoom: 0.5 });
    act("canvasPinch", { scale: 4, x: 100, y: 100 });
    expect(a.store.state.pan[0]).toMatchObject({ x: -300, y: -300, zoom: 2 });
    act("panReset");
    expect(a.store.state.view.panned).toBe(false);
  });
});

describe("GPU canvas shaders", () => {
  test("a shader is checked by the native binary, and its message comes back", async () => {
    const { checkShader } = await import("../src/workspace.js");
    const { chmodSync } = await import("node:fs");
    const dir = tmp();
    // Stands in for `astral --check-shader <file>`: fails on a shader containing "oops".
    const shell = join(dir, "astral");
    writeFileSync(shell, '#!/bin/sh\nif grep -q oops "$2"; then echo "error: unknown identifier oops"; exit 1; fi\nexit 0\n');
    chmodSync(shell, 0o755);
    const good = "@fragment fn fs_main(in: VsOut) -> @location(0) vec4f { return vec4f(1.0); }";
    expect(checkShader(good, shell)).toBeNull();
    expect(checkShader(good.replace("1.0", "oops"), shell)).toBe("error: unknown identifier oops");
    // Caught without a compiler: nothing to run.
    expect(checkShader("", shell)).toContain("empty");
    expect(checkShader("fn helper() {}", shell)).toContain("fs_main");
    // No native binary (browser only): the save is not blocked.
    expect(checkShader(good, undefined)).toBeNull();
    expect(checkShader(good, join(dir, "missing"))).toBeNull();
  });

  test("an app's shader is saved beside it, reaches the screen state, and goes when the app drops it", () => {
    const dir = tmp();
    const ws = new Workspace(dir, Object.fromEntries(SHELL_PARTS.map((p) => [p, "Column {}\n"])) as any);
    ws.init();
    const app = { name: "Field", description: "d", data: {} };
    ws.save(app, 'GpuCanvas(shader: @state.shaders.Field)', "@fragment fn fs_main() -> @location(0) vec4f { return vec4f(1.0); }");
    expect(ws.shader("Field")).toContain("fs_main");
    ws.save(app, "Column {}");
    expect(ws.shader("Field")).toBeNull();
  });
});

describe("app logic", () => {
  const LOGIC = `export default {
  zoom_in(data) { data.zoom = Math.min(2, (data.zoom ?? 1) * 2); data.label = Math.round(data.zoom * 100) + "%"; },
  pick(data, { id }) { data.selected = id ?? null; },
};`;

  test("an event the app has a handler for runs in the app; any other goes to the agent", async () => {
    const a = await boot();
    const act = (name: string, payload: unknown = {}) =>
      (a.server as any)._module.handlers.onAction.get(name)({ action: { payload }, state: a.store.state, context: undefined });
    const ws = new Workspace(dir, Object.fromEntries(SHELL_PARTS.map((p) => [p, "Column {}\n"])) as any);
    ws.save({ name: "Graph", description: "d", data: { zoom: 1, label: "100%" } }, 'Text("@{state.data.Graph.label}")', undefined, LOGIC);
    a.store.mutate((s) => { s.data.Graph = { zoom: 1, label: "100%" }; });
    const before = a.store.state.messages.length;

    await act("emit", { event: "zoom_in", app: "Graph" });
    expect(a.store.state.data.Graph).toEqual({ zoom: 2, label: "200%" });
    await act("emit", { event: "pick", app: "Graph", id: "n7" });
    expect(a.store.state.data.Graph).toMatchObject({ selected: "n7" });
    expect(a.store.state.messages.length).toBe(before); // the agent heard nothing
    expect(a.store.state.busy).toBe(false);

    await act("emit", { event: "refresh", app: "Graph" }); // no handler: the agent's
    await a.idle();
    expect(a.store.state.messages.length).toBeGreaterThan(before);
  });

  test("logic is checked when it is saved", async () => {
    const { checkLogic } = await import("../src/logic.js");
    expect(await checkLogic(LOGIC, { zoom: 1 })).toBeNull();
    expect(await checkLogic("export default { a(data) { return data.missing.field; } }", {})).toContain('handler "a" throws');
    expect(await checkLogic("export default 3", {})).toContain("export default");
    expect(await checkLogic("export default { a: 1 }", {})).toContain("not a function");
    expect(await checkLogic("this is not javascript", {})).not.toBeNull();
    expect(await checkLogic("", {})).toContain("empty");
  });
});
