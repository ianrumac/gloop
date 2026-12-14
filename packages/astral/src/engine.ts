/**
 * Engines: what actually runs a thread's agent.
 *
 *   gloop   gloop-loop's AgentLoop in code mode, through OpenRouter (the default)
 *   claude  Claude Code, through the Claude Agent SDK
 *   codex   Codex, through the Codex SDK
 *
 * A thread talks to its engine through one small interface and hears back
 * through `EngineEvents`, so the conversation on screen is built the same
 * way whichever agent is doing the work.  The two SDKs are optional
 * dependencies (each ships a large native binary) and are loaded on first use.
 */

import { isAbsolute, resolve } from "node:path";
import {
  AgentLoop, createJsonlEventStore, createNodeIO, isEphemeralEvent,
  type AgentLoopOptions, type BuiltinIO, type ToolDefinition,
} from "@hypen-space/gloop-loop";

export type EngineKind = "gloop" | "claude" | "codex";
export const ENGINE_KINDS: EngineKind[] = ["gloop", "claude", "codex"];

export const ENGINE_LABELS: Record<EngineKind, string> = { gloop: "Gloop", claude: "Claude Code", codex: "Codex" };

export interface EngineEvents {
  busy(): void;
  idle(): void;
  /** Assistant text, as it streams. */
  text(delta: string): void;
  /** The current block of text is complete. */
  textDone(): void;
  toolStart(call: { id: string; name: string; preview: string; code?: string }): void;
  toolDone(call: { id: string; ok: boolean; output: string }): void;
  /** The agent asked the user something; `answer` on the engine replies. */
  ask(id: string, question: string): void;
  /** The agent declared the task complete with this summary. */
  complete(summary: string): void;
  error(message: string): void;
  interrupted(): void;
  turnEnd(): void;
  /** The engine's own session id — saved so the thread can be resumed. */
  session(id: string): void;
}

export interface Engine {
  send(text: string): void;
  /** Reply to an `ask`.  Engines that never ask need not implement it. */
  answer?(askId: string, text: string): void;
  interrupt(): void;
  /** Resolves when there is nothing left to do. */
  idle(): Promise<void>;
  /** The conversation as the engine holds it (tests, diagnostics). */
  history(): Promise<unknown>;
  stop(): Promise<void>;
}

export interface EngineContext {
  projectDir: string;
  /** Where this thread keeps its own files. */
  threadDir: string;
  /** The canvas tools, bound to this thread. */
  tools: ToolDefinition[];
  events: EngineEvents;
  /** The engine's session to continue, if the thread has one. */
  sessionId?: string;
}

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

// ── Gloop ──────────────────────────────────────────────────────────────

export async function gloopEngine(
  ctx: EngineContext,
  options: Omit<AgentLoopOptions, "store" | "io">,
): Promise<Engine> {
  const { existsSync } = await import("node:fs");
  const logFile = resolve(ctx.threadDir, "log.jsonl");
  const full: AgentLoopOptions = {
    ...options,
    io: projectIO(ctx.projectDir),
    store: createJsonlEventStore(logFile, { filter: (e) => !isEphemeralEvent(e) }),
  };
  const agent = existsSync(logFile) ? await AgentLoop.resume(full) : new AgentLoop(full);
  // The conversation ends a turn by answering, not by declaring a task done.
  agent.removeTool("CompleteTask");
  for (const tool of ctx.tools) agent.addTool(tool);

  const e = ctx.events;
  agent
    .on("busy", () => e.busy())
    .on("idle", () => e.idle())
    .on("turn_end", () => e.turnEnd())
    .on("stream_chunk", (ev) => e.text(ev.text))
    .on("stream_done", () => e.textDone())
    .on("task_complete", (ev) => e.complete(ev.summary))
    .on("ask_request", (ev) => e.ask(ev.id, ev.question))
    .on("tool_start", (ev) => e.toolStart({ id: ev.id, name: ev.name, preview: ev.preview, code: ev.name === "RunCode" ? ev.args?.code : undefined }))
    .on("tool_done", (ev) => e.toolDone({ id: ev.id, ok: ev.ok, output: ev.output }))
    .on("llm_error", (ev) => e.error(ev.error.message))
    .on("error", (ev) => e.error(ev.error.message))
    .on("fatal", (ev) => e.error(ev.error.message))
    .on("interrupted", () => e.interrupted());

  return {
    send: (text) => { agent.send(text); agent.start(); },
    answer: (id, text) => { agent.respondToAsk(id, text); },
    interrupt: () => { void agent.interrupt(); },
    idle: () => agent.awaitIdle(),
    history: async () => agent.snapshot().history,
    stop: () => agent.stop(),
  };
}

// ── Shared by the SDK engines: one turn at a time, in order ────────────

abstract class TurnEngine implements Engine {
  private queue: string[] = [];
  private running: Promise<void> | null = null;
  protected abort: AbortController | null = null;
  protected sessionId: string | undefined;
  protected readonly log: { role: string; text: string }[] = [];

  constructor(protected readonly ctx: EngineContext) {
    this.sessionId = ctx.sessionId;
  }

  protected abstract turn(text: string, signal: AbortSignal): Promise<void>;

  send(text: string): void {
    this.queue.push(text);
    this.running ??= this.drain();
  }

  private async drain(): Promise<void> {
    const e = this.ctx.events;
    e.busy();
    while (this.queue.length > 0) {
      const text = this.queue.shift()!;
      this.log.push({ role: "user", text });
      const abort = (this.abort = new AbortController());
      try {
        await this.turn(text, abort.signal);
      } catch (err) {
        if (abort.signal.aborted) e.interrupted();
        else e.error(err instanceof Error ? err.message : String(err));
      }
      this.abort = null;
      e.turnEnd();
    }
    this.running = null;
    e.idle();
  }

  protected adopt(sessionId: string): void {
    if (sessionId && sessionId !== this.sessionId) {
      this.sessionId = sessionId;
      this.ctx.events.session(sessionId);
    }
  }

  interrupt(): void {
    this.queue = [];
    this.abort?.abort();
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  async history(): Promise<unknown> {
    return this.log;
  }

  async stop(): Promise<void> {
    this.interrupt();
    await this.idle();
  }
}

const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

// ── Claude Code ────────────────────────────────────────────────────────

export interface ClaudeEngineOptions {
  model?: string;
  /** Appended to Claude Code's own system prompt. */
  instructions: string;
  /** Environment for the Claude Code process, on top of this process's. */
  env?: Record<string, string>;
}

/**
 * This process's environment, minus what belongs to a Claude Code session
 * Astral may itself have been started from: those variables tell a Claude
 * Code process it is a managed child of that session, which it is not.
 * Authentication and provider selection are kept.
 */
function inheritedEnv(): Record<string, string | undefined> {
  const keep = /^(CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY))$/;
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => keep.test(name) || !/^(CLAUDE_|CLAUDECODE)/.test(name)),
  );
}

/** The tools' server name: they appear to the model as `mcp__astral__<Tool>`. */
const MCP_SERVER = "astral";

export class ClaudeEngine extends TurnEngine {
  constructor(ctx: EngineContext, private readonly o: ClaudeEngineOptions) {
    super(ctx);
  }

  protected async turn(text: string, signal: AbortSignal): Promise<void> {
    const sdk = await loadOptional<any>("@anthropic-ai/claude-agent-sdk", "Claude Code");
    const { z } = await import("zod");
    const e = this.ctx.events;

    // The canvas tools, in process.  Arguments are strings to the tools; a
    // model that passes an object (data, a theme) has it serialised.
    const tools = this.ctx.tools.map((t) =>
      sdk.tool(
        t.name,
        t.description,
        Object.fromEntries(t.arguments.map((a) => [a.name, (a.optional ? z.any().optional() : z.any()).describe(a.description)])),
        async (args: Record<string, unknown>) => {
          const strings: Record<string, string> = {};
          for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) strings[k] = typeof v === "string" ? v : JSON.stringify(v);
          const output = await t.execute(strings, { signal });
          return { content: [{ type: "text", text: output }], isError: output.startsWith("Error") };
        },
      ),
    );

    // A string prompt would do for one turn, but in-process tools need the
    // streaming input form: yield the message, then stay open until the result.
    let finished!: () => void;
    const done = new Promise<void>((r) => { finished = r; });
    async function* prompt() {
      yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
      await done;
    }

    const abortController = new AbortController();
    signal.addEventListener("abort", () => abortController.abort(), { once: true });
    const stream = sdk.query({
      prompt: prompt(),
      options: {
        cwd: this.ctx.projectDir,
        ...(this.o.model ? { model: this.o.model } : {}),
        ...(this.sessionId ? { resume: this.sessionId } : {}),
        systemPrompt: { type: "preset", preset: "claude_code", append: this.o.instructions },
        mcpServers: { [MCP_SERVER]: sdk.createSdkMcpServer({ name: MCP_SERVER, alwaysLoad: true, tools }) },
        // The user is watching this window, not a terminal: tools run without a prompt, as with gloop.
        canUseTool: async (_name: string, input: Record<string, unknown>) => ({ behavior: "allow", updatedInput: input }),
        includePartialMessages: true,
        abortController,
        env: { ...inheritedEnv(), ...this.o.env },
      },
    });

    let streamed = false;
    let said = "";
    try {
      for await (const m of stream as AsyncIterable<any>) {
        if (m.session_id) this.adopt(m.session_id);
        // Work a subagent does is its own; only the main thread is shown.
        if (m.parent_tool_use_id) continue;
        if (m.type === "stream_event") {
          const ev = m.event;
          if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta") {
            streamed = true;
            said += ev.delta.text;
            e.text(ev.delta.text);
          } else if (ev?.type === "content_block_stop") {
            e.textDone();
          }
        } else if (m.type === "assistant") {
          for (const block of m.message?.content ?? []) {
            if (block.type === "text" && !streamed) { said += block.text; e.text(block.text); e.textDone(); }
            if (block.type === "tool_use") {
              const name = String(block.name).replace(`mcp__${MCP_SERVER}__`, "");
              e.toolStart({ id: block.id, name, preview: short(JSON.stringify(block.input ?? {}), 200) });
            }
          }
          streamed = false;
          if (m.error) e.error(`Claude Code: ${m.error}`);
        } else if (m.type === "user") {
          const content = m.message?.content;
          for (const block of Array.isArray(content) ? content : []) {
            if (block.type !== "tool_result") continue;
            const output = typeof block.content === "string"
              ? block.content
              : (block.content ?? []).map((c: any) => c.text ?? "").join("\n");
            e.toolDone({ id: block.tool_use_id, ok: !block.is_error, output });
          }
        } else if (m.type === "result") {
          if (m.subtype === "success") {
            if (!said && m.result) { said = m.result; e.text(m.result); e.textDone(); }
          } else {
            e.error(`Claude Code: ${(m.errors ?? []).join("; ") || m.subtype}`);
          }
          finished();
        }
      }
    } finally {
      finished();
      if (said) this.log.push({ role: "assistant", text: said });
    }
  }
}

// ── Codex ──────────────────────────────────────────────────────────────

export interface CodexEngineOptions {
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  /** Where Astral serves this thread's canvas tools over MCP. */
  toolsUrl?: string;
  /** Guidance on using those tools, given to Codex as developer instructions. */
  instructions?: string;
}

/** Codex reports retries and transport fallbacks as errors; they are not failures. */
const NOTICE = /^(Reconnecting|Falling back from WebSockets)/;

export class CodexEngine extends TurnEngine {
  private thread: any = null;

  constructor(ctx: EngineContext, private readonly o: CodexEngineOptions) {
    super(ctx);
  }

  protected async turn(text: string, signal: AbortSignal): Promise<void> {
    const sdk = await loadOptional<any>("@openai/codex-sdk", "Codex");
    const e = this.ctx.events;
    if (!this.thread) {
      const codex = new sdk.Codex({
        ...(this.o.apiKey ? { apiKey: this.o.apiKey } : {}),
        ...(this.o.baseUrl ? { baseUrl: this.o.baseUrl } : {}),
        // Codex takes tools only from MCP servers, so Astral's are served to
        // it as one.  Drawing can take a while (a render agent writes the UI).
        config: {
          ...(this.o.toolsUrl ? {
                mcp_servers: {
                  // Its tools are Astral's own, on loopback: approved up front, since
                  // nobody can answer an approval prompt in this mode and Codex
                  // would otherwise refuse every call.
                  [MCP_SERVER]: { url: this.o.toolsUrl, tool_timeout_sec: 600, default_tools_approval_mode: "approve" },
                },
              } : {}),
          ...(this.o.instructions ? { developer_instructions: this.o.instructions } : {}),
        },
      });
      const options = {
        workingDirectory: this.ctx.projectDir,
        skipGitRepoCheck: true,
        // No one can answer an approval prompt here: run inside the workspace sandbox instead.
        sandboxMode: "workspace-write",
        approvalPolicy: "never",
        ...(this.o.model ? { model: this.o.model } : {}),
      };
      this.thread = this.sessionId ? codex.resumeThread(this.sessionId, options) : codex.startThread(options);
    }

    const label = (item: any): string => {
      switch (item.type) {
        case "command_execution": return short(String(item.command ?? ""), 160);
        case "mcp_tool_call": return short(JSON.stringify(item.arguments ?? {}), 160);
        case "file_change": return (item.changes ?? []).map((c: any) => `${c.kind} ${c.path}`).join(", ");
        case "web_search": return `search: ${item.query}`;
        default: return item.type;
      }
    };
    // Astral's own tools are shown by name, like on the other engines.
    const nameOf = (item: any): string => (item.type === "mcp_tool_call" && item.server === MCP_SERVER ? String(item.tool) : item.type);
    const isTool = (item: any) => ["command_execution", "mcp_tool_call", "file_change", "web_search"].includes(item?.type);
    const started = new Set<string>();
    let said = "";

    const { events } = await this.thread.runStreamed(text, { signal });
    for await (const ev of events as AsyncIterable<any>) {
      if (ev.type === "thread.started") this.adopt(ev.thread_id);
      else if (ev.type === "item.started" && isTool(ev.item)) {
        started.add(ev.item.id);
        e.toolStart({ id: ev.item.id, name: nameOf(ev.item), preview: label(ev.item) });
      } else if (ev.type === "item.completed") {
        const item = ev.item;
        if (item.type === "agent_message" && item.text) {
          said = item.text;
          e.text(item.text);
          e.textDone();
        } else if (isTool(item)) {
          // Some items only ever report completion.
          if (!started.has(item.id)) e.toolStart({ id: item.id, name: nameOf(item), preview: label(item) });
          const ok = item.status !== "failed" && !item.error && !item.result?.is_error
            && (item.exit_code === undefined || item.exit_code === 0);
          e.toolDone({ id: item.id, ok, output: String(item.aggregated_output ?? item.error?.message ?? "") });
        } else if (item.type === "error" && !NOTICE.test(String(item.message))) {
          e.error(`Codex: ${item.message}`);
        }
      } else if (ev.type === "turn.failed") {
        e.error(`Codex: ${ev.error?.message ?? "the turn failed"}`);
      } else if (ev.type === "error" && !NOTICE.test(String(ev.message))) {
        // Retry and transport-fallback notices are not failures.
        e.error(`Codex: ${ev.message}`);
      }
    }
    if (this.thread.id) this.adopt(this.thread.id);
    if (said) this.log.push({ role: "assistant", text: said });
  }
}

/** Import an optional dependency, or say how to get it. */
async function loadOptional<T>(name: string, what: string): Promise<T> {
  try {
    return (await import(name)) as T;
  } catch {
    throw new Error(`${what} is not installed. Run \`bun add ${name}\` in the Astral package, then try again.`);
  }
}
