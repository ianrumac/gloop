/**
 * The canonical UI state.
 *
 * Hypen gives every connected client (browser tab, native shell) its own
 * session with its own module state.  Astral is one conversation shown on
 * however many surfaces, so the truth lives here and is mirrored into every
 * live session: `mutate` applies the same change to the canonical copy and
 * to each session's reactive proxy, and a session that connects (or
 * reconnects after a UI reload) is hydrated from the canonical copy.
 */

import { DEFAULT_THEME, type Theme } from "./theme.js";
import { initialVoiceState, type VoiceState } from "./voice.js";
import { message, type Message, type MessageKind } from "./messages.js";

export type { Message, MessageKind } from "./messages.js";

export interface AstralState {
  title: string;
  status: string;
  busy: boolean;
  input: string;
  /** The active thread's conversation. */
  messages: Message[];
  /** True while the active thread has no messages (the welcome screen shows). */
  empty: boolean;
  /** Apps open on the active thread's board (last on top), and where its chat card sits. */
  pinned: { id: string; app: string; x: number; y: number; w: number; h?: number }[];
  chatAt: { x: number; y: number; w: number; h: number };
  /** Cards on the board, in drawing order: apps, and the chat when it shares the board. */
  /** Scratch list the board's pinboard writes drops into; one entry per card, same order. */
  pins: { id: string; x: number; y: number }[];
  /** Where the board's surface sits under its viewport (one entry; x, y <= 0), and its scratch twin. */
  pan: { id: string; x: number; y: number; zoom: number }[];
  panPins: { id: string; x: number; y: number }[];
  /** `height` is a number of px, or "auto" for an app card that has not been resized (`sized` false, `auto` true). */
  cards: { id: string; kind: "chat" | "app"; app: string; x: number; y: number; w: number; height: number | "auto"; sized: boolean; auto: boolean }[];
  /** The board's zoom: one entry per pan entry carries it; `view.zoomLabel` shows it. */
  /** What the window is showing: which panes. */
  view: {
    chat: boolean; chatHidden: boolean;
    sidebar: boolean; sidebarHidden: boolean;
    /** The board is showing: something is open on it, or the chat is hidden so it is all there is. */
    canvas: boolean;
    /** The chat is showing and has the window to itself (nothing on the board). */
    chatWide: boolean;
    /** Nothing is open in the canvas. */
    canvasEmpty: boolean;
    panned: boolean;
    zoomLabel: string;
    /** Space kept free for the window's own buttons (macOS): above the sidebar, or left of the top bar when it is hidden. */
    inset: number;
    barInset: number;
    /** The window has no system chrome: the top bar is the drag region and shows the window buttons. */
    chromeless: boolean;
  };
  /** Every saved app, for the launcher. */
  apps: { id: string; name: string; description: string }[];
  /** Per-app data: `data.<AppName>`. */
  data: Record<string, unknown>;
  /** The WGSL shader of each app that has a GpuCanvas, by app name. */
  shaders: Record<string, string>;
  /** Style tokens the shell and apps bind to. */
  theme: Theme;
  /** Voice: what is recording or playing, and the model choices. */
  voice: VoiceState;
  /** Threads of the open project, most recent first. */
  threads: { id: string; title: string; when: string; active: boolean; busy: boolean; badge: string }[];
  /** The agent the thread on screen runs on, and whether that can still be changed. */
  engine: { id: string; label: string; locked: boolean };
  /** The settings screen.  Never holds a key: only whether one is set. */
  settings: {
    open: boolean;
    engines: { id: string; label: string; active: boolean; hint: string }[];
    keySet: boolean; keyHint: string;
    model: string; claudeModel: string; codexModel: string;
    claudeOpenRouter: boolean; codexOpenRouter: boolean;
    importClaude: boolean; importCodex: boolean;
    imported: string;
    themes: { id: string; active: boolean }[];
    notice: string;
  };
  /** What is being typed into settings fields — each window's own, like `input`. */
  draft: { key: string; model: string; claudeModel: string; codexModel: string };
  /** The open project and the ones opened before. */
  project: { name: string; path: string };
  projects: { id: string; name: string; path: string; active: boolean }[];
  /** Sidebar chrome: which menus are open, and the path being typed. */
  nav: { projectsOpen: boolean; settingsOpen: boolean; projectPath: string; error: string; model: string };
  /** Starters offered on the welcome screen. */
  suggestions: { id: string; text: string }[];
}

/** Where messages go: the thread on screen. */
export interface Transcript {
  push(kind: MessageKind, text?: string, app?: string): Message;
  setText(id: string, text: string): void;
}

export function initialState(title: string): AstralState {
  return {
    title, status: "ready", busy: false, input: "", messages: [], empty: true, pinned: [], chatAt: { x: 24, y: 24, w: 420, h: 656 }, cards: [], pins: [], pan: [{ id: "surface", x: 0, y: 0, zoom: 1 }], panPins: [{ id: "surface", x: 0, y: 0 }], apps: [], data: {}, shaders: {},
    view: { chat: true, chatHidden: false, sidebar: true, sidebarHidden: false, canvas: false, chatWide: true, canvasEmpty: true, panned: false, zoomLabel: "100%", inset: 0, barInset: 0, chromeless: false },
    theme: { ...DEFAULT_THEME }, voice: initialVoiceState(),
    threads: [], project: { name: "", path: "" }, projects: [],
    nav: { projectsOpen: false, settingsOpen: false, projectPath: "", error: "", model: "" },
    suggestions: [],
    engine: { id: "gloop", label: "Gloop", locked: false },
    settings: {
      open: false, engines: [], keySet: false, keyHint: "", model: "", claudeModel: "", codexModel: "",
      claudeOpenRouter: false, codexOpenRouter: false, importClaude: true, importCodex: true, imported: "", themes: [], notice: "",
    },
    draft: { key: "", model: "", claudeModel: "", codexModel: "" },
  };
}

/** Keys that belong to one surface, not to the conversation. */
const LOCAL_KEYS = new Set<keyof AstralState>(["input", "draft"]);

export class Store {
  readonly state: AstralState;
  private readonly live = new Set<AstralState>();
  private nextId = 1;

  constructor(title: string) {
    this.state = initialState(title);
  }

  id(prefix: string): string {
    return `${prefix}${this.nextId++}`;
  }

  /** Apply one change to the canonical state and every live session. */
  mutate(fn: (state: AstralState) => void): void {
    fn(this.state);
    for (const session of this.live) {
      try {
        fn(session);
      } catch {
        // A session whose state has drifted is rewritten from the truth.
        this.hydrate(session);
      }
    }
  }

  /** Adopt a session's reactive state; returns the release function. */
  attach(session: AstralState): () => void {
    this.hydrate(session);
    this.live.add(session);
    return () => this.live.delete(session);
  }

  private hydrate(session: AstralState): void {
    const copy = structuredClone(this.state) as unknown as Record<string, unknown>;
    for (const key of Object.keys(copy)) {
      if (LOCAL_KEYS.has(key as keyof AstralState)) continue;
      (session as unknown as Record<string, unknown>)[key] = copy[key];
    }
  }

  /**
   * Add text to what is in the composer, on every surface.  The draft is
   * otherwise each surface's own, so this is the one place it is written
   * from outside (dictation).
   */
  appendInput(text: string): void {
    for (const session of this.live) {
      const draft = session.input.trimEnd();
      session.input = draft ? `${draft} ${text}` : text;
    }
  }

  /** The thread on screen; set by whoever owns the threads. */
  transcript: Transcript | null = null;

  /** Add a message to the thread on screen. */
  push(kind: MessageKind, text = "", app = ""): Message {
    if (this.transcript) return this.transcript.push(kind, text, app);
    const m = message(this.id("m"), kind, text, app);
    this.mutate((s) => { s.messages.push(structuredClone(m)); s.empty = false; });
    return m;
  }

  setText(id: string, text: string): void {
    this.transcript?.setText(id, text);
  }
}

/** Write `value` at a dotted path, creating objects on the way. */
export function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split(".").filter(Boolean);
  if (keys.length === 0) return;
  let node: any = root;
  for (const key of keys.slice(0, -1)) {
    if (node[key] === null || typeof node[key] !== "object") node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]!] = value;
}
