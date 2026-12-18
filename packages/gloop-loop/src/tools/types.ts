import type { Suspension } from "../suspend.js";
import type { JobChannel } from "../jobs.js";
import type { ArgumentType, JsonSchema } from "./schema.js";

export interface ToolArgument {
  name: string;
  description: string;
  /** Leave the argument out of the JSON schema's `required` list.  Default: false. */
  optional?: boolean;
  /**
   * The argument's type — shorthand for the simple cases.  Default
   * `"string"`.  Use `schema` for anything richer.
   */
  type?: ArgumentType;
  /**
   * The argument's JSON Schema — enums, arrays of objects, nested shapes,
   * unions.  Wins over `type`.  It is what the model is shown (natively as
   * JSON Schema, in code mode as a TypeScript type).
   *
   * The tool reads the typed value from `ctx.input`; `args` always carries
   * the string form (JSON text for arrays and objects).
   */
  schema?: JsonSchema;
}

/** What the interpreter hands a tool alongside its arguments. */
export interface ToolContext {
  /**
   * Aborts when the turn is interrupted.  Long-running tools should stop
   * work when it fires; the interpreter stops waiting either way.
   */
  signal?: AbortSignal;
  /** Require the model to review this result before accepting a batched CompleteTask. */
  deferCompletion?: () => void;
  /**
   * Attach a structured value to this call's result.  In code mode the
   * calling code receives it instead of the returned text (declare its
   * shape with `ToolDefinition.returns`); the model in native mode, the
   * event log and the UI still get the text.
   */
  setData?: (value: unknown) => void;
  /**
   * The arguments as typed values, by argument name: numbers as numbers,
   * booleans as booleans, arrays and objects as such — according to each
   * argument's `type` / `schema`.  (`args` holds the same arguments as
   * strings.)  Shallowly coerced, not validated: `defineTool` validates.
   */
  input?: Record<string, unknown>;
  /**
   * Set when the call runs as a background job (code mode's `.start()`):
   * the job's id and its log.  A long-running tool should `write` its
   * output as it goes (or `setTail` a reader for it) so the job can be
   * inspected while it runs, and should not give up on its own schedule —
   * the job is stopped through `signal`.
   */
  job?: JobChannel;
}

export interface ToolDefinition {
  name: string;
  description: string;
  arguments: ToolArgument[];
  execute: (args: Record<string, string>, ctx?: ToolContext) => Promise<string | Suspension> | Suspension;
  /** If provided, called before execution. Return a string to require confirmation (shown to user), or null to allow. */
  askPermission?: (args: Record<string, string>) => string | null;
  /**
   * Mark the tool as safe to run again after a failure (idempotent / read-only).
   * Only retryable tools are retried under `LoopConfig.retry.tool`.
   */
  retryable?: boolean;
  /**
   * Cap on this tool's output as the model sees it, in characters —
   * overrides `maxToolOutputChars` for this tool.  `0` disables the cap.
   */
  maxOutputChars?: number;
  /**
   * Where the tool lives in the code-mode SDK, as `"object.method"` —
   * e.g. `"fs.read"` makes it callable as `fs.read(path)`.  Tools without
   * one are exposed as `tools.<name>`.  Ignored outside code mode.
   */
  sdk?: string;
  /**
   * TypeScript type of the structured value the tool attaches with
   * `ctx.setData(…)` — e.g. `"{ stdout: string; exitCode: number }"`.  Shown
   * as the method's return type in the code-mode SDK.  Default `"string"`
   * (the code gets the returned text).
   */
  returns?: string;
}

export interface ToolCall {
  name: string;
  /**
   * Named arguments for the tool, already coerced to strings and keyed by
   * the tool's declared argument names.  The parser validates against the
   * registered `ToolDefinition.arguments` so only declared keys appear here.
   */
  args: Record<string, string>;
  /**
   * The same arguments as the caller gave them (a model's JSON values, or
   * what code passed), before stringifying.  When absent, typed values are
   * derived from `args`.
   */
  input?: Record<string, unknown>;
  /**
   * Provider-assigned tool call id (from `JsonToolCall.id`).  When present,
   * the interpreter records the call and its result natively in conversation
   * history (assistant `toolCalls` + a `role: "tool"` response message).
   */
  id?: string;
  /**
   * Set when the model's arguments were not valid JSON (e.g. a response cut
   * off by `max_tokens`).  The interpreter does not run such a call; it
   * answers it with a failed result explaining the problem.
   */
  parseError?: string;
}

export interface ToolResult {
  name: string;
  output: string;
  success: boolean;
  deferCompletion?: boolean;
  /** Tool call id this result answers (copied from `ToolCall.id`). */
  id?: string;
  /** Structured value the tool attached (`ToolContext.setData`) — what code-mode code receives. */
  data?: unknown;
}
