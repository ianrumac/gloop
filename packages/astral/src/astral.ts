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

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { HypenApp } from "@hypen-space/core";
import { RemoteServer } from "@hypen-space/server";
import type { AIProvider, ToolDefinition } from "@hypen-space/gloop-loop";
import { Store, setPath, type AstralState } from "./store.js";
import { Workspace } from "./workspace.js";
import { SEED_SHELL } from "./seed.js";
import { ICONS } from "./icons.js";
import { Renderer } from "./renderer.js";
import { CHAT_CARD, projectIO, Thread, Threads, type ThreadHost } from "./thread.js";
import { Projects } from "./projects.js";
import { canvasTools, closeApp, moveCard, showApp, syncApps, type CanvasHost } from "./tools.js";
import { DEFAULT_THEME, resolveTheme } from "./theme.js";
import { Voice, type VoiceSettings } from "./voice.js";
import type { VoiceApi } from "./voice-api.js";
import { CommandAudio, type AudioIO } from "./audio.js";
import { mainPrompt, UI_GUIDE } from "./prompt.js";

export interface AstralOptions {
  projectDir: string;
  provider: AIProvider;
  model: string;
  /** Provider for the render agent.  Default: the main provider (and the same model). */
  renderProvider?: AIProvider;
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

  const store = new Store("Astral");
  store.mutate((s) => {
    s.project = { name: basename(projectDir) || projectDir, path: projectDir };
    s.suggestions = SUGGESTIONS.map((text, i) => ({ id: `s${i}`, text }));
    s.nav.model = options.model.split("/").pop() ?? options.model;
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
    provider: options.renderProvider ?? options.provider,
    model: options.model,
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
  const panes = { chat: true, sidebar: true };
  // Set by the native window when it draws under a transparent title bar.
  const titlebarInset = Number(process.env.ASTRAL_TITLEBAR_INSET ?? 0) || 0;
  const layout = (s: AstralState) => {
    const open = s.pinned.length > 0;
    // With apps open, the chat is one more card on the board; alone, it fills the window.
    const chatCard = panes.chat && open
      ? [{ id: "chat", kind: "chat" as const, app: "", x: s.chatAt.x, y: s.chatAt.y, w: CHAT_CARD.w }]
      : [];
    s.cards = [...chatCard, ...s.pinned.map((p) => ({ ...p, kind: "app" as const }))];
    s.view = {
      chat: panes.chat, chatHidden: !panes.chat,
      sidebar: panes.sidebar, sidebarHidden: !panes.sidebar,
      // With the chat hidden the board is all there is, cards or not.
      canvas: open || !panes.chat,
      chatWide: panes.chat && !open,
      canvasEmpty: !open,
      inset: titlebarInset,
      // Without the sidebar the window buttons sit over the top bar instead.
      barInset: titlebarInset > 0 && !panes.sidebar ? 78 : 0,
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
        .map((t) => ({ id: t.id, title: t.title, when: ago(t.updatedAt), active: t === active, busy: t.busy }));
      s.title = active.title;
      s.busy = active.busy;
      s.status = active.status;
      s.empty = active.isEmpty;
    });
  };
  const threadHost: ThreadHost = {
    // Code mode: the agent writes programs against an SDK, so it can fetch
    // data and hand it to `ui.render` in one run without reading it itself.
    agentOptions: () => ({
      provider: options.provider,
      model: options.model,
      system: mainPrompt({ projectDir }),
      io: projectIO(projectDir),
      codeMode: { guide: UI_GUIDE, nativeTools: [] },
      confirm: async () => true,
    }),
    tools: (thread) => canvasTools(canvasHost(thread)),
    view: (fn) => store.mutate((s) => { fn(s); s.empty = s.messages.length === 0; layout(s); }),
    changed: () => syncThreads(),
    replied: (thread, text) => { if (thread.active) void voice?.onReply(text); },
  };
  threads = new Threads(resolve(projectDir, ".astral", "conversations"), threadHost, options.resume);
  // Messages from outside a thread's own agent (voice, errors) go to the one on screen.
  store.transcript = {
    push: (kind, text, app) => threads.active.push(kind, text, app),
    setText: (id, text) => threads.active.setText(id, text),
  };
  syncThreads();

  const send = (text: string) => threads.active.send(text);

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
    // Panes
    .onAction("toggleChat", () => { panes.chat = !panes.chat; store.mutate(layout); })
    .onAction("toggleSidebar", () => { panes.sidebar = !panes.sidebar; store.mutate(layout); })
    .onAction<{ path?: string; value?: unknown }>("set", ({ action }) => {
      const path = action.payload?.path;
      // Apps may write their own data, never the conversation.
      if (typeof path !== "string" || !path.startsWith("data.")) return;
      const value = action.payload?.value;
      store.mutate((s) => setPath(s as unknown as Record<string, unknown>, path, structuredClone(value)));
    })
    .onAction<Record<string, unknown>>("emit", ({ action }) => {
      const payload = action.payload ?? {};
      threads.active.send(`[ui event] ${JSON.stringify(payload)}`, false);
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
      voice?.dispose();
      // Closing as a reload makes clients reconnect on their own; they find
      // whatever is listening on the port next.
      if (stopOptions?.handover) await server.reload().catch(() => {});
      server.stop();
      await threads.stop();
    },
  };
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
