/**
 * Jobs — background work an agent starts and collects later.
 *
 * A job is any async function run outside the turn that started it: a
 * subagent, a shell command, a block of model-written code.  It has an id,
 * a status, a result promise, a log (output so far) and its own abort
 * signal, so interrupting a turn does not stop it — `cancel()` does.
 *
 * `JobManager` is deliberately small and knows nothing about agents or
 * tools.  `AgentLoop` owns one (`agent.jobs`), logs `job_start` / `job_done`
 * events for it, and tells the model about jobs that finished without
 * anyone collecting their result.  Code mode exposes it as the `jobs`
 * global and as `.start()` on every SDK method.
 */

export type JobStatus = "running" | "done" | "failed" | "cancelled";

/** What the work itself is handed. */
export interface JobContext {
  readonly id: string;
  /** Aborts when the job is cancelled (or the agent stops). */
  readonly signal: AbortSignal;
  /** Append to the job's log — progress, output so far.  Only the tail is kept. */
  write(text: string): void;
  /**
   * Supply the job's log from somewhere else (a file the process writes to)
   * instead of `write`.  Called each time someone reads the log.
   */
  setTail(read: () => string | Promise<string>): void;
  /**
   * Publish details about the job that are useful while it runs — a
   * process id, the path of a subagent's session log.  Merged into `Job.info`.
   */
  setInfo(info: Record<string, unknown>): void;
}

/** The part of a `JobContext` handed to the tool / process / subagent doing the work. */
export type JobChannel = Pick<JobContext, "id" | "write" | "setTail" | "setInfo">;

export interface JobSpec<T> {
  /** What kind of work this is — free-form.  Code mode uses the SDK path (`"agents.run"`, `"shell.run"`) or `"code"`. */
  kind: string;
  /** One line a person (or model) can recognise the job by. */
  title: string;
  run(ctx: JobContext): Promise<T>;
  /** Text form of the result, for notifications and logs.  Default: JSON / String. */
  describe?(value: T): string;
}

export interface Job<T = unknown> {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly status: JobStatus;
  readonly startedAt: number;
  /** Set once the job is no longer running. */
  readonly endedAt?: number;
  /** Text form of the result (or the error) once settled. */
  readonly summary?: string;
  /** Details the work published about itself (`JobContext.setInfo`). */
  readonly info: Readonly<Record<string, unknown>>;
  /** Resolves with the value; rejects if the job failed or was cancelled.  Never an unhandled rejection. */
  readonly result: Promise<T>;
  /**
   * Whether someone has taken the result (`collect()`).  A settled job that
   * nobody collected is what `takeUnreported()` hands out.
   */
  readonly collected: boolean;
  /** Output so far (the tail). */
  log(): Promise<string>;
  /** Mark the result as taken, so it is not reported again. */
  collect(): void;
  /** Stop the job.  No-op once it has settled. */
  cancel(): void;
}

export class JobCancelledError extends Error {
  constructor(id: string) {
    super(`Job ${id} was cancelled`);
    this.name = "JobCancelledError";
  }
}

export interface JobManagerHooks {
  acquire?(): (() => void) | undefined;
  onStart?(job: Job): void;
  /** Called once per job, when it leaves `running`. */
  onDone?(job: Job): void;
}

/** Characters of `write()` output kept per job. */
const LOG_TAIL_CHARS = 64 * 1024;

function describeValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "(no result)";
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

class JobRecord<T> implements Job<T> {
  status: JobStatus = "running";
  endedAt?: number;
  summary?: string;
  collected = false;
  reported = false;
  info: Record<string, unknown> = {};
  result!: Promise<T>;
  readonly startedAt = Date.now();
  readonly controller = new AbortController();
  private buffer = "";
  private tail: (() => string | Promise<string>) | null = null;

  readonly context: JobContext;

  constructor(
    readonly id: string,
    readonly kind: string,
    readonly title: string,
  ) {
    this.context = {
      id,
      signal: this.controller.signal,
      write: (text) => {
        this.buffer = (this.buffer + text).slice(-LOG_TAIL_CHARS);
      },
      setTail: (read) => {
        this.tail = read;
      },
      setInfo: (info) => {
        this.info = { ...this.info, ...info };
      },
    };
  }

  async log(): Promise<string> {
    if (this.tail) {
      try {
        return await this.tail();
      } catch {
        /* the source is gone — fall back to what was written */
      }
    }
    return this.buffer;
  }

  collect(): void {
    this.collected = true;
  }

  /** Set by the manager — settles the job as cancelled. */
  cancel: () => void = () => {};
}

export class JobManager {
  private readonly jobs = new Map<string, JobRecord<unknown>>();
  private counter = 0;

  constructor(private readonly hooks: JobManagerHooks = {}, private readonly retain = 100) {}

  /** Discard a completed result. Existing handles remain valid. */
  dispose(id: string): boolean {
    const job = this.jobs.get(id);
    return !!job && job.status !== "running" && this.jobs.delete(id);
  }

  /** Start a job.  Returns at once; the work runs on its own. */
  start<T>(spec: JobSpec<T>): Job<T> {
    const id = `j${++this.counter}`;
    const job = new JobRecord<T>(id, spec.kind, spec.title.replace(/\s+/g, " ").trim().slice(0, 200));

    const release = this.hooks.acquire?.();
    let settle!: (status: Exclude<JobStatus, "running">, summary: string, value?: T, error?: unknown) => void;
    job.result = new Promise<T>((resolve, reject) => {
      settle = (status, summary, value, error) => {
        if (job.status !== "running") return; // a cancelled job's work finishing late
        job.status = status;
        job.summary = summary;
        job.endedAt = Date.now();
        if (status === "done") resolve(value as T);
        else reject(error);
        try {
          release?.();
        } catch { /* a bookkeeping error must not strand waiters */ }
        try {
          this.hooks.onDone?.(job as Job);
        } catch {
          /* a hook must not break the job */
        }
      };
    });
    // Nobody may be waiting — a failed job must not crash the process.
    job.result.catch(() => {});

    job.cancel = () => {
      if (job.status !== "running") return;
      job.controller.abort();
      settle("cancelled", "cancelled", undefined, new JobCancelledError(id));
    };

    this.jobs.set(id, job as JobRecord<unknown>);
    try {
      this.hooks.onStart?.(job as Job);
    } catch {
      /* see above */
    }

    (async () => spec.run(job.context))().then(
      (value) => {
        if (job.status !== "running") return;
        try { settle("done", spec.describe ? spec.describe(value) : describeValue(value), value); }
        catch (err) { settle("failed", String(err), undefined, err); }
      },
      (error) => settle("failed", error instanceof Error ? error.message : String(error), undefined, error),
    );
    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** Every job this manager has started, oldest first. */
  list(): Job[] {
    return [...this.jobs.values()];
  }

  running(): Job[] {
    return this.list().filter((j) => j.status === "running");
  }

  /** Cancel one job.  Returns false when there is no such running job. */
  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.status !== "running") return false;
    job.cancel();
    return true;
  }

  cancelAll(): void {
    for (const job of this.running()) job.cancel();
  }

  /**
   * Settled jobs whose result nobody collected and that were not handed out
   * before — each job is returned at most once.
   */
  takeUnreported(): Job[] {
    const out: Job[] = [];
    for (const job of this.jobs.values()) {
      if (job.status === "running" || job.reported) continue;
      job.reported = true;
      if (!job.collected) out.push(job);
    }
    const archived = [...this.jobs.values()].filter(job => job.reported);
    for (const job of archived.slice(0, Math.max(0, archived.length - this.retain))) this.dispose(job.id);
    return out;
  }

  /** Resolves when no job is running (immediately if none is). */
  async idle(): Promise<void> {
    while (this.running().length > 0) {
      await Promise.allSettled(this.running().map((j) => j.result));
    }
  }
}

function seconds(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** `j1 (agents: count the files)` */
export function jobLabel(job: Pick<Job, "id" | "kind" | "title">): string {
  return `${job.id} (${job.kind}: ${job.title})`;
}

/**
 * The message an agent is sent about jobs that finished without being
 * collected.  `cap` bounds each job's summary (characters).
 */
export function formatJobReport(finished: Job[], stillRunning: Job[], cap = 8000, hint?: string): string {
  const clip = (text: string) =>
    text.length <= cap ? text : `${text.slice(0, cap)}\n… [${text.length - cap} more characters — read the job's result for all of it]`;
  const blocks = finished.map((job) => {
    const took = seconds((job.endedAt ?? Date.now()) - job.startedAt);
    const verb = job.status === "done" ? "finished" : job.status === "failed" ? "failed" : "was cancelled";
    const body = job.status === "cancelled" ? "" : `:\n${clip(job.summary ?? "")}`;
    return `Job ${jobLabel(job)} ${verb} after ${took}${body}`;
  });
  const lines = [
    "[Background job update — an automatic notification, not a message from the user.]",
    ...blocks,
  ];
  if (stillRunning.length > 0) {
    lines.push(`Still running: ${stillRunning.map(jobLabel).join(", ")}.`);
  }
  if (hint) lines.push(hint);
  return lines.join("\n\n");
}
