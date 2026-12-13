import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "fs";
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
    const n = await copyDirFiltered(src, join(root, "dest"));
    expect(n).toBe(2);
    expect(new Uint8Array(readFileSync(join(root, "dest", "public", "img.png")))).toEqual(bytes);
    expect(readFileSync(join(root, "dest", "a.ts"), "utf8")).toBe("export const a = 1;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
