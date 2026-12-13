import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { appendMemory, readMemory, removeMemory } from "./memory.ts";

let originalCwd: string;
let dir: string;
beforeEach(() => {
  originalCwd = process.cwd();
  dir = mkdtempSync(join(tmpdir(), "gloop-memory-audit-"));
  process.chdir(dir);
});
afterEach(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});

// "İ".toLowerCase() is two code units, so indexes into the lowercased text
// do not line up with the original text after it.
test("Forget removes exactly the matched note when earlier text changes length when lowercased", async () => {
  await appendMemory("User lives in İzmir");
  await appendMemory("User prefers tabs");
  await appendMemory("Project uses bun");
  await removeMemory("user prefers TABS");
  expect(await readMemory()).toBe("User lives in İzmir\n\nProject uses bun");
});

test("Forget with blank content leaves memory alone", async () => {
  await appendMemory("keep me");
  await removeMemory("   ");
  expect(await readMemory()).toBe("keep me");
});
