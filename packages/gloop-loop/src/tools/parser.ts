import { typeMismatch } from "./schema.js";
import type { ToolCall, ToolArgument } from "./types.js";
import type { JsonToolCall } from "../ai/types.js";

/** Keep the first occurrence of each provider ID. Give missing and repeated
 * IDs their own result slots without changing the provider's response. */
export function normalizeToolCallIds(calls: readonly JsonToolCall[]): JsonToolCall[] {
  const seen = new Set<string>();
  return calls.map((call) => {
    const id = call.id && !seen.has(call.id) ? call.id : crypto.randomUUID();
    seen.add(id);
    return id === call.id ? call : { ...call, id };
  });
}

/** Minimal tool lookup interface — any object with `.get(name)` will do. */
export interface ToolLookup {
  get(name: string): { readonly arguments: ReadonlyArray<ToolArgument> } | undefined;
}

/**
 * Convert JSON tool calls (from native tool calling) into `ToolCall` format.
 *
 * The `registry` is required because we validate the incoming JSON against
 * each tool's declared argument list.  Only declared argument names make it
 * into the resulting `ToolCall.args` record, and values are coerced to
 * strings.  Unknown tools and tools missing from the registry yield
 * `args = {}` so callers see a clean "unknown tool" result rather than
 * a misordered / mis-coerced call.  Arguments that are not valid JSON
 * yield `args = {}` and `parseError` (the call must not be executed).
 */
export function jsonToolCallsToToolCalls(
  jsonCalls: JsonToolCall[],
  registry: ToolLookup,
  truncated = false,
): ToolCall[] {
  return jsonCalls.map((jc) => {
    const args: Record<string, string> = {};
    const tool = registry.get(jc.function.name);
    const raw = jc.function.arguments ?? "";
    const input: Record<string, unknown> = {};
    let parseError: string | undefined;

    // An empty string is how many providers spell "no arguments".
    // When the provider ran out of tokens, an empty argument delta might
    // be the start of a call. Don't run a tool with unintended defaults.
    if (truncated && !raw.trim()) parseError = "missing arguments";
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("expected an object");
        }
        if (tool) {
          const obj = parsed as Record<string, unknown>;
          for (const arg of tool.arguments) {
            const v = obj[arg.name];
            if (v === undefined || v === null) continue;
            input[arg.name] = v;
            // A model that sends structured JSON (e.g. file content as an
            // object) must get JSON text, not "[object Object]" / "a,b".
            args[arg.name] = typeof v === "object" ? JSON.stringify(v) : String(v);
          }
        }
      } catch (err) {
        // Never guess: a response truncated mid-arguments could otherwise
        // run half a JSON object as a shell command.  The interpreter
        // answers a malformed call with an error instead of executing it.
        parseError = err instanceof Error ? err.message : String(err);
      }
    }

    if (!parseError && tool) {
      for (const arg of tool.arguments) {
        const value = input[arg.name];
        if (value === undefined && !arg.optional) {
          parseError = `missing required argument ${arg.name}`;
          break;
        }
        if (value !== undefined) {
          const mismatch = typeMismatch(arg.schema ?? { type: arg.type ?? "string" }, value);
          if (mismatch) { parseError = `${arg.name} ${mismatch}`; break; }
        }
      }
    }
    if (tool && jc.function.name === "CompleteTask" && !parseError &&
        (typeof input.summary !== "string" || !input.summary.trim())) {
      parseError = "expected a non-empty summary";
    }
    if (truncated && parseError !== undefined) {
      parseError += "; the response hit the max_tokens limit, so the arguments were probably cut off — split large content into smaller calls";
    }
    return {
      name: jc.function.name,
      args,
      // The values as sent — kept when they say more than the strings do.
      ...(Object.values(input).some((v) => typeof v !== "string") && { input }),
      ...(jc.id && { id: jc.id }),
      ...(parseError !== undefined && { parseError }),
    };
  });
}
