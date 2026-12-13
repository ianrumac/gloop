import { test, expect } from "bun:test";
import { parseGloopTaskBashCommand, splitShellCommand } from "./task-mode.ts";

// POSIX sh: inside double quotes a backslash only escapes $ ` " \ and newline.
test("backslashes inside double quotes are kept unless they escape $ ` \" \\", () => {
  const cmd = 'gloop --task "find \\d+ in C:\\temp, say \\"hi\\" and \\\\"';
  expect(splitShellCommand(cmd)).toEqual(["gloop", "--task", 'find \\d+ in C:\\temp, say "hi" and \\']);
});

// A backslash-newline is a line continuation and disappears entirely.
test("line continuations do not become a stray model argument", () => {
  const req = parseGloopTaskBashCommand('gloop --task "audit the API" \\\n  --max-iterations 20');
  expect(req).not.toBeNull();
  expect(req!.task).toBe("audit the API");
  expect(req!.model).toBeUndefined();
  expect(req!.settings).toEqual({ maxIterations: "20" });
  expect(splitShellCommand('gloop --task "one \\\ntwo"')).toEqual(["gloop", "--task", "one two"]);
});

// An unquoted word starting with `#` begins a comment in sh.
test("a trailing shell comment is not taken as the model", () => {
  const req = parseGloopTaskBashCommand('gloop --task "summarise the repo"  # explore first');
  expect(req).not.toBeNull();
  expect(req!.task).toBe("summarise the repo");
  expect(req!.model).toBeUndefined();
  expect(splitShellCommand('echo a#b "#c" #d')).toEqual(["echo", "a#b", "#c"]);
});
