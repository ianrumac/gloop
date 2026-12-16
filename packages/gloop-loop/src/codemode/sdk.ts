/**
 * Code mode SDK — turn a tool registry and a list of skills into objects a
 * model can program against.
 *
 * `buildSdk` produces two views of the same thing:
 *
 *  - `declarations` — TypeScript declarations (with JSDoc) the model reads,
 *  - `bind(invoke)` — the matching runtime objects, whose methods call the
 *    tools through `invoke`.
 *
 * A tool lands at its `ToolDefinition.sdk` path (`"fs.read"` → `fs.read`),
 * or under `tools.<Name>` when it has none.  Skills become `skills.<name>`
 * objects with a `load()` method.
 */

import type { ToolDefinition } from "../tools/types.js";
import type { Skill } from "../skills.js";
import { applySkillSubstitutions } from "../skills.js";
import type { JobContext } from "../jobs.js";
import { argumentSchema, schemaToTs, typeMismatch, typedValue } from "../tools/schema.js";

// ============================================================================
// Types
// ============================================================================

/** What running a tool produced: its text, and the structured value it attached, if any. */
export interface ToolOutcome {
  success: boolean;
  output: string;
  data?: unknown;
}

/**
 * Run one tool by its registered name.  Never throws for an ordinary tool
 * failure.
 */
export type SdkInvoke = (
  name: string,
  args: Record<string, string>,
  call?: {
    /** The background job the call belongs to. */
    job?: JobContext;
    /** The arguments as typed values (`args` is their string form). */
    input?: Record<string, unknown>;
  },
) => Promise<ToolOutcome>;

/**
 * What code gets back from a tool method: the structured value when the
 * tool attached one, else its text — or a `ToolError` when it failed.
 */
export function unwrapOutcome(path: string, r: ToolOutcome): unknown {
  if (!r.success) throw new ToolError(path, failureText(r.output));
  return r.data !== undefined ? r.data : r.output;
}

/** Start one tool call in the background; returns the handle the code gets. */
export type SdkBackground = (
  method: SdkMethod,
  args: Record<string, string>,
  input: Record<string, unknown>,
) => unknown;

/** One tool's place in the SDK. */
export interface SdkMethod {
  tool: ToolDefinition;
  /** Global object the method hangs off (`fs`, `tools`, …). */
  object: string;
  /** Method name on that object. */
  method: string;
  /** Whether the declared signature takes positional parameters (else one `args` object). */
  positional: boolean;
}

export interface Sdk {
  methods: SdkMethod[];
  skills: Skill[];
  /** TypeScript declarations of every global the code can use. */
  declarations: string;
  /**
   * Build the runtime globals; tool methods run through `invoke`.  With
   * `background`, every method also gets `.start(…)`, which hands the call
   * to it (to run as a job) and returns whatever it returns.
   */
  bind(invoke: SdkInvoke, background?: SdkBackground): Record<string, unknown>;
}

export interface BuildSdkOptions {
  /** Tool names left out of the SDK. */
  exclude?: Iterable<string>;
  /**
   * How a tool's failure reaches the code.  Default (`false`): every method
   * resolves to a `Result` — `{ ok: true, value }` or `{ ok: false, error }`
   * — and never throws because the tool failed.  `true`: methods resolve to
   * the value itself and throw `ToolError` on failure.
   */
  throwOnFailure?: boolean;
}

/** What a tool method resolves to (unless `throwOnFailure`). */
export type SdkResult<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

/** A failure's message as code sees it: what the tool reported, without stack frames. */
function failureText(output: string): string {
  return output.split("\n").filter((line) => !/^\s+at\s/.test(line)).join("\n").trim();
}

/**
 * A tool's outcome as a `Result`.  A failed result also has a `value`
 * getter that throws the failure as a `ToolError`: code that uses a result
 * without checking `ok` stops at the tool's error, not at a confusing
 * `undefined` further down.
 */
export function toResult(path: string, r: ToolOutcome): SdkResult {
  if (r.success) return Object.freeze({ ok: true as const, value: r.data !== undefined ? r.data : r.output });
  const error = failureText(r.output);
  const failed = { ok: false as const, error };
  Object.defineProperty(failed, "value", {
    enumerable: false,
    get(): never {
      throw new ToolError(path, error);
    },
  });
  return Object.freeze(failed);
}

/** Thrown inside code when a tool call fails — catchable with try/catch. */
export class ToolError extends Error {
  constructor(
    /** SDK path of the tool (`fs.read`). */
    public readonly tool: string,
    /** What the tool reported. */
    public readonly output: string,
  ) {
    super(`${tool} failed: ${output}`);
    this.name = "ToolError";
  }
}

// ============================================================================
// Naming
// ============================================================================

/** Object used for tools without an `sdk` path. */
const FALLBACK_OBJECT = "tools";
/** Globals the SDK defines itself — a tool cannot claim them as its object. */
const RESERVED_OBJECTS = new Set(["skills", "state", "jobs", "console", "ToolError", "globalThis"]);
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/** Positional signatures up to this many parameters; beyond it, one `args` object. */
const MAX_POSITIONAL = 3;

function toIdentifier(raw: string): string {
  const s = raw.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[0-9]/.test(s) || s === "" ? `_${s}` : s;
}

/** `deploy-app` → `deployApp`. */
function camelCase(raw: string): string {
  const parts = raw.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const joined = parts
    .map((p, i) => (i === 0 ? p : p[0]!.toUpperCase() + p.slice(1)))
    .join("");
  return toIdentifier(joined || raw);
}

function parseSdkPath(path: string | undefined): { object: string; method: string } | null {
  if (!path) return null;
  const parts = path.split(".");
  if (parts.length !== 2) return null;
  const [object, method] = parts as [string, string];
  if (!IDENT_RE.test(object) || !IDENT_RE.test(method) || RESERVED_OBJECTS.has(object)) return null;
  return { object, method };
}

function isPositional(tool: ToolDefinition): boolean {
  const args = tool.arguments;
  if (args.length > MAX_POSITIONAL) return false;
  // A required parameter cannot follow an optional one.
  let seenOptional = false;
  for (const a of args) {
    if (a.optional) seenOptional = true;
    else if (seenOptional) return false;
  }
  return new Set(args.map((a) => toIdentifier(a.name))).size === args.length;
}

function placeTools(tools: ToolDefinition[], exclude: Set<string>): SdkMethod[] {
  const taken = new Set<string>();
  const methods: SdkMethod[] = [];
  for (const tool of tools) {
    if (exclude.has(tool.name)) continue;
    let place = parseSdkPath(tool.sdk);
    if (place && taken.has(`${place.object}.${place.method}`)) place = null;
    place ??= { object: FALLBACK_OBJECT, method: toIdentifier(tool.name) };
    const key = `${place.object}.${place.method}`;
    if (taken.has(key)) continue; // two tools sanitising to one name — first wins
    taken.add(key);
    methods.push({ tool, ...place, positional: isPositional(tool) });
  }
  return methods;
}

// ============================================================================
// Declarations
// ============================================================================

function jsDoc(lines: string[], indent: string): string {
  const clean = lines.flatMap((l) => l.split("\n")).map((l) => l.trim().replace(/\*\//g, "*\\/")).filter(Boolean);
  if (clean.length === 0) return "";
  if (clean.length === 1) return `${indent}/** ${clean[0]} */\n`;
  return `${indent}/**\n${clean.map((l) => `${indent} * ${l}`).join("\n")}\n${indent} */\n`;
}

function propertyKey(name: string): string {
  return IDENT_RE.test(name) ? name : JSON.stringify(name);
}

/** The call shape shown in declarations and error messages: `fs.write(path, content)`. */
export function usageOf(m: SdkMethod): string {
  const args = m.tool.arguments;
  const path = `${m.object}.${m.method}`;
  if (m.positional) {
    return `${path}(${args.map((a) => toIdentifier(a.name) + (a.optional ? "?" : "")).join(", ")})`;
  }
  return `${path}({ ${args.map((a) => propertyKey(a.name) + (a.optional ? "?" : "")).join(", ")} })`;
}

function returnType(tool: ToolDefinition): string {
  return tool.returns?.trim().replace(/\s+/g, " ") || "string";
}

function declareMethod(m: SdkMethod, indent: string, promised: (type: string) => string): string {
  const args = m.tool.arguments;
  if (m.positional) {
    const doc = jsDoc(
      [m.tool.description, ...args.map((a) => `@param ${toIdentifier(a.name)} ${a.description}`)],
      indent,
    );
    const params = args.map((a) => `${toIdentifier(a.name)}${a.optional ? "?" : ""}: ${schemaToTs(argumentSchema(a))}`).join(", ");
    return `${doc}${indent}${m.method}(${params}): ${promised(returnType(m.tool))};\n`;
  }
  const inner = `${indent}  `;
  const fields = args
    .map((a) => `${jsDoc([a.description], inner)}${inner}${propertyKey(a.name)}${a.optional ? "?" : ""}: ${schemaToTs(argumentSchema(a))};\n`)
    .join("");
  return `${jsDoc([m.tool.description], indent)}${indent}${m.method}(args: {\n${fields}${indent}}): ${promised(returnType(m.tool))};\n`;
}

function skillKeys(skills: Skill[]): Map<string, Skill> {
  const out = new Map<string, Skill>();
  for (const s of skills) {
    const key = camelCase(s.name);
    if (!out.has(key)) out.set(key, s);
  }
  return out;
}

function renderDeclarations(methods: SdkMethod[], skills: Skill[], throwOnFailure: boolean): string {
  const promised = (type: string) => (throwOnFailure ? `Promise<${type}>` : `Promise<Result<${type}>>`);
  const byObject = new Map<string, SdkMethod[]>();
  for (const m of methods) {
    const list = byObject.get(m.object) ?? [];
    list.push(m);
    byObject.set(m.object, list);
  }
  // Named objects first, the catch-all `tools` last.
  const objects = [...byObject.keys()].sort(
    (a, b) => Number(a === FALLBACK_OBJECT) - Number(b === FALLBACK_OBJECT),
  );

  const blocks: string[] = [];
  for (const object of objects) {
    const body = byObject.get(object)!.map((m) => declareMethod(m, "  ", promised)).join("");
    blocks.push(`declare const ${object}: {\n${body}};`);
  }

  if (skills.length > 0) {
    const entries = [...skillKeys(skills)]
      .map(([key, s]) => `${jsDoc([s.description], "  ")}  ${key}: Skill;\n`)
      .join("");
    blocks.push(
      [
        "interface Skill {",
        "  readonly name: string;",
        "  readonly description: string;",
        "  /** Directory holding SKILL.md and any files it references. */",
        "  readonly dir: string;",
        "  /** Load the skill's full instructions. `args` fills $ARGUMENTS / $0, $1 … */",
        "  load(args?: string | string[]): Promise<string>;",
        "}",
        "",
        "/** Playbooks for specific tasks — `await skills.<name>.load()` and follow what it returns. */",
        `declare const skills: {\n${entries}};`,
      ].join("\n"),
    );
  }

  blocks.push(
    [
      "/** Kept between runs — stash anything you want to use in a later run. */",
      "declare const state: Record<string, any>;",
      "",
      ...(throwOnFailure
        ? ["/** What a failed tool call throws. */"]
        : [
            "/**",
            " * What every tool method resolves to. A tool that fails does NOT throw:",
            " * check `ok`. (Reading `.value` of a failed result throws its ToolError.)",
            " */",
            "type Result<T> = { ok: true; value: T } | { ok: false; error: string };",
            "",
            "/** Thrown when `.value` is read from a failed Result. */",
          ]),
      "declare class ToolError extends Error {",
      "  /** SDK path of the tool, e.g. \"fs.read\". */",
      "  readonly tool: string;",
      "  /** What the tool reported. */",
      "  readonly output: string;",
      "}",
    ].join("\n"),
  );

  return blocks.join("\n\n");
}

// ============================================================================
// Runtime
// ============================================================================

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function coerce(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

/** Can this argument take an object as its value (so a lone object is the argument, not named args)? */
function takesObject(arg: ToolDefinition["arguments"][number] | undefined): boolean {
  if (!arg) return false;
  const type = argumentSchema(arg).type;
  return type !== "string" && type !== "number" && type !== "integer" && type !== "boolean" && type !== "array";
}

/**
 * Map what the code passed (positional, or one object of named arguments)
 * onto the tool's declared arguments: `args` in the string form every tool
 * understands, `input` as the typed values.
 */
export function mapArguments(
  m: SdkMethod,
  callArgs: unknown[],
): { args: Record<string, string>; input: Record<string, unknown> } {
  const declared = m.tool.arguments;
  const usage = usageOf(m);
  const given: Record<string, unknown> = {};
  const first = callArgs[0];

  // One plain object whose keys are all argument names is named arguments.
  // Any other lone object is the first argument itself when that argument
  // can be an object (or is the only one — it is stringified), and a
  // mistake otherwise.
  const lone = callArgs.length === 1 && isPlainObject(first);
  const keys = lone ? Object.keys(first as object) : [];
  const allDeclared = keys.every((k) => declared.some((a) => a.name === k));
  const named = lone && allDeclared && (keys.length > 0 || !takesObject(declared[0]));

  if (named) {
    Object.assign(given, first);
  } else if (lone && !takesObject(declared[0]) && declared.length !== 1) {
    const unknown = keys.find((k) => !declared.some((a) => a.name === k));
    throw new TypeError(`Unknown argument "${unknown}" — usage: ${usage}`);
  } else {
    if (callArgs.length > declared.length) {
      throw new TypeError(`Too many arguments (${callArgs.length}) — usage: ${usage}`);
    }
    declared.forEach((a, i) => {
      given[a.name] = callArgs[i];
    });
  }

  const args: Record<string, string> = {};
  const input: Record<string, unknown> = {};
  for (const a of declared) {
    const value = given[a.name];
    const text = coerce(value);
    if (text === undefined) {
      if (!a.optional) throw new TypeError(`Missing required argument "${a.name}" — usage: ${usage}`);
      continue;
    }
    const schema = argumentSchema(a);
    const problem = typeMismatch(schema, value);
    if (problem) {
      throw new TypeError(`Argument "${a.name}" ${problem}, got ${JSON.stringify(value)?.slice(0, 60)} — usage: ${usage}`);
    }
    args[a.name] = text;
    input[a.name] = typedValue(schema, value);
  }
  return { args, input };
}

/** The string form of `mapArguments` — what a tool's `execute` receives as `args`. */
export function toToolArgs(m: SdkMethod, callArgs: unknown[]): Record<string, string> {
  return mapArguments(m, callArgs).args;
}

/** An object whose unknown properties throw, naming what does exist. */
function strictObject(name: string, members: Record<string, unknown>): object {
  return new Proxy(Object.freeze(members), {
    get(target, prop, receiver) {
      if (typeof prop === "symbol" || prop in target || prop === "then" || prop === "toJSON") {
        return Reflect.get(target, prop, receiver);
      }
      const available = Object.keys(target).map((k) => `${name}.${k}`).join(", ");
      throw new TypeError(`${name}.${prop} does not exist. Available: ${available || "(nothing)"}`);
    },
  });
}

function skillArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  if (Array.isArray(args)) {
    return args.map((a) => String(a)).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
  }
  return String(args);
}

function bind(
  methods: SdkMethod[],
  skills: Skill[],
  invoke: SdkInvoke,
  background: SdkBackground | undefined,
  throwOnFailure: boolean,
): Record<string, unknown> {
  const objects: Record<string, Record<string, unknown>> = {};
  for (const m of methods) {
    const path = `${m.object}.${m.method}`;
    const fn = (...callArgs: unknown[]): Promise<unknown> => {
      const p = (async () => {
        const { args, input } = mapArguments(m, callArgs);
        const outcome = await invoke(m.tool.name, args, { input });
        return throwOnFailure ? unwrapOutcome(path, outcome) : toResult(path, outcome);
      })();
      // A call the code forgot to await must not become an unhandled rejection.
      p.catch(() => {});
      return p;
    };
    Object.defineProperty(fn, "name", { value: m.method });
    if (background) {
      // Arguments are checked now, so a bad call fails where it was written.
      Object.defineProperty(fn, "start", {
        value: (...callArgs: unknown[]) => {
          const { args, input } = mapArguments(m, callArgs);
          return background(m, args, input);
        },
      });
    }
    (objects[m.object] ??= {})[m.method] = fn;
  }

  // `tools` always exists, and reaches every tool by its registered name —
  // also the ones declared elsewhere — so a tool loaded mid-run is callable
  // whatever `sdk` path it chose.
  const all = (objects[FALLBACK_OBJECT] ??= {});
  for (const m of methods) {
    const alias = toIdentifier(m.tool.name);
    if (!(alias in all)) {
      Object.defineProperty(all, alias, { value: objects[m.object]![m.method], enumerable: false });
    }
  }

  const globals: Record<string, unknown> = {};
  for (const [name, members] of Object.entries(objects)) {
    globals[name] = strictObject(name, members);
  }

  if (skills.length > 0) {
    const members: Record<string, unknown> = {};
    for (const [key, s] of skillKeys(skills)) {
      const skill = Object.freeze({
        name: s.name,
        description: s.description,
        dir: s.dir,
        load: async (args?: unknown) => applySkillSubstitutions(s.body, skillArgs(args)),
      });
      members[key] = skill;
      // `skills["deploy-app"]` works too.
      if (!(s.name in members)) members[s.name] = skill;
    }
    globals.skills = strictObject("skills", members);
  }

  globals.ToolError = ToolError;
  return globals;
}

// ============================================================================
// buildSdk
// ============================================================================

/**
 * Build the SDK for a set of tools and skills.
 *
 * @example
 * ```ts
 * const sdk = buildSdk(primitiveTools(), skills);
 * console.log(sdk.declarations);          // what the model reads
 * const { fs } = sdk.bind(invoke) as any; // what the code runs against
 * await fs.read("README.md");
 * ```
 */
export function buildSdk(
  tools: ToolDefinition[],
  skills: Skill[] = [],
  options: BuildSdkOptions = {},
): Sdk {
  const methods = placeTools(tools, new Set(options.exclude ?? []));
  const throwOnFailure = options.throwOnFailure ?? false;
  return {
    methods,
    skills,
    declarations: renderDeclarations(methods, skills, throwOnFailure),
    bind: (invoke, background) => bind(methods, skills, invoke, background, throwOnFailure),
  };
}
