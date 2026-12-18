#!/usr/bin/env bun
/**
 * gloop live relay — tails the stream file and pushes events to the
 * landing page's Durable Object (POST /live/ingest).
 *
 * Keeps its read offset on disk so a restart neither repeats nor skips
 * events.  Every event is redacted here, and again in the Worker.
 */

import { existsSync, openSync, readSync, closeSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { redact, splitLines, toStreamEvent, type StreamEvent } from "./lib.ts";

const STREAM = process.env.GLOOP_STREAM_FILE ?? "/var/lib/gloop-live/stream.jsonl";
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

let offset = 0;
try {
  offset = Number(readFileSync(OFFSET_FILE, "utf8")) || 0;
} catch { /* fresh start */ }
let partial = "";
const pending: StreamEvent[] = [];
let failures = 0;

function readNew(): void {
  if (!existsSync(STREAM)) return;
  const size = statSync(STREAM).size;
  if (size < offset) {
    // Truncated or replaced: start over from the top.
    offset = 0;
    partial = "";
  }
  if (size === offset) return;
  const fd = openSync(STREAM, "r");
  try {
    while (offset < size) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - offset));
      const n = readSync(fd, buf, 0, buf.length, offset);
      if (n <= 0) break;
      offset += n;
      const { lines, rest } = splitLines(partial + buf.subarray(0, n).toString("utf8"));
      partial = rest;
      for (const line of lines) {
        const ev = toStreamEvent(line, SECRETS);
        if (ev) pending.push(ev);
      }
    }
  } finally {
    closeSync(fd);
  }
  if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING);
}

async function flush(): Promise<void> {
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
  // Only the part of the file fully turned into events counts as read.
  writeFileSync(OFFSET_FILE, String(offset - Buffer.byteLength(partial)));
}

while (true) {
  try {
    readNew();
    await flush();
    failures = 0;
    await Bun.sleep(POLL_MS);
  } catch (err) {
    failures++;
    console.error(`relay: ${err instanceof Error ? err.message : err}`);
    await Bun.sleep(Math.min(60_000, 1000 * 2 ** Math.min(failures, 6)));
  }
}
