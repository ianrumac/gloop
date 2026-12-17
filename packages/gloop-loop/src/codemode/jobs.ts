/**
 * Code mode's view of background jobs: the `jobs` global, the handle code
 * holds for a job, and `.start()` on SDK methods.  The jobs themselves live
 * in the host's `JobManager` (see ../jobs.ts), so a handle taken in one run
 * can be collected in a later one.
 */

import type { Job, JobContext, JobManager } from "../jobs.js";
import { formatValue, optionalNodeModule } from "./run.js";
import { unwrapOutcome, type SdkInvoke, type SdkMethod } from "./sdk.js";

/**
 * Runs tool calls, at most `limit` at a time (`Infinity`: no limit), and
 * knows which are still in flight.  Calls the code awaits one after another run one after another;
 * calls it starts together (`Promise.all`) run together.
 */
export class CallPool {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(private readonly limit: number) {}

  run<T>(call: () => Promise<T>): Promise<T> {
    const p = (async () => {
      await this.acquire();
      try {
        return await call();
      } finally {
        this.release();
      }
    })();
    this.inFlight.add(p);
    const done = () => { this.inFlight.delete(p); };
    p.then(done, done);
    return p;
  }

  /** Wait until nothing is in flight — including calls started while waiting. */
  async drain(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    // The slot is handed over by `release`, so the count never dips.
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active -= 1;
  }
}

/** The lane a background function's SDK calls run in: its job and its own pool of calls. */
export interface JobLane {
  closed?: boolean;
  job: JobContext;
  pool: CallPool;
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
  if (lanes === undefined) {
    const mod = await optionalNodeModule<{ AsyncLocalStorage: new () => Als<JobLane> }>("node:async_hooks");
    lanes = mod ? new mod.AsyncLocalStorage() : null;
  }
  return lanes;
}


export const JOBS_DECLARATIONS = [
  "interface Job<T = unknown> {",
  "  readonly id: string;",
  "  /** What the job is — derived from the call, not something you set. */",
  "  readonly title: string;",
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
  "  wait(which?: Array<Job | string>, timeoutMs?: number): Promise<Array<{ id: string; title: string; status: Job[\"status\"]; value?: unknown; error?: string }>>;",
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
  startMethod(m: SdkMethod, args: Record<string, string>, input: Record<string, unknown>): object;
}

export function createJobsApi(
  manager: JobManager,
  invoke: SdkInvoke,
  als: Als<JobLane> | null,
  concurrency: number,
  assertActive: () => void = () => {},
): JobsApi {
  const handles = new WeakMap<Job, object>();
  const handle = (job: Job): object => {
    let h = handles.get(job);
    if (!h) {
      // One name for code to read: the kind and what it was started with.
      const title = job.title ? `${job.kind}: ${job.title}` : job.kind;
      h = Object.freeze({
        id: job.id,
        title,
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
        cancel: () => { assertActive(); job.cancel(); },
        toJSON: () => ({ id: job.id, title, status: job.status, ...(Object.keys(job.info).length > 0 && { info: job.info }) }),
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
    start(fn: unknown) {
      assertActive();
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
        title: preview(String(fn), 60),
        describe: formatValue,
        run: (ctx) => {
          const lane: JobLane = { job: ctx, pool: new CallPool(concurrency) };
          return als.run(lane, async () => {
            try {
              return await (fn as () => unknown)();
            } finally {
              await lane.pool.drain();
              lane.closed = true;
            }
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
      assertActive();
      const settled = Promise.allSettled(targets.map((j) => j.result));
      const ms = Number(timeoutMs);
      if (Number.isFinite(ms) && ms > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([settled, new Promise((r) => { timer = setTimeout(r, ms); })]);
        clearTimeout(timer);
      } else {
        await settled;
      }
      assertActive();
      return Promise.all(targets.map(async (j) => {
        const base = { id: j.id, title: (handle(j) as { title: string }).title, status: j.status };
        if (j.status === "running") return base;
        j.collect();
        return j.status === "done" ? { ...base, value: await j.result } : { ...base, error: j.summary ?? j.status };
      }));
    },
  });

  return {
    jobs,
    startMethod(m, args, input) {
      assertActive();
      const path = `${m.object}.${m.method}`;
      let text = "";
      const job = manager.start({
        kind: path,
        title: preview(Object.values(args)[0] ?? ""),
        describe: () => text,
        run: async (ctx) => {
          const r = await invoke(m.tool.name, args, { job: ctx, input });
          text = r.output;
          return unwrapOutcome(path, r);
        },
      });
      return handle(job);
    },
  };
}
