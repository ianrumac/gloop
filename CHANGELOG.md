# Changelog

All notable changes to `gloop` are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.9.0]

### Added
- Press **Ctrl+O** to browse the last 100 successful tool calls. Use the up and down arrows to page through their previews.

### Changed
- The interactive CLI groups consecutive successful tool calls into one summary between messages. Running tools, failures, denials and approval prompts stay visible. Headless output and the session log keep individual events.
- The CLI now uses `@hypen-space/gloop-loop` 0.10.0.

## [0.8.0]

### Added
- The session viewer shows waiting turns and pending tool calls.
- Root scripts run TypeScript, lint and CLI checks. The live integration test requires explicit opt-in.

### Fixed
- Failed tool installations restore the previous file. A conflicting SDK path leaves the active catalog intact.
- Task mode, shell shutdown and session recovery handle interrupted and incomplete work more reliably.
- The launcher, documentation and system prompt agree on the default model and available restart tools.

### Changed
- Uses gloop-loop 0.9.0. Code mode keeps the provider tool list stable when tools load during a session.

## [0.7.0]

### Fixed
- Task mode waits for background reports and returns the final answer. Truncated answers, invalid completions and failed turns exit with an error.
- Session recovery requires review before repeating an unfinished turn that started tools. Each launcher and subagent uses its own reboot pointer.
- Concurrent agents keep their memory updates. Patch creation refuses to overwrite an existing destination.

### Added
- Shared subagent limits for depth, concurrent jobs, model calls, reported tokens and elapsed time. See the README for environment settings.
- Bounded file reads with byte ranges, rotating shell logs, and smaller live terminal and event buffers.

### Changed
- Uses gloop-loop 0.8.0. Session write failures are visible and stop the actor.

## [0.6.0]

### Added
- `--reasoning <effort>` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`; `reasoning` in `.gloop/config.json`; inherited by `--task` subagents). A model's reasoning is now kept and sent back to it between tool calls, with or without the flag.
- Custom tools can declare typed arguments — `type: "integer" | "array" | "object"` or a JSON Schema in `schema` — and read the typed values from `ctx.input`. The system prompt's custom-tool example shows it.

### Changed
- Code mode: SDK methods resolve to `{ ok, value }` / `{ ok, error }` instead of throwing when a tool fails, so one failed call no longer fails the whole run. Calls started together (`Promise.all`) run in parallel, with no cap. A run that still fails part-way reports which of its tool calls went through.
- Picks up gloop-loop 0.7.0.

## [0.5.0]

### Added
- **Code mode**: `--tool-mode code` (or `"toolMode": "code"` in `.gloop/config.json`; default `native`). The model gets a single `RunCode` tool and writes code against an SDK generated from the tools and skills — `fs.read`, `fs.write`, `fs.patch`, `shell.run`, `user.ask`, `memory.remember` / `forget`, `context.manage`, `gloop.reload` (`gloop.reboot` with `--clone`), custom tools as `tools.<Name>`, skills as `skills.<name>.load()`. The system prompt explains the mapping; `--task` subagents inherit the mode. A custom tool can pick its place with `sdk: "object.method"`.

- **`Subagent` tool** (`agents.run(task, model?)` in code mode): starts a linked `gloop --task` child and returns its summary, like the `Bash("gloop --task …")` form but without depending on `gloop` being on `PATH` or on the command being exactly that invocation. The system prompt now points at it.

- In code mode tools return objects: `shell.run` → `{ stdout, stderr, exitCode, timedOut, backgrounded }` (a command detached after a minute reads `backgrounded: true, exitCode: null`, not exit code 0), `fs.write` → `{ path, bytes }`, `fs.patch` → `{ files }`, `gloop.reload` → `{ loaded, tools, errors }`, `agents.run` → `{ summary, exitCode, log? }`. A custom tool does the same with `returns` and `ctx.setData(…)` (shown in the system prompt's example).

- **Background jobs in code mode.** `agents.run.start(task)` starts a subagent and returns at once, `shell.run.start(cmd)` does the same for a command (no 60 s detach — it is tracked, `await job.log()` shows its output, `job.cancel()` kills it), and `jobs.start(async () => { … })` backgrounds any code. Several run in parallel; `jobs.wait()` / `await job.result` collect them, in the same turn or a later one. A job that finishes uncollected is reported to the model in a new message. `Esc` interrupts the turn but leaves jobs running; quitting cancels them. The TUI shows a line when a job starts and ends; headless runs (`--task`) wait for running jobs before exiting.
- **Inspecting jobs and subagents.** `await job.log()` shows a running or finished job's work: a command's output (kept after it exits, with its exit code), a subagent's transcript — its messages, the code it ran, its tool calls and failures — and a code job's `console.log` lines. `job.info` has a command's `pid` and a subagent's `log` path. New `SessionTranscript` tool (`agents.transcript(log)`) renders any session log, e.g. the `log` of a subagent that was run without `.start()`.
- A failed subagent's summary says why when the child logged an error (`Task did not complete: … is not a valid model ID`).

### Changed
- A `--task` / headless run whose turn ends normally with a text answer is complete even when the model did not call `CompleteTask`: the answer is the summary (the JSONL `complete` event carries `implicit: true`) and the exit code is 0. Previously that was "Task did not complete", exit 1.
- Default model is `anthropic/claude-opus-5.5` (was `anthropic/claude-opus-4.6`); `--help` and the README named a different, retired default. Model ids in examples, the landing page and tests are current ones.
- The system prompt now says the working directory is the user's project (where relative paths resolve and work goes) and that gloop's own source is the harness, not the project — models were occasionally writing into gloop's source directory.

## [0.4.1]

### Fixed
- `--debug` no longer crashes in a project without `.gloop/`.
- Pasted multi-line text no longer keeps raw carriage returns; Enter straight after typing submits the typed text.
- `--task` splits the Bash command like `sh`: line continuations, backslashes inside double quotes and trailing `# comments` no longer leak into the arguments (a continuation used to become the model name).
- Forget removes whole memory lines containing the query, case-insensitively (it cut the wrong span on characters like "İ" and left fragments); a blank Forget is a no-op.
- `gloop graph --html` no longer corrupts logs containing `$$`, `$&`, `` $` `` or `$'`; `gloop graph --help` shows the graph help.
- `--clone` copies binary files byte-for-byte.
- A rebooted headless run resumes from history instead of re-sending the original instruction; a corrupt reboot pointer file is deleted.
- Installing a tool from a URL with no path fails clearly instead of writing `.ts`.
- The token counter never shows "1000k".
- Picks up the gloop-loop 0.5.1 fixes.

### Performance
- The TUI redraws streaming text at most every 50 ms (a 9 KB streamed reply: about 12 s → 1.8 s of CPU).
- The log viewer's layout is linear (20k nodes: 673 ms → 14 ms).

## [0.4.0]

### Added
- **Safety settings**, from flags, an optional per-project `.gloop/config.json`, or defaults (flag > file > default; unknown keys ignored with a debug-log note; invalid values stop startup with a message naming the flag or key). One module, `src/core/config.ts`, used by the interactive CLI, headless mode and `--task`:
  - `--max-iterations <n>` / `maxIterations` — model calls per turn; default 200 interactive, 100 headless / `--task`; `0` = unlimited. (The "safety cap" headless.ts already promised now exists.)
  - `--retries <n>` / `retries` — attempts per model call with exponential backoff; default 3; `1` = no retry.
  - `--max-tool-output <n>` / `maxToolOutput` — characters of each tool result the model sees; default 50,000; `0` = unlimited. The system prompt tells the model about the cap.
  - `--compact-at <x>` / `compactAt` — when to compact automatically: a fraction of the model's context window (`0 < x <= 1`), an absolute token count (an integer `> 1`), or a range — `--compact-at 0.6-0.85` / `90000-150000` (`..` also works), `[target, trigger]` in the file, both ends the same kind — that compacts at the trigger down toward the target (gloop-loop's `compactAtTokens: { trigger, target }`), so the context settles in the range. **Default `0.85`** of the window; `0` = off. An absolute trigger above the window is clamped to 95% of it with a one-line startup notice.
  - `--context-window <n>` / `contextWindow` — the model's context window. Unset (the default), it is looked up at startup in the OpenRouter models list (`GET https://openrouter.ai/api/v1/models`, or `${OPENROUTER_BASE_URL}/models`; `context_length` / `context_window` / `max_context_length`; ids matched ignoring a `:free` / `:nitro`… suffix) with a 2 s timeout, cached per model for a day in `.gloop/models-cache.json`, falling back to 128,000 (noted in the debug log). Never fails startup. `--task` subagents on the same model get the parent's window as `--context-window`. One module: `src/core/context-window.ts`. The headless `start` JSONL event records `contextWindow` and the resolved `compactAtTokens`.
  - `--compaction fold|llm` / `compaction` — `fold` (default: gloop-loop's model-free `foldTurns`) or `llm`; `keepTurns` (file only). The model's own `ManageContext` call keeps using the LLM fork.
  - `--task-timeout <ms>` / `taskTimeoutMs` — kill a `--task` subagent after this long (default 30 min, `0` = none); the parent gets a failed result saying it timed out.
  - `maxTokens`, `llmIdleTimeoutMs` — file only, unset by default.
  - Subagents inherit the parent's explicitly set settings as flags (the `gloop --task …` call's own flags win), plus its provider routing and model.
- **Token usage.** The TUI shows a dim `ctx 42.1k/200k (21%) · in 310k · out 12k` line (last request's context against the model's context window, session totals; restored on `--resume`). Headless `complete` / `usage` JSONL events and the final console line carry real totals instead of zeros. `runTaskSubagent` returns the child's `usage`.
- TUI notices for LLM retries and automatic compaction; `--resume` starts with `resumed session <file>, N turns`.
- Root `test`, `test:cli` and `typecheck` scripts. CI also typechecks and tests the CLI and runs gloop-effect's typecheck and tests; Bun is pinned to 1.4.4 in all workflows.
- `GLOOP_STREAM_USAGE=0` stops gloop sending `stream_options.include_usage` (interactive, headless, `--task`), for OpenAI-compatible servers that answer it with `usage: null` chunks the SDK rejects.

### Fixed
- **Long-running Bash is no longer reported as a failure.** A command still running after 60 s was shown to the model as `(exit code 1)`; it now sees that it is still running in the background, its PID, where its output keeps going, how to stop it, and the last lines of output.
- **Interrupt kills running work.** `Esc` / `interrupt()` kills the running Bash command's whole process group (partial output is returned) and a running `--task` subagent (SIGTERM, then SIGKILL after 3 s).
- **Clean exit.** `Ctrl+C`, SIGINT, SIGTERM and SIGHUP unmount the TUI, restore the terminal, stop the agent (interrupting the turn and flushing the session log), kill child processes tied to in-flight tool calls (commands deliberately left in the background are kept) and exit (0 for Ctrl+C in the TUI, 128 + signal otherwise); a second Ctrl+C exits at once. The launcher forwards signals to the agent, waits for it, and never mistakes a signal exit for a reboot. Headless mode does the same and writes a final `shutdown` + `usage` event.
- **Bounded shell output.** Bash output goes to temp files instead of unbounded in-memory buffers; at most 2 MiB per stream is read back (head + tail). A backgrounded command keeps writing to its log file and no longer keeps gloop's event loop alive. Subagent stdout/stderr are capped likewise. `killProcessTree` now falls back to the single process when it is not a group leader (the fallback never ran) and never throws from its escalation timer.
- **Missing API key** fails fast at startup (interactive, headless, `--task`) with a one-line hint, unless `OPENROUTER_BASE_URL` is set.
- **`gloop --task "x" && echo done`** (or `> out.txt`, `| tee`, `$(…)`) is no longer turned into a subagent spawn that silently drops the rest; only a Bash call that is solely the `gloop --task` invocation is. Model / provider / flags given in that call are now honoured.
- Denied and unknown tool calls show in the TUI as `denied by user` / errors (gloop-loop now emits their `tool_start`).
- System prompt: no more "Reload or Restart" (the tool is `Reboot`, and only with `--clone`); the custom-tool example imports `ToolDefinition` from where gloop is actually installed and mentions `execute(args, ctx)` / `ctx.signal`; "Your source code is at" names the package root.
- Root `tsc --noEmit` passes: scoped to `bin/`, `src/`, `components/`, workspace packages resolved to source via `customConditions: ["bun"]`, type errors fixed. The unused, uncompilable `src/ai/provider.ts` (superseded by gloop-loop's provider) is removed.

## [0.3.0]

### Added
- **Sessions are event logs.** Every run appends its events to `.gloop/sessions/<timestamp>.jsonl` (progress-only events filtered out) through `@hypen-space/gloop-loop` 0.3.0's event sourcing. `gloop --resume [path]` rebuilds the agent from a log (default: the newest session); a turn that was cut off mid-way is rolled back to the last turn boundary and re-run.
- `--resume` documented in `gloop --help`.
- **`gloop graph [log] [--json | --html [out]] [--no-follow]`** — show a session log as a graph. Mermaid by default, the raw turn graph as JSON, or a self-contained interactive viewer (turn graph, event causality with cross-agent hops, state scrubber). Linked subagent/parent logs are followed. The viewer is also built statically (`src/viewer/build-static.ts`, with a demo log) and deployed with the homepage to GitHub Pages at `/viewer/` by the new `Pages` workflow.
- **Task subagents are part of the graph.** `gloop --task` children spawned from a Bash call get their own session log next to the parent's (`<timestamp>-task-<id>.jsonl`), an agent id `gloop/task-<id>`, and a `--cause` pointing at the parent's `spawn_start` event (with the parent's log path). The parent's `spawn_done` records the child's agent id and log path, so both logs can be loaded and joined into one graph. Headless accepts `--session`, `--agent-id`, `--cause`.

### Changed
- Reboot (`Reboot` tool → exit 75 → relaunch) no longer snapshots the conversation into `reboot_session.json`; it flushes the session log and writes a pointer `{ reason, log }` to it. The relaunched process resumes from the same log, so nothing that happened before the reboot is lost — including tool calls, confirmations and memory ops. Pre-0.3.0 pointer files are ignored.
- `wireRebootHandler(agent, logPath, onRestart)` and `saveRebootSession(logPath, reason)` take the log path instead of a conversation.
- `OPENROUTER_BASE_URL` points gloop at any OpenAI-compatible endpoint (`OpenRouterProvider` now honours the documented `baseUrl` option). Used to run the CLI end to end against a local mock.
- `gloop --resume` never picks a spawned subagent's log (`…-task-<id>.jsonl`) as "the latest session". Subagent `--cause` is passed as JSON. Headless argument parsing lives in `src/core/cli-args.ts` (tested).
- `.gloop/sessions/` and `.gloop/reboot_session.json` are git-ignored.

## [0.2.0]

### Changed
- Picks up `@hypen-space/gloop-loop` 0.2.0 and `@hypen-space/gloop-effect` 0.2.0 — **native tool-call conversation history**. Tool results now go back to the model as `role: "tool"` messages tied to the assistant's recorded `toolCalls` instead of a synthetic user message wrapped in `<tool_result>` XML. The model no longer forgets it acted after a tools-only turn (which caused repeated tool calls), and tool output no longer reads as user-authored.
- New opt-in loop guards available on `AgentLoop` construction: `maxIterations` (cap LLM calls per turn, off by default) and `llmIdleTimeoutMs` (fail a hung provider stream, default 120 s).

## [0.1.4]

### Added
- Skills support: `.gloop/skills/*.md` and user-level skill directories are discovered at startup, surfaced in the system prompt, and invocable via `/skill-name` or the `InvokeSkill` tool.

### Fixed
- `Patch_file` no longer fails on miscounted hunk headers. Models routinely emit `@@ -1,5 +1,5 @@` for a 4-line body; a normalizer recounts the body before parsing so the underlying diff library no longer rejects the patch with the opaque "Hunk at line N contained invalid line".

### Changed
- Picks up `@hypen-space/gloop-loop` 0.1.4: the real `finish_reason` from the model is now captured end-to-end (previously synthesized from tool-call presence) and exposed on the `ai.stream` debug span.

## [0.1.3]

### Changed
- System prompt: added a `TASK COMPLETION` section pushing the model to call `CompleteTask` at end-of-task and to avoid bailing mid-investigation with prose-only replies like "Let me check…".
- Picks up new `@hypen-space/gloop-loop` defaults: auto-pruning off by default, `maxTokens` now 256k.
- Sets Opus 4.6 as default model

## Earlier

See git history (commits up to `2da381d`) for pre-changelog development.
