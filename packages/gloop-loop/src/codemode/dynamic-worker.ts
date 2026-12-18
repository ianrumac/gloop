import type { CodeExecutor, ExecutorSdk, RunCodeResult } from "./index.js";
import { raceAbort } from "../core/abort.js";

/** Structural subset of Cloudflare's WorkerLoader. No runtime or Node dependencies. */
export interface DynamicWorkerLoader {
  load(code: {
    compatibilityDate: string;
    mainModule: string;
    modules: Record<string, string>;
    globalOutbound: null;
    limits?: { cpuMs: number };
  }): { getEntrypoint(): unknown };
}

interface Entrypoint {
  run(invoke: ExecutorSdk["invoke"]): Promise<RunCodeResult> & { [Symbol.dispose]?: () => void };
}

/**
 * Each snippet gets a fresh isolate, no inherited bindings and no network.
 * Pass only an RPC function, never the parent's env, registry or tool objects.
 */
export function createDynamicWorkerExecutor(
  loader: DynamicWorkerLoader,
  options: { compatibilityDate?: string; cpuMs?: number } = {},
): CodeExecutor {
  return async (code, sdk) => {
    sdk.signal.throwIfAborted();
    const cpuMs = options.cpuMs ?? sdk.timeoutMs;
    const worker = loader.load({
      compatibilityDate: options.compatibilityDate ?? "2026-06-01",
      globalOutbound: null,
      mainModule: "run.js",
      modules: { "run.js": workerModule(code, sdk.methods) },
      ...(cpuMs > 0 && { limits: { cpuMs } }),
    });
    const entry = worker.getEntrypoint() as Entrypoint;
    const request = entry.run(async (path, args) => {
      // Send ordinary errors as data. A suspension has already revoked this
      // run and must not escape to the runtime as an uncaught RPC exception.
      try {
        if (typeof path !== "string") throw new TypeError("Expected an SDK path");
        return { value: structuredClone(await sdk.invoke(path, structuredClone(args))) };
      } catch (error) {
        return { error: sdk.signal.aborted ? "Code run ended" : String(error) };
      }
    });
    try {
      // Some transports leave the response pending after the remote caller
      // disconnects. Stop waiting even when no cancellation hook is provided.
      const result = await raceAbort(sdk.signal, request);
      if (typeof result?.ok !== "boolean" || typeof result.output !== "string") {
        throw new TypeError("Invalid response from code worker");
      }
      return { ok: result.ok, output: result.output };
    } finally {
      if (sdk.signal.aborted) request[Symbol.dispose]?.();
    }
  };
}

function workerModule(code: string, methods: readonly string[]): string {
  const namespaces = new Set(["tools", ...methods.map((path) => path.split(".")[0]!)]);
  // The generated module is loaded only inside the child isolate.
  const globals = [...namespaces]
    .map((name) => `globalThis[${JSON.stringify(name)}] = namespace(${JSON.stringify(name)});`)
    .join("\n");
  return `import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint {
  async run(invoke) {
    const namespace = name => new Proxy(Object.create(null), {
      get(_, key) {
        if (typeof key !== "string" || key === "then") return;
        return async (...args) => {
          const response = await invoke(name + "." + key, args);
          if ("error" in response) throw new Error(response.error);
          return response.value;
        };
      }
    });
    ${globals}
    const lines = [];
    const format = v => typeof v === "string" ? v : JSON.stringify(v) ?? String(v);
    const write = (...values) => lines.push(values.map(format).join(" "));
    const console = { log: write, info: write, warn: write, error: write, debug: write };
    try {
      const value = await (async () => {
${code}
      })();
      if (value !== undefined) write(value);
      return { ok: true, output: lines.join("\\n") || "(no output)" };
    } catch (error) {
      lines.push(String(error));
      return { ok: false, output: lines.join("\\n") };
    }
  }
}`;
}
