#!/usr/bin/env bun
/**
 * gloop live relay — tails two logs and pushes events to the landing
 * page's Durable Object (POST /live/ingest):
 *
 *   - the session log gloop lives in (.gloop/sessions/life.jsonl): its
 *     thinking, what it says, full tool calls and outputs, memory, tools;
 *   - the stream file: supervisor events, errors, subagent jobs.
 *
 * Read offsets are kept on disk so a restart neither repeats nor skips
 * events.  Every event is redacted here, and again in the Worker.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fromSessionEvent, keepFromStreamFile, redact, splitLines, toStreamEvent, type StreamEvent } from "./lib.ts";

const HOME = process.env.GLOOP_USER_HOME ?? "/home/gloop";
const STREAM = process.env.GLOOP_STREAM_FILE ?? "/var/lib/gloop-live/stream.jsonl";
const LIFE_LOG = process.env.GLOOP_LIFE_LOG ?? join(HOME, "world", ".gloop", "sessions", "life.jsonl");
const OFFSET_FILE = process.env.GLOOP_RELAY_OFFSET ?? "/var/lib/gloop-live/relay.offset";
const INGEST_URL = process.env.GLOOP_INGEST_URL;
const INGEST_TOKEN = process.env.GLOOP_INGEST_TOKEN;
if (!INGEST_URL || !INGEST_TOKEN) {
  console.error("GLOOP_INGEST_URL and GLOOP_INGEST_TOKEN are required");
  process.exit(1);
}
const SECRETS = [process.env.OPENROUTER_API_KEY ?? "", INGEST_TOKEN, ...(process.env.GLOOP_EXTRA_SECRETS ?? "").split(",")].filter(Boolean);
const POLL_MS = 500;
const MAX_BATCH = 200;
const MAX_PENDING = 5000;
const CHUNK = 256 * 1024;

let lastTools = "";

interface Source {
  path: string;
  /** Inode of the file last read: a new one means it was replaced. */
  ino: number;
  offsetFile: string;
  offset: number;
  partial: string;
  parse: (line: string) => StreamEvent[];
}

function source(path: string, offsetFile: string, parse: Source["parse"]): Source {
  let offset = 0;
  try {
    offset = Number(readFileSync(offsetFile, "utf8")) || 0;
  } catch { /* fresh start: from the top */ }
  return { path, offsetFile, offset, ino: 0, partial: "", parse };
}

const sources: Source[] = [
  source(LIFE_LOG, `${OFFSET_FILE}.life`, (line) =>
    fromSessionEvent(line, SECRETS).filter((ev) => {
      // Tools are re-announced on every start: only pass on real changes.
      if (ev.type !== "tools") return true;
      if (!ev.text.trim()) return false;
      if (ev.text === lastTools) return false;
      const first = lastTools === "";
      lastTools = ev.text;
      return !first;
    }),
  ),
  source(STREAM, OFFSET_FILE, (line) => {
    const ev = toStreamEvent(line, SECRETS);
    return ev && keepFromStreamFile(ev.type) ? [ev] : [];
  }),
];

const pending: StreamEvent[] = [];
let failures = 0;

function readNew(src: Source): void {
  if (!existsSync(src.path)) return;
  const st = statSync(src.path);
  const size = st.size;
  if (src.ino && st.ino !== src.ino) {
    // A new file in its place (e.g. a fresh session log): read it all.
    src.offset = 0;
    src.partial = "";
  }
  src.ino = st.ino;
  if (size < src.offset) {
    // Truncated or replaced: skip to the end rather than replay it all.
    src.offset = size;
    src.partial = "";
    return;
  }
  if (size === src.offset) return;
  const fd = openSync(src.path, "r");
  try {
    while (src.offset < size) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - src.offset));
      const n = readSync(fd, buf, 0, buf.length, src.offset);
      if (n <= 0) break;
      src.offset += n;
      const { lines, rest } = splitLines(src.partial + buf.subarray(0, n).toString("utf8"));
      src.partial = rest;
      for (const line of lines) pending.push(...src.parse(line));
    }
  } finally {
    closeSync(fd);
  }
  if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING);
}

async function flush(): Promise<void> {
  pending.sort((a, b) => a.ts - b.ts);
  while (pending.length > 0) {
    const batch = pending.slice(0, MAX_BATCH);
    const body = redact(JSON.stringify({ events: batch }), SECRETS);
    const res = await fetch(INGEST_URL!, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${INGEST_TOKEN}` },
      body,
    });
    if (!res.ok) throw new Error(`ingest ${res.status}: ${(await res.text()).slice(0, 200)}`);
    pending.splice(0, batch.length);
  }
  // Only what was fully turned into events counts as read.
  for (const src of sources) writeFileSync(src.offsetFile, String(src.offset - Buffer.byteLength(src.partial)));
}

while (true) {
  try {
    for (const src of sources) readNew(src);
    await flush();
    failures = 0;
    await Bun.sleep(POLL_MS);
  } catch (err) {
    failures++;
    console.error(`relay: ${err instanceof Error ? err.message : err}`);
    await Bun.sleep(Math.min(60_000, 1000 * 2 ** Math.min(failures, 6)));
  }
}
