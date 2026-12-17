import {
  copyFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The shell holds append-mode descriptors. Rotate in place so the next
// write starts at offset zero, even when gloop itself has already exited.
const ROTATE_BYTES = 16 * 1024 * 1024;
const TTL_MS = 24 * 60 * 60 * 1000;
const MARK = ".gloop-detached";
let lastSweep = 0;

export function rotateLogs(dir: string, limit = ROTATE_BYTES) {
  for (const name of ["stdout.log", "stderr.log"]) {
    const path = join(dir, name);
    try {
      const file = lstatSync(path);
      if (!file.isFile() || file.size < limit) continue;
      copyFileSync(path, path + ".previous");
      truncateSync(path, 0);
    } catch {
      /* command exited or log already removed */
    }
  }
}

function alive(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function sweepShellLogs(now = Date.now()) {
  if (now - lastSweep < 3600000) return;
  lastSweep = now;
  const root = tmpdir();
  for (const item of readdirSync(root, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^gloop-bash-[a-z0-9]+$/i.test(item.name)) continue;
    const dir = join(root, item.name);
    const marker = join(dir, MARK);
    try {
      if (now - lstatSync(marker).mtimeMs < TTL_MS) continue;
      const pid = Number(readFileSync(marker, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 1 && !alive(pid)) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* not a detached log, or already removed */
    }
  }
}

export function monitorDetached(dir: string, pid: number) {
  writeFileSync(join(dir, MARK), String(pid));
  Bun.spawn([process.execPath, "--no-env-file", import.meta.path, dir, String(pid)], {
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  }).unref();
}

if (import.meta.main) {
  const dir = process.argv[2]!;
  const pid = Number(process.argv[3]);
  while (pid > 1 && existsSync(join(dir, MARK)) && alive(pid)) {
    rotateLogs(dir);
    await Bun.sleep(1000);
  }
}
