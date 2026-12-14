/**
 * Bringing in conversations from other agent tools, as threads.
 *
 *   Claude Code  ~/.claude/projects/<cwd with non-alphanumerics as "-">/<session>.jsonl
 *   Codex        ~/.codex/sessions/YYYY/MM/DD/rollout-…-<thread id>.jsonl
 *
 * Each session of the open project becomes a thread showing its transcript.
 * The thread remembers the tool's own session id, so sending a message
 * continues that very session through the matching engine.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { message, summarizeSteps, stepsState, type Message, type Step } from "./messages.js";

export interface ImportedSession {
  source: "claude" | "codex";
  sessionId: string;
  title: string;
  updatedAt: number;
  cwd: string;
  messages: Message[];
}

/** Transcripts can be enormous; the thread shows the most recent part. */
const MAX_MESSAGES = 300;

const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

function titleOf(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 48 ? `${line.slice(0, 47).trimEnd()}…` : line;
}

function* lines(file: string): Generator<any> {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return; }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch { /* a line cut off mid-write */ }
  }
}

/** Collects messages, folding consecutive tool calls into one run of steps. */
class Transcript {
  readonly messages: Message[] = [];
  private run: Message | null = null;
  private readonly calls = new Map<string, Step>();
  title = "";

  private add(kind: Message["kind"], text: string): Message {
    this.run = null;
    const m = message(`m${this.messages.length + 1}`, kind, text);
    this.messages.push(m);
    return m;
  }

  user(text: string): void {
    const clean = text.trim();
    if (!clean) return;
    if (!this.title) this.title = titleOf(clean);
    this.add("user", clean);
  }

  assistant(text: string): void {
    if (text.trim()) this.add("assistant", text.trim());
  }

  toolStart(id: string, label: string): void {
    if (!this.run) {
      this.run = message(`m${this.messages.length + 1}`, "steps");
      this.messages.push(this.run);
    }
    const step: Step = { id: `s${this.run.steps.length}`, label: short(label.replace(/\s+/g, " "), 110), state: "ok", nested: false };
    this.run.steps.push(step);
    this.calls.set(id, step);
    this.refresh(this.run);
  }

  toolDone(id: string, ok: boolean): void {
    const step = this.calls.get(id);
    if (!step) return;
    step.state = ok ? "ok" : "failed";
    const run = this.messages.find((m) => m.steps.includes(step));
    if (run) this.refresh(run);
  }

  private refresh(run: Message): void {
    run.state = stepsState(run.steps);
    run.text = summarizeSteps(run.steps);
  }

  result(): Message[] {
    const kept = this.messages.slice(-MAX_MESSAGES);
    return kept.map((m, i) => ({ ...m, id: `m${i + 1}` }));
  }
}

// ── Claude Code ────────────────────────────────────────────────────────

/** Claude Code's directory name for a project: every non-alphanumeric becomes "-". */
export function claudeProjectDir(cwd: string, home = claudeHome()): string {
  return join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
}

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

/** Prompts Claude Code records for its own machinery rather than what the user typed. */
function isMachinery(text: string): boolean {
  return /^\s*<(command-|local-command-|system-reminder|task-notification|user-prompt-submit-hook)/.test(text)
    || text.startsWith("[Request interrupted")
    || text.startsWith("Caveat: The messages below");
}

export function readClaudeSession(file: string): ImportedSession | null {
  const t = new Transcript();
  let sessionId = "";
  let cwd = "";
  let custom = "";
  for (const entry of lines(file)) {
    sessionId ||= entry.sessionId ?? "";
    cwd ||= entry.cwd ?? "";
    if (entry.type === "custom-title" && typeof entry.customTitle === "string") custom = entry.customTitle;
    // Subagent traffic and bookkeeping are not the conversation.
    if (entry.isSidechain || entry.isMeta) continue;
    const content = entry.message?.content;
    if (entry.type === "user") {
      if (typeof content === "string") {
        if (!isMachinery(content)) t.user(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_result") t.toolDone(block.tool_use_id, !block.is_error);
          else if (block.type === "text" && typeof block.text === "string" && !isMachinery(block.text)) t.user(block.text);
        }
      }
    } else if (entry.type === "assistant" && Array.isArray(content)) {
      for (const block of content) {
        if (block.type === "text") t.assistant(block.text ?? "");
        else if (block.type === "tool_use") {
          const input = block.input ?? {};
          const detail = input.command ?? input.file_path ?? input.pattern ?? input.description ?? input.prompt ?? JSON.stringify(input);
          t.toolStart(block.id, `${block.name}(${String(detail)})`);
        }
      }
    }
  }
  const messages = t.result();
  if (!sessionId || messages.length === 0) return null;
  return { source: "claude", sessionId, cwd, title: custom || t.title || "Claude Code session", updatedAt: statSync(file).mtimeMs, messages };
}

export function claudeSessions(projectDir: string, home = claudeHome()): ImportedSession[] {
  const dir = claudeProjectDir(projectDir, home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => readClaudeSession(join(dir, f)))
    .filter((s): s is ImportedSession => s !== null);
}

/** Directories Claude Code has been used in, most recent first. */
export function claudeProjects(home = claudeHome()): string[] {
  const root = join(home, "projects");
  if (!existsSync(root)) return [];
  const found: { cwd: string; at: number }[] = [];
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    let newest: { file: string; at: number } | null = null;
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        const at = statSync(join(dir, f)).mtimeMs;
        if (!newest || at > newest.at) newest = { file: join(dir, f), at };
      }
    } catch { continue; }
    if (!newest) continue;
    // The directory name is lossy; the real path is recorded inside.
    for (const entry of lines(newest.file)) {
      if (typeof entry.cwd === "string") {
        if (existsSync(entry.cwd)) found.push({ cwd: entry.cwd, at: newest.at });
        break;
      }
    }
  }
  return found.sort((a, b) => b.at - a.at).map((p) => p.cwd);
}

// ── Codex ──────────────────────────────────────────────────────────────

export function codexHome(): string {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("").trim();
}

export function readCodexSession(file: string): ImportedSession | null {
  const t = new Transcript();
  let sessionId = "";
  let cwd = "";
  for (const entry of lines(file)) {
    const p = entry.payload ?? {};
    if (entry.type === "session_meta") {
      sessionId = p.id ?? p.session_id ?? sessionId;
      cwd = p.cwd ?? cwd;
    } else if (entry.type === "response_item") {
      if (p.type === "message") {
        const text = textOf(p.content);
        if (p.role === "user") {
          // Codex also files its own context as user messages; the real prompt is marked as user text.
          const kinds: unknown = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
          const typed = Array.isArray(kinds) ? kinds.includes("user.text") : !/^\s*<(environment_context|user_instructions)/.test(text);
          if (typed) t.user(text);
        } else if (p.role === "assistant") {
          t.assistant(text);
        }
      } else if (p.type === "function_call" || p.type === "local_shell_call" || p.type === "custom_tool_call") {
        let detail = typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments ?? p.action ?? p.input ?? {});
        try {
          const parsed = JSON.parse(detail);
          const command = parsed.command ?? parsed.cmd;
          if (command) detail = Array.isArray(command) ? command.join(" ") : String(command);
        } catch { /* not JSON: shown as it is */ }
        t.toolStart(String(p.call_id ?? p.id ?? t.messages.length), `${p.name ?? "shell"}(${detail})`);
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        const failed = typeof p.output === "string" && /"exit_code":\s*[1-9]/.test(p.output);
        t.toolDone(String(p.call_id ?? ""), !failed);
      }
    }
  }
  const messages = t.result();
  if (!sessionId || messages.length === 0) return null;
  return { source: "codex", sessionId, cwd, title: t.title || "Codex session", updatedAt: statSync(file).mtimeMs, messages };
}

function* rollouts(dir: string): Generator<string> {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    if (name.startsWith("rollout-") && name.endsWith(".jsonl")) yield path;
    else if (/^\d+$/.test(name)) yield* rollouts(path);
  }
}

/** The directory a rollout was run in: recorded on its first line. */
function codexCwd(file: string): string {
  for (const entry of lines(file)) return entry.type === "session_meta" ? String(entry.payload?.cwd ?? "") : "";
  return "";
}

export function codexSessions(projectDir: string, home = codexHome()): ImportedSession[] {
  const found: ImportedSession[] = [];
  for (const file of rollouts(join(home, "sessions"))) {
    if (codexCwd(file) !== projectDir) continue;
    const session = readCodexSession(file);
    if (session) found.push(session);
  }
  return found;
}
