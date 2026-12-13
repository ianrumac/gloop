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
import { isAbsolute, resolve } from "node:path";
import {
  AgentLoop, createJsonlEventStore, createNodeIO, isEphemeralEvent,
  type AgentLoopOptions, type BuiltinIO, type ToolDefinition,
} from "@hypen-space/gloop-loop";
import { message, stepsState, summarizeSteps, toBlocks, type Message, type MessageKind, type Step } from "./messages.js";

/** An app open on the board, and where its card sits. */
export interface Pin { id: string; app: string; x: number; y: number; w: number }

/** Where the chat card sits when it shares the board with apps. */
export const CHAT_CARD = { x: 24, y: 24, w: 460 };
export const APP_CARD = { w: 560, gap: 24, step: 36 };

/** The two lists a thread owns; the store's state has the same two fields. */
export interface TranscriptData {
  messages: Message[];
  /** Apps open on the board; the last one is on top. */
  pinned: Pin[];
  /** Where the chat card sits on the board. */
  chatAt: { x: number; y: number };
}

export interface ThreadMeta {
  id: string;
  title: string;
  updatedAt: number;
}

export interface ThreadHost {
  /** Options every thread's agent is built with (provider, model, prompt, code mode). */
  agentOptions(): Omit<AgentLoopOptions, "store">;
  /** The canvas tools, bound to this thread's transcript. */
  tools(thread: Thread): ToolDefinition[];
  /** Apply a transcript change to the screen (called only for the active thread). */
  view(fn: (data: TranscriptData) => void): void;
  /** The active thread's busy / status changed, or the thread list did. */
  changed(thread: Thread): void;
  /** A turn ended with this as the agent's last words. */
  replied(thread: Thread, text: string): void;
}

const NEW_TITLE = "New thread";

/**
 * File and shell access rooted in the project: relative paths resolve
 * against it and commands start in it, wherever Astral itself was launched
 * from (and whichever project is open).
 */
export function projectIO(projectDir: string): BuiltinIO {
  const base = createNodeIO();
  const at = (path: string) => (isAbsolute(path) ? path : resolve(projectDir, path));
  const quoted = `'${projectDir.replaceAll("'", `'\\''`)}'`;
  return {
    readFile: (path) => base.readFile(at(path)),
    fileExists: (path) => base.fileExists(at(path)),
    writeFile: (path, content) => base.writeFile(at(path), content),
    exec: (command, timeoutMs, signal) => base.exec(`cd ${quoted} && ${command}`, timeoutMs, signal),
  };
}

export class Thread implements TranscriptData {
  messages: Message[] = [];
  pinned: Pin[] = [];
  chatAt = { x: CHAT_CARD.x, y: CHAT_CARD.y };
  busy = false;
  status = "ready";
  title = NEW_TITLE;
  updatedAt = Date.now();
  active = false;

  private agentPromise: Promise<AgentLoop> | null = null;
  private agent: AgentLoop | null = null;
  private nextId = 1;
  private readonly sdkNames = new Map<string, string>([
    ["Bash", "shell.run"], ["ReadFile", "fs.read"], ["WriteFile", "fs.write"], ["Patch_file", "fs.patch"],
    ["AskUser", "user.ask"], ["Remember", "memory.remember"], ["Forget", "memory.forget"], ["ManageContext", "context.manage"],
  ]);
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
    this.load();
  }

  // ── Persistence ────────────────────────────────────────────────────

  private get transcriptFile() { return join(this.dir, "ui.json"); }
  private get logFile() { return join(this.dir, "log.jsonl"); }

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
      if (saved.chatAt) this.chatAt = saved.chatAt;
      this.title = saved.title ?? NEW_TITLE;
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
      JSON.stringify({ title: this.title, updatedAt: this.updatedAt, messages: this.messages, pinned: this.pinned, chatAt: this.chatAt }, null, 2) + "\n",
    );
  }

  meta(): ThreadMeta {
    return { id: this.id, title: this.title, updatedAt: this.updatedAt };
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

  // ── Agent ──────────────────────────────────────────────────────────

  private ensureAgent(): Promise<AgentLoop> {
    this.agentPromise ??= (async () => {
      const options: AgentLoopOptions = {
        ...this.host.agentOptions(),
        store: createJsonlEventStore(this.logFile, { filter: (e) => !isEphemeralEvent(e) }),
      };
      const agent = existsSync(this.logFile) ? await AgentLoop.resume(options) : new AgentLoop(options);
      // The conversation ends a turn by answering, not by declaring a task done.
      agent.removeTool("CompleteTask");
      for (const tool of this.host.tools(this)) {
        agent.addTool(tool);
        this.sdkNames.set(tool.name, tool.sdk ?? tool.name);
      }
      this.listen(agent);
      this.agent = agent;
      return agent;
    })();
    return this.agentPromise;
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

  private listen(agent: AgentLoop): void {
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

    agent
      .on("busy", () => { this.spoke = false; this.setStatus(true, "Thinking"); })
      .on("idle", () => { this.setStatus(false, "ready"); })
      .on("turn_end", () => {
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
      })
      .on("stream_chunk", (e) => this.say(e.text))
      .on("stream_done", () => { this.streaming = null; })
      // A model that still declares the task complete: its summary is the reply.
      .on("task_complete", (e) => {
        // Without the tool registered its summary is dropped for a stock phrase.
        const summary = !e.summary || e.summary === "Task complete" ? "Done." : e.summary;
        if (!this.spoke || (summary !== "Done." && !this.lastReply.includes(summary))) {
          this.streaming = null;
          this.say(summary);
          this.streaming = null;
        }
      })
      // A question from the agent is a reply; the user's next message answers it.
      .on("ask_request", (e) => {
        this.streaming = null;
        this.say(e.question);
        this.streaming = null;
        this.pendingAsk = e.id;
        this.setStatus(true, "Waiting for your answer");
      })
      .on("tool_start", (e) => {
        this.streaming = null;
        const nested = this.openCalls.size > 0;
        const preview = e.preview.replace(/\s+/g, " ");
        const label = e.name === "RunCode"
          ? short(e.args?.code?.replace(/\s+/g, " ") ?? preview, 96)
          : `${this.sdkNames.get(e.name) ?? e.name}(${short(preview, 72)})`;
        if (!this.run) this.run = { id: this.push("steps").id, steps: [] };
        const step: Step = { id: `s${this.run.steps.length}`, label, state: "running", nested };
        this.run.steps.push(step);
        this.openCalls.set(e.id, step.id);
        updateRun();
        this.setStatus(true, nested ? `Running ${this.sdkNames.get(e.name) ?? e.name}` : "Working");
      })
      .on("tool_done", (e) => {
        const stepId = this.openCalls.get(e.id);
        this.openCalls.delete(e.id);
        const step = this.run?.steps.find((s) => s.id === stepId);
        if (step) step.state = e.ok ? "ok" : "failed";
        updateRun();
        if (!e.ok && !step?.nested) {
          this.spoke = true;
          this.push("error", e.output.slice(0, 600));
          this.run = null;
        }
        if (this.openCalls.size === 0) this.setStatus(true, "Thinking");
      })
      .on("llm_error", (e) => { this.spoke = true; this.push("error", e.error.message); })
      .on("error", (e) => { this.spoke = true; this.push("error", e.error.message); })
      .on("fatal", (e) => { this.spoke = true; this.push("error", e.error.message); })
      .on("interrupted", () => {
        this.streaming = null;
        for (const step of this.run?.steps ?? []) if (step.state === "running") step.state = "failed";
        updateRun();
        this.openCalls.clear();
        this.spoke = true;
        this.push("note", "Interrupted.");
      });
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
    void this.ensureAgent().then((agent) => {
      if (this.pendingAsk) {
        const ask = this.pendingAsk;
        this.pendingAsk = null;
        agent.respondToAsk(ask, trimmed);
        return;
      }
      agent.send(trimmed);
      agent.start();
    }).catch((err) => {
      this.push("error", err instanceof Error ? err.message : String(err));
      this.setStatus(false, "ready");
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
    if (this.pendingAsk && this.agent) {
      this.agent.respondToAsk(this.pendingAsk, "(the user did not answer)");
      this.pendingAsk = null;
    }
    void this.agent?.interrupt();
  }

  /** Resolves when the agent has nothing left to do. */
  async idle(): Promise<void> {
    const agent = await this.ensureAgent();
    await agent.awaitIdle();
  }

  /** The agent's conversation history (tests, diagnostics). */
  async history(): Promise<unknown> {
    return (await this.ensureAgent()).snapshot().history;
  }

  async stop(): Promise<void> {
    this.save();
    const agent = this.agentPromise ? await this.agentPromise.catch(() => null) : null;
    await agent?.stop();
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
