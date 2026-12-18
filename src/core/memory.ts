import { createFileMemory } from "@hypen-space/gloop-loop";
import { join } from "path";

const MEMORY_DIR = ".gloop";
const MEMORY_FILE = "memory.md";

function getMemoryPath(): string {
  return join(process.cwd(), MEMORY_DIR, MEMORY_FILE);
}

export async function ensureGloopDir(): Promise<void> {
  await Bun.$`mkdir -p ${join(process.cwd(), MEMORY_DIR, "tools")}`.quiet();
}

export async function readMemory(): Promise<string> {
  try {
    const file = Bun.file(getMemoryPath());
    if (await file.exists()) {
      return await file.text();
    }
    return "";
  } catch (_: unknown) {
    // Unreadable memory file — treat as empty
    return "";
  }
}

export { compactMemoryEntry } from "@hypen-space/gloop-loop";
const shared = createFileMemory();
export const appendMemory = shared.remember;
export const removeMemory = shared.forget;
