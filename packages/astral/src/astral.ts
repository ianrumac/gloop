/**
 * Astral: one agent, one conversation, rendered as a Hypen app that the
 * agent can rewrite.
 *
 *   main agent (code mode) ──events──▶ Store ──mirrors──▶ Hypen sessions
 *     │   ▲                                                    │ patches
 *     │   └────────── send / emit actions ◀──── any Hypen client (web, native)
 *     └─ ui.render(name, brief, data) ──▶ render agent ──▶ .astral/ui/*.hypen
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HypenApp } from "@hypen-space/core";
import { RemoteServer } from "@hypen-space/server";
import {
  AgentLoop, createJsonlEventStore, isEphemeralEvent,
  type AIProvider, type AgentLoopOptions, type ToolDefinition,
} from "@hypen-space/gloop-loop";
import { Store, setPath, type AstralState } from "./store.js";
import { Workspace } from "./workspace.js";
import { SEED_SHELL } from "./seed.js";
import { Renderer } from "./renderer.js";
import { canvasTools, showApp, syncApps, type CanvasHost } from "./tools.js";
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
  title?: string;
  /** Replace the project's shell with the stock one. */
  resetShell?: boolean;
  /** Speech models.  Without it the voice controls report that voice is not set up. */
  voiceApi?: VoiceApi;
  /** Speaker, and the microphone for clients that have none of their own.  Default: system commands. */
  audio?: AudioIO;
  /** Use the client's microphone (Hypen `mic.record`) when it offers one.  Default true. */
  clientMic?: boolean;
  /** Continue a conversation: `true` for the most recent, or its id. */
  resume?: boolean | string;
}

export interface Astral {
  store: Store;
  workspace: Workspace;
  agent: AgentLoop;
  server: RemoteServer;
  /** The canvas tools given to the agent (`ui.*` in code mode). */
  tools: ToolDefinition[];
  voice: Voice | null;
  /** This conversation's id; its log and transcript are in `.astral/conversations/<id>`. */
  conversation: string;
  port: number;
  /** Send a user message, as the chat box does. */
  send(text: string): void;
  stop(): Promise<void>;
}


export async function startAstral(options: AstralOptions): Promise<Astral> {
  const projectDir = resolve(options.projectDir);
  const port = options.port ?? 4321;
  const workspace = new Workspace(projectDir, SEED_SHELL);
  workspace.init({ resetShell: options.resetShell });

  // ── Conversation ─────────────────────────────────────────────────────
  // Apps are cached per project (.astral/ui/apps); what a conversation said
  // and showed is kept per conversation, so it can be picked up again.
  const conversationsDir = resolve(projectDir, ".astral", "conversations");
  const latestFile = join(conversationsDir, "latest");
  let conversation = new Date().toISOString().replace(/[:.]/g, "-");
  let resuming = false;
  if (options.resume) {
    const wanted = options.resume === true
      ? (existsSync(latestFile) ? readFileSync(latestFile, "utf8").trim() : "")
      : options.resume;
    if (wanted && existsSync(join(conversationsDir, wanted, "log.jsonl"))) {
      conversation = wanted;
      resuming = true;
    } else if (options.resume !== true) {
      throw new Error(`No conversation "${options.resume}" in ${conversationsDir}`);
    }
  }
  const conversationDir = join(conversationsDir, conversation);
  mkdirSync(conversationDir, { recursive: true });
  writeFileSync(latestFile, conversation + "\n");
  const transcriptFile = join(conversationDir, "ui.json");

  const store = new Store(options.title ?? "Astral");
  const saveTranscript = () => {
    const { messages, pinned } = store.state;
    writeFileSync(transcriptFile, JSON.stringify({ messages, pinned }, null, 2) + "\n");
  };

  // The theme belongs to the project, like its apps.
  const themeFile = resolve(projectDir, ".astral", "theme.json");
  if (existsSync(themeFile)) {
    try {
      const saved = JSON.parse(readFileSync(themeFile, "utf8"));
      const { name, ...tokens } = saved;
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
  const host: CanvasHost = {
    store,
    workspace,
    renderer,
    saveTheme: (theme) => writeFileSync(themeFile, JSON.stringify(theme, null, 2) + "\n"),
    reload: async () => {
      await server.reload();
      claimScopes();
    },
  };
  syncApps(host);
  if (resuming && existsSync(transcriptFile)) {
    try {
      store.load(JSON.parse(readFileSync(transcriptFile, "utf8")));
      syncApps(host);
    } catch {
      // An unreadable transcript only costs the scrollback; the agent's log is separate.
    }
  }

  // ── Agent ────────────────────────────────────────────────────────────
  // Code mode: the agent writes programs against an SDK, so it can fetch
  // data and hand it to `ui.render` in one run without reading it itself.
  const agentOptions: AgentLoopOptions = {
    provider: options.provider,
    model: options.model,
    system: mainPrompt({ projectDir }),
    codeMode: { guide: UI_GUIDE },
    confirm: async () => true,
    store: createJsonlEventStore(join(conversationDir, "log.jsonl"), { filter: (e) => !isEphemeralEvent(e) }),
  };
  const agent = resuming ? await AgentLoop.resume(agentOptions) : new AgentLoop(agentOptions);
  const tools = canvasTools(host);
  for (const tool of tools) agent.addTool(tool);
  const sdkNames = new Map(tools.map((t) => [t.name, t.sdk ?? t.name]));

  // Set once the voice controller exists (it needs `send`, defined below).
  let voiceRef: Voice | null = null;
  // The assistant message currently being streamed into, if any.
  let streaming: { id: string; text: string } | null = null;
  // The last thing the agent said in the current turn — what gets read aloud.
  let lastReply = "";
  // Tool calls in flight.  A call that starts inside another (a ui.* call
  // made by a code run) is nested: it gets its own line, but a failure is
  // reported once, by the run that contains it.
  const toolLines = new Map<string, { id: string; label: string; nested: boolean }>();

  agent
    .on("busy", () => store.mutate((s) => { s.busy = true; s.status = "thinking…"; }))
    .on("idle", () => {
      store.mutate((s) => { s.busy = false; s.status = "ready"; });
      saveTranscript();
      const reply = lastReply;
      lastReply = "";
      void voiceRef?.onReply(reply);
    })
    .on("stream_chunk", (e) => {
      if (!streaming) {
        streaming = { id: store.push("assistant", "").id, text: "" };
        lastReply = "";
      }
      lastReply += e.text;
      streaming.text += e.text;
      store.setText(streaming.id, streaming.text);
    })
    .on("stream_done", () => { streaming = null; })
    .on("tool_start", (e) => {
      streaming = null;
      const nested = toolLines.size > 0;
      const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
      const preview = e.preview.replace(/\s+/g, " ");
      // A code run is shown by its code; a call it makes, by its SDK name.
      const label = e.name === "RunCode"
        ? `run  ${short(e.args?.code?.replace(/\s+/g, " ") ?? preview, 84)}`
        : `${nested ? "  " : ""}${sdkNames.get(e.name) ?? e.name}(${short(preview, 64)})`;
      toolLines.set(e.id, { id: store.push("tool", `→ ${label}`).id, label, nested });
      if (nested) store.mutate((s) => { s.status = `running ${e.name}…`; });
    })
    .on("tool_done", (e) => {
      const line = toolLines.get(e.id);
      toolLines.delete(e.id);
      if (line) store.setText(line.id, `${e.ok ? "✓" : "✗"} ${line.label}`);
      if (!e.ok && !line?.nested) store.push("error", e.output.slice(0, 600));
      if (toolLines.size > 0) store.mutate((s) => { s.status = "thinking…"; });
    })
    .on("llm_error", (e) => { store.push("error", e.error.message); })
    .on("error", (e) => { store.push("error", e.error.message); })
    .on("fatal", (e) => { store.push("error", e.error.message); })
    .on("interrupted", () => { streaming = null; toolLines.clear(); store.push("tool", "interrupted"); });

  const send = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    store.push("user", trimmed);
    agent.send(trimmed);
    agent.start();
  };

  // ── Voice ────────────────────────────────────────────────────────────
  const voiceFile = resolve(projectDir, ".astral", "voice.json");
  let voiceSettings: Partial<VoiceSettings> = {};
  try {
    if (existsSync(voiceFile)) voiceSettings = JSON.parse(readFileSync(voiceFile, "utf8"));
  } catch {
    // Unreadable settings fall back to the defaults.
  }
  const voice = options.voiceApi
    ? new Voice({
        store,
        api: options.voiceApi,
        audio: options.audio ?? new CommandAudio(),
        settings: voiceSettings,
        clientMic: options.clientMic,
        send,
        saveSettings: (settings) => writeFileSync(voiceFile, JSON.stringify(settings, null, 2) + "\n"),
      })
    : null;
  // The catalogue is a network call; the panel works on the shortlist until it lands.
  voiceRef = voice;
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
    .onAction("stop", () => { agent.interrupt(); voice?.stopSpeaking(); })
    .onAction("dictate", ({ context }) => (voice ? voice.toggle("dictate", context?.device) : noVoice()))
    .onAction("talk", ({ context }) => (voice ? voice.toggle("talk", context?.device) : noVoice()))
    .onAction("voicePanel", () => (voice ? voice.togglePanel() : noVoice()))
    .onAction("voiceSpeak", () => { voice?.toggleSpeak(); })
    .onAction("voiceStop", () => { voice?.stopSpeaking(); })
    .onAction<{ id?: string }>("voiceMenu", ({ action }) => { voice?.toggleSelector(String(action.payload?.id ?? "")); })
    .onAction<{ value?: string; input?: string }>("voiceFilter", ({ action }) => {
      voice?.filter(String(action.payload?.value ?? action.payload?.input ?? ""));
    })
    .onAction<{ id?: string }>("voicePick", ({ action }) => { voice?.pick(String(action.payload?.id ?? "")); })
    .onAction<{ name?: string }>("openApp", ({ action }) => {
      const name = action.payload?.name;
      if (name && workspace.read(name)) showApp(store, name, "stage");
    })
    .onAction<{ name?: string }>("closeApp", ({ action }) => {
      const name = action.payload?.name;
      store.mutate((s) => { s.pinned = s.pinned.filter((p) => p.app !== name); });
    })
    .onAction<{ path?: string; value?: unknown }>("set", ({ action }) => {
      const path = action.payload?.path;
      // Apps may write their own data, never the conversation.
      if (typeof path !== "string" || !path.startsWith("data.")) return;
      const value = action.payload?.value;
      store.mutate((s) => setPath(s as unknown as Record<string, unknown>, path, structuredClone(value)));
    })
    .onAction<Record<string, unknown>>("emit", ({ action }) => {
      const payload = action.payload ?? {};
      store.push("tool", `ui event ${JSON.stringify(payload)}`);
      agent.send(`[ui event] ${JSON.stringify(payload)}`);
      agent.start();
    })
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

  return {
    store, workspace, agent, server, tools, voice, conversation, port, send,
    stop: async () => {
      voice?.dispose();
      server.stop();
      await agent.stop();
      saveTranscript();
    },
  };
}
