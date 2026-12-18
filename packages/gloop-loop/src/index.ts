// Node/Bun entry point. The portable engine never imports host IO.
export * from "./core.js";
export { AgentLoop } from "./agent.js";
import { localCode, runCode, supportsTypeScript } from "./codemode/run.js";
import { mkWorld as portableWorld } from "./core/core.js";
export { runCode, supportsTypeScript };
export function mkWorld(...args: Parameters<typeof portableWorld>): ReturnType<typeof portableWorld> {
  return { ...portableWorld(...args), localCode };
}
export { createNodeIO } from "./defaults/io.js";
export {
  createFileMemory,
  compactMemoryEntry,
  appendMemory,
  removeMemory,
  readMemory,
} from "./defaults/memory.js";
export type { FileMemory, FileMemoryOptions } from "./defaults/memory.js";
export { primitiveTools, registerBuiltins, formatShellResult } from "./tools/builtins.js";
export type { JsonlEventStore, JsonlEventStoreOptions } from "./defaults/jsonl-store.js";
export { createJsonlEventStore } from "./defaults/jsonl-store.js";
