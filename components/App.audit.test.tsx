import { test, expect } from "bun:test";
import React from "react";
import { EventEmitter } from "events";
import { render } from "ink";
import App from "./App.tsx";

function fakeStdin() {
  const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const queue: string[] = [];
  Object.assign(s, { isTTY: true, setRawMode() {}, setEncoding() {}, ref() {}, unref() {}, resume() {}, pause() {}, read: () => queue.shift() ?? null,
    write: (text: string) => { queue.push(text); s.emit("readable"); },
  });
  return s as unknown as NodeJS.ReadStream & { write(input: string): void };
}
function fakeStdout(sink: string[]) {
  const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(s, { columns: 100, rows: 40, isTTY: true, write: (d: string) => { sink.push(d); return true; } });
  return s as unknown as NodeJS.WriteStream;
}
function fakeAgent() {
  const listeners = new Set<(e: unknown) => void>();
  const agent = {
    usage: () => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
    onEvent: (l: (e: unknown) => void) => listeners.add(l),
    offEvent: (l: (e: unknown) => void) => listeners.delete(l),
    start() {}, send() {}, interrupt() {}, respondToConfirm() {}, respondToAsk() {},
  };
  return { agent, emit: (e: unknown) => { for (const l of listeners) l(e); } };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Poll until `cond` holds (CI runners can be far slower than a fixed sleep allows). */
async function waitFor(cond: () => boolean, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!cond() && Date.now() < end) await sleep(10);
}

// Streaming renders are batched (one render per interval, not per chunk):
// the partial text must still show while streaming, and the final text
// must be committed once — with no stale partial render after stream_done.
test("streamed text shows while streaming and is committed on stream_done", async () => {
  const out: string[] = [];
  const { agent, emit } = fakeAgent();
  // debug: Ink writes every frame. Without it, under CI=true (GitHub
  // Actions) Ink writes only static output, so live streaming text never
  // reaches stdout.
  const app = render(<App model="m" agent={agent as never} />, { stdin: fakeStdin(), stdout: fakeStdout(out), stderr: fakeStdout([]), patchConsole: false, exitOnCtrlC: false, debug: true });
  await sleep(30);
  emit({ type: "turn_start" });
  for (const t of ["alpha ", "beta ", "gamma"]) emit({ type: "stream_chunk", text: t });
  await waitFor(() => out.join("").includes("alpha beta gamma"));
  expect(out.join("")).toContain("alpha beta gamma");
  const before = out.length;
  emit({ type: "stream_chunk", text: " delta" });
  emit({ type: "stream_done" });
  await waitFor(() => out.slice(before).join("").includes("alpha beta gamma delta"));
  const after = out.slice(before).join("");
  expect(after).toContain("alpha beta gamma delta");
  app.unmount();
});

function toolSession() {
  const out: string[] = [];
  const stdin = fakeStdin();
  const { agent, emit } = fakeAgent();
  const app = render(<App model="m" agent={agent as never} />, {
    stdin, stdout: fakeStdout(out), stderr: fakeStdout([]),
    patchConsole: false, exitOnCtrlC: false, debug: true,
  });
  const call = (name: string, id: string, failure?: string) => {
    emit({ type: "tool_start", name, id, preview: `file-${id}.ts` });
    emit({ type: "tool_done", name, id, ok: failure === undefined, output: failure ?? "ok" });
  };
  return { app, emit, call, stdin, out };
}

test("successful calls collapse across empty streams and flush in order around errors and replies", async () => {
  const { app, emit, call, out } = toolSession();
  try {
    await sleep(30);
    call("ReadFile", "a");
    emit({ type: "stream_done" });
    call("Bash", "b");
    call("ReadFile", "c");
    call("WriteFile", "d", "denied by user");
    call("Bash", "e", "exit 1");
    call("ReadFile", "f");
    emit({ type: "stream_chunk", text: "First reply" });
    emit({ type: "stream_done" });
    call("Bash", "g");
    emit({ type: "task_complete", summary: "Final reply" });
    emit({ type: "turn_end" });
    await waitFor(() => out.join("").includes("Final reply"));
    const text = out.join("");
    expect(text).toMatch(/ReadFile ×2 · Bash[\s\S]*denied by user[\s\S]*exit 1[\s\S]*✔ ReadFile[\s\S]*First reply[\s\S]*✔ Bash[\s\S]*Final reply/);
    expect(text).not.toContain("file-a.ts");
    expect(text).not.toContain("file-g.ts");
  } finally { app.unmount(); }
});

test("ctrl+o pages recent calls after turn end and preserves input and running tools", async () => {
  const { app, emit, call, stdin, out } = toolSession();
  try {
    await sleep(30);
    for (let i = 0; i < 105; i++) call("Bash", String(i));
    emit({ type: "turn_end" });
    await waitFor(() => out.join("").includes("Bash ×105"));
    expect(out.join("")).toContain("Bash ×105");
    stdin.write("draft");
    stdin.write("\x0f");
    await waitFor(() => out.join("").includes("file-104.ts"));
    expect(out.join("")).toContain("Recent tools 93–100 of 100");
    expect(out.join("")).toContain("file-104.ts");
    expect(out.join("")).not.toContain("file-96.ts");
    stdin.write("\x1b[A");
    await waitFor(() => out.join("").includes("file-96.ts"));
    expect(out.join("")).toContain("file-96.ts");
    const start = out.length;
    stdin.write("\x0f");
    await waitFor(() => out.slice(start).join("").includes("draft"));
    expect(out.slice(start).join("")).not.toContain("Recent tools");
    emit({ type: "tool_start", name: "WriteFile", id: "ongoing", preview: "active.ts" });
    await waitFor(() => out.join("").includes("active.ts"));
    expect(out.join("")).toContain("active.ts");
    expect(out.join("")).toContain("draft");
  } finally { app.unmount(); }
});
