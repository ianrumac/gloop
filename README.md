
# gloop and gloop-loop

Gloop is a self-modifying CLI agent with self-replication and OpenRouter support.
Gloop loop is the core engine behind gloop — [read the full gloop-loop docs here](packages/gloop-loop/README.md).

## Gloop loop quick start

```bash
npm install @hypen-space/gloop-loop
# or
pnpm add @hypen-space/gloop-loop
# or
bun add @hypen-space/gloop-loop
```

```ts
import { AgentLoop, OpenRouterProvider } from "@hypen-space/gloop-loop";

const agent = new AgentLoop({
  provider: new OpenRouterProvider({ apiKey: process.env.OPENROUTER_API_KEY! }),
  model: "anthropic/claude-sonnet-5.5",
  system: "You are a helpful assistant.",
});

agent.on("stream_chunk", (e) => process.stdout.write(e.text));

await agent.sendSync("What files are in the current directory?");
await agent.stop();
```

The loop is modelled as an actor: `sendSync` auto-starts the loop, enqueues the
message, and resolves when that message's turn finishes. It is also
event-sourced: everything the agent does lands in `agent.log`, state is a fold
over that log (`agent.snapshot()`), `AgentLoop.resume({ store })` rebuilds an
agent from a persisted log, and `agent.attach(hook)` / `bridgeAgents` let you
hook other agents onto it. For pipelines, interactive UIs, typed per-event
subscriptions, and the full API reference, see the
[gloop-loop README](packages/gloop-loop/README.md).


## Gloop

Now, about gloop

> Huh? What? Self-modifying?

Well yeah - the core idea is to make a minimal harness that is as usable as modifiable.
Something like LUCA but for agents. Why? Because I've been experimenting with agents for a long time, and wanted a solid
foundation to try new things and see how they play out, but would never get to test using popular harnesses such as Claude Code, Codex or OpenClaude - things like:

- Alternative formats for tool schemas - and what shape? What size? Use git patches? marked inserts? What is better for token spend x performance?
- Hot reload with self building tools - let it build tools and reload them into the context by itself!
- Self-modification with session resuming - agent being able to modify it's own harness and restart without losing context is
- Different types of memory - maybe just a markdown file is enough for the start, but what about later? Embeddings? Graphs? Sqlite?
- Self-replication - what if you had a harness customised per project? Would it help? Be worse?

So when I got into a discussion with a friend about CLI agents and harnesses (dont even remember what about), I decided to write my own for fun (and to prove him wrong, of course).
And this ended up being gloop. While it got bootstrapped with Claude, it got refactored by Gloop itself into the version you see today (and succesfully restared after implenting, bravo gloop!).

So yeah, Gloop is a fun experiment to see how far agents harnesses can go.
It's made mostly for entertainment as much as trying out new things. 
If you find a bug (and you will), just tell it to fix itself.
And don't take it too seriously, it's just gloop.

The rest of the readme is written by Gloop. 
=======================

A recursive, Lisp-style AI agent for the terminal.

## Quickstart

```bash
gloop # Launch gloop using the default model (anthropic/claude-opus-5.5)
gloop --debug # Launch gloop with debug logs
gloop [model] # Launch the agent (via bin/launcher.ts)
gloop --task "task" # launch gloop in task mode
gloop --resume # continue the most recent session from its event log
gloop graph # print the last session's turn graph as Mermaid
gloop graph --html # write a self-contained interactive log viewer next to the log
```

`OPENROUTER_API_KEY` must be set (gloop exits with a one-line hint if it isn't), unless `OPENROUTER_BASE_URL` points at another OpenAI-compatible endpoint. If streams from such an endpoint fail on `usage: null` chunks, set `GLOOP_STREAM_USAGE=0` (token totals then read 0). Streams must report a finish reason. Only use `GLOOP_ALLOW_MISSING_FINISH_REASON=1` with endpoints that omit it, as truncated responses may then appear complete. `gloop --help` lists everything.

### Tool activity

The interactive CLI groups consecutive successful calls into one line, such as `✔ ReadFile ×4 · Bash ×2`. Press **Ctrl+O** to show or hide the last 100 successful call previews. Use **↑** and **↓** to page through them. Running calls, failures, denials, and approval prompts stay visible. The session log and headless output keep individual events.

### Recovery and limits

A crash can leave file changes or subprocess effects on disk. If an unfinished turn started tools, inspect the session with `gloop graph --html` and check those effects before resuming. `GLOOP_RECOVERY=skip gloop --resume` restores the committed history without replaying pending work. `GLOOP_RECOVERY=retry gloop --resume` explicitly retries it. Normal resumes need no flag.

Linked subagents share a local SQLite ledger for the lifetime of a CLI invocation. Limits are checked when work starts. A zero value disables a limit.

| Environment variable | Default | Scope |
|---|---:|---|
| `GLOOP_MAX_DEPTH` | 4 | Nested subagent levels |
| `GLOOP_MAX_JOBS` | 16 | Concurrent jobs and foreground subagents |
| `GLOOP_MAX_CALLS` | 0 | Model requests including retries and context agents |
| `GLOOP_MAX_TOKENS` | 0 | Reported tokens across completed requests |
| `GLOOP_MAX_ELAPSED_MS` | 0 | Time after which new work is refused |

Requests already in flight can exceed a token budget. Use `--task-timeout` for a hard task deadline. The token limit depends on provider usage reporting.

`ReadFile` accepts `offsetBytes` and `maxBytes` for text files up to 4 MiB per read. Shell logs rotate at approximately 16 MiB per stream with one previous copy. Subsequent shell invocations clean up detached logs older than a day once the process group has exited.

### Options

| Flag | Default | |
|---|---|---|
| `--task "<task>"` | | Run one task headless, print its summary, exit. |
| `--provider <name>` | | Pin OpenRouter to one upstream provider. |
| `--clone` | | Copy gloop's source into `.gloop/src/` and run from there; enables `Reboot`. |
| `--resume [path]` | | Continue a session from its log (default: the newest). |
| `--debug` | | Debug logs to `.gloop/debug.log`. |
| `--max-iterations <n>` | 200 (100 for `--task`) | Model calls per turn before it is stopped. `0` = unlimited. |
| `--retries <n>` | 3 | Attempts per model call, with exponential backoff. `1` = no retry. |
| `--max-tool-output <n>` | 50000 | Characters of each tool result the model sees (head + tail kept). `0` = unlimited. |
| `--compact-at <x>` | `0.85` | When to compact the context automatically: a fraction of the model's context window (`0 < x <= 1`, e.g. `0.85`), an absolute token count (an integer `> 1`, e.g. `150000`), or a range `target-trigger` (`0.6-0.85`, `90000-150000`; `..` works too) — compaction fires at the trigger and brings the context down toward the target, so it settles in the range. Both ends must be the same kind. An absolute trigger above the window is clamped to 95% of it (with a notice). `0` = never. |
| `--context-window <n>` | looked up | The model's context window in tokens. By default it is looked up in the OpenRouter models list (`${OPENROUTER_BASE_URL}/models` when a base URL is set), cached per model for a day in `.gloop/models-cache.json`; if that fails (2 s timeout, never fatal) gloop assumes 128000. Subagents on the same model get the parent's figure. |
| `--compaction fold\|llm` | `fold` | How automatic compaction trims: `fold` folds old turns into short notes without a model call; `llm` has a model summarise. The model's own `ManageContext` call always uses the model. |
| `--tool-mode native\|code` | `native` | How the model uses tools. `code` is code mode: instead of one function call per tool it gets a single `RunCode` tool and writes code against an SDK generated from the tools and skills (`await fs.read(p)`, `await shell.run(cmd)`, `await skills.deploy.load()`, `await agents.run(task)`, custom tools as `tools.<Name>`), so one model call can chain many tool calls and return only the distilled result. `/tools` prints the SDK. See [Code mode](packages/gloop-loop/README.md#code-mode--tools-and-skills-as-an-sdk). |
| `--reasoning <effort>` | the model's own | Reasoning effort for models that reason: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`. Whatever reasoning a model returns is kept with its message and sent back to it on later requests (some models require that between tool calls), with or without this flag. |
| `--task-timeout <ms>` | 1800000 | Kill a `--task` subagent after this long. `0` = no limit. |

Subagents — started with the `Subagent` tool, or with `gloop --task` from a Bash call — inherit the parent's explicitly set options (their own flags win). Only a Bash call that is *just* the `gloop --task …` invocation runs as a linked subagent; `gloop --task x && echo done` or `… > out.txt` runs as an ordinary shell command.

### `.gloop/config.json`

The same settings, per project, as JSON. Flags override the file; the file overrides the defaults. Unknown keys are ignored (noted in the debug log); an invalid value stops gloop at startup with a message naming the key.

```json
{
  "maxIterations": 300,
  "retries": 3,
  "maxToolOutput": 50000,
  "compactAt": [0.6, 0.85],
  "contextWindow": 200000,
  "compaction": "fold",
  "toolMode": "native",
  "reasoning": "medium",
  "keepTurns": 3,
  "taskTimeoutMs": 1800000,
  "maxTokens": 16000,
  "llmIdleTimeoutMs": 120000
}
```

In the file, a `compactAt` range is a `[target, trigger]` array. `contextWindow` is usually best left unset (looked up per model). `keepTurns` (recent turns `fold` keeps whole, default 3; with a range, `fold` keeps fewer when it must to reach the target), `maxTokens` (completion cap per request, default unset — the provider's limit) and `llmIdleTimeoutMs` (fail a silent model stream, engine default 2 min, `0` disables) are file-only.

### Interactive session

The dim line above the prompt shows token usage: `ctx 42.1k/200k (21%) · in 310k · out 12k` — the size of the last request's context against the model's context window, then session totals. Retries and automatic compaction are noted inline; `--resume` starts with `resumed session <file>, N turns`.

`Esc` interrupts the current turn: a running Bash command or subagent is killed (its process group), and the loop stays alive. Background jobs started in code mode (`agents.run.start(…)`, `shell.run.start(…)`) are not part of the turn: they keep running and report back when they finish. `Ctrl+C` (or SIGINT / SIGTERM / SIGHUP) quits: it stops the turn, kills processes tied to it, flushes the session log and exits; press it again to quit immediately. A Bash command still running after 60 s is left running in the background on purpose — the model gets its PID and log file — and survives gloop exiting.

A `--task` run is complete when the model calls `CompleteTask` — or simply ends its turn with a text answer, which then is the summary. Headless runs (`--task`, `src/core/headless.ts`) write real token totals in their `complete` and final `usage` JSONL events, and on a signal write a `shutdown` event and exit with 128 + the signal number.

Every session is an append-only event log in `.gloop/sessions/` — inputs, outputs, tool calls, memory ops, confirmations. `--resume` (or a `Reboot`) rebuilds the agent from it. Interrupted turns that started tools require a recovery decision before replay. `gloop graph` shows a log as a graph of turns across agents (including `--task` subagents, whose logs are linked and followed), and `gloop graph --html` writes an interactive viewer: turn graph, per-event causality, and a scrubber that replays the agent's state at any point. The same viewer is hosted next to the homepage at `/viewer/` — drop any session file on it.

## Runtime architecture

The launcher in [bin/launcher.ts](bin/launcher.ts) selects the project fork, handles graph commands and supervises interactive restarts. [bin/index.ts](bin/index.ts) connects the Ink interface to an agent. [src/core/headless.ts](src/core/headless.ts) runs a task without a terminal.

The shared [AgentLoop](packages/gloop-loop/src/agent.ts) takes one message at a time from its inbox. The [interpreter](packages/gloop-loop/src/core/core.ts) represents each step as a tagged TypeScript value called a `Form`. For example, `Think` calls the model, `Invoke` runs tools and passes their results to a continuation, and `Done` reports a summary. The function `eval_` evaluates those forms against the current conversation and host callbacks. [src/core/core.ts](src/core/core.ts) re-exports the library for CLI code.

| Area | Source |
|---|---|
| Provider and conversation | [packages/gloop-loop/src/ai](packages/gloop-loop/src/ai) |
| Portable tools and generated SDK | [tools](packages/gloop-loop/src/tools) and [codemode](packages/gloop-loop/src/codemode) |
| Event persistence, replay and graph | [log.ts](packages/gloop-loop/src/log.ts), [state.ts](packages/gloop-loop/src/state.ts) and [graph.ts](packages/gloop-loop/src/graph.ts) |
| CLI settings, sessions and subagents | [src/core](src/core) |
| CLI tools and shell | [src/tools/builtins.ts](src/tools/builtins.ts) and [bin/shell.ts](bin/shell.ts) |
| Interactive UI and browser viewer | [components](components) and [src/viewer](src/viewer) |
| Effect integration | [packages/gloop-effect](packages/gloop-effect) |

## Tools and memory

Use `Remember` and `Forget` to update project memory in `.gloop/memory.md`. The CLI loads it when building the system prompt. Library hosts can opt into file storage with `createFileMemory()`.

Put trusted TypeScript tools in `.gloop/tools/`. Each file exports a default tool definition with a name, description, arguments and an execute function. `Reload` replaces the custom tool set after all files load successfully. In clone mode, edit the runtime under `.gloop/src/` and call `Reboot` to load CLI and engine changes. The fork links to installed dependencies and leaves project configuration in place.

## Development

Run `bun install --frozen-lockfile`, then `bun test`, `bun run typecheck` and `bun run lint` from the root. Use `bun run format <file>` for individual files. Each workspace package also has its own `typecheck` and `build` scripts.

The [tests](tests) project is an intentionally broken fixture excluded from root test discovery. The live repair test uses a paid provider and edits the fixture. To opt in, set `OPENROUTER_API_KEY` and run `GLOOP_LIVE_TEST=1 bun test packages/gloop-loop/test/integration.test.ts`. The [lander](lander) site has independent dependencies. Run `bun install` and `bun run build` inside that directory to typecheck and bundle it.

See the [runtime specification](docs/SPECIFICATION.md) for completion, cancellation and recovery behavior.

## License

MIT
