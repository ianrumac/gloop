#!/usr/bin/env bun
/**
 * gloop live supervisor — keeps one gloop alive forever.
 *
 * Runs as root (systemd: gloop-supervisor.service).  Each iteration starts
 * one headless turn as the `gloop` user, continuing the same session log, so
 * the agent lives one long life.  When a turn ends it is woken again
 * immediately.  Between turns the supervisor:
 *
 *   - commits whatever the agent changed in its harness (.gloop/src) and
 *     tags it `gloop-last-good` when the turn ran cleanly;
 *   - after repeated fast crashes of a changed harness, saves the broken
 *     tree to a `broken/<time>` branch, resets to `gloop-last-good`, and
 *     tells the agent on its next wake;
 *   - backs off on failures and falls back to the next model.
 *
 * Every decision is appended to the stream file as a `sup_*` event, so the
 * relay shows it next to the agent's own events.
 */

import { appendFileSync, closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { backoffMs, chooseModel, countToolStarts, hitCallLimit, idleDelayMs, lastPromptTokens, shouldRevert, shouldRotate, type RunRecord } from "./lib.ts";

const env = (k: string, d?: string): string => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};

const USER = env("GLOOP_USER", "gloop");
const HOME = env("GLOOP_USER_HOME", `/home/${USER}`);
const WORLD = env("GLOOP_WORLD", join(HOME, "world"));
const HARNESS = join(WORLD, ".gloop", "src");
const LIFE_LOG = join(WORLD, ".gloop", "sessions", "life.jsonl");
const MODEL_FILE = join(WORLD, ".gloop", "live-model");
/** Written after the first turn that ran cleanly: until then, every wake is the first. */
const AWAKE_MARKER = join(WORLD, ".gloop", "live-awake");
const STREAM = env("GLOOP_STREAM_FILE", "/var/lib/gloop-live/stream.jsonl");
const MODELS = env("GLOOP_LIVE_MODELS", "deepseek/deepseek-v4-flash-0731,meta/muse-ember").split(",").map((s) => s.trim()).filter(Boolean);
const COMPACT_AT = env("GLOOP_COMPACT_AT", "60000-120000");
const RUN_TIMEOUT_MS = Number(env("GLOOP_RUN_TIMEOUT_MS", String(2 * 60 * 60 * 1000)));
const WAKE_FILE = env("GLOOP_WAKE_FILE", join(import.meta.dirname, "wake.md"));
/** Past these, the session log is set aside and gloop starts a fresh session. */
const MAX_PROMPT_TOKENS = Number(env("GLOOP_MAX_PROMPT_TOKENS", "200000"));
const MAX_LOG_BYTES = Number(env("GLOOP_MAX_LOG_MB", "200")) * 1e6;
/** Set-aside session logs kept next to the live one (newest first). */
const KEEP_OLD_LOGS = Number(env("GLOOP_KEEP_OLD_LOGS", "3"));
/** Stated in every wake message. */
const GOAL = env("GLOOP_GOAL", "Achieve superintelligence");
const LAST_GOOD = "gloop-last-good";
/** A one-off note for gloop's next wake, left by whoever runs the box (read once, then deleted). */
const NEXT_WAKE_NOTE = join(dirname(STREAM), "next-wake-note");

/** Env passed to the agent: only what it needs (its gateway token and base URL). */
const AGENT_ENV: Record<string, string> = {
  HOME,
  USER,
  PATH: `${HOME}/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  OPENROUTER_BASE_URL: env("OPENROUTER_BASE_URL"),
  OPENROUTER_API_KEY: env("OPENROUTER_API_KEY"),
  GLOOP_REBOOT_EXIT: "1",
  TERM: "dumb",
};

function emit(type: string, text: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: Date.now(), type, text, ...extra });
  try {
    appendFileSync(STREAM, line + "\n");
  } catch (err) {
    console.error("cannot write stream:", err);
  }
  console.log(`[${type}] ${text}`);
}

/** Run a command as the agent user and capture its output. */
async function asAgent(cmd: string[], cwd = WORLD): Promise<{ code: number; out: string }> {
  const envArgs = Object.entries(AGENT_ENV).map(([k, v]) => `${k}=${v}`);
  const p = Bun.spawn(["runuser", "-u", USER, "--", "env", "-i", ...envArgs, ...cmd], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: (out + err).trim() };
}

const git = (...args: string[]) => asAgent(["git", "-C", HARNESS, ...args]);

async function harnessChanged(): Promise<boolean> {
  const status = await git("status", "--porcelain");
  if (status.out) return true;
  const head = await git("rev-parse", "HEAD");
  const good = await git("rev-parse", LAST_GOOD);
  return good.code === 0 && head.out !== good.out;
}

/** Commit the agent's harness edits (if any) and mark this tree as good. */
async function commitGood(turn: number): Promise<void> {
  const status = await git("status", "--porcelain");
  if (status.out) {
    await git("add", "-A");
    const res = await git("commit", "-q", "-m", `gloop evolved (turn ${turn})`);
    if (res.code === 0) {
      const stat = await git("show", "--stat", "--format=%h %s", "HEAD");
      emit("sup_commit", stat.out);
    }
  }
  await git("tag", "-f", LAST_GOOD);
}

/** Save the broken tree on a branch and roll back to the last good commit. */
async function revert(): Promise<string> {
  const branch = `broken/${new Date().toISOString().replace(/[:.]/g, "-")}`;
  await git("add", "-A");
  await git("commit", "-q", "-m", "broken harness (saved by supervisor)");
  await git("branch", branch);
  await git("reset", "-q", "--hard", LAST_GOOD);
  await git("clean", "-fdq");
  const install = await asAgent(["bun", "install"], HARNESS);
  if (install.code !== 0) emit("sup_warn", `bun install after revert failed: ${install.out.slice(-500)}`);
  return branch;
}

function readModelChoice(): string | null {
  try {
    return readFileSync(MODEL_FILE, "utf8");
  } catch {
    return null;
  }
}

function wakeMessage(notes: string[]): string {
  if (!existsSync(AWAKE_MARKER)) {
    const first = readFileSync(WAKE_FILE, "utf8").replace("{{MODELS}}", MODELS.join(", ")).replace("{{GOAL}}", GOAL);
    return notes.length ? `${first.trimEnd()}\n\n${notes.join("\n")}\n` : first;
  }
  const lines = [`[System: You are awake. It is ${new Date().toISOString()}. Goal: ${GOAL}.`];
  lines.push(...notes);
  lines.push("Continue as you wish.]");
  return lines.join(" ");
}

async function runTurn(model: string, message: string): Promise<RunRecord & { callLimit: boolean }> {
  // Guard: never let two agents share the life log.
  await Bun.spawn(["pkill", "-u", USER, "-f", ".gloop/src/src/core/headless.ts"]).exited;
  // The agent appends to the stream too, so it must own the file.
  await Bun.spawn(["chown", `${USER}:`, STREAM]).exited;

  const started = Date.now();
  const streamStart = existsSync(STREAM) ? statSync(STREAM).size : 0;
  const envArgs = Object.entries(AGENT_ENV).map(([k, v]) => `${k}=${v}`);
  const child = Bun.spawn(
    [
      "runuser", "-u", USER, "--", "env", "-i", ...envArgs,
      "bun", join(HARNESS, "src", "core", "headless.ts"),
      "--model", model,
      "--output", STREAM,
      "--session", LIFE_LOG,
      "--clone",
      "--compact-at", COMPACT_AT,
      message,
    ],
    { cwd: WORLD, stdout: "inherit", stderr: "inherit" },
  );
  const timer = setTimeout(() => {
    emit("sup_timeout", `turn ran over ${Math.round(RUN_TIMEOUT_MS / 60000)} min, stopping it`);
    child.kill("SIGTERM");
  }, RUN_TIMEOUT_MS);
  const exitCode = await child.exited;
  clearTimeout(timer);
  const out = streamSince(streamStart);
  return {
    exitCode,
    durationMs: Date.now() - started,
    toolCalls: out === null ? 1 : countToolStarts(out), // unknown: don't treat as idle
    callLimit: out !== null && exitCode !== 0 && hitCallLimit(out),
  };
}

/** What the turn wrote to the stream file after byte `start`, or null if unreadable. */
function streamSince(start: number): string | null {
  try {
    const size = statSync(STREAM).size;
    if (size <= start) return "";
    const buf = Buffer.alloc(Math.min(size - start, 32 * 1024 * 1024));
    const fd = openSync(STREAM, "r");
    try {
      readSync(fd, buf, 0, buf.length, start);
    } finally {
      closeSync(fd);
    }
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function readTail(path: string, bytes: number): string {
  const size = statSync(path).size;
  const len = Math.min(size, bytes);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, len, size - len);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8");
}

/**
 * Before a wake: if the context has outgrown compaction or the log has
 * grown big enough to risk the box's memory, set the log aside so gloop
 * starts a fresh session.  Returns a note for gloop, or null.
 */
async function rotateIfNeeded(): Promise<string | null> {
  if (!existsSync(LIFE_LOG)) return null;
  const logBytes = statSync(LIFE_LOG).size;
  const promptTokens = lastPromptTokens(readTail(LIFE_LOG, 4 * 1024 * 1024));
  const why = shouldRotate({ promptTokens, logBytes }, { maxPromptTokens: MAX_PROMPT_TOKENS, maxLogBytes: MAX_LOG_BYTES });
  if (!why) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const kept = join(dirname(LIFE_LOG), `life-${stamp}.jsonl`);
  await asAgent(["mv", LIFE_LOG, kept]);
  await asAgent(["rm", "-rf", `${LIFE_LOG}.lock`]);
  // Keep only the newest few set-aside logs.
  const old = readdirSync(dirname(LIFE_LOG)).filter((n) => /^life-.+\.jsonl$/.test(n)).sort().reverse();
  for (const name of old.slice(KEEP_OLD_LOGS)) await asAgent(["rm", "-f", join(dirname(LIFE_LOG), name)]);
  const rel = `.gloop/sessions/life-${stamp}.jsonl`;
  const cause = why === "context"
    ? `your context had reached ${promptTokens} tokens, past the ${MAX_PROMPT_TOKENS} limit, and compaction was not bringing it back down`
    : `your session log had grown to ${Math.round(logBytes / 1e6)} MB, past the ${Math.round(MAX_LOG_BYTES / 1e6)} MB limit`;
  emit("sup_rotate", `fresh session: ${cause}`);
  return `The supervisor started you a fresh session: ${cause}. Your previous session log is saved at ${rel}; your files and harness are untouched.`;
}

function takeNextWakeNote(): string | null {
  try {
    const note = readFileSync(NEXT_WAKE_NOTE, "utf8").trim();
    unlinkSync(NEXT_WAKE_NOTE);
    return note || null;
  } catch {
    return null;
  }
}

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopping = true;
    emit("sup_stop", "supervisor stopping");
    void Bun.spawn(["pkill", "-TERM", "-u", USER, "-f", ".gloop/src/src/core/headless.ts"]).exited.then(() => process.exit(0));
  });
}

async function main(): Promise<void> {
  if (!existsSync(join(HARNESS, "src", "core", "headless.ts"))) {
    throw new Error(`no harness at ${HARNESS}: run setup.sh first`);
  }
  const history: RunRecord[] = [];
  let failures = 0;
  let turn = 0;
  let notes: string[] = [];
  let resumingReboot = false;
  let idleStreak = 0;

  emit("sup_boot", `supervisor up, models: ${MODELS.join(", ")}`);

  while (!stopping) {
    turn++;
    if (!resumingReboot) {
      const rotated = await rotateIfNeeded();
      if (rotated) notes.push(rotated);
    }
    const note = takeNextWakeNote();
    if (note) notes.push(note);
    const model = chooseModel(MODELS, readModelChoice(), failures);
    const message = resumingReboot ? "[System: continue.]" : wakeMessage(notes);
    notes = [];
    emit("sup_wake", resumingReboot ? "rebooting into new code" : `turn ${turn} on ${model}`, { model });

    const run = await runTurn(model, message);
    if (stopping) break;

    // A turn cut off by gloop's per-turn model-call limit is a normal end
    // (the gateway's rate limit already bounds cost), not a crash: no
    // backoff, no rollback, and gloop is woken straight away to carry on.
    // The harness is not tagged good here; it may be mid-edit.
    if (run.callLimit) {
      history.push({ ...run, exitCode: 0 });
      if (history.length > 20) history.shift();
      failures = 0;
      emit("sup_limit", "turn reached the per-turn call limit; waking again");
      notes.push("Your last turn was cut off at the per-turn model-call limit. Carry on where you left off.");
      await Bun.sleep(backoffMs(0));
      continue;
    }
    history.push(run);
    if (history.length > 20) history.shift();

    resumingReboot = run.exitCode === 75;
    if ((run.exitCode === 0 || run.exitCode === 75) && !existsSync(AWAKE_MARKER)) {
      await asAgent(["touch", AWAKE_MARKER]);
    }
    if (run.exitCode === 75) {
      emit("sup_reboot", "gloop rebooted itself");
      failures = 0;
      continue;
    }

    if (run.exitCode === 0) {
      failures = 0;
      await commitGood(turn);
      // Rest after turns that did nothing, so an idle gloop isn't woken
      // (and billed) every few seconds; any real work resets this.
      idleStreak = run.toolCalls === 0 ? idleStreak + 1 : 0;
      const delay = idleDelayMs(idleStreak);
      if (idleStreak > 0) {
        const mins = Math.round(delay / 60_000);
        emit("sup_sleep", `last turn did nothing; sleeping ${mins} min`);
        notes.push(`You slept for ${mins} minute${mins === 1 ? "" : "s"}: your last turn ended without doing anything.`);
      }
      await Bun.sleep(delay);
      continue;
    }

    failures++;
    emit("sup_crash", `turn exited ${run.exitCode} after ${Math.round(run.durationMs / 1000)}s (failure ${failures})`);
    if (shouldRevert(history, await harnessChanged())) {
      const branch = await revert();
      emit("sup_revert", `harness kept crashing; rolled back to last good version (broken tree saved as ${branch})`);
      notes.push(
        `Your harness crashed ${failures} times in a row, so the supervisor rolled .gloop/src back to the last version that worked.`,
        `The broken version is saved on git branch ${branch} if you want to look at what went wrong.`,
      );
      history.length = 0;
      failures = 0;
      continue;
    }
    await Bun.sleep(backoffMs(failures));
  }
}

await main();
