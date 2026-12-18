import { applyPatches, parsePatch } from "diff";
import type { ToolDefinition } from "./types.js";
import type { JobChannel } from "../jobs.js";
import type { ToolRegistry } from "./registry.js";
import { createNodeIO } from "../defaults/io.js";

// Models routinely emit unified-diff hunks with miscounted headers — they
// confuse "lines 1..5 of the file" with "5 hunk body lines" and write
// `@@ -1,5 +1,5 @@` for a 4-line body. `parsePatch` then fails with the
// opaque "Hunk at line N contained invalid line". Recount before parsing.
//
// Editors and models also strip the single space off blank context lines,
// leaving an empty line inside the hunk.  jsdiff reads those as context, so
// we do too — but only when more hunk body follows before the next header,
// file section or the end, so the blank line(s) that end a patch or
// separate file sections are never swallowed into a hunk.
export function normalizeHunkCounts(patch: string): string {
  const lines = patch.split("\n");
  const out: string[] = [];
  const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;
  const isBody = (line: string) => line[0] === " " || line[0] === "-" || line[0] === "+" || line[0] === "\\";
  const endsHunk = (line: string) => hunkHeader.test(line) || line.startsWith("--- ") || line.startsWith("diff ");
  // Does more body follow the blank line at `from` (skipping further blanks)?
  const bodyContinues = (from: number): boolean => {
    for (let j = from + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (next === "") continue;
      return !endsHunk(next) && isBody(next);
    }
    return false;
  };
  let i = 0;
  while (i < lines.length) {
    const m = lines[i]!.match(hunkHeader);
    if (!m) { out.push(lines[i++]!); continue; }
    const headerIdx = out.length;
    const oldStart = m[1], newStart = m[2], tail = m[3];
    out.push(""); // placeholder, rewritten after counting body
    i++;
    let oldN = 0, newN = 0;
    // Blank lines up to this index are known to be followed by more body —
    // checked once per run of blanks, not once per blank line.
    let blanksOkUntil = -1;
    while (i < lines.length) {
      let line = lines[i]!;
      if (endsHunk(line)) break;
      if (line === "") {
        if (i > blanksOkUntil) {
          if (!bodyContinues(i)) break; // trailing blank — ends the hunk body
          let j = i;
          while (lines[j + 1] === "") j++;
          blanksOkUntil = j;
        }
        line = " "; // blank context line with its leading space stripped
      }
      const c = line[0];
      if (c === " ") { oldN++; newN++; }
      else if (c === "-") oldN++;
      else if (c === "+") newN++;
      else if (c === "\\") { /* "\ No newline at end of file" — uncounted */ }
      else break; // unknown prefix terminates the hunk body
      out.push(line);
      i++;
    }
    out[headerIdx] = `@@ -${oldStart},${oldN} +${newStart},${newN} @@${tail}`;
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// IO interface — abstracts runtime-specific file and process operations
// ---------------------------------------------------------------------------

export interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
  /**
   * The command was left running (an IO that detaches long commands) and
   * has NOT finished: `exitCode` is a placeholder and `stdout` describes
   * where it is.  Code-mode code sees `exitCode: null`.
   */
  backgrounded?: boolean;
}

export interface BuiltinIO {
  /** Optional filesystem primitives for bounded reads and patch commits. */
  readRange?(path: string, offset: number, length: number): Promise<string>;
  replaceFile?(path: string, content: string, original?: string): Promise<void>;
  removeFile?(path: string): Promise<void>;
  /** Read a file's text content. Throw if not found. */
  readFile(path: string): Promise<string>;
  /** Check whether a file exists. */
  fileExists(path: string): Promise<boolean>;
  /** Write text content to a file (create or overwrite). */
  writeFile(path: string, content: string): Promise<void>;
  /**
   * Execute a shell command. Return structured result.  `signal` fires when
   * the turn is interrupted — implementations should kill the process.
   */
  exec(command: string, timeoutMs?: number, signal?: AbortSignal, options?: ExecOptions): Promise<ShellResult>;
}

export interface ExecOptions {
  /**
   * The command runs as a background job.  It should run until it exits or
   * `signal` fires — no default timeout, no detaching on its own — and make
   * its output readable while it runs, by `write`-ing it as it arrives or by
   * handing `setTail` a reader for it.
   */
  job?: JobChannel;
}

// ---------------------------------------------------------------------------
// formatShellResult — portable shell result formatter
// ---------------------------------------------------------------------------

export function formatShellResult(result: ShellResult): string {
  const parts: string[] = [];

  if (result.timedOut) {
    parts.push("[command timed out]");
  }

  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();

  if (stdout) parts.push(stdout);
  if (stderr) parts.push(`[stderr]\n${stderr}`);

  if (!stdout && !stderr) {
    parts.push(result.exitCode === 0 ? "(no output)" : `(exit code ${result.exitCode})`);
  } else if (result.exitCode !== 0) {
    parts.push(`(exit code ${result.exitCode})`);
  }

  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// primitiveTools — returns the builtin tool definitions as an array
// ---------------------------------------------------------------------------

export function primitiveTools(io?: BuiltinIO): ToolDefinition[] {
  return _buildTools(io ?? createNodeIO());
}

// ---------------------------------------------------------------------------
// registerBuiltins — register all portable builtin tools on a registry
// ---------------------------------------------------------------------------

export function registerBuiltins(
  registry: ToolRegistry,
  io: BuiltinIO,
): void {
  for (const tool of _buildTools(io)) {
    registry.register(tool);
  }
}

export function decodeRange(bytes: Uint8Array, offset: number, total: number): string {
  if (bytes.includes(0)) throw new Error("Binary file. ReadFile only supports text.");
  // A streaming decode withholds an incomplete code point at the right edge.
  const more = offset + bytes.length < total;
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: more });
  const end = more ? offset + new TextEncoder().encode(text).length : total;
  if (more && end === offset) throw new Error("Increase maxBytes to fit a complete UTF-8 character.");
  return end < total ? text + `\n[Read through byte ${end} of ${total}. Continue with offsetBytes=${end}]` : text;
}

function _buildTools(io: BuiltinIO): ToolDefinition[] {
  return [{
    name: "ReadFile",
    sdk: "fs.read",
    description: "Read a file from the filesystem",
    arguments: [
      { name: "path", description: "The path to the file to read" },
      { name: "offsetBytes", type: "integer", optional: true, description: "Start at this byte offset" },
      { name: "maxBytes", type: "integer", optional: true, description: "Read at most this many bytes, up to 4 MiB" },
    ],
    execute: async (args) => {
      const path = args.path!;
      if (!(await io.fileExists(path))) {
        throw new Error(`File not found: ${path}`);
      }
      const offset = Number(args.offsetBytes ?? 0);
      const size = Number(args.maxBytes ?? 4194304);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size <= 0 || size > 4194304) {
        throw new Error("Expected a non-negative offsetBytes and maxBytes between 1 and 4194304");
      }
      if (io.readRange) return io.readRange(path, offset, size);
      const bytes = new TextEncoder().encode(await io.readFile(path));
      return decodeRange(bytes.subarray(offset, offset + size), offset, bytes.length);
    },
  }, {
    name: "WriteFile",
    sdk: "fs.write",
    description:
      "Write LITERAL file content to a file. The content argument MUST be the complete, exact text to write — NOT a description or instruction of what to write. For example: WriteFile(\"foo.ts\", \"export const x = 1;\\n\") is correct. WriteFile(\"foo.ts\", \"Add an export\") is WRONG — that would write the literal string 'Add an export' into the file.",
    arguments: [
      { name: "path", description: "The path to the file to write to" },
      {
        name: "content",
        description:
          "The EXACT, LITERAL text content to write to the file. This is NOT a description — it is the raw file content.",
      },
    ],
    returns: "{ path: string; bytes: number }",
    execute: async (args, ctx) => {
      const content = args.content!;
      const path = args.path!;

      // Guard: if the file already exists and new content is suspiciously short,
      // it's likely the model passed a description instead of real content.
      if (await io.fileExists(path)) {
        const existing = await io.readFile(path);
        if (
          existing.length > 200 &&
          content.length < 100 &&
          !/[{};()=<>\/\\]/.test(content)
        ) {
          throw new Error(
            `Refusing to overwrite ${path} (${existing.length} bytes) with ${content.length} bytes of what looks like a description, not code. ` +
              `Provide the full literal file content.`,
          );
        }
      }

      await io.writeFile(path, content);
      ctx?.setData?.({ path, bytes: content.length });
      return `Successfully wrote ${content.length} bytes to ${path}`;
    },
  }, {
    name: "Patch_file",
    sdk: "fs.patch",
    description: "Apply a unified diff patch to files. Supports both relative and absolute paths in patch headers.",
    arguments: [{ name: "patch", description: "The full unified diff patch text to apply" }],
    returns: "{ files: string[] }",
    execute: async (args, ctx) => {
      const patch = args.patch ?? "";
      if (!patch.trim()) {
        throw new Error("Patch_file requires a non-empty patch argument");
      }

      // Strip git-style a/ b/ prefixes from parsed patches so paths resolve correctly
      const parsed = parsePatch(normalizeHunkCounts(patch));
      for (const file of parsed) {
        if (file.oldFileName) file.oldFileName = file.oldFileName.replace(/^[ab]\//, "");
        if (file.newFileName) file.newFileName = file.newFileName.replace(/^[ab]\//, "");
      }

      // Models writing an absolute path in a git-style header produce
      // `a/home/user/x.ts`; after the prefix strip that is a relative path
      // that resolves nowhere.  Prefer the path as written, fall back to the
      // same path rooted at `/` when only that one exists.
      const resolved = new Map<string, string>();
      const resolvePath = async (name: string): Promise<string> => {
        const cached = resolved.get(name);
        if (cached !== undefined) return cached;
        let out = name;
        if (name && !name.startsWith("/") && !(await io.fileExists(name)) && (await io.fileExists(`/${name}`))) {
          out = `/${name}`;
        }
        resolved.set(name, out);
        return out;
      };

      // Apply every file in memory first and write only if all of them
      // succeed — a multi-file patch is all-or-nothing.  A file patched by
      // an earlier section is read back from `pending`, not from disk.
      const pending = new Map<string, string>();
      const errors: string[] = [];
      const missing = new Set<string>();
      const originals = new Map<string, string>();
      if (!parsed.length) throw new Error("Patch contains no files");

      await new Promise<void>((resolve, reject) => {
        applyPatches(parsed, {
          loadFile(index, callback) {
            resolvePath(index.oldFileName ?? index.newFileName ?? "")
              .then(async (path) => {
                if (path === "/dev/null") return "";
                if (pending.has(path)) return pending.get(path)!;
                if (!(await io.fileExists(path))) {
                  missing.add(path);
                  return "";
                }
                const original = await io.readFile(path);
                originals.set(path, original);
                return original;
              })
              .then((content) => callback(null, content), (err) => callback(err, ""));
          },
          patched(index, content, callback) {
            // `+++ /dev/null` deletes the file; BuiltinIO cannot delete, and
            // writing the result to /dev/null would report a false success.
            if (index.newFileName === "/dev/null") {
              errors.push(`Cannot delete ${index.oldFileName ?? "file"} with Patch_file: deleting files is not supported (use Bash rm)`);
              callback(null);
              return;
            }
            const name = index.newFileName ?? index.oldFileName ?? "";
            resolvePath(name).then((filePath) => {
              if (index.oldFileName === "/dev/null" && pending.has(filePath)) {
                errors.push(`Duplicate creation of ${filePath}`);
              } else if (content === false) {
                errors.push(
                  missing.has(filePath)
                    ? `Failed to apply patch to ${filePath}: file not found (use the path exactly as ReadFile reported it)`
                    : `Failed to apply patch to ${filePath}: context did not match the file's current content`,
                );
              } else {
                pending.set(filePath, content);
              }
              callback(null);
            }, (err) => callback(err));
          },
          complete(err) {
            if (err) reject(err);
            else resolve();
          },
        });
      });

      if (errors.length > 0) {
        const note = parsed.length > 1
          ? "\nNo files were changed — the patch is applied all-or-nothing. Fix the failing section(s) and resend the whole patch."
          : "";
        throw new Error(errors.join("\n") + note);
      }

      const applied = [...pending.keys()];
      const committed: string[] = [];
      const verify = async (path: string, expected: string | undefined) => {
        const exists = await io.fileExists(path);
        if (expected === undefined ? exists : !exists || await io.readFile(path) !== expected) {
          throw new Error(`Patch conflict: ${path} already exists or changed during patching`);
        }
      };
      for (const path of applied) await verify(path, originals.get(path));
      try {
        for (const [path, content] of pending) {
          ctx?.signal?.throwIfAborted();
          const original = originals.get(path);
          if (io.replaceFile) await io.replaceFile(path, content, original);
          else {
            await verify(path, original);
            await io.writeFile(path, content);
          }
          committed.push(path);
        }
      } catch (err) {
        const failures: string[] = [];
        for (const path of committed.reverse()) {
          try {
            await verify(path, pending.get(path));
            const original = originals.get(path);
            if (original === undefined) {
              if (!io.removeFile) throw new Error("IO cannot remove files");
              await io.removeFile(path);
            } else if (io.replaceFile) await io.replaceFile(path, original, pending.get(path));
            else await io.writeFile(path, original);
          } catch { failures.push(path); }
        }
        if (failures.length) throw new Error(`${String(err)}. Rollback failed for ${failures.join(", ")}`);
        throw err;
      }

      ctx?.setData?.({ files: applied });
      return `Patch applied successfully to ${applied.length} file(s): ${applied.join(", ")}`;
    },
  }, {
    name: "Bash",
    sdk: "shell.run",
    description:
      "Execute a command in the shell. For long-running commands (servers/watchers), run them in the background (e.g. `... > /tmp/file.log 2>&1 &`) and then inspect logs in follow-up commands so the session does not block.",
    arguments: [
      { name: "command", description: "The command to execute" },
      { name: "timeoutMs", description: "Optional timeout in milliseconds (e.g. 30000). If exceeded, the command is terminated.", optional: true, type: "number" },
    ],
    returns:
      "{ stdout: string; stderr: string; /** null when backgrounded */ exitCode: number | null; timedOut: boolean; /** true: still running — it was detached for taking too long, stdout says where it is. Use shell.run.start() for long commands. */ backgrounded: boolean }",
    askPermission: (args) => {
      const cmd = args.command ?? "";
      const dangerous = [/\brm\b/, /\brmdir\b/, /\brm\s+-rf?\b/, /\brm\s+-fr?\b/];
      for (const pattern of dangerous) {
        if (pattern.test(cmd)) return cmd;
      }
      return null;
    },
    execute: async (args, ctx) => {
      let timeoutMs: number | undefined;
      if (args.timeoutMs !== undefined && args.timeoutMs !== "") {
        const parsed = Number.parseInt(args.timeoutMs, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid timeoutMs: ${args.timeoutMs}. Expected a positive integer.`);
        }
        timeoutMs = parsed;
      }

      const result = await io.exec(args.command!, timeoutMs, ctx?.signal, ctx?.job ? { job: ctx.job } : undefined);
      ctx?.setData?.({
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.backgrounded ? null : result.exitCode,
        timedOut: result.timedOut ?? false,
        backgrounded: result.backgrounded ?? false,
      });
      if (result.exitCode !== 0 || result.timedOut || result.backgrounded) ctx?.deferCompletion?.();
      return formatShellResult(result);
    },
  }, {
    name: "CompleteTask",
    description:
      "Call this tool when you have finished the user's task. Provide a short summary of what you did. This hands control back to the user.",
    arguments: [
      { name: "summary", description: "A brief summary of what was accomplished" },
    ],
    execute: async (args) => {
      return args.summary || "Task complete.";
    },
  }, {
    name: "AskUser",
    sdk: "user.ask",
    description:
      "Ask the user a question and wait for their response. Use this when you need clarification, a decision, or any input from the user before continuing.",
    arguments: [
      { name: "question", description: "The question to ask the user" },
    ],
    execute: async (args) => {
      return args.question || "What would you like to do?";
    },
  }, {
    name: "Remember",
    sdk: "memory.remember",
    description:
      "Store a short note in persistent memory. Use this to remember things about the system, projects, tools, user preferences, or yourself. Store short notes only — never raw command output, full files, or long logs.",
    arguments: [
      { name: "content", description: "The short note to remember" },
    ],
    execute: async (args) => args.content || "",
  }, {
    name: "Forget",
    sdk: "memory.forget",
    description:
      "Remove a previously stored note from persistent memory. Use this to clear outdated or incorrect information.",
    arguments: [
      { name: "content", description: "The note to forget (must match what was previously remembered)" },
    ],
    execute: async (args) => args.content || "",
  }, {
    name: "ManageContext",
    sdk: "context.manage",
    description:
      "Start a context management session to review and prune conversation history. Call when context is getting long or cluttered with old tool results.",
    arguments: [
      { name: "instructions", description: "What to focus on when pruning (e.g. 'remove old file reads', 'keep everything about auth')" },
    ],
    execute: async (args) => args.instructions || "Prune stale messages",
  }];
}
