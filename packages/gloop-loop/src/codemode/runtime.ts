export interface RunCodeResult {
  ok: boolean;
  /** Console output followed by the returned value — or the error. */
  output: string;
  /** The value thrown, when `ok` is false. */
  error?: unknown;
}

export interface LocalRuntime {
  runCode: typeof import("./run.js").runCode;
  supportsTypeScript(): boolean;
  jobLanes: typeof import("./run.js").jobLanes;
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
