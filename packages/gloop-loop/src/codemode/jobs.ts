/**
 * Code mode's view of background jobs: the `jobs` global, the handle code
 * holds for a job, and `.start()` on SDK methods.  The jobs themselves live
 * in the host's `JobManager` (see ../jobs.ts), so a handle taken in one run
 * can be collected in a later one.
 */

import type { Job, JobContext, JobManager } from "../jobs.js";
import { formatValue } from "./run.js";
import { ToolError, type SdkMethod } from "./sdk.js";

/** Run one tool for a job, through the host's tool boundary. */
export type JobInvoke = (
  name: string,
  args: Record<string, string>,
  job: JobContext,
) => Promise<{ success: boolean; output: string; data?: unknown }>;

/**
 * The lane a background function's SDK calls run in: its job, and a queue
 * that keeps the job's own calls in order.
 */
export interface JobLane {
  job: JobContext;
  tail: Promise<unknown>;
}

interface Als<T> {
  run<R>(store: T, fn: () => R): R;
  getStore(): T | undefined;
}

let lanes: Als<JobLane> | null | undefined;

/**
 * Async-context storage for job lanes — how an SDK call made deep inside a
 * background function finds the job it belongs to.  `null` on runtimes
 * without `node:async_hooks` (browsers): `jobs.start(fn)` is unavailable
 * there, `<method>.start()` still works.
 */
export async function jobLanes(): Promise<Als<JobLane> | null> {
  if (lanes !== undefined) return lanes;
  try {
    // A computed specifier keeps bundlers for the browser from resolving it.
    const spec = "node:async_hooks";
    const mod = (await import(spec)) as { AsyncLocalStorage: new () => Als<JobLane> };
    lanes = new mod.AsyncLocalStorage();
  } catch {
    lanes = null;
  }
  return lanes;
}

export const JOBS_DECLARATIONS = [
  "interface Job<T = unknown> {",
  "  readonly id: string;",
  "  readonly status: \"running\" | \"done\" | \"failed\" | \"cancelled\";",
  "  /** The job's value once it finishes; rejects if it failed or was cancelled. */",
  "  readonly result: Promise<T>;",
  "  /**",
  "   * What the job has done so far, while it runs and after: a command's output,",
  "   * a subagent's transcript (its messages and tool calls), a function's console.log lines.",
  "   */",
  "  log(): Promise<string>;",
  "  /** Details the job published: a command's `pid`, a subagent's `log` (the path of its full session log). */",
  "  readonly info: Record<string, unknown>;",
  "  cancel(): void;",
  "}",
  "",
  "/**",
  " * Background work. A job keeps running after this run — and this turn — ends.",
  " * Collect it with `await job.result`, here or in a later run (`jobs.get(id)`).",
  " * A job you never collect is reported to you in a message when it finishes.",
  " * Every SDK method has `.start(…)`, which returns a Job at once — it takes",
  " * exactly the method's own arguments, nothing extra (no label or title):",
  " * `const j = shell.run.start(\"npm test\")`. Start several to run in parallel.",
  " */",
  "declare const jobs: {",
  "  /** Run an async function in the background; SDK calls inside it work as usual. */",
  "  start<T>(fn: () => Promise<T>): Job<T>;",
  "  /** A job from this or an earlier run. */",
  "  get(id: string): Job;",
  "  list(): Job[];",
  "  /**",
  "   * Wait for jobs (default: every running job) to settle, at most `timeoutMs`.",
  "   * Never rejects: each entry has `value` (done), `error` (failed / cancelled), or neither (still running).",
  "   */",
  "  wait(which?: Array<Job | string>, timeoutMs?: number): Promise<Array<{ id: string; status: Job[\"status\"]; value?: unknown; error?: string }>>;",
  "};",
].join("\n");

function preview(text: string, max = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

export interface JobsApi {
  /** The `jobs` global. */
  jobs: object;
  /** `<method>.start(…)`: run one tool call as a job. */
  startMethod(m: SdkMethod, args: Record<string, string>): object;
}

export function createJobsApi(manager: JobManager, invoke: JobInvoke, als: Als<JobLane> | null): JobsApi {
  const handles = new WeakMap<Job, object>();
  const handle = (job: Job): object => {
    let h = handles.get(job);
    if (!h) {
      h = Object.freeze({
        id: job.id,
        kind: job.kind,
        title: job.title,
        get status() {
          return job.status;
        },
        // Reading the result is what "collecting" a job means: it will not
        // be reported again when it finishes.
        get result() {
          job.collect();
          return job.result;
        },
        get info() {
          return { ...job.info };
        },
        log: () => job.log(),
        cancel: () => job.cancel(),
        toJSON: () => ({ id: job.id, kind: job.kind, title: job.title, status: job.status, ...(Object.keys(job.info).length > 0 && { info: job.info }) }),
      });
      handles.set(job, h);
    }
    return h;
  };

  const resolve = (ref: unknown): Job => {
    const id = typeof ref === "string" ? ref : (ref as { id?: unknown } | null)?.id;
    const job = typeof id === "string" ? manager.get(id) : undefined;
    if (!job) {
      const known = manager.list().map((j) => j.id).join(", ") || "(none)";
      throw new TypeError(`No such job: ${typeof id === "string" ? id : formatValue(ref)}. Jobs: ${known}`);
    }
    return job;
  };

  const jobs = Object.freeze({
    start(fn: unknown, title?: unknown) {
      if (typeof fn !== "function") {
        throw new TypeError(
          "jobs.start takes a function — jobs.start(async () => { … }). To background one call, use its .start(): agents.run.start(task)",
        );
      }
      if (!als) {
        throw new Error("jobs.start(fn) is not available on this runtime — use <method>.start(…) instead");
      }
      const job = manager.start({
        kind: "code",
        title: typeof title === "string" && title.trim() ? title : preview(String(fn), 60),
        describe: formatValue,
        run: (ctx) => {
          const lane: JobLane = { job: ctx, tail: Promise.resolve() };
          return als.run(lane, async () => {
            const value = await (fn as () => unknown)();
            // Calls the function started but did not await still belong to the job.
            for (let seen: Promise<unknown> | null = null; seen !== lane.tail; ) {
              seen = lane.tail;
              await seen;
            }
            return value;
          });
        },
      });
      return handle(job);
    },

    get: (ref: unknown) => handle(resolve(ref)),

    list: () => manager.list().map(handle),

    async wait(which?: unknown, timeoutMs?: unknown) {
      // jobs.wait(5000) — a timeout alone.
      if (typeof which === "number") [which, timeoutMs] = [undefined, which];
      const targets = which === undefined || which === null
        ? manager.running()
        : (Array.isArray(which) ? which : [which]).map(resolve);
      const settled = Promise.allSettled(targets.map((j) => j.result));
      const ms = Number(timeoutMs);
      if (Number.isFinite(ms) && ms > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([settled, new Promise((r) => { timer = setTimeout(r, ms); })]);
        clearTimeout(timer);
      } else {
        await settled;
      }
      return Promise.all(targets.map(async (j) => {
        const base = { id: j.id, title: j.title, status: j.status };
        if (j.status === "running") return base;
        j.collect();
        return j.status === "done" ? { ...base, value: await j.result } : { ...base, error: j.summary ?? j.status };
      }));
    },
  });

  return {
    jobs,
    startMethod(m, args) {
      const path = `${m.object}.${m.method}`;
      let text = "";
      const job = manager.start({
        kind: path,
        title: preview(Object.values(args)[0] ?? ""),
        describe: () => text,
        run: async (ctx) => {
          const r = await invoke(m.tool.name, args, ctx);
          if (!r.success) throw new ToolError(path, r.output);
          text = r.output;
          return r.data !== undefined ? r.data : r.output;
        },
      });
      return handle(job);
    },
  };
}
