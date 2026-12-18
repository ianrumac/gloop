import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function code(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}

// Local filesystem lease. Publish a populated directory in one rename.
// A live owner's non-empty directory cannot be replaced. Reapers only
// remove the specific token they checked, even if a successor won the race.
export function tryFileLock(path: string): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true });
  const token = process.pid + "-" + randomUUID();
  const temp = path + "." + token;
  mkdirSync(temp, { mode: 0o700 });
  let acquired = false;
  try {
    writeFileSync(join(temp, token), "");
    for (;;) {
      try {
        renameSync(temp, path);
        acquired = true;
        break;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(code(error) ?? "")) throw error;
      }
      try {
        const owners = readdirSync(path);
        if (!owners.length) continue;
        const owner = owners[0]!;
        const match = /^(\d+)-[a-f0-9-]{36}$/.exec(owner);
        if (owners.length !== 1 || !match) return;
        try {
          process.kill(Number(match[1]), 0);
          return;
        } catch (error) {
          if (code(error) !== "ESRCH") return;
        }
        unlinkSync(join(path, owner));
      } catch (error) {
        if (code(error) !== "ENOENT") throw error;
      }
    }
  } finally {
    if (!acquired) rmSync(temp, { recursive: true, force: true });
  }
  return () => {
    unlinkSync(join(path, token));
    try {
      rmdirSync(path);
    } catch (error) {
      // A successor may already own the directory or have released it.
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
    }
  };
}
