/**
 * Tool argument schemas — what an argument may be, beyond a string.
 *
 * An argument is described by a JSON Schema (`ToolArgument.schema`), or by
 * the `type` shorthand for the simple cases.  From that one description
 * come: the JSON function-calling schema the model sees natively, the
 * TypeScript type in the code-mode SDK, and the typed value the tool
 * receives in `ToolContext.input`.
 */

/** A JSON Schema — the subset this package reads, plus anything else as-is. */
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  const?: unknown;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  [keyword: string]: unknown;
}

/** Shorthand for the common argument types. */
export type ArgumentType = "string" | "number" | "integer" | "boolean" | "array" | "object";

interface SchemaSource {
  type?: ArgumentType;
  schema?: JsonSchema;
}

/** The JSON Schema of an argument: its `schema`, else one built from `type` (default string). */
export function argumentSchema(arg: SchemaSource): JsonSchema {
  return arg.schema ?? { type: arg.type ?? "string" };
}

type Kind = "string" | "number" | "boolean" | "json" | "any";

/** How an argument's string form maps back to a value. */
function kindOf(schema: JsonSchema): Kind {
  const type = schema.type;
  if (type === "string") return "string";
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  if (type === "array" || type === "object") return "json";
  if (type === undefined && schema.enum?.every((v) => typeof v === "string")) return "string";
  return "any";
}

/**
 * Bring one argument value to its declared type: a model (or a string-only
 * caller) may hand `"30000"` for a number or JSON text for an object.  A
 * value that does not fit is returned as it is — validation is the tool's.
 */
export function typedValue(schema: JsonSchema, value: unknown): unknown {
  if (typeof value !== "string") return value;
  switch (kindOf(schema)) {
    case "number": {
      const n = value.trim() === "" ? NaN : Number(value);
      return Number.isFinite(n) ? n : value;
    }
    case "boolean":
      return value === "true" ? true : value === "false" ? false : value;
    case "json":
      try {
        const parsed: unknown = JSON.parse(value);
        return typeof parsed === "object" && parsed !== null ? parsed : value;
      } catch {
        return value;
      }
    default:
      return value;
  }
}

/** Typed arguments for a tool, from raw values (as the model sent them) or their string forms. */
export function typedInput(
  args: ReadonlyArray<SchemaSource & { name: string }>,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const arg of args) {
    const v = values[arg.name];
    if (v !== undefined && v !== null) out[arg.name] = typedValue(argumentSchema(arg), v);
  }
  return out;
}

/** Why `value` cannot be an argument of this schema — a shallow check of its type — or null. */
export function typeMismatch(schema: JsonSchema, value: unknown): string | null {
  const v = typedValue(schema, value);
  const type = schema.type;
  if (typeof type !== "string") return null;
  const actual = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
  const ok =
    type === "number" ? actual === "number"
    : type === "integer" ? actual === "number" && Number.isInteger(v)
    : type === "array" || type === "object" || type === "boolean" ? actual === type
    : true; // a string argument takes any value (it is stringified)
  return ok ? null : `must be ${type === "array" || type === "object" || type === "integer" ? "an" : "a"} ${type}`;
}

// ============================================================================
// TypeScript rendering (code-mode SDK declarations)
// ============================================================================

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function union(types: string[]): string {
  return [...new Set(types)].join(" | ") || "unknown";
}

/** The TypeScript type of a JSON Schema, on one line. */
export function schemaToTs(schema: JsonSchema | undefined): string {
  if (!schema) return "unknown";
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return union(schema.enum.map((v) => JSON.stringify(v)));
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives)) return union(alternatives.map(schemaToTs));
  if (Array.isArray(schema.type)) return union(schema.type.map((type) => schemaToTs({ ...schema, type })));

  switch (schema.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const item = schemaToTs(schema.items);
      return item.includes(" ") && !/^[{[]/.test(item) ? `Array<${item}>` : `${item}[]`;
    }
    case "object": {
      const props = Object.entries(schema.properties ?? {});
      if (props.length === 0) {
        const extra = schema.additionalProperties;
        return `Record<string, ${typeof extra === "object" ? schemaToTs(extra) : "unknown"}>`;
      }
      const required = new Set(schema.required ?? []);
      const fields = props.map(
        ([key, value]) =>
          `${IDENT_RE.test(key) ? key : JSON.stringify(key)}${required.has(key) ? "" : "?"}: ${schemaToTs(value)}`,
      );
      return `{ ${fields.join("; ")} }`;
    }
    default:
      return "unknown";
  }
}
