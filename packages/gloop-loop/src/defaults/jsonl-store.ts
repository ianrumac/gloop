/**
 * JSONL-backed `EventStore` — one event per line, append-only.
 *
 *     import { AgentLoop, createJsonlEventStore } from "@hypen-space/gloop-loop";
 *
 *     const store = createJsonlEventStore(".gloop/sessions/today.jsonl");
 *     const agent = await AgentLoop.resume({ provider, model, store });
 *
 * `resume` loads the file, rebuilds the conversation, re-queues any turn
 * that was cut off, and keeps appending to the same file.
 *
 * Corrupt lines (a crash mid-write) are skipped on load.  Pass `filter` to
 * keep the file small — `isEphemeralEvent` is a good default exclusion:
 *
 *     createJsonlEventStore(path, { filter: (e) => !isEphemeralEvent(e) })
 */

import { appendFile, readFile } from "node:fs/promises";
import { tryFileLock } from "./file-lock.js";
import type { LogEvent } from "../events.js";
import { parseJsonlEvents, type EventStore } from "../log.js";

export interface JsonlEventStoreOptions {
  /** Return `false` to skip persisting an event.  Default: persist all. */
  filter?: (event: LogEvent) => boolean;
}

export interface JsonlEventStore extends EventStore {
  readonly path: string;
}

export function createJsonlEventStore(
  path: string,
  options: JsonlEventStoreOptions = {},
): JsonlEventStore {
  const filter = options.filter ?? (() => true);
  let leased = false;
  function lock() {
    const release = tryFileLock(path + ".lock");
    if (!release) throw new Error(`Session already has an active writer: ${path}`);
    return release;
  }
  function acquireWriter() {
    const release = lock();
    leased = true;
    return () => {
      leased = false;
      release();
    };
  }

  let separateTail = false;
  async function appendMany(events: LogEvent[]): Promise<void> {
    const lines = events.filter(filter).map(event => JSON.stringify(event));
    if (!lines.length) return;
    // Raw store users also respect an active actor's lease.
    const release = leased ? undefined : lock();
    try {
      const prefix = separateTail ? "\n" : "";
      await appendFile(path, prefix + lines.join("\n") + "\n", "utf-8");
      separateTail = false;
    } finally { release?.(); }
  }
  return {
    path,
    acquireWriter,
    append: event => appendMany([event]),
    appendMany,
    async load(signal) {
      try {
        const text = await readFile(path, { encoding: "utf-8", signal });
        signal?.throwIfAborted();
        separateTail = text.length > 0 && !text.endsWith("\n");
        return parseJsonlEvents(text);
      } catch (err) {
        // A missing file is an empty log; anything else (permissions, a
        // directory, I/O) must surface — silently starting fresh would
        // shadow the real session.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
    },
  };
}
