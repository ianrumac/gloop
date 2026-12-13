import { test, expect } from "bun:test";
import { join } from "path";

const launcher = join(import.meta.dirname, "launcher.ts");

// The top-level help points at `gloop graph --help`; that must reach the
// graph subcommand rather than print the top-level help again.
test("gloop graph --help prints the graph help", () => {
  for (const flag of ["--help", "-h"]) {
    const proc = Bun.spawnSync(["bun", launcher, "graph", flag], { stdout: "pipe", stderr: "pipe" });
    const out = proc.stdout.toString();
    expect(proc.exitCode).toBe(0);
    expect(out).toContain("gloop graph — show a session's event log as a graph.");
    expect(out).not.toContain("SAFETY OPTIONS");
  }
});

test("gloop --help still prints the top-level help", () => {
  const proc = Bun.spawnSync(["bun", launcher, "--help"], { stdout: "pipe", stderr: "pipe" });
  expect(proc.exitCode).toBe(0);
  expect(proc.stdout.toString()).toContain("SAFETY OPTIONS");
});
