/**
 * gloop-effect/Errors — Tagged errors for the agent runtime.
 *
 * Every failure reason gets its own tag so downstream handlers can branch
 * on `_tag` without parsing messages. HTTP annotations are omitted because
 * this package is transport-agnostic — add them at the RPC layer.
 */

import { Cause, Schema } from "effect"

// ============================================================================
// Provider
// ============================================================================

export class AIProviderError extends Schema.TaggedError<AIProviderError>()(
  "AIProviderError",
  {
    message: Schema.String,
    /** Which provider surface failed: "complete" or "stream". */
    op: Schema.optional(Schema.Literals(["complete", "stream"])),
    /** Model id at the time of failure, when available. */
    model: Schema.optional(Schema.String),
    /** Provider name (e.g. "openrouter"). */
    provider: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

// ============================================================================
// Tools
// ============================================================================

export class ToolNotFoundError extends Schema.TaggedError<ToolNotFoundError>()(
  "ToolNotFoundError",
  {
    name: Schema.String,
    message: Schema.String,
  },
) {}

export class ToolExecutionError extends Schema.TaggedError<ToolExecutionError>()(
  "ToolExecutionError",
  {
    name: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export class ToolPermissionDeniedError extends Schema.TaggedError<ToolPermissionDeniedError>()(
  "ToolPermissionDeniedError",
  {
    name: Schema.String,
    reason: Schema.String,
    message: Schema.String,
  },
) {}

// ============================================================================
// Agent lifecycle
// ============================================================================

export class AgentInterruptedError extends Schema.TaggedError<AgentInterruptedError>()(
  "AgentInterruptedError",
  {
    message: Schema.String,
  },
) {}

export class FatalAgentError extends Schema.TaggedError<FatalAgentError>()(
  "FatalAgentError",
  {
    message: Schema.String,
    /** Where the fatal error originated — informs the host's recovery path. */
    phase: Schema.optional(
      Schema.Literals(["turn", "tool", "provider", "interpreter", "unknown"]),
    ),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

// ============================================================================
// IO / Memory
// ============================================================================

export class FileIOError extends Schema.TaggedError<FileIOError>()(
  "FileIOError",
  {
    path: Schema.String,
    op: Schema.Literals(["read", "write", "exists", "delete"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

export class ShellExecError extends Schema.TaggedError<ShellExecError>()(
  "ShellExecError",
  {
    command: Schema.String,
    exitCode: Schema.Number,
    message: Schema.String,
    stderr: Schema.optional(Schema.String),
  },
) {}

export class MemoryError extends Schema.TaggedError<MemoryError>()(
  "MemoryError",
  {
    op: Schema.Literals(["remember", "forget", "read"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

// ============================================================================
// Aggregate
// ============================================================================

/**
 * Union of every error the agent can raise. Useful as the error channel
 * bound for `Agent.sendSync` and downstream consumers that want a single
 * `catchTags` branch over all failure modes.
 */
export type AgentError =
  | AIProviderError
  | ToolNotFoundError
  | ToolExecutionError
  | ToolPermissionDeniedError
  | AgentInterruptedError
  | FatalAgentError
  | FileIOError
  | ShellExecError
  | MemoryError

// A tool can fail while a sibling or finalizer fails independently. Do not
// let an earlier recoverable failure hide a later fatal one.
export function selectFailure(cause: Cause.Cause<AgentError>, isFatal?: (error: AgentError) => boolean) {
  const errors: AgentError[] = []
  for (const reason of cause.reasons) {
    if (Cause.isInterruptReason(reason)) continue
    const error = Cause.isFailReason(reason) ? reason.error : reason.defect
    if (error instanceof FatalAgentError) return { error, fatal: true }
    if (!Cause.isFailReason(reason)) continue
    const failure = reason.error
    if (failure._tag === "FatalAgentError") return { error: failure, fatal: true }
    if (failure._tag === "ToolExecutionError" && failure.cause instanceof FatalAgentError) {
      return { error: failure.cause, fatal: true }
    }
    errors.push(failure)
  }
  const classified = isFatal && errors.find(isFatal)
  if (classified) return { error: classified, fatal: true }
  if (errors.length && !Cause.hasDies(cause)) return { error: errors[0]!, fatal: false }
}
