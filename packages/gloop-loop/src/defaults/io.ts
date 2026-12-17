/**
 * Default BuiltinIO — Node.js/Bun-compatible file I/O and shell execution.
 *
 * Uses `node:fs/promises` for files and `node:child_process` for shell commands.
 * Works out of the box on Node >= 18 and Bun.
 */

import { randomUUID } from "node:crypto";
import { decodeRange } from "../tools/builtins.js";
import { readFile, writeFile, mkdir, access, open, lstat, rename, unlink, link, chmod } from "node:fs/promises";
import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { dirname } from "node:path";
import type { BuiltinIO, ExecOptions, ShellResult } from "../tools/builtins.js";

const DEFAULT_TIMEOUT = 120_000; // 2 minutes
// Hard memory safety cap per stream.  What the model sees is capped much
// lower, centrally, by `maxToolOutputChars` (head + tail are kept there).
const MAX_BUFFER = 10 * 1024 * 1024;
// setTimeout fires at once (after a warning) for delays past 2^31-1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;
// After the shell exits, how long to wait for the pipes to drain.  A child it
// backgrounded (`server &`) inherits the pipes and keeps them open, so
// 'close' may never come; the shell's own output is at most a pipe buffer
// behind, which drains in far less than this.
const EXIT_GRACE_MS = 150;

export function createNodeIO(): BuiltinIO {
  return {
    async readFile(path: string): Promise<string> {
      return readFile(path, "utf-8");
    },

    async readRange(path, offset, length) {
      const file = await open(path, "r");
      try {
        const { size } = await file.stat();
        const bytes = new Uint8Array(Math.min(length, Math.max(0, size - offset)));
        const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
        return decodeRange(bytes.subarray(0, bytesRead), offset, size);
      } finally { await file.close(); }
    },
    removeFile: unlink,
    async replaceFile(path, content, original) {
      await mkdir(dirname(path), { recursive: true });
      const tmp = path + ".gloop-" + randomUUID();
      try {
        await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
        if (original === undefined) {
          await link(tmp, path); // fails atomically if another writer created the file
        } else {
          const info = await lstat(path);
          if (!info.isFile() || info.nlink > 1) throw new Error(`Cannot safely replace ${path}`);
          await chmod(tmp, info.mode & 0o777);
          if (await readFile(path, "utf8") !== original) throw new Error(`Patch conflict: ${path} changed`);
          await rename(tmp, path);
        }
      } finally { await unlink(tmp).catch(() => {}); }
    },

    async fileExists(path: string): Promise<boolean> {
      try {
        await access(path);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        return false;
      }
    },

    async writeFile(path: string, content: string): Promise<void> {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, "utf-8");
    },

    exec(command: string, timeoutMs?: number, signal?: AbortSignal, options?: ExecOptions): Promise<ShellResult> {
      const job = options?.job;
      // A background job runs until it exits or is cancelled — unless the
      // caller asked for a limit.
      const timeout = timeoutMs ?? (job ? 0 : DEFAULT_TIMEOUT);
      return new Promise((resolve) => {
        if (signal?.aborted) {
          resolve({ stdout: "", stderr: "[interrupted before start]", exitCode: 130, timedOut: false });
          return;
        }
        // The shell leads its own process group so a timeout or interrupt
        // kills everything it started — killing only `sh` would leave e.g.
        // `sleep` holding the pipes open and the call would not return.
        const proc = spawn("/bin/sh", ["-c", command], {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        if (proc.pid !== undefined) job?.setInfo({ pid: proc.pid });
        let stdout = "", stderr = "", note = "";
        let settled = false;
        let grace: ReturnType<typeof setTimeout> | undefined;
        const finish = (exitCode: number, timedOut = false) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(grace);
          signal?.removeEventListener("abort", onAbort);
          // A backgrounded child may still hold the pipes: stop collecting,
          // keep draining (so its writes don't block or SIGPIPE it) and let
          // the pipes stop holding the event loop open.
          for (const s of [proc.stdout, proc.stderr]) {
            s?.removeAllListeners("data");
            s?.resume();
            (s as { unref?: () => void } | null)?.unref?.();
          }
          resolve({ stdout, stderr: stderr + note, exitCode, timedOut });
        };
        const killTree = () => {
          try {
            if (proc.pid !== undefined) process.kill(-proc.pid, "SIGKILL");
          } catch {
            proc.kill("SIGKILL");
          }
        };
        // Hard memory cap — kill the command rather than buffer without bound.
        const collect = (append: (d: string) => void) => (d: string) => {
          if (stdout.length + stderr.length >= MAX_BUFFER) return;
          append(d);
          if (stdout.length + stderr.length >= MAX_BUFFER) {
            note = `\n[output exceeded ${MAX_BUFFER} characters — process killed]`;
            killTree();
            finish(1);
          }
        };
        // Decode as a stream so a multi-byte character split across two
        // chunks is not turned into replacement characters.
        proc.stdout?.setEncoding("utf8");
        proc.stderr?.setEncoding("utf8");
        proc.stdout?.on("data", collect((d) => { stdout += d; job?.write(d); }));
        proc.stderr?.on("data", collect((d) => { stderr += d; job?.write(d); }));
        proc.on("error", (err) => {
          note = `${stderr ? "\n" : ""}${err.message}`;
          finish(127);
        });
        const exitCode = (code: number | null, sig: NodeJS.Signals | null) =>
          code ?? (sig ? 128 + (osConstants.signals[sig] ?? 0) : 1);
        // 'close' (process exited and pipes drained) is the normal end.  But
        // if the shell exits while something it backgrounded still holds
        // the pipes, 'close' waits for that child — resolve on the shell's
        // own 'exit' after a short grace period instead, without killing
        // the background process.
        proc.on("close", (code, sig) => finish(exitCode(code, sig)));
        proc.on("exit", (code, sig) => {
          if (settled) return;
          grace = setTimeout(() => finish(exitCode(code, sig)), EXIT_GRACE_MS);
        });
        const timer = timeout > 0
          ? setTimeout(() => {
              killTree();
              finish(124, true);
            }, Math.min(timeout, MAX_TIMER_MS))
          : undefined;
        const onAbort = () => {
          note = `${stderr ? "\n" : ""}[interrupted — process killed]`;
          killTree();
          finish(130);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        // Ensure the process doesn't keep the event loop alive if parent exits
        // (a background job is work someone is waiting for — keep it).
        if (!job) proc.unref?.();
      });
    },
  };
}
