import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { copyDirFiltered } from "./self-copy.ts";

// The repo ships binaries (lander/public/og-image.png); --clone must copy
// them byte-for-byte, not through a UTF-8 decode.
test("copyDirFiltered copies binary files unchanged", async () => {
  const root = mkdtempSync(join(tmpdir(), "gloop-selfcopy-audit-"));
  try {
    const src = join(root, "src");
    mkdirSync(join(src, "public"), { recursive: true });
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
    writeFileSync(join(src, "public", "img.png"), bytes);
    writeFileSync(join(src, "a.ts"), "export const a = 1;\n");
    for (const local of [".env", ".env.local", ".npmrc", ".secret.ts", "debug.log", "a.ts.bak"]) {
      writeFileSync(join(src, "public", local), "dummy");
    }
    const n = await copyDirFiltered(src, join(root, "dest"));
    expect(n).toBe(2);
    expect(new Uint8Array(readFileSync(join(root, "dest", "public", "img.png")))).toEqual(bytes);
    expect(readFileSync(join(root, "dest", "a.ts"), "utf8")).toBe("export const a = 1;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clone excludes machine-local files and resolves the fork's engine on reboot", async () => {
  const { ensureSelfCopy } = await import("./self-copy.ts");
  const root = mkdtempSync(join(tmpdir(), "gloop-clone-"));
  try {
    await ensureSelfCopy(root);
    const fork = join(root, ".gloop", "src");
    for (const local of [".env", ".env.local", ".npmrc", "memory.md", "lander", "tests", "packages/gloop-loop/dist"]) {
      expect(existsSync(join(fork, local))).toBe(false);
    }
    const engine = join(fork, "packages/gloop-loop/src/index.ts");
    const entry = join(fork, "bin/index.ts");
    writeFileSync(engine, readFileSync(engine, "utf8") + '\nexport const marker = "fork";\n');
    writeFileSync(entry, `
      import { AgentLoop, marker } from "@hypen-space/gloop-loop";
      console.log("initial", AgentLoop.name, marker);
      await Bun.write(import.meta.path, 'import { marker } from "@hypen-space/gloop-loop"; console.log("rebooted", marker)');
      process.exit(75);
    `);
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "launcher.ts"), "--clone"],
      { cwd: root, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(proc.stdout).text();
    expect(await new Response(proc.stderr).text()).toBe("");
    expect(await proc.exited).toBe(0);
    expect(output).toContain("initial AgentLoop fork");
    expect(output).toContain("rebooted fork");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15000);
