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
import { buildSdk, type Sdk, type SdkBackground, type SdkInvoke } from "./sdk.js";
import type { JobManager } from "../jobs.js";
import { JOBS_DECLARATIONS, createJobsApi, drain, jobLanes } from "./jobs.js";
import { runCode, supportsTypeScript, type RunCodeResult } from "./run.js";

export { buildSdk, ToolError, toToolArgs, usageOf } from "./sdk.js";
export type { Sdk, SdkMethod, SdkInvoke, SdkBackground, ToolOutcome, BuildSdkOptions } from "./sdk.js";
export { runCode, formatValue, supportsTypeScript } from "./run.js";
export type { RunCodeResult } from "./run.js";

export const DEFAULT_CODE_TOOL_NAME = "RunCode";

export interface CodeModeConfig {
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
}

/** `CodeModeConfig` with every default filled in. */
export interface ResolvedCodeMode {
  toolName: string;
  nativeTools: string[];
  exclude: string[];
  globals: Record<string, unknown>;
  guide?: string;
}

/** Normalise the `codeMode` option; `null` when code mode is off. */
export function resolveCodeMode(option: boolean | CodeModeConfig | undefined): ResolvedCodeMode | null {
  if (!option) return null;
  const c = option === true ? {} : option;
  return {
    toolName: c.toolName ?? DEFAULT_CODE_TOOL_NAME,
    nativeTools: c.nativeTools ?? ["CompleteTask"],
    exclude: c.exclude ?? ["InvokeSkill"],
    globals: c.globals ?? {},
    ...(c.guide && { guide: c.guide }),
  };
}

/** The SDK code mode exposes for these tools and skills. */
export function codeModeSdk(tools: ToolDefinition[], skills: Skill[], mode: ResolvedCodeMode): Sdk {
  return buildSdk(tools, skills, {
    exclude: [mode.toolName, ...mode.nativeTools, ...mode.exclude],
  });
}

function describeCodeTool(sdk: Sdk, mode: ResolvedCodeMode, native: string[], jobs: boolean): string {
  // Prompts and skills refer to tools by name; say where each one lives.
  const renamed = sdk.methods
    .filter((m) => m.object !== "tools")
    .map((m) => `${m.tool.name} → ${m.object}.${m.method}`);
  const lines = [
    "Run code against this session's SDK. This is how you use tools: write a short program that calls them, instead of one function call per tool.",
    "",
    "- `code` is the body of an async function — write statements directly, no wrapper function. `await` freely and `return` the result (a final expression is returned for you). You get back that value plus anything it console.logs — nothing else.",
    "- Do the work in code: loop, branch, call several tools, parse their output and feed it into the next call, all in one run. Return the distilled answer rather than raw dumps.",
    "- Tool methods resolve to the declared type — an object where one is declared, else the tool's text output — and throw `ToolError` when the tool fails; use try/catch where a failure is expected.",
    "- Variables do not survive between runs; put what you need later on `state`.",
    ...(jobs
      ? ["- Calls run one at a time, in order (also under Promise.all). For parallel or long-running work use background jobs: `<method>.start(…)` or `jobs.start(fn)` — see `jobs` below."]
      : []),
    supportsTypeScript()
      ? "- JavaScript or TypeScript (types are stripped). Everything below is a global — nothing to import."
      : "- Plain JavaScript. Everything below is a global — nothing to import.",
    "- Methods take the arguments as declared, or one object of named arguments.",
    "- Need a module? `const path = await import(\"node:path\")` (import statements at the top work too).",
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
  options: { /** The host runs background jobs — declare `jobs` and `.start()`. */ jobs?: boolean } = {},
): JsonTool {
  return {
    type: "function",
    function: {
      name: mode.toolName,
      description: describeCodeTool(sdk, mode, native, options.jobs ?? false),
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
  /** Current tools (read at each call so reloads are picked up). */
  tools: () => ToolDefinition[];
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
  let cachedFor: ToolDefinition[] = [];
  let cached: Record<string, unknown> | null = null;
  const current = (): Record<string, unknown> => {
    const tools = host.tools();
    if (!cached || tools.length !== cachedFor.length || tools.some((t, i) => t !== cachedFor[i])) {
      cachedFor = tools;
      cached = codeModeSdk(tools, host.skills(), mode).bind(invoke, background);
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
 * Run one snippet for a host: binds the SDK, serialises the tool calls the
 * code makes (so their start/done events nest cleanly even under
 * `Promise.all`), and waits for stragglers before returning.
 *
 * An error thrown by `host.invoke` itself (an interrupt, a fatal error) is
 * re-thrown from here even if the code caught it.
 */
export async function runCodeForHost(
  code: string,
  host: CodeToolHost,
  mode: ResolvedCodeMode,
): Promise<RunCodeResult> {
  let closed = false;
  let escaped: { error: unknown } | null = null;
  let tail: Promise<unknown> = Promise.resolve();

  const lanes = host.jobs ? await jobLanes() : null;
  const jobsApi = host.jobs
    ? createJobsApi(host.jobs, host.invoke, lanes)
    : null;

  const invoke: SdkInvoke = (name, args) => {
    // A call made inside a background function runs in that job's lane: in
    // order with the job's other calls, independent of this run.
    const lane = lanes?.getStore();
    if (lane) {
      const next = lane.tail.then(() => host.invoke(name, args, lane.job));
      lane.tail = next.catch(() => {});
      return next;
    }
    const next = tail.then(async () => {
      if (escaped) throw escaped.error;
      if (closed) throw new Error(`${name} was called after the run ended — await your tool calls`);
      try {
        return await host.invoke(name, args);
      } catch (error) {
        escaped = { error };
        throw error;
      }
    });
    tail = next.catch(() => {});
    return next;
  };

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

  const result = await runCode(code, {
    ...nativeStubs,
    ...mode.globals,
    ...liveGlobals(host, mode, invoke, jobsApi?.startMethod),
    ...(jobsApi && { jobs: jobsApi.jobs }),
    state: host.state,
  }, {
    // console output inside a background function is that job's log.
    routeLog: (line) => {
      const lane = lanes?.getStore();
      if (!lane) return false;
      lane.job.write(`${line}\n`);
      return true;
    },
  });
  // Let calls the code did not await finish before the run is reported done.
  await drain(() => tail);
  closed = true;
  if (escaped) throw (escaped as { error: unknown }).error;
  return result;
}
