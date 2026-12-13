#!/usr/bin/env bun
import { OpenRouterProvider } from "@hypen-space/gloop-loop";
import { startAstral } from "../src/astral.js";
import { DemoProvider } from "../src/demo.js";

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
  --reset-shell     replace .astral/ui/App.hypen with the stock chat shell`);
  process.exit(0);
}

const demo = flag("demo");
const apiKey = process.env.OPENROUTER_API_KEY;
if (!demo && !apiKey) {
  console.error("OPENROUTER_API_KEY is not set. Set it, or run `astral --demo` to try the canvas without a model.");
  process.exit(1);
}

const astral = await startAstral({
  projectDir: value("dir") ?? process.cwd(),
  port: Number(value("port") ?? process.env.PORT ?? 4321),
  model: value("model") ?? process.env.ASTRAL_MODEL ?? "anthropic/claude-sonnet-4.5",
  provider: demo ? new DemoProvider() : new OpenRouterProvider({ apiKey: apiKey! }),
  resetShell: flag("reset-shell"),
});

console.log(`\n  ✦ Astral${demo ? " (demo)" : ""}`);
console.log(`    web     http://localhost:${astral.port}`);
console.log(`    native  ws://localhost:${astral.port}   (open in Hypen Browser)`);
console.log(`    ui      ${astral.workspace.uiDir}\n`);

const shutdown = async () => { await astral.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
