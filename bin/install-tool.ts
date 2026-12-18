/**
 * install-tool.ts — Shared tool installation logic.
 *
 * Fetch a tool from a URL or local path, write it to .gloop/tools/,
 * and reload the registry.
 */

import { join, basename } from "path";
import { existsSync, linkSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { mkdir } from "fs/promises";
import type { ToolRegistry } from "../src/tools/registry.ts";

/**
 * The file name a tool is saved under: the source's last path segment with
 * `.ts` appended if missing.  Null when there is nothing to name it after
 * (e.g. a bare host URL like `https://example.com/` or `/?file=x`), which
 * would otherwise be written as a nameless `.ts`.
 */
export function toolFileName(pathname: string): string | null {
  const name = basename(pathname);
  const stem = name.endsWith(".ts") ? name.slice(0, -3) : name;
  if (!stem || stem === "." || stem === "..") return null;
  return name.endsWith(".ts") ? name : `${name}.ts`;
}

export async function installTool(source: string, registry: ToolRegistry, signal?: AbortSignal): Promise<string> {
  const TOOLS_DIR = join(process.cwd(), ".gloop", "tools");

  let content: string;
  let filename: string | null;

  if (source.startsWith("http://") || source.startsWith("https://")) {
    // `pathname` excludes the query string and fragment.
    filename = toolFileName(new URL(source).pathname);
    if (!filename) {
      return `Cannot derive a tool file name from ${source}: the URL has no path segment to name it after. Use a URL that ends in the tool's file name (e.g. .../my-tool.ts).`;
    }
    const resp = await fetch(source, { signal });
    if (!resp.ok) return `Failed to fetch ${source}: ${resp.status} ${resp.statusText}`;
    content = await resp.text();
  } else {
    const resolved = source.startsWith("/") ? source : join(process.cwd(), source);
    if (!existsSync(resolved)) return `File not found: ${resolved}`;
    filename = toolFileName(resolved);
    if (!filename) return `Cannot derive a tool file name from ${source}`;
    content = await Bun.file(resolved).text();
  }

  await mkdir(TOOLS_DIR, { recursive: true });
  signal?.throwIfAborted();
  // Reload imports from the final path so relative imports and import.meta
  // work. Keep the previous inode until the whole catalog is accepted.
  const target = join(TOOLS_DIR, filename);
  const staging = join(TOOLS_DIR, `.${crypto.randomUUID()}.tmp`);
  const backup = staging + ".bak";
  let saved = false;
  let published = false;
  try {
    writeFileSync(staging, content, { flag: "wx" });
    if (existsSync(target)) {
      linkSync(target, backup);
      saved = true;
    }
    renameSync(staging, target);
    published = true;
    const reload = registry.get("Reload");
    let failed = false;
    const result = reload
      ? await reload.execute(
          {},
          {
            signal,
            deferCompletion: () => {
              failed = true;
            },
          },
        )
      : "";
    if (failed || typeof result !== "string") {
      return `Installation of ${filename} failed.\n${result}`;
    }
    published = false;
    return `Installed ${filename} to .gloop/tools/\n${result}`;
  } finally {
    if (published) {
      if (saved) renameSync(backup, target);
      else unlinkSync(target);
    } else if (saved) {
      unlinkSync(backup);
    }
    if (existsSync(staging)) unlinkSync(staging);
  }
}
