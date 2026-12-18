/**
 * gloop-effect/Tool — Tools and the runtime registry.
 *
 * A `Tool<E>` is an Effect-native description of a callable side-effect:
 * its `execute` returns an `Effect` instead of a `Promise`, so hosts can
 * plug in errors and interruption without wrapping. The error channel is
 * constrained to `AgentError` so failures fit the interpreter's union.
 *
 * `ToolCall`, `ToolResult`, and `ToolArgument` are shared with `gloop-loop`
 * as plain value types — the shapes match so the same builtins work on both
 * sides of the fence.
 */

import { argumentSchema, jsonToolCallsToToolCalls as parseCalls, requiresConfirmation } from "@hypen-space/gloop-loop"
import { Effect, Option, Ref } from "effect"
import type {
  JsonTool,
  JsonToolCall,
  ToolContext,
  ToolArgument,
  ToolCall,
  ToolResult,
} from "@hypen-space/gloop-loop"
import type { AgentError } from "./Errors.js"

// ============================================================================
// Core types — re-exported from gloop-loop to share a single canonical shape
// ============================================================================

export type { ToolArgument, ToolCall, ToolResult }

/**
 * Tool — a named effectful operation.
 *
 * - `execute` returns an Effect whose error channel is a subtype of
 *   `AgentError`. Recoverable failures become `ToolResult { success: false }`
 *   for model feedback. `FatalAgentError` and errors classified by the
 *   host's `isFatal` abort the turn.
 * - `askPermission` returns `Some(reason)` to gate the call behind a
 *   confirmation prompt, or `None` to run immediately.
 *
 * `R = never` by default: tools with service dependencies should bake
 * them in via `Effect.provide` before registering.
 */
export interface Tool<E extends AgentError = AgentError, R = never> {
  readonly name: string
  readonly description: string
  readonly arguments: ReadonlyArray<ToolArgument>
  readonly maxOutputChars?: number
  readonly retryable?: boolean
  readonly sdk?: string
  readonly returns?: string
  readonly askPermission?: (args: Record<string, string>) => Option.Option<string>
  readonly execute: (args: Record<string, string>, ctx?: ToolContext) => Effect.Effect<string, E, R>
}

/**
 * Max-permissive form used internally by the registry — tools of any
 * error subtype can be stored together because the caller widens at the
 * `register` boundary.
 */
export type AnyTool = Tool<AgentError, never>

// ============================================================================
// JSON bridge
// ============================================================================

export const toJsonTool = (tool: AnyTool): JsonTool => {
  const required: string[] = []
  const properties = Object.fromEntries(tool.arguments.map((argument) => {
    if (!argument.optional) required.push(argument.name)
    return [argument.name, { ...argumentSchema(argument), description: argument.description }]
  }))
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: {
        type: "object",
        properties,
        ...(required.length > 0 && { required }),
      },
    },
  }
}

/**
 * Convert provider-reported JSON tool calls into the `ToolCall` shape used
 * by the interpreter. Only declared argument names are kept (mapped BY KEY,
 * never positionally). Unknown tools collapse to an empty arg map so the
 * interpreter can emit a clean "Unknown tool" result downstream.
 *
 * Arguments that are not valid JSON yield `args = {}` plus `parseError`:
 * the interpreter answers such a call with an error instead of executing
 * it — a response truncated mid-arguments must never be guessed into e.g.
 * a shell command. Pass `truncated` when the provider hit its token limit
 * so parse errors can explain why the model should split its next call.
 */
export const jsonToolCallsToToolCalls = (
  calls: ReadonlyArray<JsonToolCall>,
  lookup: (name: string) => Option.Option<AnyTool>,
  truncated = false,
): ReadonlyArray<ToolCall> =>
  parseCalls([...calls], { get: (name) => Option.getOrUndefined(lookup(name)) }, truncated)

// ============================================================================
// Confirmation heuristics — shared with gloop-loop's Bash rm guard
// ============================================================================

// Keep the adapter's additional checks for disk operations.
const DISK_OPERATIONS = [/>\s*\/dev\/sd[a-z]/, /\bmkfs\b/, /\bdd\s+.*of=/]

/** Returns the reason to confirm, or None if the call can run as-is. */
export const legacyBashConfirm = (call: ToolCall): Option.Option<string> => {
  if (call.name !== "Bash") return Option.none()
  const cmd = call.args.command ?? ""
  return requiresConfirmation(call) !== null || DISK_OPERATIONS.some((pat) => pat.test(cmd))
    ? Option.some(`Run potentially destructive command: ${cmd}`)
    : Option.none()
}

// ============================================================================
// Registry
// ============================================================================

export interface ToolRegistry {
  readonly register: <E extends AgentError>(tool: Tool<E>) => Effect.Effect<void>
  readonly registerMany: (tools: ReadonlyArray<AnyTool>) => Effect.Effect<void>
  readonly unregister: (name: string) => Effect.Effect<void>
  readonly get: (name: string) => Effect.Effect<Option.Option<AnyTool>>
  readonly has: (name: string) => Effect.Effect<boolean>
  readonly all: Effect.Effect<ReadonlyArray<AnyTool>>
  readonly names: Effect.Effect<ReadonlyArray<string>>
  readonly clear: Effect.Effect<void>
  readonly replace: (tools: ReadonlyArray<AnyTool>) => Effect.Effect<void>
  readonly toJsonTools: Effect.Effect<ReadonlyArray<JsonTool>>
  /** Snapshot the current lookup function for sync consumers (e.g. parsers). */
  readonly snapshotLookup: Effect.Effect<(name: string) => Option.Option<AnyTool>>
}

/**
 * Build a per-agent tool registry backed by a `Ref<Map>`. Each `Agent.make`
 * owns its own registry so tool mutations (`addTool` / `removeTool`) on one
 * agent don't leak into another.
 */
export const makeToolRegistry = (
  initial: ReadonlyArray<AnyTool> = [],
): Effect.Effect<ToolRegistry> =>
  Effect.gen(function* () {
    const ref = yield* Ref.make(
      new Map<string, AnyTool>(initial.map((t) => [t.name, t] as const)),
    )

    const register: ToolRegistry["register"] = Effect.fn("ToolRegistry.register")(
      function* <E extends AgentError>(tool: Tool<E>) {
        yield* Effect.annotateCurrentSpan("toolName", tool.name)
        yield* Ref.update(ref, (m) => {
          const next = new Map(m)
          // Widen at the storage boundary: every E extends AgentError.
          next.set(tool.name, tool)
          return next
        })
      },
    )

    const registerMany: ToolRegistry["registerMany"] = (tools) =>
      Ref.update(ref, (m) => {
        if (tools.length === 0) return m
        const next = new Map(m)
        for (const tool of tools) next.set(tool.name, tool)
        return next
      })

    const unregister = Effect.fn("ToolRegistry.unregister")(function* (name: string) {
      yield* Effect.annotateCurrentSpan("toolName", name)
      yield* Ref.update(ref, (m) => {
        if (!m.has(name)) return m
        const next = new Map(m)
        next.delete(name)
        return next
      })
    })

    const get = (name: string) =>
      Ref.get(ref).pipe(Effect.map((m) => Option.fromNullishOr(m.get(name))))

    const has = (name: string) => Ref.get(ref).pipe(Effect.map((m) => m.has(name)))

    const all = Ref.get(ref).pipe(Effect.map((m) => Array.from(m.values())))
    const names = Ref.get(ref).pipe(Effect.map((m) => Array.from(m.keys())))
    const clear = Ref.set(ref, new Map())

    const replace = (tools: ReadonlyArray<AnyTool>) =>
      Ref.set(ref, new Map(tools.map((t) => [t.name, t] as const)))

    const toJsonTools = Ref.get(ref).pipe(
      Effect.map((m) => Array.from(m.values()).map(toJsonTool)),
    )

    const snapshotLookup = Ref.get(ref).pipe(
      Effect.map((m) => (name: string) => Option.fromNullishOr(m.get(name))),
    )

    return {
      register,
      registerMany,
      unregister,
      get,
      has,
      all,
      names,
      clear,
      replace,
      toJsonTools,
      snapshotLookup,
    }
  })
