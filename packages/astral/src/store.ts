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

export type MessageKind = "user" | "assistant" | "tool" | "error" | "app";

export interface Message {
  id: string;
  kind: MessageKind;
  text: string;
  /** For kind "app": the component to mount. */
  app: string;
}

export interface AstralState {
  title: string;
  status: string;
  busy: boolean;
  input: string;
  messages: Message[];
  /** Apps mounted on the stage, beside the chat. */
  pinned: { id: string; app: string }[];
  /** Every saved app, for the launcher row. */
  apps: { id: string; name: string; description: string }[];
  /** Per-app data: `data.<AppName>`. */
  data: Record<string, unknown>;
  /** Style tokens the shell and apps bind to. */
  theme: Theme;
  /** Voice: what is recording or playing, and the model choices. */
  voice: VoiceState;
}

export function initialState(title: string): AstralState {
  return { title, status: "ready", busy: false, input: "", messages: [], pinned: [], apps: [], data: {}, theme: { ...DEFAULT_THEME }, voice: initialVoiceState() };
}

/** Keys that belong to one surface, not to the conversation. */
const LOCAL_KEYS = new Set<keyof AstralState>(["input"]);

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

  /** Adopt a saved conversation's transcript (on resume). */
  load(saved: { messages?: Message[]; pinned?: AstralState["pinned"] }): void {
    const messages = saved.messages ?? [];
    for (const m of messages) {
      const n = Number(/^m(\d+)$/.exec(m.id)?.[1] ?? 0);
      if (n >= this.nextId) this.nextId = n + 1;
    }
    this.mutate((s) => {
      s.messages = structuredClone(messages);
      s.pinned = structuredClone(saved.pinned ?? []);
    });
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

  push(kind: MessageKind, text: string, app = ""): Message {
    const message: Message = { id: this.id("m"), kind, text, app };
    this.mutate((s) => { s.messages.push({ ...message }); });
    return message;
  }

  /** Rewrite one message's text (streaming, tool status). */
  setText(id: string, text: string): void {
    this.mutate((s) => {
      const m = s.messages.find((x) => x.id === id);
      if (m) m.text = text;
    });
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
