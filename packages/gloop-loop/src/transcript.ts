/**
 * A session's event log as text a person — or another agent — can read:
 * what was asked, what the model said, which tools ran and how they went.
 * Streaming chunks, bookkeeping and envelope fields are left out.
 */

import type { AgentEvent } from "./events.js";

export interface TranscriptOptions {
  /** Keep at most this many characters — the END of the transcript.  Default 12,000; 0 = all. */
  maxChars?: number;
  /** Longest single piece of text (a message, an output, a code block).  Default 1,200. */
  clip?: number;
}

function clipText(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)} … [+${t.length - max} chars]`;
}

function indent(text: string, pad: string): string {
  return text.split("\n").map((l) => pad + l).join("\n");
}

function errorText(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message).split("\n")[0]!;
  }
  return String(error);
}

/**
 * Render events (one agent's, in order) as a transcript.  Accepts raw
 * parsed log lines too — unknown or malformed entries are skipped.
 */
export function formatTranscript(events: Iterable<AgentEvent | Record<string, unknown>>, options: TranscriptOptions = {}): string {
  const clip = options.clip ?? 1200;
  const short = Math.min(clip, 400);
  const out: string[] = [];
  // Tools of the turn that are open — a call made by code sits under its RunCode.
  const open: string[] = [];

  for (const raw of events) {
    if (typeof raw !== "object" || raw === null) continue;
    const e = raw as AgentEvent;
    switch (e.type) {
      case "turn_start":
        open.length = 0;
        if (!e.continued && e.message?.role === "user") out.push(`── ${clipText(e.message.content, clip)}`);
        break;

      case "llm_response":
        if (e.text?.trim()) out.push(`assistant: ${clipText(e.text, clip)}`);
        break;

      case "tool_start": {
        const pad = "  ".repeat(e.job ? 0 : open.length);
        const tag = e.job ? `[${e.job}] ` : "";
        const code = e.args?.code;
        out.push(
          typeof code === "string"
            ? `${pad}${tag}→ ${e.name}:\n${indent(clipText(code, clip), `${pad}    `)}`
            : `${pad}${tag}→ ${e.name}(${clipText(e.preview ?? "", short)})`,
        );
        if (!e.job) open.push(e.id);
        break;
      }

      case "tool_done": {
        if (!e.job) {
          const at = open.lastIndexOf(e.id);
          if (at !== -1) open.splice(at, 1);
        }
        const pad = "  ".repeat(e.job ? 0 : open.length);
        const tag = e.job ? `[${e.job}] ` : "";
        // A successful call's result follows as a tool_message; say so only when it failed.
        if (e.waiting) out.push(`${pad}${tag}… ${e.name} waiting`);
        else if (!e.ok) out.push(`${pad}${tag}✗ ${e.name}: ${clipText((e.output ?? "").split("\n")[0]!, short)}`);
        break;
      }

      case "pending_resolved":
        out.push(indent(`= ${clipText(e.result, clip)}`, "  "));
        break;

      case "tool_message":
        out.push(indent(`= ${clipText(e.content ?? "", clip)}`, "  "));
        break;

      case "spawn_start":
        out.push(`subagent started: ${clipText(e.task ?? "", short)}`);
        break;

      case "spawn_done":
        out.push(`subagent ${e.ok ? "finished" : `failed (exit ${e.exitCode})`}: ${clipText(e.summary ?? "", short)}`);
        break;

      case "job_start":
        out.push(`job ${e.id} started — ${e.kind}: ${clipText(e.title ?? "", short)}`);
        break;

      case "job_done":
        out.push(`job ${e.id} ${e.status}: ${clipText(e.summary ?? "", short)}`);
        break;

      case "memory":
        out.push(`${e.op}: ${clipText(e.content ?? "", short)}`);
        break;

      case "llm_error":
        out.push(`model call failed (attempt ${e.attempt}): ${errorText(e.error)}`);
        break;

      case "error":
      case "fatal":
        out.push(`${e.type}: ${errorText(e.error)}`);
        break;

      case "interrupted":
        out.push("interrupted");
        break;

      case "task_complete":
        out.push(`done: ${clipText(e.summary ?? "", clip)}`);
        break;

      default:
        break;
    }
  }

  const text = out.join("\n");
  const max = options.maxChars ?? 12_000;
  if (max <= 0 || text.length <= max) return text;
  const tail = text.slice(text.length - max);
  const cut = tail.indexOf("\n");
  return `… [${text.length - max} earlier characters omitted]\n${cut === -1 ? tail : tail.slice(cut + 1)}`;
}

/** `formatTranscript` over the text of a JSONL log (one event per line). */
export function formatTranscriptFromJsonl(jsonl: string, options?: TranscriptOptions): string {
  const events: Array<Record<string, unknown>> = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // A line still being written — skip it.
    }
  }
  return formatTranscript(events, options);
}
