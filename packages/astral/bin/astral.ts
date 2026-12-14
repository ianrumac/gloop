#!/usr/bin/env bun
import { runAstral } from "../src/astral.js";
import { DemoProvider, DemoVoiceApi, SilentAudio } from "../src/demo.js";
import { OpenRouterVoice } from "../src/voice-api.js";
import { SettingsStore } from "../src/settings.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

if (flag("help")) {
  console.log(`astral — a canvas for the agent

  astral [options]

  --dir <path>      project directory (default: cwd); the UI lives in <dir>/.astral/ui
  --port <n>        port to serve on (default: 4321)
  --model <id>      OpenRouter model for this run (default: the one in settings)
  --demo            run without a model, with a canned "experiment tree" answer
  --resume [id]     open the most recent thread of this project, or the one named
  --reset-shell     restore the stock chat shell (apps are kept)
  --say <text>      send this as the first message once Astral is up`);
  process.exit(0);
}

const demo = flag("demo");
// Keys, engine and models live in settings (and can be changed from the
// window); the flags here override them for this run.
const settings = new SettingsStore(undefined, value("model") ? { model: value("model")! } : {});
if (!demo && !settings.openrouterKey && settings.current.engine === "gloop") {
  console.log("  No OpenRouter key yet — Astral will open on its settings screen (or run `astral --demo`).");
}

const running = await runAstral({
  projectDir: value("dir") ?? process.cwd(),
  port: Number(value("port") ?? process.env.PORT ?? 4321),
  settings,
  ...(demo ? { provider: new DemoProvider(), model: "demo" } : {}),
  voiceApi: demo ? new DemoVoiceApi() : new OpenRouterVoice({ apiKey: () => settings.openrouterKey }),
  // The demo never opens a real microphone (ASTRAL_CLIENT_MIC=1 forces it, to try the device path).
  ...(demo ? { audio: new SilentAudio(), clientMic: process.env.ASTRAL_CLIENT_MIC === "1" } : { clientMic: process.env.ASTRAL_CLIENT_MIC !== "0" }),
  resetShell: flag("reset-shell"),
  resume: flag("resume") ? (value("resume") && !value("resume")!.startsWith("--") ? value("resume")! : true) : false,
});

const astral = running.current();
console.log(`    web     http://localhost:${astral.port}`);
console.log(`    native  ws://localhost:${astral.port}   (astral --connect …)`);
console.log(`    ui      ${astral.workspace.uiDir}`);
console.log(`    project ${astral.projectDir}\n`);

// A first message from the command line: `astral --say "show me the test results"`.
if (value("say")) astral.send(value("say")!);

const shutdown = async () => { await running.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
// Started by the native window: it holds our stdin open, so stdin closing
// means the window is gone — however it went — and the server follows.
if (process.env.ASTRAL_EXIT_WITH_PARENT === "1") {
  process.stdin.on("end", shutdown).on("close", shutdown).resume();
}
process.on("SIGTERM", shutdown);
