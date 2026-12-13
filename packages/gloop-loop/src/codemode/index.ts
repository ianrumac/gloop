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
import { buildSdk, type Sdk, type SdkInvoke } from "./sdk.js";
import { runCode, supportsTypeScript, type RunCodeResult } from "./run.js";

export { buildSdk, ToolError, toToolArgs, usageOf } from "./sdk.js";
export type { Sdk, SdkMethod, SdkInvoke, BuildSdkOptions } from "./sdk.js";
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

function describeCodeTool(sdk: Sdk, mode: ResolvedCodeMode): string {
  const lines = [
    "Run code against this session's SDK. This is how you use tools: write a short program that calls them, instead of one function call per tool.",
    "",
    "- `code` is the body of an async function: `await` freely and `return` the result. You get back what it returns plus anything it console.logs — nothing else.",
    "- Do the work in code: loop, branch, call several tools, parse their output and feed it into the next call, all in one run. Return the distilled answer rather than raw dumps.",
    "- Tool methods resolve to the tool's output as a string and throw `ToolError` when the tool fails; use try/catch where a failure is expected.",
    "- Variables do not survive between runs; put what you need later on `state`.",
    supportsTypeScript()
      ? "- JavaScript or TypeScript (types are stripped). Everything below is a global — nothing to import."
      : "- Plain JavaScript. Everything below is a global — nothing to import.",
    "- Methods take the arguments as declared, or one object of named arguments.",
    ...(mode.guide ? ["", mode.guide.trim()] : []),
    "",
    "SDK:",
    "```ts",
    sdk.declarations,
    "```",
  ];
  return lines.join("\n");
}

/** The code tool as a JSON function-calling definition (description carries the SDK). */
export function codeToolJson(sdk: Sdk, mode: ResolvedCodeMode): JsonTool {
  return {
    type: "function",
    function: {
      name: mode.toolName,
      description: describeCodeTool(sdk, mode),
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
  /** Run one tool through the host's tool boundary. */
  invoke: SdkInvoke;
  /** Persistent `state` object for the code. */
  state: Record<string, unknown>;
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
  const sdk = codeModeSdk(host.tools(), host.skills(), mode);
  let closed = false;
  let escaped: { error: unknown } | null = null;
  let tail: Promise<unknown> = Promise.resolve();

  const invoke: SdkInvoke = (name, args) => {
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

  const result = await runCode(code, { ...mode.globals, ...sdk.bind(invoke), state: host.state });
  // Let calls the code did not await finish before the run is reported done.
  for (let seen: Promise<unknown> | null = null; seen !== tail; ) {
    seen = tail;
    await seen;
  }
  closed = true;
  if (escaped) throw (escaped as { error: unknown }).error;
  return result;
}
