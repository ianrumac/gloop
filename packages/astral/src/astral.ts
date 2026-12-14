/**
 * Astral: agents and their conversations, rendered as a Hypen app that the
 * agent can rewrite.
 *
 *   thread agents (code mode) ──events──▶ Thread ──▶ Store ──mirrors──▶ Hypen sessions
 *     │   ▲                                                                │ patches
 *     │   └────────────── send / emit actions ◀──── any Hypen client (native window, web)
 *     └─ ui.render(name, brief, data) ──▶ render agent ──▶ .astral/ui/*.hypen
 *
 * One process serves one project (a directory): its threads, its cached
 * apps, its shell and theme.  `startAstral` runs one; `runAstral` keeps one
 * running and swaps it when the user opens another project.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { HypenApp } from "@hypen-space/core";
import { RemoteServer } from "@hypen-space/server";
import { OpenRouterProvider, type AIProvider, type ToolDefinition } from "@hypen-space/gloop-loop";
import { Store, setPath, type AstralState } from "./store.js";
import { keepImageRefs, Workspace } from "./workspace.js";
import { AppLogic } from "./logic.js";
import { SEED_SHELL } from "./seed.js";
import { ICONS } from "./icons.js";
import { Renderer } from "./renderer.js";
import { Thread, Threads, type ThreadHost } from "./thread.js";
import { ClaudeEngine, CodexEngine, ENGINE_KINDS, ENGINE_LABELS, gloopEngine, type EngineKind } from "./engine.js";
import { SettingsStore } from "./settings.js";
import { claudeProjects, claudeSessions, codexSessions, type ImportedSession } from "./import.js";
import { PRESETS } from "./theme.js";
import { McpServer } from "./mcp.js";
import { Projects } from "./projects.js";
import { canvasTools, closeApp, moveCard, resizeCard, showApp, syncApps, type CanvasHost } from "./tools.js";
import { DEFAULT_THEME, resolveTheme } from "./theme.js";
import { Voice, type VoiceSettings } from "./voice.js";
import type { VoiceApi } from "./voice-api.js";
import { CommandAudio, type AudioIO } from "./audio.js";
import { mainPrompt, TOOLS_GUIDE, UI_GUIDE } from "./prompt.js";

export interface AstralOptions {
  projectDir: string;
  /** The user's settings (key, engine, models).  Default: `~/.astral/settings.json`. */
  settings?: SettingsStore;
  /** A fixed provider and model for the gloop engine, instead of OpenRouter with the settings' key (demo, tests). */
  provider?: AIProvider;
  model?: string;
  /** Provider for the render agent.  Default: the same as the gloop engine's. */
  renderProvider?: AIProvider;
  /** Where Claude Code and Codex keep their sessions, when not the usual place (tests). */
  claudeHome?: string;
  codexHome?: string;
  port?: number;
  hostname?: string;
  /** Replace the project's shell with the stock one. */
  resetShell?: boolean;
  /** Speech models.  Without it the voice controls report that voice is not set up. */
  voiceApi?: VoiceApi;
  /** Speaker, and the microphone for clients that have none of their own.  Default: system commands. */
  audio?: AudioIO;
  /** Use the client's microphone (Hypen `mic.record`) when it offers one.  Default true. */
  clientMic?: boolean;
  /** Open a thread: `true` for the most recent, or its id.  Default: a new one. */
  resume?: boolean | string;
  /** Where the list of opened projects is kept.  Default `~/.astral/projects.json`. */
  registryFile?: string;
  /** The user picked another project in the sidebar (see `runAstral`). */
  onOpenProject?: (path: string) => void;
}

export interface Astral {
  store: Store;
  workspace: Workspace;
  threads: Threads;
  server: RemoteServer;
  /** The canvas tools of the active thread's agent (`ui.*` in code mode). */
  tools: ToolDefinition[];
  voice: Voice | null;
  projectDir: string;
  port: number;
  /** Send a user message to the active thread, as the composer does. */
  send(text: string): void;
  /** Resolves when the active thread's agent has finished. */
  idle(): Promise<void>;
  /** `handover`: another Astral is about to take this port — tell clients to reconnect. */
  stop(options?: { handover?: boolean }): Promise<void>;
}

const SUGGESTIONS = [
  "Show me what is in this project",
  "What changed here recently?",
  "Draw a dashboard of the test results",
];

function ago(time: number): string {
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export async function startAstral(options: AstralOptions): Promise<Astral> {
  const projectDir = resolve(options.projectDir);
  const port = options.port ?? 4321;
  const workspace = new Workspace(projectDir, SEED_SHELL);
  workspace.init({ resetShell: options.resetShell });
  const projects = new Projects(options.registryFile);
  projects.touch(projectDir);

  const settings = options.settings ?? new SettingsStore();
  // The gloop engine's model and provider: fixed by the caller, or OpenRouter as set up in settings.
  const model = () => options.model ?? settings.current.model;
  const provider = (): AIProvider => options.provider ?? new OpenRouterProvider({ apiKey: settings.openrouterKey });
  const ready = (kind: EngineKind): string | null =>
    kind === "gloop" && !options.provider && !settings.openrouterKey
      ? "Add an OpenRouter key in Settings to use the Gloop engine."
      : null;

  const store = new Store("Astral");
  store.mutate((s) => {
    s.project = { name: basename(projectDir) || projectDir, path: projectDir };
    s.suggestions = SUGGESTIONS.map((text, i) => ({ id: `s${i}`, text }));
  });
  const syncProjects = () => store.mutate((s) => {
    s.projects = projects.list().map((p) => ({ id: p.path, name: p.name, path: p.path, active: p.path === projectDir }));
  });
  syncProjects();

  // The theme belongs to the project, like its apps.
  const themeFile = resolve(projectDir, ".astral", "theme.json");
  if (existsSync(themeFile)) {
    try {
      const { name, ...tokens } = JSON.parse(readFileSync(themeFile, "utf8"));
      const resolved = resolveTheme(DEFAULT_THEME, tokens);
      if ("theme" in resolved) store.mutate((s) => { s.theme = { ...resolved.theme, name: typeof name === "string" ? name : "custom" }; });
    } catch {
      // A theme file that no longer reads falls back to the default.
    }
  }

  let server!: RemoteServer;
  const renderer = new Renderer({
    provider: () => options.renderProvider ?? provider(),
    model,
    onStatus: (status) => store.mutate((s) => { s.status = status; }),
  });
  const reload = async () => {
    await server.reload();
    claimScopes();
  };
  const canvasHost = (thread: Thread): CanvasHost => ({
    store,
    workspace,
    renderer,
    transcript: thread,
    saveTheme: (theme) => writeFileSync(themeFile, JSON.stringify(theme, null, 2) + "\n"),
    reload,
  });
  syncApps({ store, workspace });

  // ── Layout ───────────────────────────────────────────────────────────
  // Which panes show is the user's choice (hide the chat, hide the sidebar);
  // the rest follows from what is open in the canvas.
  // What apps do without the agent, and writing the result back, a moment later.
  const appLogic = new AppLogic(workspace.appsDir);
  const pendingSaves = new Map<string, ReturnType<typeof setTimeout>>();
  const saveAppData = (name: string) => {
    clearTimeout(pendingSaves.get(name));
    pendingSaves.set(name, setTimeout(() => {
      pendingSaves.delete(name);
      const app = workspace.read(name);
      // Never a resolved picture: keep any { $image } the saved data has.
      if (app) workspace.saveData({ ...app, data: keepImageRefs(structuredClone(store.state.data[name]), app.data) });
    }, 600));
  };
  const panes = { chat: true, sidebar: true };
  // How far the board's surface has been dragged. It only moves up and left of
  // its start, so the cards' own coordinates never go negative.
  const pan = { x: 0, y: 0 };
  const PAN_LIMIT = { x: 4800, y: 3200 };
  // The board's zoom, stepped by the − / + buttons and Cmd/Ctrl −, =, 0.
  let zoom = 1;
  const ZOOMS = [0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2];
  const ZOOM_RANGE = { min: 0.25, max: 2 };
  const setPan = (x: number, y: number) => {
    pan.x = Math.min(0, Math.max(-PAN_LIMIT.x, Math.round(x)));
    pan.y = Math.min(0, Math.max(-PAN_LIMIT.y, Math.round(y)));
  };
  /** Zoom to `next`, keeping the board point under (x, y) of the viewport where it is. */
  const zoomAbout = (next: number, x: number, y: number) => {
    const to = Math.min(ZOOM_RANGE.max, Math.max(ZOOM_RANGE.min, next));
    if (!Number.isFinite(to) || to === zoom) return;
    const bx = (x - pan.x) / zoom, by = (y - pan.y) / zoom;
    zoom = Math.round(to * 1000) / 1000;
    setPan(x - bx * zoom, y - by * zoom);
  };
  const zoomBy = (step: number) => {
    const i = ZOOMS.reduce((best, z, k) => (Math.abs(z - zoom) < Math.abs(ZOOMS[best]! - zoom) ? k : best), 0);
    zoom = ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, i + step))]!;
    store.mutate(layout);
  };
  // Set by the native window when it draws under a transparent title bar.
  const titlebarInset = Number(process.env.ASTRAL_TITLEBAR_INSET ?? 0) || 0;
  const layout = (s: AstralState) => {
    const open = s.pinned.length > 0;
    // With apps open, the chat is one more card on the board; alone, it fills the window.
    const chatCard = panes.chat && open
      ? [{ id: "chat", kind: "chat" as const, app: "", ...s.chatAt }]
      : [];
    s.cards = [
      ...chatCard.map((c) => ({ ...c, height: c.h as number | "auto", sized: true, auto: false })),
      ...s.pinned.map((p) => ({
        id: p.id, app: p.app, x: p.x, y: p.y, w: p.w, kind: "app" as const,
        // An app card is as tall as its app until the user gives it a size.
        height: p.h ?? ("auto" as const), sized: p.h !== undefined, auto: p.h === undefined,
      })),
    ];
    s.pins = s.cards.map((c) => ({ id: c.id, x: c.x, y: c.y }));
    s.pan = [{ id: "surface", ...pan, zoom }];
    s.panPins = [{ id: "surface", ...pan }];
    s.view = {
      chat: panes.chat, chatHidden: !panes.chat,
      sidebar: panes.sidebar, sidebarHidden: !panes.sidebar,
      // With the chat hidden the board is all there is, cards or not.
      canvas: open || !panes.chat,
      chatWide: panes.chat && !open,
      canvasEmpty: !open,
      // The board has been dragged away from where it starts.
      panned: pan.x !== 0 || pan.y !== 0 || zoom !== 1,
      zoomLabel: `${Math.round(zoom * 100)}%`,
      inset: titlebarInset,
      // Without the sidebar the window buttons sit over the top bar instead.
      barInset: titlebarInset > 0 && !panes.sidebar ? 78 : 0,
      chromeless: process.env.ASTRAL_CHROMELESS === "1",
    };
  };
  store.mutate(layout);

  // ── Threads ──────────────────────────────────────────────────────────
  let voice: Voice | null = null;
  let threads!: Threads;
  const syncThreads = () => {
    if (!threads) return;
    const active = threads.active;
    store.mutate((s) => {
      s.threads = threads.list()
        .filter((t) => !t.isEmpty || t === active)
        .map((t) => ({
          id: t.id, title: t.title, when: ago(t.updatedAt), active: t === active, busy: t.busy,
          // Where a thread runs, when that is not the usual engine.
          badge: t.engine === "gloop" ? "" : t.engine === "claude" ? "Claude" : "Codex",
        }));
      s.engine = { id: active.engine, label: ENGINE_LABELS[active.engine], locked: active.started };
      s.title = active.title;
      s.busy = active.busy;
      s.status = active.status;
      s.empty = active.isEmpty;
    });
  };
  // Names shown for tool calls: the SDK path in code mode, a plain name elsewhere.
  const TOOL_LABELS: Record<string, string> = {
    Bash: "shell.run", ReadFile: "fs.read", WriteFile: "fs.write", Patch_file: "fs.patch", AskUser: "user.ask",
    Remember: "memory.remember", Forget: "memory.forget", ManageContext: "context.manage",
    command_execution: "shell", file_change: "edit", mcp_tool_call: "tool", web_search: "web",
  };
  const openRouterEnv = () => ({
    ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
    ANTHROPIC_AUTH_TOKEN: settings.openrouterKey,
    ANTHROPIC_API_KEY: "",
  });
  const mcp = new McpServer();
  const threadHost: ThreadHost = {
    defaultEngine: () => settings.current.engine,
    createEngine: async (thread, ctx) => {
      const context = { ...ctx, projectDir };
      const problem = ready(thread.engine);
      if (problem) throw new Error(problem);
      if (thread.engine === "claude") {
        return new ClaudeEngine(context, {
          model: settings.current.claudeModel || undefined,
          instructions: `${mainPrompt({ projectDir })}\n\n${TOOLS_GUIDE}`,
          ...(settings.current.claudeAuth === "openrouter" ? { env: openRouterEnv() } : {}),
        });
      }
      if (thread.engine === "codex") {
        return new CodexEngine(context, {
          model: settings.current.codexModel || undefined,
          toolsUrl: mcp.expose(thread.id, () => context.tools),
          instructions: `${mainPrompt({ projectDir })}\n\n${TOOLS_GUIDE.replace("mcp__astral__<Tool>", "<Tool> on the astral MCP server")}`,
          ...(settings.current.codexAuth === "openrouter"
            ? { apiKey: settings.openrouterKey, baseUrl: "https://openrouter.ai/api/v1" }
            : {}),
        });
      }
      // Code mode: the agent writes programs against an SDK, so it can fetch
      // data and hand it to `ui.render` in one run without reading it itself.
      return gloopEngine(context, {
        provider: provider(),
        model: model(),
        system: mainPrompt({ projectDir }),
        codeMode: { guide: UI_GUIDE, nativeTools: [] },
        confirm: async () => true,
      });
    },
    tools: (thread) => canvasTools(canvasHost(thread)),
    toolLabel: (name) => TOOL_LABELS[name] ?? canvasLabels.get(name) ?? name,
    view: (fn) => store.mutate((s) => { fn(s); s.empty = s.messages.length === 0; layout(s); }),
    changed: () => syncThreads(),
    replied: (thread, text) => { if (thread.active) void voice?.onReply(text); },
  };
  const canvasLabels = new Map<string, string>();
  const conversationsDir = resolve(projectDir, ".astral", "conversations");
  const imported = importSessions(conversationsDir, projectDir, settings, options);
  threads = new Threads(conversationsDir, threadHost, options.resume);
  for (const tool of canvasTools(canvasHost(threads.active))) canvasLabels.set(tool.name, tool.sdk ?? tool.name);
  // Messages from outside a thread's own agent (voice, errors) go to the one on screen.
  store.transcript = {
    push: (kind, text, app) => threads.active.push(kind, text, app),
    setText: (id, text) => threads.active.setText(id, text),
  };
  syncThreads();

  const send = (text: string) => threads.active.send(text);

  // ── Settings ─────────────────────────────────────────────────────────
  const syncSettings = (notice = "") => store.mutate((s) => {
    const c = settings.current;
    Object.assign(s.settings, {
      engines: ENGINE_KINDS.map((id) => ({
        id, label: ENGINE_LABELS[id], active: c.engine === id,
        hint: id === "gloop" ? "Astral's own agent, through OpenRouter. Draws apps; cheapest to run."
          : id === "claude" ? "Claude Code, through the Claude Agent SDK. Draws apps; uses your Claude login or key."
          : "Codex, through the Codex SDK. Draws apps; uses your Codex login or key.",
      })),
      keySet: settings.openrouterKey !== "", keyHint: settings.keyHint,
      model: options.model ?? c.model, claudeModel: c.claudeModel, codexModel: c.codexModel,
      claudeOpenRouter: c.claudeAuth === "openrouter", codexOpenRouter: c.codexAuth === "openrouter",
      importClaude: c.importClaude, importCodex: c.importCodex,
      themes: Object.keys(PRESETS).map((id) => ({ id, active: s.theme.name.replace("*", "") === id })),
      notice,
    });
    s.nav.model = (c.engine === "gloop" ? (options.model ?? c.model) : c.engine === "claude" ? (c.claudeModel || "Claude Code") : (c.codexModel || "Codex")).split("/").pop()!;
  });
  syncSettings();
  store.mutate((s) => { s.settings.imported = imported; });
  // Nothing can run yet: open settings so the first thing seen is how to fix that.
  if (ready(settings.current.engine)) store.mutate((s) => { s.settings.open = true; });

  // ── Voice ────────────────────────────────────────────────────────────
  const voiceFile = resolve(projectDir, ".astral", "voice.json");
  let voiceSettings: Partial<VoiceSettings> = {};
  try {
    if (existsSync(voiceFile)) voiceSettings = JSON.parse(readFileSync(voiceFile, "utf8"));
  } catch {
    // Unreadable settings fall back to the defaults.
  }
  voice = options.voiceApi
    ? new Voice({
        store,
        api: options.voiceApi,
        audio: options.audio ?? new CommandAudio(),
        settings: voiceSettings,
        clientMic: options.clientMic,
        ask: (request) => threads.active.ask(request),
        context: () => {
          const thread = threads.active;
          const recent = thread.messages
            .filter((m) => m.kind === "user" || m.kind === "assistant" || m.kind === "app")
            .slice(-6)
            .map((m) => (m.kind === "app" ? `[app on screen: ${m.app}]` : `${m.kind}: ${m.text.slice(0, 300)}`));
          return [`Project: ${basename(projectDir)}`, `Thread: ${thread.title}`, ...recent].join("\n");
        },
        saveSettings: (settings) => writeFileSync(voiceFile, JSON.stringify(settings, null, 2) + "\n"),
      })
    : null;
  // The catalogue is a network call; the panel works on the shortlist until it lands.
  void voice?.loadCatalog();
  const noVoice = () => { store.push("error", "Voice is not set up for this session."); };

  // ── UI module ────────────────────────────────────────────────────────
  // Handlers change the conversation through the store, so every surface
  // sees it; only `input` is written on the session's own state.
  // A private registry rather than the package-wide `app`, so it holds
  // nothing but what `claimScopes` below leaves in it.
  const registry = new HypenApp();
  const module = registry
    .defineState<AstralState>(structuredClone(store.state))
    .onAction("send", ({ state }) => {
      const text = state.input;
      state.input = "";
      send(text);
    })
    .onAction<{ text?: string }>("suggest", ({ action }) => { send(String(action.payload?.text ?? "")); })
    .onAction("stop", () => { threads.active.interrupt(); voice?.stopSpeaking(); })
    // Settings
    .onAction("settings", () => { store.mutate((s) => { s.settings.open = !s.settings.open; s.settings.notice = ""; }); })
    .onAction<{ id?: string }>("setEngine", ({ action }) => {
      const id = action.payload?.id as EngineKind;
      if (!ENGINE_KINDS.includes(id)) return;
      settings.update({ engine: id });
      // The thread on screen follows, if it has not started on another engine.
      threads.active.setEngine(id);
      syncSettings(`New threads run on ${ENGINE_LABELS[id]}.`);
      syncThreads();
    })
    .onAction("cycleEngine", () => {
      const thread = threads.active;
      const next = ENGINE_KINDS[(ENGINE_KINDS.indexOf(thread.engine) + 1) % ENGINE_KINDS.length]!;
      if (!thread.setEngine(next)) return;
      syncThreads();
    })
    .onAction("saveKey", ({ state }) => {
      const key = String(state.draft.key ?? "").trim();
      state.draft.key = "";
      if (!key) return syncSettings("Paste a key first.");
      settings.update({ openrouterKey: key });
      syncSettings("Key saved.");
    })
    .onAction("clearKey", () => { settings.update({ openrouterKey: "" }); syncSettings("Saved key removed."); })
    .onAction("saveModels", ({ state }) => {
      const d = state.draft;
      const patch: Record<string, string> = {};
      if (d.model?.trim()) patch.model = d.model.trim();
      if (d.claudeModel?.trim()) patch.claudeModel = d.claudeModel.trim() === "default" ? "" : d.claudeModel.trim();
      if (d.codexModel?.trim()) patch.codexModel = d.codexModel.trim() === "default" ? "" : d.codexModel.trim();
      state.draft.model = state.draft.claudeModel = state.draft.codexModel = "";
      settings.update(patch);
      syncSettings(Object.keys(patch).length ? "Models saved. They apply to new threads." : "Type a model id first.");
    })
    .onAction<{ engine?: string }>("toggleAuth", ({ action }) => {
      const c = settings.current;
      if (action.payload?.engine === "claude") settings.update({ claudeAuth: c.claudeAuth === "openrouter" ? "login" : "openrouter" });
      if (action.payload?.engine === "codex") settings.update({ codexAuth: c.codexAuth === "openrouter" ? "login" : "openrouter" });
      syncSettings();
    })
    .onAction<{ source?: string }>("toggleImport", ({ action }) => {
      const c = settings.current;
      if (action.payload?.source === "claude") settings.update({ importClaude: !c.importClaude });
      if (action.payload?.source === "codex") settings.update({ importCodex: !c.importCodex });
      syncSettings();
    })
    .onAction("importNow", () => {
      const summary = importSessions(conversationsDir, projectDir, settings, options);
      threads.rescan();
      syncThreads();
      store.mutate((s) => { s.settings.imported = summary; });
      syncSettings(summary);
    })
    .onAction<{ id?: string }>("pickTheme", ({ action }) => {
      const resolved = resolveTheme(store.state.theme, String(action.payload?.id ?? ""));
      if (!("theme" in resolved)) return;
      store.mutate((s) => { s.theme = { ...resolved.theme }; });
      writeFileSync(themeFile, JSON.stringify(resolved.theme, null, 2) + "\n");
      syncSettings();
    })
    // Threads
    .onAction("newThread", () => { threads.startNew(); })
    .onAction<{ id?: string }>("openThread", ({ action }) => { threads.open(String(action.payload?.id ?? "")); })
    .onAction<{ id?: string }>("deleteThread", ({ action }) => { void threads.remove(String(action.payload?.id ?? "")); })
    .onAction<{ id?: string }>("toggleSteps", ({ action }) => { threads.active.toggleSteps(String(action.payload?.id ?? "")); })
    // Projects
    .onAction("projectsMenu", () => {
      syncProjects();
      store.mutate((s) => { s.nav.projectsOpen = !s.nav.projectsOpen; s.nav.error = ""; });
    })
    .onAction<{ path?: string }>("openProject", ({ action, state }) => {
      const typed = String(action.payload?.path ?? state.nav.projectPath ?? "");
      const problem = Projects.problem(typed);
      if (problem) {
        store.mutate((s) => { s.nav.error = problem; });
        return;
      }
      const path = Projects.resolve(typed);
      state.nav.projectPath = "";
      store.mutate((s) => { s.nav.projectsOpen = false; s.nav.error = ""; });
      if (path === projectDir) return;
      if (!options.onOpenProject) {
        store.mutate((s) => { s.nav.error = "This session cannot switch projects."; s.nav.projectsOpen = true; });
        return;
      }
      options.onOpenProject(path);
    })
    // Apps
    .onAction<{ name?: string }>("openApp", ({ action }) => {
      const name = action.payload?.name;
      // Opened by hand: no pointer line in the conversation.
      if (name && workspace.read(name)) showApp(threads.active, name, "canvas", false);
    })
    .onAction<{ name?: string }>("closeApp", ({ action }) => { closeApp(threads.active, String(action.payload?.name ?? "")); })
    .onAction<{ item?: string; x?: number; y?: number }>("cardMoved", ({ action }) => {
      const { item, x, y } = action.payload ?? {};
      if (typeof item === "string" && typeof x === "number" && typeof y === "number") {
        moveCard(threads.active, item, x, y);
        threads.active.save();
      }
    })
    // The native window performs these itself; anywhere else they do nothing.
    .onAction("windowClose", () => {})
    .onAction("windowMinimize", () => {})
    .onAction("windowMaximize", () => {})
    // Panes
    .onAction<{ x?: number; y?: number }>("panMoved", ({ action }) => {
      const { x, y } = action.payload ?? {};
      if (typeof x !== "number" || typeof y !== "number") return;
      setPan(x, y);
      store.mutate(layout);
    })
    // Two-finger scroll over the board pans it; with Cmd/Ctrl held it zooms.
    .onAction<{ dx?: number; dy?: number; x?: number; y?: number; zoom?: boolean }>("canvasWheel", ({ action }) => {
      const { dx = 0, dy = 0, x = 0, y = 0, zoom: zooming } = action.payload ?? {};
      if (zooming) zoomAbout(zoom * Math.exp(-dy / 300), x, y);
      else setPan(pan.x - dx, pan.y - dy);
      store.mutate(layout);
    })
    // A pinch zooms about the pointer.
    .onAction<{ scale?: number; x?: number; y?: number }>("canvasPinch", ({ action }) => {
      const { scale = 1, x = 0, y = 0 } = action.payload ?? {};
      zoomAbout(zoom * scale, x, y);
      store.mutate(layout);
    })
    .onAction("panReset", () => { pan.x = 0; pan.y = 0; zoom = 1; store.mutate(layout); })
    .onAction("zoomIn", () => zoomBy(1))
    .onAction("zoomOut", () => zoomBy(-1))
    .onAction("zoomReset", () => { zoom = 1; store.mutate(layout); })
    // One of a card's resize grips was dragged by (dx, dy); `within` is the card's size before.
    .onAction<{ item?: string; edge?: string; dx?: number; dy?: number; within?: { w?: number; h?: number } }>("cardResized", ({ action }) => {
      const { item, edge = "se", dx, dy, within } = action.payload ?? {};
      if (typeof item !== "string" || typeof dx !== "number" || typeof dy !== "number") return;
      if (typeof within?.w !== "number" || typeof within?.h !== "number") return;
      resizeCard(threads.active, item, String(edge), dx, dy, { w: within.w, h: within.h });
      threads.active.save();
    })
    .onAction("toggleChat", () => { panes.chat = !panes.chat; store.mutate(layout); })
    .onAction("toggleSidebar", () => { panes.sidebar = !panes.sidebar; store.mutate(layout); })
    .onAction<{ path?: string; value?: unknown }>("set", ({ action }) => {
      const path = action.payload?.path;
      // Apps may write their own data, never the conversation.
      if (typeof path !== "string" || !path.startsWith("data.")) return;
      const value = action.payload?.value;
      store.mutate((s) => setPath(s as unknown as Record<string, unknown>, path, structuredClone(value)));
    })
    // An app's event: run by the app's own logic when it has a handler for it
    // (instant, no model), otherwise handed to the agent.
    .onAction<Record<string, unknown>>("emit", async ({ action }) => {
      const payload = action.payload ?? {};
      const app = typeof payload.app === "string" ? payload.app : "";
      const event = typeof payload.event === "string" ? payload.event : "";
      const handler = app && event ? await appLogic.handler(app, event) : null;
      if (!handler) {
        threads.active.send(`[ui event] ${JSON.stringify(payload)}`, false);
        return;
      }
      try {
        store.mutate((s) => {
          const next = handler(s.data[app], payload);
          if (next !== undefined && next !== null && typeof next === "object") s.data[app] = next;
        });
      } catch (err) {
        threads.active.send(`[ui event] ${JSON.stringify(payload)}\nThe app's own handler for it failed: ${err instanceof Error ? err.message : String(err)}`, false);
        return;
      }
      saveAppData(app);
    })
    // Voice
    .onAction("dictate", ({ context }) => (voice ? voice.toggle("dictate", context?.device) : noVoice()))
    .onAction("voiceMode", ({ context }) => (voice ? voice.toggleMode(context?.device) : noVoice()))
    .onAction("voiceTap", ({ context }) => { void voice?.tap(context?.device); })
    .onAction("voicePanel", () => (voice ? voice.togglePanel() : noVoice()))
    .onAction("voiceSpeak", () => { voice?.toggleSpeak(); })
    .onAction("voiceStop", () => { voice?.stopSpeaking(); })
    .onAction<{ id?: string }>("voiceMenu", ({ action }) => { voice?.toggleSelector(String(action.payload?.id ?? "")); })
    .onAction<{ value?: string; input?: string }>("voiceFilter", ({ action }) => {
      voice?.filter(String(action.payload?.value ?? action.payload?.input ?? ""));
    })
    .onAction<{ id?: string }>("voicePick", ({ action }) => { voice?.pick(String(action.payload?.id ?? "")); })
    .build();

  // Discovery builds a stateless module for every .hypen file, App.hypen
  // included, and two things follow that Astral has to undo after each
  // discovery (before any session reconnects):
  //  - the server gives each registered module its own action scope, so a
  //    button inside a saved app would dispatch `emit` to a module with no
  //    handlers.  Dropping the registrations (the templates stay discovered)
  //    leaves apps as plain components that resolve to the shell's module;
  //  - `reload()` adopts the discovered entry as the primary module, which
  //    would swap this module — handlers and all — for the stateless one.
  function claimScopes(): void {
    for (const name of registry.getNames()) registry.unregister(name);
    server.module("App", module);
  }

  // ── Server ───────────────────────────────────────────────────────────
  server = new RemoteServer()
    .app(registry)
    .module("App", module)
    .source(workspace.uiDir)
    .resources(ICONS)
    .config({
      port,
      hostname: options.hostname ?? "127.0.0.1",
      // The agent can run shell commands, so a page on another origin must
      // not be able to open a socket to it.  Browsers are held to Astral's
      // own origin; clients that send no Origin (the native shell) connect.
      allowedOrigins: [`http://localhost:${port}`, `http://127.0.0.1:${port}`],
      authenticate: () => true,
    })
    .session({ ttl: 3600 })
    .onSessionCreate(async (session) => {
      await session.ready;
      const live = session.moduleInstance?.getLiveState() as AstralState | undefined;
      if (!live) return;
      const release = store.attach(live);
      void session.closed.then(release);
    });
  await server.prepare();
  claimScopes();
  await server.listen();

  // "3m" labels in the sidebar age without anyone touching a thread.
  const clock = setInterval(syncThreads, 60_000);

  return {
    store, workspace, threads, server, voice, projectDir, port, send,
    get tools() { return canvasTools(canvasHost(threads.active)); },
    idle: () => threads.active.idle(),
    stop: async (stopOptions) => {
      clearInterval(clock);
      for (const timer of pendingSaves.values()) clearTimeout(timer);
      pendingSaves.clear();
      voice?.dispose();
      mcp.stop();
      // Closing as a reload makes clients reconnect on their own; they find
      // whatever is listening on the port next.
      if (stopOptions?.handover) await server.reload().catch(() => {});
      server.stop();
      await threads.stop();
    },
  };
}

/**
 * Bring this project's Claude Code and Codex sessions in as threads: one
 * thread directory each, written once.  A session already imported is left
 * alone (the thread may have moved on inside Astral).  Returns a summary.
 */
function importSessions(conversationsDir: string, projectDir: string, settings: SettingsStore, options: AstralOptions): string {
  const known = new Set<string>();
  if (existsSync(conversationsDir)) {
    for (const name of readdirSync(conversationsDir)) {
      try {
        const saved = JSON.parse(readFileSync(join(conversationsDir, name, "ui.json"), "utf8"));
        if (saved.source && saved.sessionId) known.add(`${saved.source}:${saved.sessionId}`);
      } catch { /* not a thread */ }
    }
  }
  const sources: ImportedSession[] = [
    ...(settings.current.importClaude ? claudeSessions(projectDir, options.claudeHome) : []),
    ...(settings.current.importCodex ? codexSessions(projectDir, options.codexHome) : []),
  ];
  const counts = { claude: 0, codex: 0 };
  for (const session of sources) {
    counts[session.source] += 1;
    if (known.has(`${session.source}:${session.sessionId}`)) continue;
    const dir = join(conversationsDir, `${session.source}-${session.sessionId}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ui.json"), JSON.stringify({
      title: session.title, updatedAt: session.updatedAt, engine: session.source, sessionId: session.sessionId,
      source: session.source, messages: session.messages, pinned: [],
    }, null, 2) + "\n");
  }
  // Projects those tools were used in are worth offering in the switcher.
  if (settings.current.importClaude) {
    const projects = new Projects(options.registryFile);
    for (const cwd of claudeProjects(options.claudeHome)) projects.know(cwd);
  }
  return `${counts.claude} Claude Code and ${counts.codex} Codex session${counts.claude + counts.codex === 1 ? "" : "s"} for this project.`;
}

/**
 * Keep Astral running, on whichever project the user has open.  Opening
 * another project stops this one and starts the next on the same port;
 * connected windows reconnect and find the new project.
 */
export async function runAstral(options: Omit<AstralOptions, "onOpenProject">): Promise<{ current(): Astral; stop(): Promise<void> }> {
  let astral!: Astral;
  let switching: Promise<void> = Promise.resolve();
  const start = (projectDir: string, first: boolean) =>
    startAstral({
      ...options,
      projectDir,
      // Flags that describe how this run was launched apply to the first project only.
      resetShell: first ? options.resetShell : false,
      resume: first ? options.resume : true,
      onOpenProject: (path) => {
        switching = switching.then(async () => {
          const previous = astral;
          await previous.stop({ handover: true });
          try {
            astral = await start(path, false);
          } catch (err) {
            // Never leave the user with no interface: go back to where they were.
            astral = await start(previous.projectDir, false);
            astral.store.push("error", `Could not open ${path}: ${err instanceof Error ? err.message : err}`);
          }
        });
      },
    });
  astral = await start(options.projectDir, true);
  return {
    current: () => astral,
    stop: async () => { await switching; await astral.stop(); },
  };
}
