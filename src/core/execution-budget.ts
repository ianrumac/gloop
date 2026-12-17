import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AIProvider } from "@hypen-space/gloop-loop";

function limit(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${name}`);
  return value;
}

/** One ledger for an entire CLI invocation, including nested task processes.
 * SQLite serializes admissions. Token limits apply to reported usage and
 * cannot revoke requests already sent to a provider. */
export function executionBudget(inherited = process.env.GLOOP_BUDGET_PATH) {
  const dir = inherited ? undefined : mkdtempSync(join(tmpdir(), "gloop-budget-"));
  const path = inherited || join(dir!, "limits.sqlite");
  const db = new Database(path, { create: !!dir, readwrite: true });
  const maxDepth = limit("GLOOP_MAX_DEPTH", 4);
  const depth = inherited ? limit("GLOOP_DEPTH", 0) : 0;
  const maxJobs = limit("GLOOP_MAX_JOBS", 16);
  const maxCalls = limit("GLOOP_MAX_CALLS", 0);
  const maxTokens = limit("GLOOP_MAX_TOKENS", 0);
  const maxTime = limit("GLOOP_MAX_ELAPSED_MS", 0);
  db.exec("PRAGMA busy_timeout=5000");
  if (dir) {
    db.exec(
      "CREATE TABLE budget (calls INTEGER, tokens INTEGER, started INTEGER); CREATE TABLE slots (id INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER)",
    );
    db.run("INSERT INTO budget VALUES (0, 0, ?)", [Date.now()]);
  }
  const check = () => {
    const row = db.query("SELECT * FROM budget").get() as { calls: number; tokens: number; started: number };
    if (maxTime && Date.now() - row.started >= maxTime) throw Error("Agent family elapsed time limit reached");
    if (maxTokens && row.tokens >= maxTokens) throw Error("Agent family token limit reached");
    if (maxCalls && row.calls >= maxCalls) throw Error("Agent family model call limit reached");
  };
  const charge = db.transaction(() => {
    check();
    db.run("UPDATE budget SET calls=calls+1");
  });
  const reserve = db.transaction(() => {
    check();
    const count = db.query("SELECT count(*) AS n FROM slots").get() as { n: number };
    if (maxJobs && count.n >= maxJobs) throw Error("Agent family concurrent job limit reached");
    return db.run("INSERT INTO slots(pid) VALUES (?)", [process.pid]).lastInsertRowid;
  });
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    process.off("exit", close);
    try {
      db.run("DELETE FROM slots WHERE pid=?", [process.pid]);
    } finally {
      db.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }
  process.once("exit", close);
  return {
    path,
    close,
    childEnv() {
      if (maxDepth && depth >= maxDepth) throw Error("Subagent depth limit reached");
      return { GLOOP_BUDGET_PATH: path, GLOOP_DEPTH: String(depth + 1) };
    },
    releaseChild(pid: number) {
      if (!closed) db.run("DELETE FROM slots WHERE pid=?", [pid]);
    },
    acquire() {
      const id = reserve.immediate();
      return () => {
        if (!closed) db.run("DELETE FROM slots WHERE rowid=? AND pid=?", [id, process.pid]);
      };
    },
    wrap(provider: AIProvider): AIProvider {
      const record = (tokens = 0) => {
        if (tokens && !closed) db.run("UPDATE budget SET tokens=tokens+?", [tokens]);
      };
      return {
        name: provider.name,
        async complete(config) {
          charge.immediate();
          const response = await provider.complete(config);
          record(response.usage?.totalTokens);
          return response;
        },
        stream(config) {
          charge.immediate();
          const stream = provider.stream(config);
          if (!stream.usage) return stream;
          return {
            ...stream,
            usage: stream.usage.then((usage) => {
              record(usage?.totalTokens);
              return usage;
            }),
          };
        },
      };
    },
  };
}

export type ExecutionBudget = ReturnType<typeof executionBudget>;
