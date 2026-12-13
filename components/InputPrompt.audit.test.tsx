import { test, expect } from "bun:test";
import React from "react";
import { EventEmitter } from "events";
import { render } from "ink";
import InputPrompt from "./InputPrompt.tsx";

/** Minimal TTY stand-ins so Ink can run without a terminal. */
function fakeStdin() {
  const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const queue: string[] = [];
  Object.assign(s, {
    isTTY: true,
    setRawMode() {},
    setEncoding() {},
    ref() {},
    unref() {},
    resume() {},
    pause() {},
    read: () => queue.shift() ?? null,
    write(data: string) {
      queue.push(data);
      s.emit("readable");
    },
  });
  return s as unknown as NodeJS.ReadStream & { write(d: string): void };
}

function fakeStdout() {
  const s = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(s, { columns: 80, rows: 24, isTTY: true, write: () => true });
  return s as unknown as NodeJS.WriteStream;
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test("a multi-line paste (terminals send CR between lines) is joined with spaces", async () => {
  const stdin = fakeStdin();
  const submitted: string[] = [];
  const app = render(<InputPrompt onSubmit={(v) => submitted.push(v)} />, {
    stdin,
    stdout: fakeStdout(),
    stderr: fakeStdout(),
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await tick();
  stdin.write("first line\rsecond line");
  await tick();
  stdin.write("\r");
  await tick();
  app.unmount();
  expect(submitted).toEqual(["first line second line"]);
});

test("Enter right after typing (no rerender in between) submits the text just typed", async () => {
  const stdin = fakeStdin();
  const submitted: string[] = [];
  const app = render(<InputPrompt onSubmit={(v) => submitted.push(v)} />, {
    stdin,
    stdout: fakeStdout(),
    stderr: fakeStdout(),
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await tick();
  // Separate input events back to back: React has no chance to re-render
  // (and re-bind the handler) between them.
  stdin.write("hello");
  stdin.write("\r");
  await tick();
  stdin.write("again");
  stdin.write("\r");
  await tick();
  app.unmount();
  expect(submitted).toEqual(["hello", "again"]);
});
