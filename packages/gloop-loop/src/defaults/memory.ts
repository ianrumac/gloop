/**
 * File-backed memory helper for gloop-loop.
 *
 * **The lib itself does not default to file-backed memory.**  If you
 * construct an `AgentLoop` without providing `remember` / `forget`, the
 * actor uses no-ops and just emits `memory` events — nothing is written
 * to disk.
 *
 * To opt into persistent memory, call `createFileMemory()` and pass the
 * returned `remember` / `forget` into your `AgentLoopOptions`:
 *
 *     import { AgentLoop, createFileMemory, OpenRouterProvider } from "@hypen-space/gloop-loop";
 *
 *     const memory = createFileMemory();                  // .gloop/memory.md in cwd
 *     const memory = createFileMemory({ dir: ".notes" }); // .notes/memory.md
 *
 *     const agent = new AgentLoop({
 *       provider,
 *       model,
 *       remember: memory.remember,
 *       forget:   memory.forget,
 *     });
 *
 * The top-level `appendMemory` / `removeMemory` / `readMemory` exports are
 * thin wrappers around a default-config `createFileMemory()` — kept for
 * back-compat with existing callers.
 */

import { tryFileLock } from "./file-lock.js";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir, rename, unlink } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";

// ============================================================================
// Config
// ============================================================================

export interface FileMemoryOptions {
  /** Directory (relative to cwd) containing the memory file.  Default: `.gloop`. */
  dir?: string;
  /** Memory file name.  Default: `memory.md`. */
  file?: string;
  /** Max length of a single entry before truncation.  Default: 500. */
  maxEntryLength?: number;
}

export interface FileMemory {
  remember(content: string): Promise<void>;
  forget(content: string): Promise<void>;
  read(): Promise<string>;
}

interface ResolvedConfig {
  dir: string;
  file: string;
  maxEntryLength: number;
}

const DEFAULTS: ResolvedConfig = {
  dir: ".gloop",
  file: "memory.md",
  maxEntryLength: 500,
};

function resolve(opts: FileMemoryOptions = {}): ResolvedConfig {
  return {
    dir: opts.dir ?? DEFAULTS.dir,
    file: opts.file ?? DEFAULTS.file,
    maxEntryLength: opts.maxEntryLength ?? DEFAULTS.maxEntryLength,
  };
}

// ============================================================================
// Low-level operations
// ============================================================================

function getPath(cfg: ResolvedConfig): string {
  return resolvePath(cfg.dir, cfg.file);
}

async function ensureDir(cfg: ResolvedConfig): Promise<void> {
  await mkdir(resolvePath(cfg.dir), { recursive: true });
}

async function readFileSafe(cfg: ResolvedConfig): Promise<string> {
  try {
    return await readFile(getPath(cfg), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return "";
  }
}

export function compactMemoryEntry(content: string, maxLen = DEFAULTS.maxEntryLength): string {
  const trimmed = content.trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxLen) return trimmed;

  const singleLine = trimmed.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;

  const prefix = "[truncated] ";
  const remaining = maxLen - prefix.length - 1;
  return `${prefix}${singleLine.slice(0, Math.max(0, remaining)).trimEnd()}…`;
}

// remember / forget are read-modify-write: run them one at a time per file,
// or concurrent calls (e.g. several Remember tool calls) lose entries.
// All writers, including separate CLI subagents, acquire the same directory.
async function locked(key: string, op: () => Promise<void>): Promise<void> {
  const lock = key + ".lock";
  const deadline = Date.now() + 10_000;
  for (;;) {
    const release = tryFileLock(lock);
    if (release) {
      try { return await op(); } finally { release(); }
    }
    if (Date.now() >= deadline) throw new Error(`Timed out acquiring memory lock ${lock}`);
    await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 30));
  }
}

async function replaceMemory(path: string, content: string): Promise<void> {
  const temp = path + "." + randomUUID();
  await writeFile(temp, content, { flag: "wx", mode: 0o600 });
  try { await rename(temp, path); } finally { await unlink(temp).catch(() => {}); }
}

const writeQueues = new Map<string, Promise<void>>();
function serialized(cfg: ResolvedConfig, op: () => Promise<void>): Promise<void> {
  const key = getPath(cfg);
  const run = (writeQueues.get(key) ?? Promise.resolve()).then(async () => {
    await ensureDir(cfg);
    await locked(key, op);
  });
  const tail = run.catch(() => {});
  writeQueues.set(key, tail);
  tail.then(() => { if (writeQueues.get(key) === tail) writeQueues.delete(key); });
  return run;
}

function append(content: string, cfg: ResolvedConfig): Promise<void> {
  return serialized(cfg, () => appendNow(content, cfg));
}

function remove(content: string, cfg: ResolvedConfig): Promise<void> {
  return serialized(cfg, () => removeNow(content, cfg));
}

async function appendNow(content: string, cfg: ResolvedConfig): Promise<void> {
  const normalized = compactMemoryEntry(content, cfg.maxEntryLength);
  if (!normalized) return;
  await ensureDir(cfg);
  const existing = await readFileSafe(cfg);
  const newContent = existing ? `${existing}\n${normalized}` : normalized;
  await replaceMemory(getPath(cfg), newContent);
}

/**
 * Forget every entry (line) that contains `content`, case-insensitively.
 * Whole lines go — cutting the match out of the middle of a line would
 * leave fragments behind.  A blank query is a no-op.
 */
async function removeNow(content: string, cfg: ResolvedConfig): Promise<void> {
  const needle = content.trim().toLowerCase();
  if (!needle) return;
  const existing = await readFileSafe(cfg);
  if (!existing) return;

  // Compare line by line: no index from the lowercased text is ever used on
  // the original, so characters whose lowercase form has a different length
  // (e.g. "İ") cannot shift anything.
  const lines = existing.split("\n");
  const kept = lines.filter((line) => !line.toLowerCase().includes(needle));
  if (kept.length === lines.length) return;
  await replaceMemory(getPath(cfg), kept.join("\n").replace(/\n{3,}/g, "\n\n").trim());
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Create an opt-in file-backed memory bundle.  Pass the returned
 * `remember` / `forget` into `AgentLoopOptions`.
 */
export function createFileMemory(opts?: FileMemoryOptions): FileMemory {
  const cfg = resolve(opts);
  return {
    remember: (content) => append(content, cfg),
    forget: (content) => remove(content, cfg),
    read: () => readFileSafe(cfg),
  };
}

/**
 * Append a memory entry to `.gloop/memory.md` in the current working
 * directory.  Thin wrapper around `createFileMemory()` with default config.
 */
export async function appendMemory(content: string): Promise<void> {
  return append(content, DEFAULTS);
}

/**
 * Remove a memory entry from `.gloop/memory.md` in the current working
 * directory.  Thin wrapper around `createFileMemory()` with default config.
 */
export async function removeMemory(content: string): Promise<void> {
  return remove(content, DEFAULTS);
}

/**
 * Read the contents of `.gloop/memory.md` in the current working directory.
 * Thin wrapper around `createFileMemory()` with default config.
 */
export async function readMemory(): Promise<string> {
  return readFileSafe(DEFAULTS);
}
