/**
 * Threads: separate conversations in one project, each with its own agent,
 * event log and transcript under `.astral/conversations/<id>/`.
 *
 * One thread is on screen at a time; the others keep their agents (a run
 * started in one keeps going while another is open) and their transcripts.
 * A thread writes to its own transcript always, and through `view` to the
 * screen when it is the active one.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition } from "@hypen-space/gloop-loop";
import type { Engine, EngineContext, EngineEvents, EngineKind } from "./engine.js";
import { message, stepsState, summarizeSteps, toBlocks, type Message, type MessageKind, type Step } from "./messages.js";

/** An app open on the board, and where its card sits. */
export interface Pin { id: string; app: string; x: number; y: number; w: number }

/** Where the chat card sits when it shares the board with apps. */
// Sized so that a chat card and a first app card fit side by side in the default window.
export const CHAT_CARD = { x: 24, y: 24, w: 420 };
export const APP_CARD = { w: 520, gap: 24, step: 36 };
/** The narrowest a card can be made. */
export const CARD_MIN_W = 280;
/**
 * A card's width handle: a small pin of its own that sits in the card's
 * header, `inset` px in from the right edge and `top` px down.
 */
export const GRIP = { size: 20, inset: 58, top: 8 };
export type ChatAt = { x: number; y: number; w: number };

/** The two lists a thread owns; the store's state has the same two fields. */
export interface TranscriptData {
  messages: Message[];
  /** Apps open on the board; the last one is on top. */
  pinned: Pin[];
  /** Where the chat card sits on the board. */
  chatAt: ChatAt;
}

export interface ThreadMeta {
  id: string;
  title: string;
  updatedAt: number;
  engine: EngineKind;
}

export interface ThreadHost {
  /** The engine new threads run on. */
  defaultEngine(): EngineKind;
  /** Build the engine for a thread (its kind is `thread.engine`). */
  createEngine(thread: Thread, ctx: EngineContext): Promise<Engine>;
  /** The canvas tools, bound to this thread's transcript. */
  tools(thread: Thread): ToolDefinition[];
  /** How a tool is shown, e.g. "RenderApp" → "ui.render". */
  toolLabel(name: string): string;
  /** Apply a transcript change to the screen (called only for the active thread). */
  view(fn: (data: TranscriptData) => void): void;
  /** The active thread's busy / status changed, or the thread list did. */
  changed(thread: Thread): void;
  /** A turn ended with this as the agent's last words. */
  replied(thread: Thread, text: string): void;
}

const NEW_TITLE = "New thread";

export class Thread implements TranscriptData {
  messages: Message[] = [];
  pinned: Pin[] = [];
  chatAt: ChatAt = { ...CHAT_CARD };
  busy = false;
  status = "ready";
  title = NEW_TITLE;
  updatedAt = Date.now();
  active = false;

  /** Which agent runs this thread, and that agent's own session id (for resuming it). */
  engine: EngineKind;
  sessionId = "";
  /** Where the thread came from, when it was imported: "claude" or "codex". */
  source = "";

  private enginePromise: Promise<Engine> | null = null;
  private running: Engine | null = null;
  private nextId = 1;
  // Per-turn display state.
  private streaming: { id: string; text: string } | null = null;
  private run: { id: string; steps: Step[] } | null = null;
  private readonly openCalls = new Map<string, string>();
  private lastReply = "";
  private spoke = false;
  /** Callers of `ask`, resolved with the reply when the turn ends. */
  private waiters: ((reply: string) => void)[] = [];
  /** An AskUser question waiting for the user's next message. */
  private pendingAsk: string | null = null;

  constructor(readonly id: string, readonly dir: string, private readonly host: ThreadHost) {
    mkdirSync(dir, { recursive: true });
    this.engine = host.defaultEngine();
    this.load();
  }

  // ── Persistence ────────────────────────────────────────────────────

  private get transcriptFile() { return join(this.dir, "ui.json"); }

  private load(): void {
    try {
      const saved = JSON.parse(readFileSync(this.transcriptFile, "utf8"));
      this.messages = (saved.messages ?? []).map((m: Partial<Message>) => ({ ...message(m.id ?? "m0", (m.kind ?? "note") as MessageKind), ...m }));
      // A run that was in flight when the process stopped is over now.
      for (const m of this.messages) {
        if (m.kind === "steps" && m.state === "running") {
          for (const s of m.steps) if (s.state === "running") s.state = "failed";
          m.state = "failed";
          m.text = summarizeSteps(m.steps);
        }
      }
      this.pinned = (saved.pinned ?? []).map((p: Partial<Pin>, i: number) => ({
        id: p.id ?? `card-${p.app}`, app: p.app ?? "",
        x: p.x ?? CHAT_CARD.x + CHAT_CARD.w + APP_CARD.gap + i * APP_CARD.step, y: p.y ?? CHAT_CARD.y + i * APP_CARD.step, w: p.w ?? APP_CARD.w,
      }));
      if (saved.chatAt) this.chatAt = { ...CHAT_CARD, ...saved.chatAt };
      this.title = saved.title ?? NEW_TITLE;
      if (saved.engine) this.engine = saved.engine;
      this.sessionId = saved.sessionId ?? "";
      this.source = saved.source ?? "";
      this.updatedAt = saved.updatedAt ?? this.updatedAt;
      for (const m of this.messages) {
        const n = Number(/^m(\d+)$/.exec(m.id)?.[1] ?? 0);
        if (n >= this.nextId) this.nextId = n + 1;
      }
    } catch {
      // A new thread, or an unreadable transcript: start empty.
    }
  }

  save(): void {
    if (this.messages.length === 0 && this.title === NEW_TITLE) return; // nothing worth a file yet
    writeFileSync(
      this.transcriptFile,
      JSON.stringify({
        title: this.title, updatedAt: this.updatedAt, engine: this.engine, sessionId: this.sessionId, source: this.source,
        messages: this.messages, pinned: this.pinned, chatAt: this.chatAt,
      }, null, 2) + "\n",
    );
  }

  meta(): ThreadMeta {
    return { id: this.id, title: this.title, updatedAt: this.updatedAt, engine: this.engine };
  }

  get isEmpty(): boolean {
    return this.messages.length === 0;
  }

  // ── Transcript ─────────────────────────────────────────────────────

  /** Change the transcript: here always, and on screen when active. */
  mutate(fn: (data: TranscriptData) => void): void {
    fn(this);
    if (this.active) this.host.view(fn);
  }

  push(kind: MessageKind, text = "", app = ""): Message {
    const m = message(`m${this.nextId++}`, kind, text, app);
    this.mutate((d) => { d.messages.push(structuredClone(m)); });
    return m;
  }

  private patch(id: string, fn: (m: Message) => void): void {
    this.mutate((d) => {
      const m = d.messages.find((x) => x.id === id);
      if (m) fn(m);
    });
  }

  setText(id: string, text: string): void {
    this.patch(id, (m) => {
      m.text = text;
      if (m.kind === "assistant") m.blocks = toBlocks(text);
    });
  }

  toggleSteps(id: string): void {
    this.patch(id, (m) => { if (m.kind === "steps") m.open = !m.open; });
  }

  private setStatus(busy: boolean, status: string): void {
    this.busy = busy;
    this.status = status;
    this.host.changed(this);
  }

  // ── Engine ─────────────────────────────────────────────────────────

  /** A thread that has not run yet can still be moved to another engine. */
  get started(): boolean {
    return this.enginePromise !== null || this.sessionId !== "" || existsSync(join(this.dir, "log.jsonl"));
  }

  setEngine(kind: EngineKind): boolean {
    if (this.started) return false;
    this.engine = kind;
    this.host.changed(this);
    return true;
  }

  private ensureEngine(): Promise<Engine> {
    this.enginePromise ??= this.host
      .createEngine(this, {
        projectDir: "", // filled in by the host, which knows the project
        threadDir: this.dir,
        tools: this.host.tools(this),
        events: this.events(),
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      })
      .then((engine) => (this.running = engine));
    // A failed start (a missing SDK, say) must not be remembered: the next message tries again.
    this.enginePromise.catch(() => { this.enginePromise = null; });
    return this.enginePromise;
  }

  private say(text: string): void {
    if (!this.streaming) {
      this.streaming = { id: this.push("assistant").id, text: "" };
      this.lastReply = "";
      this.run = null;
    }
    this.streaming.text += text;
    this.lastReply += text;
    this.spoke = true;
    this.setText(this.streaming.id, this.streaming.text);
  }

  /** What the engine tells the thread, turned into the conversation on screen. */
  private events(): EngineEvents {
    const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
    const updateRun = () => {
      const run = this.run;
      if (!run) return;
      this.patch(run.id, (m) => {
        m.steps = structuredClone(run.steps);
        m.state = stepsState(run.steps);
        m.text = summarizeSteps(run.steps);
      });
    };
    return {
      busy: () => { this.spoke = false; this.setStatus(true, "Thinking"); },
      idle: () => { this.setStatus(false, "ready"); },
      session: (id) => { this.sessionId = id; this.save(); },
      turnEnd: () => {
        this.streaming = null;
        this.run = null;
        // A turn that produced neither words nor an error should not look like nothing happened.
        const last = this.messages.at(-1);
        if (!this.spoke && last && (last.kind === "user" || last.kind === "steps")) {
          this.push("note", last.kind === "steps" ? "Done." : "No reply.");
        }
        this.setStatus(false, "ready");
        this.updatedAt = Date.now();
        this.save();
        const reply = this.lastReply;
        this.lastReply = "";
        const waiters = this.waiters;
        this.waiters = [];
        if (waiters.length > 0) {
          // Someone asked on the user's behalf and will relay the answer themselves.
          const shown = this.messages.filter((m) => m.kind === "app" || m.kind === "ref").at(-1)?.app;
          for (const resolve of waiters) resolve(reply || (shown ? `Put ${shown} on screen.` : "Done."));
        } else {
          this.host.replied(this, reply);
        }
      },
      text: (delta) => this.say(delta),
      textDone: () => { this.streaming = null; },
      // A model that still declares the task complete: its summary is the reply.
      complete: (given) => {
        // Without the tool registered its summary is dropped for a stock phrase.
        const summary = !given || given === "Task complete" ? "Done." : given;
        if (!this.spoke || (summary !== "Done." && !this.lastReply.includes(summary))) {
          this.streaming = null;
          this.say(summary);
          this.streaming = null;
        }
      },
      // A question from the agent is a reply; the user's next message answers it.
      ask: (id, question) => {
        this.streaming = null;
        this.say(question);
        this.streaming = null;
        this.pendingAsk = id;
        this.setStatus(true, "Waiting for your answer");
      },
      toolStart: (call) => {
        this.streaming = null;
        const nested = this.openCalls.size > 0;
        const preview = call.preview.replace(/\s+/g, " ");
        const label = call.code !== undefined
          ? short(call.code.replace(/\s+/g, " "), 96)
          : `${this.host.toolLabel(call.name)}(${short(preview, 72)})`;
        if (!this.run) this.run = { id: this.push("steps").id, steps: [] };
        const step: Step = { id: `s${this.run.steps.length}`, label, state: "running", nested };
        this.run.steps.push(step);
        this.openCalls.set(call.id, step.id);
        updateRun();
        this.setStatus(true, nested ? `Running ${this.host.toolLabel(call.name)}` : "Working");
      },
      toolDone: (call) => {
        const stepId = this.openCalls.get(call.id);
        this.openCalls.delete(call.id);
        const step = this.run?.steps.find((s) => s.id === stepId);
        if (step) step.state = call.ok ? "ok" : "failed";
        updateRun();
        // A failed code run is the agent's whole action failing: say why.  Other
        // engines' tools fail routinely (a grep with no match) and the agent carries on.
        if (!call.ok && step && !step.nested && this.engine === "gloop") {
          this.spoke = true;
          this.push("error", call.output.slice(0, 600));
          this.run = null;
        }
        if (this.openCalls.size === 0) this.setStatus(true, "Thinking");
      },
      error: (text) => { this.spoke = true; this.streaming = null; this.push("error", text); },
      interrupted: () => {
        this.streaming = null;
        for (const step of this.run?.steps ?? []) if (step.state === "running") step.state = "failed";
        updateRun();
        this.openCalls.clear();
        this.spoke = true;
        this.push("note", "Interrupted.");
      },
    };
  }

  /** A message from the user (typed, spoken, or a UI event when `shown` is false). */
  send(text: string, shown = true): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (shown) {
      this.push("user", trimmed);
      if (this.title === NEW_TITLE) {
        this.title = trimmed.length > 48 ? `${trimmed.slice(0, 47).trimEnd()}…` : trimmed;
      }
    }
    this.updatedAt = Date.now();
    this.spoke = false;
    this.setStatus(true, "Thinking");
    void this.ensureEngine().then((engine) => {
      if (this.pendingAsk && engine.answer) {
        const ask = this.pendingAsk;
        this.pendingAsk = null;
        engine.answer(ask, trimmed);
        return;
      }
      engine.send(trimmed);
    }).catch((err) => {
      this.push("error", err instanceof Error ? err.message : String(err));
      this.setStatus(false, "ready");
      for (const resolve of this.waiters.splice(0)) resolve("");
    });
  }

  /** Send a request and get the agent's reply to it (voice mode's hand-off). */
  ask(text: string): Promise<string> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.send(text);
    });
  }

  interrupt(): void {
    if (this.pendingAsk && this.running?.answer) {
      this.running.answer(this.pendingAsk, "(the user did not answer)");
      this.pendingAsk = null;
    }
    this.running?.interrupt();
  }

  /** Resolves when the agent has nothing left to do. */
  async idle(): Promise<void> {
    const engine = await this.ensureEngine();
    await engine.idle();
  }

  /** The agent's conversation history (tests, diagnostics). */
  async history(): Promise<unknown> {
    return (await this.ensureEngine()).history();
  }

  async stop(): Promise<void> {
    this.save();
    const engine = this.enginePromise ? await this.enginePromise.catch(() => null) : null;
    await engine?.stop();
  }
}

export class Threads {
  private readonly all = new Map<string, Thread>();
  active!: Thread;

  constructor(private readonly dir: string, private readonly host: ThreadHost, open?: string | boolean) {
    mkdirSync(dir, { recursive: true });
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!existsSync(join(dir, entry.name, "ui.json"))) continue;
      this.all.set(entry.name, new Thread(entry.name, join(dir, entry.name), host));
    }
    let wanted: Thread | undefined;
    if (typeof open === "string") {
      wanted = this.all.get(open);
      if (!wanted) throw new Error(`No thread "${open}" in ${dir}`);
    } else if (open === true) {
      wanted = this.list()[0];
    }
    this.show(wanted ?? this.create());
  }

  /** Pick up thread directories written since start (an import). */
  rescan(): void {
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || this.all.has(entry.name)) continue;
      if (!existsSync(join(this.dir, entry.name, "ui.json"))) continue;
      this.all.set(entry.name, new Thread(entry.name, join(this.dir, entry.name), this.host));
    }
  }

  /** Most recently used first. */
  list(): Thread[] {
    return [...this.all.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): Thread | undefined {
    return this.all.get(id);
  }

  private create(): Thread {
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 6)}`;
    const thread = new Thread(id, join(this.dir, id), this.host);
    this.all.set(id, thread);
    return thread;
  }

  private show(thread: Thread): void {
    if (this.active) this.active.active = false;
    this.active = thread;
    thread.active = true;
    this.host.view((d) => {
      d.messages = structuredClone(thread.messages);
      d.pinned = structuredClone(thread.pinned);
      d.chatAt = { ...thread.chatAt };
    });
    this.host.changed(thread);
  }

  /** Open a fresh thread — or the empty one already there, rather than piling them up. */
  startNew(): Thread {
    const empty = this.active?.isEmpty ? this.active : this.list().find((t) => t.isEmpty);
    const thread = empty ?? this.create();
    if (thread !== this.active) this.show(thread);
    return thread;
  }

  open(id: string): Thread | null {
    const thread = this.all.get(id);
    if (!thread) return null;
    if (thread !== this.active) {
      // An untouched thread left behind is not worth keeping in the list.
      const left = this.active;
      this.show(thread);
      if (left.isEmpty) this.discard(left);
    }
    return thread;
  }

  private discard(thread: Thread): void {
    this.all.delete(thread.id);
    void thread.stop();
    rmSync(thread.dir, { recursive: true, force: true });
    this.host.changed(this.active);
  }

  async remove(id: string): Promise<void> {
    const thread = this.all.get(id);
    if (!thread) return;
    if (thread === this.active) {
      const next = this.list().find((t) => t !== thread) ?? this.create();
      this.show(next);
    }
    this.all.delete(id);
    thread.interrupt();
    await thread.stop();
    rmSync(thread.dir, { recursive: true, force: true });
    this.host.changed(this.active);
  }

  async stop(): Promise<void> {
    await Promise.all([...this.all.values()].map((t) => t.stop()));
  }
}
