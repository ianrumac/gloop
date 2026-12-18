/**
 * Effect-native adapters for gloop-loop's builtin tools.
 *
 * `toEffectTool` wraps any Promise-returning `ToolDefinition` into the
 * Effect-native `Tool` shape. `primitiveTools` applies the adapter to the
 * full portable builtin set (ReadFile, WriteFile, Patch_file, Bash,
 * CompleteTask, AskUser, Remember, Forget, ManageContext).
 *
 * `createNodeIO` is re-exported unchanged — it's a plain object with the
 * Promise API surface and works unmodified for adapted tools.
 * The native interpreter reports returned and thrown suspensions as
 * ToolExecutionError. Use makeLoop for durable suspension and resume.
 */

import { Effect, Option } from "effect"
import {
  createNodeIO,
  Suspension,
  typedInput,
  primitiveTools as loopPrimitiveTools,
  type BuiltinIO,
  type ToolDefinition,
} from "@hypen-space/gloop-loop"
import type { Tool } from "../Tool.js"
import { ToolExecutionError } from "../Errors.js"

export { createNodeIO, type BuiltinIO }

export const toEffectTool = (
  def: ToolDefinition,
): Tool<ToolExecutionError> => ({
  name: def.name,
  description: def.description,
  arguments: def.arguments,
  maxOutputChars: def.maxOutputChars,
  retryable: def.retryable,
  sdk: def.sdk,
  returns: def.returns,
  askPermission: def.askPermission
    ? (args) => Option.fromNullishOr(def.askPermission!(args))
    : undefined,
  execute: (args, ctx) =>
    Effect.tryPromise({
      try: async (fiberSignal) => {
        const signal = ctx?.signal ? AbortSignal.any([ctx.signal, fiberSignal]) : fiberSignal
        signal.throwIfAborted()
        const value = await def.execute(args, {
          ...ctx,
          input: ctx?.input ?? typedInput(def.arguments, args),
          signal,
        })
        // Guard by value type so a Suspension from another package instance
        // can never leak through the string-valued success channel.
        if (typeof value !== "string") throw value
        return value
      },
      catch: (e) =>
        new ToolExecutionError({
          name: def.name,
          message: e instanceof Suspension
            ? "Durable tool suspension requires AgentLoop. Use makeLoop for this tool."
            : e instanceof Error ? e.message : String(e),
          cause: e,
        }),
    }),
})

/**
 * Full set of portable built-ins, adapted to Effect tools. Pass a custom
 * `BuiltinIO` to override file/shell semantics (e.g. browser or sandboxed
 * environments).
 */
export const primitiveTools = (
  io?: BuiltinIO,
): ReadonlyArray<Tool<ToolExecutionError>> =>
  loopPrimitiveTools(io).map(toEffectTool)
