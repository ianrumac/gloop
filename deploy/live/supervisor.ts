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

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { backoffMs, chooseModel, shouldRevert, type RunRecord } from "./lib.ts";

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
const LAST_GOOD = "gloop-last-good";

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
    return readFileSync(WAKE_FILE, "utf8").replace("{{MODELS}}", MODELS.join(", "));
  }
  const lines = [`[System: You are awake. It is ${new Date().toISOString()}.`];
  lines.push(...notes);
  lines.push("Continue as you wish.]");
  return lines.join(" ");
}

async function runTurn(model: string, message: string): Promise<RunRecord> {
  // Guard: never let two agents share the life log.
  await Bun.spawn(["pkill", "-u", USER, "-f", ".gloop/src/src/core/headless.ts"]).exited;
  // The agent appends to the stream too, so it must own the file.
  await Bun.spawn(["chown", `${USER}:`, STREAM]).exited;

  const started = Date.now();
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
  return { exitCode, durationMs: Date.now() - started };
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

  emit("sup_boot", `supervisor up, models: ${MODELS.join(", ")}`);

  while (!stopping) {
    turn++;
    const model = chooseModel(MODELS, readModelChoice(), failures);
    const message = resumingReboot ? "[System: continue.]" : wakeMessage(notes);
    notes = [];
    emit("sup_wake", resumingReboot ? "rebooting into new code" : `turn ${turn} on ${model}`, { model });

    const run = await runTurn(model, message);
    if (stopping) break;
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
      await Bun.sleep(backoffMs(0));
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
