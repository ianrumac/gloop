import { test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadRebootSession } from "./session.ts";

let originalCwd: string;
let dir: string;
beforeEach(() => {
  originalCwd = process.cwd();
  dir = mkdtempSync(join(tmpdir(), "gloop-session-audit-"));
  mkdirSync(join(dir, ".gloop"));
  process.chdir(dir);
});
afterEach(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});

const pointer = () => join(dir, ".gloop", "reboot_session.json");

test("a reboot pointer that is not valid JSON is deleted, not left behind", async () => {
  writeFileSync(pointer(), "{ not json");
  expect(await loadRebootSession()).toBeNull();
  expect(existsSync(pointer())).toBe(false);
});

test("a reboot pointer holding JSON null is deleted and ignored", async () => {
  writeFileSync(pointer(), "null");
  expect(await loadRebootSession()).toBeNull();
  expect(existsSync(pointer())).toBe(false);
});
