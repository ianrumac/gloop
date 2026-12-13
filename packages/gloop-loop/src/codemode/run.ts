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
  // Bun reports one problem as a single message object, several as `errors`.
  const nested = (err as { errors?: unknown[] })?.errors;
  const errors = Array.isArray(nested) && nested.length > 0 ? nested : [err];
  return errors
    .map((e) => {
      const pos = (e as { position?: { line?: number; lineText?: string } } | null)?.position;
      const message = (e as { message?: string } | null)?.message ?? String(e);
      // Line 1 of the wrapped source is the function header.
      const line = pos?.line !== undefined
        ? ` (line ${pos.line - 1}${pos.lineText ? `: ${pos.lineText.trim().slice(0, 120)}` : ""})`
        : "";
      const hint = /unterminated string/i.test(message)
        ? " — a quoted string contains a raw line break; write the newline as \\n or use a template literal"
        : "";
      return `${message}${line}${hint}`;
    })
    .join("\n");
}

function compileBody(body: string, names: string[]): (...args: unknown[]) => Promise<unknown> {
  const wrapped = `async function ${MAIN}() {\n${body}\n}`;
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

/** Lines a trailing expression may span when looking for it. */
const MAX_TAIL_LINES = 400;
/** A line starting like this continues the previous one — never a statement of its own. */
const CONTINUATION_RE = /^\s*(?:[+\-*/%.,?:&|^<>=]|\binstanceof\b|\bin\b)/;
/** A line starting like this is only its own statement after a terminated line. */
const AMBIGUOUS_START_RE = /^\s*[(\[`]/;
const TERMINATED_RE = /[;{}]\s*$/;

/**
 * REPL behaviour: when the code ends in an expression statement, return its
 * value — so `await fs.read(p)` on the last line, or a body wrapped in an
 * un-returned `(async () => { … })()`, yields a result instead of nothing.
 *
 * Without a parser, this tries each line start (from the end) as the start
 * of the final statement and keeps the first split where
 * `…head; return (tail)` compiles.  Returns null when the code does not end
 * in an expression (a declaration, a block, an explicit `return`, …).
 */
function compileReturningTail(code: string, names: string[]): ((...args: unknown[]) => Promise<unknown>) | null {
  const lines = code.replace(/[\s;]+$/, "").split("\n");
  const first = Math.max(0, lines.length - MAX_TAIL_LINES);
  for (let i = lines.length - 1; i >= first; i--) {
    const line = lines[i]!;
    if (line.trim() === "" || CONTINUATION_RE.test(line)) continue;
    if (i > 0 && AMBIGUOUS_START_RE.test(line)) {
      let prev = i - 1;
      while (prev > 0 && lines[prev]!.trim() === "") prev--;
      if (lines[prev]!.trim() !== "" && !TERMINATED_RE.test(lines[prev]!)) continue;
    }
    const head = lines.slice(0, i).join("\n");
    const tail = lines.slice(i).join("\n");
    try {
      // The head must be complete on its own: after `for (…)` or `if (…)`
      // the last line is that statement's body, and returning from it
      // would end a loop on its first pass.
      compileBody(head, names);
      return compileBody(`${head}\nreturn (\n${tail}\n);`, names);
    } catch {
      /* not a statement boundary, or not an expression — try further up */
    }
  }
  return null;
}

const IMPORT_RE =
  /^\s*import\s+(?:type\s+)?(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\*\s*as\s+([A-Za-z_$][\w$]*)|\{([^}]*)\})?\s*from\s*(["'][^"']+["'])\s*;?\s*$/;
const BARE_IMPORT_RE = /^\s*import\s*(["'][^"']+["'])\s*;?\s*$/;

function rewriteImport(statement: string): string | null {
  // Type-only imports have no runtime form.
  if (/^\s*import\s+type\b/.test(statement)) return "";
  const bare = statement.match(BARE_IMPORT_RE);
  if (bare) return `await import(${bare[1]});`;
  const m = statement.match(IMPORT_RE);
  if (!m) return null;
  const [, def, ns, named, spec] = m;
  const out: string[] = [];
  if (def) out.push(`const ${def} = ((m) => m.default ?? m)(await import(${spec}));`);
  if (ns) out.push(`const ${ns} = await import(${spec});`);
  if (named !== undefined) {
    const fields = named
      .split(",")
      .map((f) => f.trim())
      .filter((f) => f && !/^type\s/.test(f))
      .map((f) => f.replace(/\s+as\s+/, ": "));
    if (fields.length > 0) out.push(`const { ${fields.join(", ")} } = await import(${spec});`);
  }
  return out.join(" ");
}

/**
 * Static `import` is not allowed in a function body, and models write it
 * anyway — turn the imports that open the code into dynamic imports.  Only
 * the leading run of import statements is touched, so an `import` line
 * inside a string further down (a file being written) is never rewritten.
 */
export function rewriteStaticImports(code: string): string {
  const lines = code.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const t = line.trim();
    if (t === "" || t.startsWith("//")) {
      out.push(line);
      i++;
      continue;
    }
    if (!/^import\b/.test(t)) break;
    // An import may span lines: `import {\n  a,\n  b\n} from "x";`
    let statement = line;
    let end = i;
    while (!/["']\s*;?\s*$/.test(statement) && end + 1 < lines.length && end - i < 20) {
      statement += " " + lines[++end]!.trim();
    }
    const rewritten = rewriteImport(statement);
    if (rewritten === null) break;
    // Keep the line count so error positions still match the code.
    out.push(rewritten, ...Array<string>(end - i).fill(""));
    i = end + 1;
  }
  return [...out, ...lines.slice(i)].join("\n");
}

/**
 * Import a Node built-in where there is one — `null` in a browser.  The
 * specifier is passed in (never a literal at the `import`) so bundlers for
 * the browser do not try to resolve it.
 */
export async function optionalNodeModule<T>(specifier: string): Promise<T | null> {
  try {
    return (await import(specifier)) as T;
  } catch {
    return null;
  }
}

let requireFn: unknown;
/** `require`, where the runtime has one (Node / Bun) — undefined in a browser. */
async function getRequire(): Promise<unknown> {
  if (requireFn === undefined) {
    const mod = await optionalNodeModule<{ createRequire: (from: string) => unknown }>("node:module");
    const cwd = (globalThis as { process?: { cwd?: () => string } }).process?.cwd?.() ?? "/";
    requireFn = mod ? mod.createRequire(`${cwd}/`) : null;
  }
  return requireFn ?? undefined;
}

function compile(source: string, names: string[]): (...args: unknown[]) => Promise<unknown> {
  const code = rewriteStaticImports(source);
  // Compile as written first, so a syntax error is reported against the code itself.
  const plain = compileBody(code, names);
  return compileReturningTail(code, names) ?? plain;
}

/**
 * `globalThis` / `global` as the code sees them: the run's own globals
 * first, the real global object behind them — so `globalThis.fs` is the SDK.
 */
function scopedGlobal(scope: Record<string, unknown>): object {
  return new Proxy(scope, {
    get: (target, prop) => (prop in target ? target[prop as string] : Reflect.get(globalThis, prop)),
    has: (target, prop) => prop in target || prop in globalThis,
  });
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

function makeConsole(
  lines: string[],
  route?: (line: string) => boolean,
): Record<string, (...args: unknown[]) => void> {
  const write = (prefix: string) => (...args: unknown[]) => {
    const line = prefix + args.map(formatValue).join(" ");
    // `route` may take the line (output of a background job goes to its log).
    if (!route?.(line)) lines.push(line);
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
  options: {
    /** Offered each console line first; return true to take it (it is then not part of the run's output). */
    routeLog?: (line: string) => boolean;
  } = {},
): Promise<RunCodeResult> {
  const lines: string[] = [];
  const require = await getRequire();
  const scope: Record<string, unknown> = {
    console: makeConsole(lines, options.routeLog),
    ...(require !== undefined && { require }),
    ...globals,
  };
  scope.globalThis = scope.global = scopedGlobal(scope);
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
        : "(no output — the code returned nothing. `return` a value or console.log to see results)",
    };
  } catch (err) {
    lines.push(describeError(err));
    return { ok: false, output: lines.join("\n"), error: err };
  }
}
