/**
 * Astral: one agent, one conversation, rendered as a Hypen app that the
 * agent can rewrite.
 *
 *   gloop-loop AgentLoop  ──events──▶  Store  ──mirrors──▶  Hypen sessions
 *        ▲                                                       │ patches
 *        └──────────── send / emit actions ◀──── any Hypen client (web, native)
 */

import { resolve } from "node:path";
import { HypenApp } from "@hypen-space/core";
import { RemoteServer } from "@hypen-space/server";
import { AgentLoop, type AIProvider, type ToolDefinition } from "@hypen-space/gloop-loop";
import { Store, setPath, type AstralState } from "./store.js";
import { Workspace } from "./workspace.js";
import { canvasTools, showApp, syncApps, type CanvasHost } from "./tools.js";
import { systemPrompt } from "./prompt.js";

export interface AstralOptions {
  projectDir: string;
  provider: AIProvider;
  model: string;
  port?: number;
  hostname?: string;
  title?: string;
  /** Replace the project's shell with the stock one. */
  resetShell?: boolean;
}

export interface Astral {
  store: Store;
  workspace: Workspace;
  agent: AgentLoop;
  server: RemoteServer;
  /** The canvas tools given to the agent. */
  tools: ToolDefinition[];
  port: number;
  /** Send a user message, as the chat box does. */
  send(text: string): void;
  stop(): Promise<void>;
}

const SEED_DIR = resolve(import.meta.dir, "..", "ui");

export async function startAstral(options: AstralOptions): Promise<Astral> {
  const projectDir = resolve(options.projectDir);
  const port = options.port ?? 4321;
  const workspace = new Workspace(projectDir, SEED_DIR);
  workspace.init({ resetShell: options.resetShell });

  const store = new Store(options.title ?? "Astral");
  let server!: RemoteServer;
  const host: CanvasHost = {
    store,
    workspace,
    reload: async () => {
      await server.reload();
      claimScopes();
    },
  };
  syncApps(host);

  // ── Agent ────────────────────────────────────────────────────────────
  const agent = new AgentLoop({
    provider: options.provider,
    model: options.model,
    system: systemPrompt({ projectDir, uiDir: workspace.uiDir }),
    confirm: async () => true,
  });
  const tools = canvasTools(host);
  for (const tool of tools) agent.addTool(tool);

  // The assistant message currently being streamed into, if any.
  let streaming: { id: string; text: string } | null = null;
  const toolLines = new Map<string, { id: string; label: string }>();

  agent
    .on("busy", () => store.mutate((s) => { s.busy = true; s.status = "thinking…"; }))
    .on("idle", () => store.mutate((s) => { s.busy = false; s.status = "ready"; }))
    .on("stream_chunk", (e) => {
      if (!streaming) streaming = { id: store.push("assistant", "").id, text: "" };
      streaming.text += e.text;
      store.setText(streaming.id, streaming.text);
    })
    .on("stream_done", () => { streaming = null; })
    .on("tool_start", (e) => {
      streaming = null;
      const preview = e.preview.length > 72 ? `${e.preview.slice(0, 72)}…` : e.preview;
      const label = `${e.name}(${preview})`;
      toolLines.set(e.id, { id: store.push("tool", `→ ${label}`).id, label });
      store.mutate((s) => { s.status = `running ${e.name}…`; });
    })
    .on("tool_done", (e) => {
      const line = toolLines.get(e.id);
      toolLines.delete(e.id);
      if (line) store.setText(line.id, `${e.ok ? "✓" : "✗"} ${line.label}`);
      if (!e.ok) store.push("error", e.output.slice(0, 600));
    })
    .on("llm_error", (e) => { store.push("error", e.error.message); })
    .on("error", (e) => { store.push("error", e.error.message); })
    .on("fatal", (e) => { store.push("error", e.error.message); })
    .on("interrupted", () => { streaming = null; store.push("tool", "interrupted"); });

  const send = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    store.push("user", trimmed);
    agent.send(trimmed);
    agent.start();
  };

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
    .onAction("stop", () => { agent.interrupt(); })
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
    store, workspace, agent, server, tools, port, send,
    stop: async () => {
      server.stop();
      await agent.stop();
    },
  };
}
