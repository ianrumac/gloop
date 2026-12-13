/**
 * Code mode runner — execute a model-written snippet against a set of
 * globals and turn what it returned / logged into one string.
 *
 * The snippet is the body of an async function.  It runs IN-PROCESS: this
 * is a convenience layer over tools the agent can already call, not a
 * sandbox.  TypeScript syntax is stripped when the runtime can do it (Bun).
 */

export interface RunCodeResult {
  ok: boolean;
  /** Console output followed by the returned value — or the error. */
  output: string;
  /** The value thrown, when `ok` is false. */
  error?: unknown;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

const MAIN = "__gloop_main__";

interface BunTranspiler {
  transformSync(code: string): string;
}

let transpiler: BunTranspiler | null | undefined;

function getTranspiler(): BunTranspiler | null {
  if (transpiler !== undefined) return transpiler;
  const bun = (globalThis as { Bun?: { Transpiler?: new (o: { loader: string }) => BunTranspiler } }).Bun;
  try {
    transpiler = bun?.Transpiler ? new bun.Transpiler({ loader: "ts" }) : null;
  } catch {
    transpiler = null;
  }
  return transpiler;
}

/** Whether TypeScript syntax in snippets is stripped on this runtime. */
export function supportsTypeScript(): boolean {
  return getTranspiler() !== null;
}

function describeSyntaxError(err: unknown): string {
  const errors = (err as { errors?: unknown[] })?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    return errors
      .map((e) => {
        const pos = (e as { position?: { line?: number; lineText?: string } }).position;
        const message = (e as { message?: string }).message ?? String(e);
        // Line 1 of the wrapped source is the function header.
        const line = pos?.line !== undefined ? ` (line ${pos.line - 1}${pos.lineText ? `: ${pos.lineText.trim()}` : ""})` : "";
        return `${message}${line}`;
      })
      .join("\n");
  }
  return err instanceof Error ? err.message : String(err);
}

function compile(code: string, names: string[]): (...args: unknown[]) => Promise<unknown> {
  const wrapped = `async function ${MAIN}() {\n${code}\n}`;
  const ts = getTranspiler();
  let source = wrapped;
  if (ts) {
    try {
      source = ts.transformSync(wrapped);
    } catch (err) {
      throw new SyntaxError(describeSyntaxError(err));
    }
  }
  return new AsyncFunction(...names, `${source}\nreturn ${MAIN}();`);
}

/** Render a value for the model: strings as they are, everything else as JSON where possible. */
export function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  if (typeof value === "object" && value !== null) {
    try {
      const seen = new WeakSet<object>();
      const json = JSON.stringify(
        value,
        (_k, v) => {
          if (typeof v === "bigint") return `${v}n`;
          if (v instanceof Map) return Object.fromEntries(v);
          if (v instanceof Set) return [...v];
          if (typeof v === "object" && v !== null) {
            if (seen.has(v)) return "[Circular]";
            seen.add(v);
          }
          return v;
        },
        2,
      );
      if (json !== undefined) return json;
    } catch {
      /* fall through */
    }
  }
  return String(value);
}

function makeConsole(lines: string[]): Record<string, (...args: unknown[]) => void> {
  const write = (prefix: string) => (...args: unknown[]) => {
    lines.push(prefix + args.map(formatValue).join(" "));
  };
  return {
    log: write(""),
    info: write(""),
    debug: write(""),
    warn: write("[warn] "),
    error: write("[error] "),
  };
}

function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return `Thrown: ${formatValue(err)}`;
}

/**
 * Run `code` as the body of an async function with `globals` in scope.
 * Never throws: a syntax error or an exception from the code comes back as
 * `{ ok: false }` with the console output gathered so far.
 */
export async function runCode(
  code: string,
  globals: Record<string, unknown> = {},
): Promise<RunCodeResult> {
  const lines: string[] = [];
  const scope: Record<string, unknown> = { console: makeConsole(lines), ...globals };
  const names = Object.keys(scope);

  let fn: (...args: unknown[]) => Promise<unknown>;
  try {
    fn = compile(code, names);
  } catch (err) {
    return { ok: false, output: `${describeError(err)}\nThe code was not run.`, error: err };
  }

  try {
    const value = await fn(...names.map((n) => scope[n]));
    if (value !== undefined) lines.push(formatValue(value));
    return {
      ok: true,
      output: lines.length > 0
        ? lines.join("\n")
        : "(no output — `return` a value or console.log to see results)",
    };
  } catch (err) {
    lines.push(describeError(err));
    return { ok: false, output: lines.join("\n"), error: err };
  }
}
