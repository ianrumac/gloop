/**
 * Code mode — the model writes code against an SDK instead of emitting one
 * function call per tool.
 *
 * With `codeMode` on, the model is offered a single tool (`RunCode`) whose
 * description carries TypeScript declarations generated from the tool
 * registry and the skills (see `buildSdk`).  The snippet it sends runs with
 * those objects in scope; every tool method goes back through the
 * interpreter's tool boundary (permission prompts, interceptors, events,
 * spawn classification), so a host observes the same things as with native
 * tool calling.
 */

import type { JsonTool } from "../ai/types.js";
import type { ToolDefinition } from "../tools/types.js";
import type { Skill } from "../skills.js";
import { raceAbort } from "../core/abort.js";
import { sdkPath } from "./paths.js";
import { buildSdk, placeTools, type SdkMethod, mapArguments, toResult, unwrapOutcome, type Sdk, type SdkBackground, type SdkInvoke } from "./sdk.js";
import type { JobManager } from "../jobs.js";
import { CallPool, JOBS_DECLARATIONS, createJobsApi } from "./jobs.js";
import type { LocalRuntime, RunCodeResult } from "./runtime.js";

export { buildSdk, ToolError, toToolArgs, usageOf } from "./sdk.js";
export type { Sdk, SdkMethod, SdkInvoke, SdkBackground, ToolOutcome, SdkResult, BuildSdkOptions } from "./sdk.js";
export { formatValue, type RunCodeResult } from "./runtime.js";

export const DEFAULT_CODE_TOOL_NAME = "RunCode";

/** Host-owned capabilities. Only forward invoke and method names to a sandbox. */
export interface ExecutorSdk {
  invoke(method: string, args?: unknown[] | Record<string, unknown>): Promise<unknown>;
  readonly methods: readonly string[];
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export type CodeExecutor = (code: string, sdk: ExecutorSdk) => Promise<RunCodeResult>;

export interface CodeModeConfig {
  /** Custom executor receives plain JavaScript and a revocable RPC endpoint. */
  executor?: CodeExecutor;
  /** Total SDK calls per snippet. Default 100 for custom executors, unlimited locally. */
  maxCalls?: number;
  /** Deadline including SDK calls. Default 30s for custom executors, 0 (off) locally. */
  timeoutMs?: number;
  /** Name of the tool the model calls with its code.  Default `"RunCode"`. */
  toolName?: string;
  /**
   * Tools that stay ordinary function calls next to the code tool (and out
   * of the SDK).  Default `["CompleteTask"]` — the "I'm done" signal.
   */
  nativeTools?: string[];
  /**
   * Tools left out of the SDK altogether.  Default `["InvokeSkill"]` — the
   * `skills` object replaces it.
   */
  exclude?: string[];
  /** Extra globals for the code (clients, helpers).  Describe them in `guide`. */
  globals?: Record<string, unknown>;
  /** Extra guidance appended to the code tool's description. */
  guide?: string;
  /**
   * Cap on how many tool calls one run may have in flight at once (calls
   * started together, e.g. under `Promise.all`).  Default: no cap — they
   * all run together.  1 runs them in order.
   */
  concurrency?: number;
  /**
   * Make tool methods throw `ToolError` when the tool fails and resolve to
   * the bare value otherwise.  Default `false`: methods resolve to
   * `{ ok: true, value } | { ok: false, error }` and a failed tool does not
   * end the run.
   */
  throwOnFailure?: boolean;
}

/** `CodeModeConfig` with every default filled in. */
export interface ResolvedCodeMode {
  executor?: CodeExecutor;
  maxCalls: number;
  timeoutMs: number;
  toolName: string;
  nativeTools: string[];
  exclude: string[];
  globals: Record<string, unknown>;
  guide?: string;
  /** `Infinity` when the host set no cap. */
  concurrency: number;
  throwOnFailure: boolean;
}

/** Normalise the `codeMode` option; `null` when code mode is off. */
export function resolveCodeMode(option: boolean | CodeModeConfig | undefined): ResolvedCodeMode | null {
  if (!option) return null;
  const c = option === true ? {} : option;
  for (const [name, value] of [["maxCalls", c.maxCalls], ["timeoutMs", c.timeoutMs]] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > 2147483647)) {
      throw new RangeError(`codeMode.${name} must be a non-negative integer up to 2147483647`);
    }
  }
  return {
    executor: c.executor,
    maxCalls: c.maxCalls ?? (c.executor ? 100 : Infinity),
    timeoutMs: c.timeoutMs ?? (c.executor ? 30_000 : 0),
    toolName: c.toolName ?? DEFAULT_CODE_TOOL_NAME,
    nativeTools: c.nativeTools ?? ["CompleteTask"],
    exclude: c.exclude ?? ["InvokeSkill"],
    globals: c.globals ?? {},
    throwOnFailure: c.throwOnFailure ?? false,
    concurrency: c.concurrency === undefined ? Infinity : Math.max(1, Math.floor(c.concurrency)),
    ...(c.guide && { guide: c.guide }),
  };
}

export function sdkExclusions(mode: ResolvedCodeMode): string[] {
  return [mode.toolName, ...mode.nativeTools, ...mode.exclude];
}

/** Index only the paths the local SDK exposes. Bare names remain a shorthand.
 * A registered name containing dots never competes with a qualified path. */
function rpcMethods(tools: ToolDefinition[], mode: ResolvedCodeMode) {
  const methods = placeTools(tools, new Set(sdkExclusions(mode)));
  const lookup = new Map<string, SdkMethod>();
  const names: string[] = [];
  for (const method of methods) {
    const { path, alias } = sdkPath(method.tool);
    names.push(path);
    lookup.set(path, method);
    lookup.set(alias, method);
    if (!method.tool.name.includes(".")) lookup.set(method.tool.name, method);
  }
  return { names, lookup };
}

/** The SDK code mode exposes for these tools and skills. */
export function codeModeSdk(tools: ToolDefinition[], skills: Skill[], mode: ResolvedCodeMode): Sdk {
  return buildSdk(tools, mode.executor ? [] : skills, {
    portable: !!mode.executor,
    exclude: sdkExclusions(mode),
    throwOnFailure: mode.throwOnFailure,
  });
}

function describeCodeTool(sdk: Sdk, mode: ResolvedCodeMode, native: string[], jobs: boolean, typescript: boolean): string {
  // Prompts and skills refer to tools by name; say where each one lives.
  const renamed = sdk.methods
    .filter((m) => m.object !== "tools")
    .map((m) => `${m.tool.name} → ${m.object}.${m.method}`);
  const lines = [
    "Run code against this session's SDK. This is how you use tools: write a short program that calls them, instead of one function call per tool.",
    "",
    "- `code` is the body of an async function. Use `await` and explicitly `return` the result. Console output is included.",
    "- Do the work in code: loop, branch, call several tools, parse their output and feed it into the next call, all in one run. Return the distilled answer rather than raw dumps.",
    mode.executor
      ? (mode.throwOnFailure
        ? "- Tool methods resolve to their declared value and throw on failure."
        : "- Await each result and check r.ok before reading r.value or r.error.")
      : mode.throwOnFailure
      ? "- Tool methods resolve to the declared type — an object where one is declared, else the tool's text output — and throw `ToolError` when the tool fails; use try/catch where a failure is expected."
      : "- Tool methods never throw because the tool failed. Each resolves to a Result: `const r = await fs.read(path); if (r.ok) use(r.value); else handle(r.error);`. `value` is the declared type — an object where one is declared, else the tool's text output. Reading `.value` without checking is fine when a failure should stop the run: on a failed result it throws the tool's error.",
    `- Independent calls run in parallel when you start them together: \`await Promise.all(files.map((f) => fs.read(f)))\`${Number.isFinite(mode.concurrency) ? ` (up to ${mode.concurrency} at a time)` : ""}.${mode.throwOnFailure ? " One failure rejects Promise.all — use Promise.allSettled, or try/catch per call, when some calls may fail." : ""}`,
    ...(mode.executor
      ? ["- Write plain JavaScript only. Use explicit return. Only SDK calls and console output cross the boundary. No imports, host globals, state or background jobs."]
      : ["- Variables do not survive between runs; put what you need later on `state`."]),
    "- Tools loaded at runtime are declared in the load result. Use their SDK methods in later runs.",
    "- A tool that needs human input ends the run immediately. Its answer becomes this run's result. Continue in a new run without repeating completed actions.",
    ...(jobs
      ? ["- For long-running work, or work that should outlive this run, use background jobs: `<method>.start(…)` or `jobs.start(fn)` — see `jobs` below."]
      : []),
    typescript
      ? "- JavaScript or TypeScript (types are stripped). Everything below is a global — nothing to import."
      : "- Plain JavaScript. Everything below is a global — nothing to import.",
    "- Methods take the arguments as declared, or one object of named arguments.",
    ...(mode.executor ? [] : ["- Need a module? `const path = await import(\"node:path\")` (import statements at the top work too)."]),
    ...(renamed.length > 0
      ? [`- Tools named elsewhere by their tool name are these methods: ${renamed.join(", ")}. Any other tool is tools.<Name>.`]
      : []),
    ...(native.length > 0
      ? [`- ${native.join(", ")} ${native.length > 1 ? "are separate function calls" : "is a separate function call"}, not part of the SDK: call ${native.length > 1 ? "them" : "it"} as a tool next to ${mode.toolName}, never inside the code.`]
      : []),
    ...(mode.guide ? ["", mode.guide.trim()] : []),
    "",
    "SDK:",
    "```ts",
    sdk.declarations,
    ...(jobs ? ["", JOBS_DECLARATIONS] : []),
    "```",
  ];
  return lines.join("\n");
}

/**
 * The code tool as a JSON function-calling definition (description carries
 * the SDK).  `native` names the tools offered next to it as function calls.
 */
export function codeToolJson(
  sdk: Sdk,
  mode: ResolvedCodeMode,
  native: string[] = [],
  options: { /** The host runs background jobs — declare `jobs` and `.start()`. */ jobs?: boolean; typescript?: boolean } = {},
): JsonTool {
  return {
    type: "function",
    function: {
      name: mode.toolName,
      description: describeCodeTool(sdk, mode, native, options.jobs ?? false, options.typescript ?? false),
      parameters: {
        type: "object",
        properties: {
          code: { type: "string", description: "The function body to run." },
        },
        required: ["code"],
      },
    },
  };
}

/** Raised out of the code tool for a failed run — carries only the message the model should see. */
export class CodeRunError extends Error {
  constructor(output: string, public override readonly cause?: unknown) {
    super(output);
    this.name = "CodeRunError";
    this.stack = "";
  }
}

export interface CodeToolHost {
  localCode?: LocalRuntime;
  signal?: AbortSignal;
  /** Current tools (read at each call so reloads are picked up). */
  tools: () => ToolDefinition[];
  revision?: () => number;
  skills: () => Skill[];
  /**
   * Run one tool through the host's tool boundary.  `job` is set for a call
   * that belongs to a background job — it must run against the job's signal,
   * not the turn's.
   */
  invoke: SdkInvoke;
  /** Background jobs.  When set, the code gets `jobs` and `.start()` on every method. */
  jobs?: JobManager;
  /** Persistent `state` object for the code. */
  state: Record<string, unknown>;
}

/**
 * The SDK globals, resolved against the host's CURRENT tools on every
 * property access — a tool registered while the code runs (a reload) is
 * callable in the same run.  The set of global names is fixed at the start;
 * `tools` is always among them.
 */
function liveGlobals(
  host: CodeToolHost,
  mode: ResolvedCodeMode,
  invoke: SdkInvoke,
  background?: SdkBackground,
): Record<string, unknown> {
  let revision: number | undefined;
  let cached: Record<string, unknown> | undefined;
  const current = (): Record<string, unknown> => {
    const next = host.revision?.();
    if (!cached || next === undefined || revision !== next) {
      cached = codeModeSdk(host.tools(), host.skills(), mode).bind(invoke, background);
      revision = next;
    }
    return cached;
  };

  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(current())) {
    if (typeof value !== "object" || value === null) {
      out[name] = value;
      continue;
    }
    // An object whose tools were all unloaded mid-run reads as empty.
    const gone = Object.freeze({});
    const target = (): object => {
      const now = current()[name];
      return typeof now === "object" && now !== null ? now : gone;
    };
    out[name] = new Proxy({}, {
      get: (_t, prop) => {
        const now = target();
        if (now === gone && typeof prop === "string" && prop !== "then" && prop !== "toJSON") {
          throw new TypeError(
            `${name}.${prop} is not available any more — the tool behind it was unloaded. Every loaded tool is also at tools.<Name>.`,
          );
        }
        return Reflect.get(now, prop);
      },
      has: (_t, prop) => Reflect.has(target(), prop),
      ownKeys: () => Reflect.ownKeys(target()),
      getOwnPropertyDescriptor: (_t, prop) => {
        const d = Reflect.getOwnPropertyDescriptor(target(), prop);
        return d && { ...d, configurable: true };
      },
    });
  }
  return out;
}

/**
 * The set of SDK globals is fixed when a run starts.  A tool loaded during
 * the run with its own `sdk` object is not one of them yet: say where it is.
 */
function newObjectHint(error: unknown, host: CodeToolHost, mode: ResolvedCodeMode): string {
  if (!(error instanceof ReferenceError)) return "";
  const name = /^(\S+) is not defined/.exec(error.message)?.[1];
  const added = codeModeSdk(host.tools(), host.skills(), mode).methods.filter((m) => m.object === name);
  if (!name || added.length === 0) return "";
  const aliases = added.map((m) => `tools.${m.tool.name}`).join(", ");
  return `\`${name}\` was loaded during this run, so it is not a global here yet: in the same run use ${aliases}; from the next run \`${name}\` is available.`;
}

interface TraceEntry {
  name: string;
  args: Record<string, string>;
  state: "running" | "ok" | "failed";
  error?: string;
}

/** Most calls listed after a failed run. */
const MAX_TRACE = 25;

function describeTrace(trace: TraceEntry[]): string {
  const shown = trace.slice(-MAX_TRACE);
  const lines = shown.map((t) => {
    const first = Object.values(t.args)[0] ?? "";
    const preview = first.replace(/\s+/g, " ").slice(0, 60) + (first.length > 60 ? "…" : "");
    const mark = t.state === "ok" ? "✓" : t.state === "failed" ? "✗" : "…";
    const why = t.error ? ` — ${t.error.split("\n")[0]!.slice(0, 160)}` : "";
    return `  ${mark} ${t.name}(${preview ? JSON.stringify(preview) : ""})${why}`;
  });
  const skipped = trace.length - shown.length;
  return [
    "Tool calls this run made before it failed (the ✓ ones took effect and were not undone):",
    ...(skipped > 0 ? [`  … ${skipped} earlier calls`] : []),
    ...lines,
  ].join("\n");
}

/**
 * Run one snippet for a host: binds the SDK, runs the tool calls the code
 * makes (together when it starts them together, capped by `mode.concurrency` if the host set one),
 * and waits for stragglers before returning.  A run that fails lists the
 * calls it made.
 *
 * An error thrown by `host.invoke` itself (an interrupt, a fatal error) is
 * re-thrown from here even if the code caught it.
 */
export async function runCodeForHost(
  code: string,
  host: CodeToolHost,
  mode: ResolvedCodeMode,
): Promise<RunCodeResult> {
  const controller = new AbortController();
  const signal = controller.signal;
  const abort = () => controller.abort(host.signal?.reason);
  if (host.signal?.aborted) abort();
  else host.signal?.addEventListener("abort", abort, { once: true });
  const timer = mode.timeoutMs ? setTimeout(() => {
    controller.abort(new Error(`Code run timed out after ${mode.timeoutMs}ms`));
  }, mode.timeoutMs) : undefined;
  let closed = false;
  let count = 0;
  let escaped: { error: unknown } | null = null;
  const charge = () => {
    if (++count > mode.maxCalls) {
      const error = new Error(`Code run exceeded its limit of ${mode.maxCalls} SDK calls`);
      controller.abort(error);
      throw error;
    }
  };
  const pool = new CallPool(mode.concurrency);
  // What the run did, for the report when it fails part-way.
  const trace: TraceEntry[] = [];

  const jobs = mode.executor ? undefined : host.jobs;
  const lanes = jobs ? await host.localCode?.jobLanes() ?? null : null;
  const assertActive = () => {
    const lane = lanes?.getStore();
    if (lane ? lane.job.signal.aborted || lane.closed : closed || signal.aborted) {
      throw new Error("Code run has ended");
    }
  };
  const jobsApi = jobs
    ? createJobsApi(jobs, host.invoke, lanes, mode.concurrency, assertActive)
    : null;

  const invoke: SdkInvoke = (name, args, call) => {
    // A call made inside a background function belongs to that job, not to
    // this run.
    const lane = lanes?.getStore();
    assertActive();
    if (!mode.executor) charge();
    if (lane) return lane.pool.run(() => host.invoke(name, args, { ...call, job: lane.job }));
    const entry: TraceEntry = { name, args, state: "running" };
    trace.push(entry);
    return pool.run(async () => {
      // Once an interrupt or fatal error has come through, nothing else starts.
      if (escaped) throw escaped.error;
      assertActive();
      try {
        const outcome = await host.invoke(name, args, { ...call, signal });
        entry.state = outcome.success ? "ok" : "failed";
        if (!outcome.success) entry.error = outcome.output;
        return outcome;
      } catch (error) {
        if (!signal.aborted) {
          escaped ??= { error };
          controller.abort(error);
        }
        entry.state = "failed";
        throw error;
      }
    });
  };

  const execute = async (): Promise<RunCodeResult> => {
    assertActive();
    if (mode.executor) {
      // Lookup only registered paths. Never walk arbitrary JS properties or
      // expose ToolDefinitions, host globals or the underlying registry.
      let revision = host.revision?.();
      let methods = rpcMethods(host.tools(), mode);
      const dispatch: ExecutorSdk["invoke"] = async (path, values = []) => {
        assertActive();
        charge();
        const current = host.revision?.();
        if (current === undefined || current !== revision) {
          methods = rpcMethods(host.tools(), mode);
          revision = current;
        }
        const method = methods.lookup.get(path);
        if (!method) throw new TypeError(`Unknown SDK method: ${path}`);
        const { args, input } = mapArguments(method, Array.isArray(values) ? values : [values]);
        const outcome = await invoke(method.tool.name, args, { input, tool: method.tool });
        return mode.throwOnFailure ? unwrapOutcome(path, outcome) : toResult(path, outcome);
      };
      return mode.executor(code, {
        signal,
        timeoutMs: mode.timeoutMs,
        methods: methods.names,
        invoke(path, values) {
          const result = dispatch(path, values);
          // A transport can disconnect before awaiting an in-flight call.
          // Keep the rejection observable to the caller without leaking an
          // unhandled rejection when the run is revoked.
          result.catch(() => {});
          return result;
        },
      });
    }
    // A native tool called from code fails with a pointer instead of a bare ReferenceError.
    const nativeStubs: Record<string, unknown> = {};
    for (const name of mode.nativeTools) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) continue;
      nativeStubs[name] = () => {
        throw new TypeError(
          `${name} is not part of the SDK — it is a separate function call. End this run, then call ${name} as a tool.`,
        );
      };
    }

    assertActive();
    if (!host.localCode) throw new Error("Provide codeMode.executor when using /core");
    return host.localCode.runCode(code, {
      ...nativeStubs,
      ...mode.globals,
      ...liveGlobals(host, mode, invoke, jobsApi ? ((m, args, input) => {
        assertActive();
        charge();
        return jobsApi.startMethod(m, args, input);
      }) : undefined),
      ...(jobsApi && { jobs: jobsApi.jobs }),
      state: new Proxy(host.state, {
        set(target, key, value) { assertActive(); return Reflect.set(target, key, value); },
        deleteProperty(target, key) { assertActive(); return Reflect.deleteProperty(target, key); },
        defineProperty(target, key, desc) { assertActive(); return Reflect.defineProperty(target, key, desc); },
      }),
    }, {
      // console output inside a background function is that job's log.
      routeLog: (line) => {
        const lane = lanes?.getStore();
        if (!lane) return false;
        lane.job.write(`${line}\n`);
        return true;
      },
    });
  };

  let result: RunCodeResult;
  try {
    result = await raceAbort(signal, execute());
    await raceAbort(signal, pool.drain());
  } catch (error) {
    // Suspensions, interrupts and fatal errors must escape even if the
    // snippet or remote executor catches the rejected RPC.
    if (escaped) throw (escaped as { error: unknown }).error;
    if (host.signal?.aborted) throw error;
    const failure = signal.aborted ? signal.reason : error;
    result = { ok: false, output: String(failure), error: failure };
  } finally {
    closed = true;
    clearTimeout(timer);
    host.signal?.removeEventListener("abort", abort);
    controller.abort();
  }
  // A failed run has still done things: say which calls went through, so
  // the next attempt does not blindly repeat them.
  if (!result.ok) {
    const notes = [newObjectHint(result.error, host, mode), trace.length > 0 ? describeTrace(trace) : ""].filter(Boolean);
    if (notes.length > 0) return { ...result, output: `${result.output}\n\n${notes.join("\n\n")}` };
  }
  return result;
}
