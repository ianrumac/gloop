import { test, expect } from "bun:test";
import type { LogEvent } from "@hypen-space/gloop-loop";
import { buildViewerHtml } from "./graph-command.ts";

// String.prototype.replace expands `$$`, `$&`, `` $` `` and `$'` in a string
// replacement — session logs are full of shell commands that contain them.
test("embedded events with $-patterns survive into the viewer HTML unchanged", async () => {
  const content = "echo $$; printf $'a\\tb'; sed 's/x/$&/'; echo $` done";
  const events = [{ type: "user_message", content, agent: "gloop", eventId: "e1", seq: 1, ts: 0, turn: null }] as unknown as LogEvent[];
  const html = await buildViewerHtml(events, ["$'src'.jsonl"]);
  const m = /window\.__GLOOP_EVENTS__=(\[.*?\]);window\.__GLOOP_SOURCES__=(\[.*?\]);<\/script>/s.exec(html);
  expect(m).not.toBeNull();
  const embedded = JSON.parse(m![1]!.replace(/<\\\//g, "</")) as Array<{ content: string }>;
  expect(embedded[0]!.content).toBe(content);
  expect(JSON.parse(m![2]!)).toEqual(["$'src'.jsonl"]);
});
