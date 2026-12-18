/** Copy only runtime sources into the project-local self-modifying fork. */
import { existsSync, readdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";

const excludeDirs = new Set(["node_modules", "dist", "build", "out", "coverage", "test", "tests", "benchmarks"]);

function shouldExclude(name: string, isDir: boolean): boolean {
  if (name.startsWith(".")) return true;
  if (isDir) return excludeDirs.has(name);
  return /\.(test|spec)\.tsx?$/.test(name) || !/\.(tsx?|html|css|png)$/.test(name);
}

export async function copyDirFiltered(src: string, dest: string): Promise<number> {
  await mkdir(dest, { recursive: true });
  let count = 0;

  const entries = readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (shouldExclude(entry.name, entry.isDirectory())) continue;

    const srcPath = join(src, entry.name);
    const destPath = join(dest, entry.name);

    if (entry.isDirectory()) {
      count += await copyDirFiltered(srcPath, destPath);
    } else if (entry.isFile()) {
      // Copy bytes, not text: the tree holds binaries (images).
      await Bun.write(destPath, Bun.file(srcPath));
      count++;
    }
  }
  return count;
}

export async function ensureSelfCopy(project = process.cwd()) {
  const srcDir = join(project, ".gloop", "src");
  if (existsSync(srcDir)) return;
  const source = resolve(import.meta.dirname, "..");
  console.log("Copying gloop source into .gloop/src/ for self-modification...");
  await mkdir(join(project, ".gloop"), { recursive: true });
  const stage = await mkdtemp(srcDir + "-");
  let copied = 0;
  try {
    for (const dir of ["bin", "components", "src", "types", "packages/gloop-loop/src"]) {
      copied += await copyDirFiltered(join(source, dir), join(stage, dir));
    }
    for (const file of ["package.json", "tsconfig.json", "packages/gloop-loop/package.json"]) {
      await Bun.write(join(stage, file), Bun.file(join(source, file)));
      copied++;
    }

    // Share installed dependencies but resolve the workspace package to
    // this fork. Relative links still work after publishing the staged tree.
    const dest = join(stage, "node_modules");
    await mkdir(join(dest, "@hypen-space"), { recursive: true });
    symlinkSync("../../packages/gloop-loop", join(dest, "@hypen-space/gloop-loop"), "dir");
    const manifest = await Bun.file(join(source, "package.json")).json();
    for (const name of Object.keys(manifest.dependencies)) {
      if (name === "@hypen-space/gloop-loop") continue;
      await mkdir(dirname(join(dest, name)), { recursive: true });
      symlinkSync(join(source, "node_modules", name), join(dest, name), "dir");
    }
    const deps = "packages/gloop-loop/node_modules";
    if (existsSync(join(source, deps))) symlinkSync(join(source, deps), join(stage, deps), "dir");
    await rename(stage, srcDir);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  console.log(`Copied ${copied} files to .gloop/src/`);
  console.log("Use Reboot to reload changes.");
}
