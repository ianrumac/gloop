/**
 * Pure helpers shared by the live supervisor and relay (kept free of I/O so
 * they can be unit-tested).
 */

/** One event on the public stream. */
export interface StreamEvent {
  ts: number;
  /** gloop's own event type (assistant, tool_start, …) or sup_* from the supervisor. */
  type: string;
  /** Short display text, already truncated and redacted. */
  text: string;
  /** Tool name for tool events. */
  name?: string;
  ok?: boolean;
}

export const MAX_TEXT = 4000;

export function truncate(s: string, max = MAX_TEXT): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${s.slice(0, head)}\n… [${s.length - max} chars cut] …\n${s.slice(-tail)}`;
}

const SECRET_PATTERNS: RegExp[] = [
  /sk-or-v1-[A-Za-z0-9]{20,}/g, // OpenRouter keys
  /sk-[A-Za-z0-9_-]{20,}/g, // OpenAI/Anthropic-style keys
  /sk_(?:live|test)_[A-Za-z0-9_]{20,}/g, // Stripe/Agent37-style keys
  /gh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /AKIA[0-9A-Z]{16}/g, // AWS access key ids
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:Bearer|token)\s+[A-Za-z0-9._~+/=-]{24,}/gi,
];

/** Scrub known secret values and common key shapes from text. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 8) out = out.split(s).join("[redacted]");
  }
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]");
  return out;
}

function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return "";
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/**
 * Turn one line of the headless output log (or a supervisor event) into a
 * stream event.  The agent may rewrite its own logger, so anything unknown
 * still goes through as generic JSON rather than being dropped.
 */
export function toStreamEvent(line: string, secrets: readonly string[] = []): StreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    raw = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { type: "raw", text: trimmed };
  } catch {
    raw = { type: "raw", text: trimmed };
  }
  const type = typeof raw.type === "string" ? raw.type : "unknown";
  const ts = typeof raw.ts === "number" ? raw.ts : Date.now();
  let text: string;
  switch (type) {
    case "assistant": text = str(raw.content); break;
    case "tool_start": text = str(raw.preview); break;
    case "tool_done": text = str(raw.output); break;
    case "start": text = `model=${str(raw.model)}`; break;
    case "error": case "retry": text = str(raw.message); break;
    case "complete": text = str(raw.summary); break;
    case "usage": text = `${str(raw.promptTokens)} prompt + ${str(raw.completionTokens)} completion tokens`; break;
    case "reboot": text = str(raw.reason); break;
    case "job_start": text = `${str(raw.kind)}: ${str(raw.title)}`; break;
    case "job_done": text = `${str(raw.status)} ${str(raw.summary)}`; break;
    case "remember": case "forget": text = str(raw.content); break;
    default: {
      if (type.startsWith("sup_") || type === "raw") text = str(raw.text);
      else {
        const { ts: _ts, type: _type, ...rest } = raw;
        text = str(rest);
      }
    }
  }
  const ev: StreamEvent = { ts, type, text: truncate(redact(text, secrets)) };
  if (typeof raw.name === "string") ev.name = raw.name;
  if (typeof raw.ok === "boolean") ev.ok = raw.ok;
  return ev;
}

/** Split a chunk read from the log into complete lines plus the unfinished remainder. */
export function splitLines(buffer: string): { lines: string[]; rest: string } {
  const parts = buffer.split("\n");
  const rest = parts.pop() ?? "";
  return { lines: parts, rest };
}

export interface RunRecord {
  exitCode: number;
  durationMs: number;
  /** Tool calls the turn made (from the stream file); 0 = an idle turn. */
  toolCalls?: number;
}

/**
 * Should the supervisor roll the harness back to its last good commit?
 * Yes when the last `threshold` runs all died fast with a non-zero exit,
 * and the harness has changed since the last good commit (otherwise the
 * failure is not the harness's fault: an outage, a bad key, …).
 */
export function shouldRevert(
  history: readonly RunRecord[],
  harnessChanged: boolean,
  opts: { threshold?: number; fastMs?: number } = {},
): boolean {
  const threshold = opts.threshold ?? 3;
  const fastMs = opts.fastMs ?? 60_000;
  if (!harnessChanged || history.length < threshold) return false;
  return history.slice(-threshold).every((r) => r.exitCode !== 0 && r.exitCode !== 75 && r.durationMs < fastMs);
}

/** Tool calls in a chunk of the stream file. */
/**
 * Tool calls in a chunk of the stream file that count as doing something.
 * ManageContext is left out: automatic compaction logs itself as one at the
 * start of every turn, so counting it made idle turns look busy.
 */
export function countToolStarts(text: string): number {
  let n = 0;
  for (const l of text.split("\n")) {
    if (!l.includes('"type":"tool_start"')) continue;
    try {
      if ((JSON.parse(l) as { name?: unknown }).name === "ManageContext") continue;
    } catch { /* count it */ }
    n++;
  }
  return n;
}

/** Did this turn's stream output end on gloop's per-turn model-call limit (MaxIterationsError)? */
export function hitCallLimit(text: string): boolean {
  return /exceeded \d+ LLM calls in a single turn/.test(text);
}

/** The prompt size of the last model call found in a tail of the session log. */
export function lastPromptTokens(tail: string): number | null {
  const all = [...tail.matchAll(/"promptTokens":(\d+)/g)];
  return all.length ? Number(all[all.length - 1]![1]) : null;
}

/**
 * Should the session log be set aside for a fresh one?  When the context
 * has grown past what compaction can bring back, or the log is so big that
 * loading it risks running the box out of memory.
 */
export function shouldRotate(
  state: { promptTokens: number | null; logBytes: number },
  limits: { maxPromptTokens: number; maxLogBytes: number },
): "context" | "log" | null {
  if (state.promptTokens !== null && state.promptTokens > limits.maxPromptTokens) return "context";
  if (state.logBytes > limits.maxLogBytes) return "log";
  return null;
}

/**
 * Wait before the next wake after `idleStreak` turns in a row that did
 * nothing (no tool calls): 1 min, 5 min, 30 min, then hourly.  A turn that
 * does something resets the streak and the next wake comes right away.
 */
export function idleDelayMs(idleStreak: number): number {
  const steps = [2_000, 60_000, 5 * 60_000, 30 * 60_000, 60 * 60_000];
  return steps[Math.min(Math.max(idleStreak, 0), steps.length - 1)]!;
}

/** Backoff before the next run after consecutive failures. */
export function backoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 2_000;
  return Math.min(30 * 60_000, 5_000 * 2 ** (consecutiveFailures - 1));
}

/**
 * The model for the next run: the agent's own choice (a file it may write)
 * if it is allowed, else the primary model, falling back to the next model
 * after repeated failures.
 */
export function chooseModel(
  allowed: readonly string[],
  agentChoice: string | null,
  consecutiveFailures: number,
): string {
  if (allowed.length === 0) throw new Error("no models configured");
  const choice = agentChoice?.trim();
  const preferred = choice && allowed.includes(choice) ? choice : allowed[0]!;
  if (consecutiveFailures < 2) return preferred;
  const i = allowed.indexOf(preferred);
  return allowed[(i + Math.floor(consecutiveFailures / 2)) % allowed.length]!;
}

/**
 * Events from the headless output log worth showing once the session log is
 * relayed too: supervisor events, errors and subagent jobs.  The rest
 * (assistant text, tool calls) comes richer from the session log.
 */
export function keepFromStreamFile(type: string): boolean {
  return type.startsWith("sup_") || ["error", "retry", "reboot", "interrupted", "shutdown", "job_start", "job_done", "raw"].includes(type);
}

function toolArgsText(args: unknown): string {
  if (!args || typeof args !== "object") return str(args);
  const a = args as Record<string, unknown>;
  if (typeof a.command === "string") return a.command;
  if (typeof a.code === "string") return a.code;
  if (typeof a.patch === "string") return a.patch;
  const path = typeof a.path === "string" ? a.path : typeof a.file_path === "string" ? a.file_path : undefined;
  if (path) {
    const rest = Object.entries(a).filter(([k]) => k !== "path" && k !== "file_path");
    if (rest.length === 0) return path;
    const body = rest.map(([, v]) => (typeof v === "string" ? v : str(v))).join("\n");
    return `${path}\n${body}`;
  }
  return str(a);
}

/**
 * Turn one line of gloop's session log (the event-sourced log the agent
 * lives in) into stream events: its thinking, what it says, the full tool
 * calls and their outputs, memory and tool changes.  Bookkeeping events
 * (llm_request, seq markers, …) are dropped.
 */
export function fromSessionEvent(line: string, secrets: readonly string[] = []): StreamEvent[] {
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    raw = parsed as Record<string, unknown>;
  } catch {
    return [];
  }
  const ts = typeof raw.ts === "number" ? raw.ts : Date.now();
  const ev = (type: string, text: string, extra: Partial<StreamEvent> = {}): StreamEvent => ({
    ts, type, text: truncate(redact(text, secrets)), ...extra,
  });
  switch (raw.type) {
    case "assistant_message": {
      const out: StreamEvent[] = [];
      const details = Array.isArray(raw.reasoningDetails) ? raw.reasoningDetails : [];
      const thinking = details
        .map((d) => (d && typeof d === "object" && typeof (d as { text?: unknown }).text === "string" ? (d as { text: string }).text : ""))
        .filter(Boolean)
        .join("\n");
      if (thinking.trim()) out.push(ev("thinking", thinking.trim()));
      const content = str(raw.content).trim();
      if (content) out.push(ev("assistant", content));
      return out;
    }
    case "user_message":
      return [ev("wake", str(raw.content))];
    case "tool_start":
      return [ev("tool_start", toolArgsText(raw.args ?? raw.preview), typeof raw.name === "string" ? { name: raw.name } : {})];
    case "tool_message":
      return [ev("tool_output", str(raw.content))];
    case "tool_done":
      return raw.ok === false ? [ev("tool_error", typeof raw.name === "string" ? `${raw.name} failed` : "tool failed")] : [];
    case "memory":
      return [ev(raw.op === "forget" ? "forget" : "remember", str(raw.content))];
    case "tools_changed":
      return [ev("tools", Array.isArray(raw.names) ? raw.names.join(", ") : str(raw.names))];
    default:
      return [];
  }
}
