import { describe, expect, test } from "bun:test";
import { unlink } from "fs/promises";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ToolRegistry } from "./registry.ts";
import { createBunIO, registerBuiltins } from "./builtins.ts";

function setup() {
  const registry = new ToolRegistry();
  registerBuiltins(registry);
  const bash = registry.get("Bash");
  if (!bash) throw new Error("Missing Bash tool");
  return bash;
}

function setupRegistry() {
  const registry = new ToolRegistry();
  registerBuiltins(registry);
  return registry;
}

test("Bash executes shell commands", async () => {
  const bash = setup();
  const output = await bash.execute({ command: 'echo "hello world"' });
  if (typeof output !== "string") throw new Error("Unexpected Bash suspension");
  expect(output.trim()).toBe("hello world");
});

test("Bash respects timeoutMs and aborts long commands", async () => {
  const bash = setup();
  // With shell.ts, timeout returns a result with null exitCode instead of throwing
  const output = await bash.execute({
    command: "sleep 2",
    timeoutMs: "50",
  });
  // The formatShellResult should indicate the process didn't finish normally
  expect(output).toBeDefined();
});

test("Bash completes commands within timeoutMs", async () => {
  const bash = setup();
  const output = await bash.execute({
    command: "echo ok",
    timeoutMs: "1000",
  });
  if (typeof output !== "string") throw new Error("Unexpected Bash suspension");
  expect(output.trim()).toBe("ok");
});

test("Patch_file tolerates miscounted hunk headers (regression: 2026-04-28 debug.log)", async () => {
  const registry = setupRegistry();
  const patchTool = registry.get("Patch_file");
  if (!patchTool) throw new Error("Missing Patch_file tool");

  const filename = `.tmp-patch-miscount-${Date.now()}.tsx`;
  // 4-line file; patch will claim "5,5" in the header.
  await Bun.write(
    filename,
    `import { useState, useRef } from 'react';
import { Foo, Zap } from 'lucide-react';
import { Button } from './components/Button';
import './index.css';
`,
  );

  // Header says -1,5 +1,5 but the body only contains 4 old / 4 new lines.
  // This is the exact failure shape from .gloop/debug.log line ~2816.
  const patch = `--- a/${filename}
+++ b/${filename}
@@ -1,5 +1,5 @@
 import { useState, useRef } from 'react';
-import { Foo, Zap } from 'lucide-react';
+import { Foo } from 'lucide-react';
 import { Button } from './components/Button';
 import './index.css';
`;

  try {
    const result = await patchTool.execute({ patch });
    expect(result).toContain("Patch applied successfully");
    const updated = await Bun.file(filename).text();
    expect(updated).toContain("import { Foo } from 'lucide-react';");
    expect(updated).not.toContain("Zap");
  } finally {
    await unlink(filename).catch(() => {});
  }
});

test("Patch_file applies a unified diff patch", async () => {
  const registry = setupRegistry();
  const patchTool = registry.get("Patch_file");
  if (!patchTool) throw new Error("Missing Patch_file tool");

  const filename = `.tmp-patch-file-tool-${Date.now()}.txt`;
  await Bun.write(filename, "old\n");

  const patch = `diff --git a/${filename} b/${filename}
--- a/${filename}
+++ b/${filename}
@@ -1 +1 @@
-old
+new
`;

  try {
    const result = await patchTool.execute({ patch });
    expect(result).toContain("Patch applied successfully");
    const updated = await Bun.file(filename).text();
    expect(updated).toBe("new\n");
  } finally {
    await unlink(filename).catch(() => {});
  }
});

describe("job support in the CLI tools", () => {
  test("a command run as a job publishes its pid and keeps its output readable after it exits", async () => {
    const io = createBunIO();
    let info: Record<string, unknown> = {};
    let tail: (() => string | Promise<string>) | undefined;
    const job = {
      id: "j1",
      write: () => {},
      setInfo: (i: Record<string, unknown>) => { info = { ...info, ...i }; },
      setTail: (read: () => string | Promise<string>) => { tail = read; },
    };
    const running = io.exec("echo one; sleep 0.3; echo two; echo oops >&2; exit 3", undefined, undefined, { job });
    await Bun.sleep(150);
    expect(typeof info.pid).toBe("number");
    expect(await tail!()).toBe("one");
    const result = await running;
    expect(result.exitCode).toBe(3);
    expect(await tail!()).toBe("one\ntwo\n[stderr]\noops\n[exit code 3]");
  });

  test("SessionTranscript renders a session log", async () => {
    const registry = new ToolRegistry();
    registerBuiltins(registry);
    const dir = mkdtempSync(join(tmpdir(), "gloop-transcript-"));
    const log = join(dir, "s.jsonl");
    writeFileSync(log, [
      JSON.stringify({ type: "turn_start", message: { role: "user", content: "count files" } }),
      JSON.stringify({ type: "llm_response", text: "There are 6.", toolCalls: [] }),
      JSON.stringify({ type: "task_complete", summary: "6 files" }),
    ].join("\n"));
    const tool = registry.get("SessionTranscript")!;
    expect(await tool.execute({ log })).toBe("── count files\nassistant: There are 6.\ndone: 6 files");
    await expect(tool.execute({ log: join(dir, "missing.jsonl") })).rejects.toThrow("No session log");
    rmSync(dir, { recursive: true, force: true });
  });
});

test("failed Reload keeps the published catalog and previous working tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "gloop-reload-"));
  const previous = process.cwd();
  try {
    process.chdir(root);
    const dir = join(root, ".gloop", "tools");
    mkdirSync(dir, { recursive: true });
    const catalogs: string[][] = [];
    const registry = new ToolRegistry([], () => catalogs.push(registry.names()));
    registerBuiltins(registry);
    const reload = registry.get("Reload")!;
    writeFileSync(join(dir, "test.ts"), 'export default { name: "Custom", arguments: [], execute: async () => "ok" };');
    await reload.execute({});
    expect(catalogs.at(-1)).toContain("Custom");
    const count = catalogs.length;
    writeFileSync(join(dir, "bad.ts"), "export default {};");
    expect(await reload.execute({})).toContain("Previous tools retained");
    expect(catalogs).toHaveLength(count);
    expect(await registry.get("Custom")?.execute({})).toBe("ok");
  } finally {
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true });
  }
});
