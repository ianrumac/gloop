#!/usr/bin/env bun
import { OpenRouterProvider } from "@hypen-space/gloop-loop";
import { runAstral } from "../src/astral.js";
import { DemoProvider, DemoVoiceApi, SilentAudio } from "../src/demo.js";
import { OpenRouterVoice } from "../src/voice-api.js";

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
  --model <id>      OpenRouter model (default: anthropic/claude-sonnet-4.5)
  --demo            run without a model, with a canned "experiment tree" answer
  --resume [id]     open the most recent thread of this project, or the one named
  --reset-shell     restore the stock chat shell (apps are kept)`);
  process.exit(0);
}

const demo = flag("demo");
const apiKey = process.env.OPENROUTER_API_KEY;
if (!demo && !apiKey) {
  console.error("OPENROUTER_API_KEY is not set. Set it, or run `astral --demo` to try the canvas without a model.");
  process.exit(1);
}

const running = await runAstral({
  projectDir: value("dir") ?? process.cwd(),
  port: Number(value("port") ?? process.env.PORT ?? 4321),
  model: value("model") ?? process.env.ASTRAL_MODEL ?? "anthropic/claude-sonnet-5.5",
  provider: demo ? new DemoProvider() : new OpenRouterProvider({ apiKey: apiKey! }),
  voiceApi: demo ? new DemoVoiceApi() : new OpenRouterVoice({ apiKey: apiKey! }),
  // The demo never opens a real microphone (ASTRAL_CLIENT_MIC=1 forces it, to try the device path).
  ...(demo ? { audio: new SilentAudio(), clientMic: process.env.ASTRAL_CLIENT_MIC === "1" } : { clientMic: process.env.ASTRAL_CLIENT_MIC !== "0" }),
  resetShell: flag("reset-shell"),
  resume: flag("resume") ? (value("resume") && !value("resume")!.startsWith("--") ? value("resume")! : true) : false,
});

console.log(`\n  ✦ Astral${demo ? " (demo)" : ""}`);
const astral = running.current();
console.log(`    web     http://localhost:${astral.port}`);
console.log(`    native  ws://localhost:${astral.port}   (astral --connect …)`);
console.log(`    ui      ${astral.workspace.uiDir}`);
console.log(`    project ${astral.projectDir}\n`);

const shutdown = async () => { await running.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
// Started by the native window: it holds our stdin open, so stdin closing
// means the window is gone — however it went — and the server follows.
if (process.env.ASTRAL_EXIT_WITH_PARENT === "1") {
  process.stdin.on("end", shutdown).on("close", shutdown).resume();
}
process.on("SIGTERM", shutdown);
