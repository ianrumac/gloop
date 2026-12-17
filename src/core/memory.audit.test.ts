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
  expect(await readMemory()).toBe("User lives in İzmir\nProject uses bun");
});

test("Forget with blank content leaves memory alone", async () => {
  await appendMemory("keep me");
  await removeMemory("   ");
  expect(await readMemory()).toBe("keep me");
});

test("Forget removes the whole entry containing the query, not just the matched words", async () => {
  await appendMemory("line with keyword foo inside");
  await appendMemory("clean line");
  await removeMemory("FOO");
  expect(await readMemory()).toBe("clean line");
});

test("Forget removes every entry containing the query", async () => {
  await appendMemory("uses npm for installs");
  await appendMemory("keep me");
  await appendMemory("NPM registry is private");
  await removeMemory("npm");
  expect(await readMemory()).toBe("keep me");
});

test("Forget with no matching entry leaves memory unchanged", async () => {
  await appendMemory("alpha\n\nbeta");
  await removeMemory("gamma");
  expect(await readMemory()).toBe("alpha\n\nbeta");
});

test("concurrent writers in the CLI and subprocesses keep every note", async () => {
  const script = `import { appendMemory } from ${JSON.stringify(join(import.meta.dir, "memory.ts"))};
    await appendMemory(process.argv.at(-1));`;
  const children = Array.from({length: 4}, (_, i) =>
    Bun.spawn([process.execPath, "--no-env-file", "-e", script, `child-${i}`], { cwd: dir }));
  await Promise.all(Array.from({length: 12}, (_, i) => appendMemory(`parent-${i}`)));
  expect(await Promise.all(children.map(child => child.exited))).toEqual([0,0,0,0]);
  expect(new Set((await readMemory()).split("\n")).size).toBe(16);
});
