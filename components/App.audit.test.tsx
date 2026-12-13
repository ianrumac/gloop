import { test, expect } from "bun:test";
import React from "react";
import { EventEmitter } from "events";
import { render } from "ink";
import App from "./App.tsx";

function fakeStdin() {
  const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(s, { isTTY: true, setRawMode() {}, setEncoding() {}, ref() {}, unref() {}, resume() {}, pause() {}, read: () => null });
  return s as unknown as NodeJS.ReadStream;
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
