import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// bin/index.ts and headless.ts call enableDebug() before ensureGloopDir(),
// so on a project with no .gloop/ yet `gloop --debug` must not crash.
test("enableDebug works in a directory without .gloop/", () => {
  const dir = mkdtempSync(join(tmpdir(), "gloop-debug-audit-"));
  try {
    const proc = Bun.spawnSync(
      ["bun", "-e", `import { enableDebug, debugLog } from ${JSON.stringify(join(import.meta.dirname, "debug.ts"))}; enableDebug(); debugLog("X", "y");`],
      { cwd: dir, stderr: "pipe", stdout: "pipe" },
    );
    expect(proc.stderr.toString()).not.toContain("ENOENT");
    expect(proc.exitCode).toBe(0);
    expect(existsSync(join(dir, ".gloop", "debug.log"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
