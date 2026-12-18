/**
 * defineTool — a tool whose arguments are a zod schema.
 *
 * The schema is the single description of the input: it becomes the JSON
 * Schema the model sees (and the TypeScript type in code mode), it
 * validates what the model sent, and it types `execute`'s first parameter.
 */

import { Suspension } from "../suspend.js";
import * as z from "zod";
import type { ToolArgument, ToolContext, ToolDefinition } from "./types.js";
import { typedInput, type JsonSchema } from "./schema.js";

/** What a defined tool may return: its text, or text plus a structured value for code. */
export type ToolReturn = string | Suspension | { output: string; data: unknown };

export interface ToolSpec<S extends z.ZodObject> {
  name: string;
  description: string;
  /** The arguments, as a zod object.  `.describe()` on a field is its description. */
  input: S;
  execute: (input: z.infer<S>, ctx: ToolContext) => Promise<ToolReturn> | Suspension;
  /** See `ToolDefinition`. */
  askPermission?: (input: z.infer<S>) => string | null;
  sdk?: string;
  returns?: string;
  retryable?: boolean;
  maxOutputChars?: number;
}

function parse<S extends z.ZodObject>(spec: ToolSpec<S>, input: unknown): z.infer<S> {
  const result = spec.input.safeParse(input);
  if (!result.success) {
    throw new Error(`Invalid arguments for ${spec.name}:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/**
 * Define a tool with typed, validated arguments.
 *
 * @example
 * ```ts
 * const deploy = defineTool({
 *   name: "Deploy",
 *   description: "Deploy services",
 *   input: z.object({
 *     services: z.array(z.string()).describe("Service names"),
 *     env: z.enum(["staging", "prod"]).default("staging"),
 *     options: z.object({ dryRun: z.boolean() }).optional(),
 *   }),
 *   execute: async ({ services, env, options }) => `deployed ${services.length} to ${env}`,
 * });
 * ```
 */
export function defineTool<S extends z.ZodObject>(spec: ToolSpec<S>): ToolDefinition {
  // `io: "input"`: a field with a default is optional for the caller.
  const schema = z.toJSONSchema(spec.input, { io: "input" }) as JsonSchema;
  const required = new Set(schema.required ?? []);
  const args: ToolArgument[] = Object.entries(schema.properties ?? {}).map(([name, property]) => {
    const { description, ...rest } = property;
    return {
      name,
      description: typeof description === "string" ? description : "",
      ...(!required.has(name) && { optional: true }),
      schema: rest,
    };
  });

  return {
    name: spec.name,
    description: spec.description,
    arguments: args,
    ...(spec.sdk && { sdk: spec.sdk }),
    ...(spec.returns && { returns: spec.returns }),
    ...(spec.retryable !== undefined && { retryable: spec.retryable }),
    ...(spec.maxOutputChars !== undefined && { maxOutputChars: spec.maxOutputChars }),
    ...(spec.askPermission && {
      // Asked before the arguments are known to be valid: an invalid call
      // needs no permission, it fails in `execute`.
      askPermission: (raw: Record<string, string>) => {
        const result = spec.input.safeParse(typedFromStrings(args, raw));
        return result.success ? spec.askPermission!(result.data) : null;
      },
    }),
    execute: async (raw, ctx) => {
      const input = parse(spec, ctx?.input ?? typedFromStrings(args, raw));
      const out = await spec.execute(input, ctx ?? {});
      if (typeof out === "string" || out instanceof Suspension) return out;
      ctx?.setData?.(out.data);
      return out.output;
    },
  };
}

/** Typed values from the string form — for callers that only have `args`. */
function typedFromStrings(args: ToolArgument[], raw: Record<string, string>): Record<string, unknown> {
  return typedInput(args, raw);
}
