# Astral

A canvas for the agent instead of a CLI.

Astral looks like a modern agent harness — projects and threads in a sidebar,
a conversation, a composer — but the whole interface is a
[Hypen](https://github.com/hypen-lang/hypen) app that the agent on the other
end (a [gloop-loop](../gloop-loop) `AgentLoop`) can change. Ask *"show me a
tree of all the experiments we are running"* and a Hypen component is written,
cached, and opened in the canvas beside the conversation — a live part of the
same UI, with its own data and buttons that talk back to the agent. The
conversation can be hidden, leaving the apps and a composer.

```bash
bun install
cd packages/astral

bun run demo                       # no API key: a canned agent that draws an experiment tree
OPENROUTER_API_KEY=… bun start     # the real thing, in the current project
```

![Astral: sidebar with threads, the conversation, and an app open in the canvas](docs/demo.png)

Then open `http://localhost:4321`, or build the native window (below).
`astral --help` lists the flags (`--dir`, `--port`, `--model`, `--resume`,
`--reset-shell`).

## Projects and threads

- A **project** is a directory. Its threads, cached apps, shell and theme all
  live in its `.astral/` folder. The project button in the sidebar lists the
  ones opened before and takes a path to open another; switching restarts
  Astral on that directory and every window follows.
- A **thread** is one conversation with its own agent and history, in
  `.astral/conversations/<id>/`. Threads keep running when another is on
  screen. `Cmd/Ctrl+N` starts one.
- **The canvas** holds apps as tabs beside the conversation. `Hide chat` in
  the top bar gives the canvas the whole window (the composer moves under it);
  the sidebar hides too. Apps are not part of the chat unless the agent
  places one inline on purpose (`ui.show(name, "inline")`).
- In the conversation, a run of tool calls is one collapsed line
  ("3 steps") that expands to the calls; replies render markdown as
  paragraphs, headings, lists and code; a question the agent asks is answered
  by your next message.

## How it works

```
main agent (code mode) ──events──▶ Store ──mirrors──▶ Hypen sessions ──patches──▶ any Hypen client
  │   ▲                                                                            (web today,
  │   └──────────── send / emit actions ◀────────────────────────────────────────── native next)
  └─ ui.render(name, brief, data) ──▶ render agent ──▶ .astral/ui/*.hypen
```

- **Two agents.** The main agent holds the conversation and never sees UI
  source. It runs in gloop-loop's code mode and programs against a `ui` object:
  `ui.render(name, brief, data)` hands a brief to a short-lived **render
  agent** (same model, fresh context per job) that writes the Hypen, saves it
  through a validating `Save` tool, and retries on parse errors. The main
  agent gets back one line and the data's shape.
- **Data skips the context too.** Because it is code, the agent can fetch data
  and pass it straight on:
  `await ui.render("ExperimentTree", "…", JSON.parse((await shell.run("cat runs.json")).stdout))`.
- **The UI is data, not code.** Everything on screen lives in `<project>/.astral/ui`
  as `.hypen` files the engine parses at runtime. Changing the interface — in
  a release build, mid-conversation — is writing a file and reloading.
- **Apps are added to the shell, not written into it.** An app is its own
  component in `.astral/ui/apps/<Name>.hypen` (+ `<Name>.json`: data, brief,
  data shape), mounted by name inline in the conversation or on the stage
  beside it. That directory is the project's component cache: `ui.list()`
  tells the agent what exists and what data each expects, so asking again is
  `ui.setData` + `ui.show`, not a redraw.
- **The shell is editable too, in parts.** `App.hypen` is the window layout,
  `Message.hypen` is how each message looks (the chat bubbles), `Composer.hypen`
  is the input row, `Voice.hypen` the voice panel. `ui.reshape(part, brief)` sends one part to the render
  agent. A change is refused if it does not parse or if the shell would lose
  the conversation, the bound input, or the send action; the previous version
  is kept for `ui.revertShell(part)`, and `ui.resetShell()` / `--reset-shell`
  restore the stock one.
- **Theme.** The shell and apps bind to tokens in `@state.theme` (colours,
  radius, fonts) rather than literals, so `ui.setTheme("paper")` or
  `ui.setTheme({ accent: "#f59e0b", radius: 4 })` restyles everything at once,
  live, with no reload and no render agent. Presets: `graphite` (default), `paper`,
  `midnight`, `terminal`. The theme is kept per project in `.astral/theme.json`.
- **Apps talk back.** `@actions.emit(event: …)` arrives at the main agent as a
  `[ui event] {…}` message; `@actions.set(path: "data.<Name>.x", value: …)` is
  local state with no round trip.
- **One state, many surfaces.** State is canonical in the Astral
  process and mirrored into every connected Hypen session, so two windows show
  the same thing and a UI reload loses nothing.

| File | What it is |
| --- | --- |
| `ui/{App,Sidebar,Chat,Message,Composer,Canvas,Voice}.hypen` | the stock shell, copied into a project on first run |
| `src/astral.ts` | wiring: agents ⇄ store ⇄ Hypen `RemoteServer`, conversations |
| `src/renderer.ts` | the render agent |
| `src/tools.ts` | the `ui.*` SDK: `render`, `setData`, `show`, `list`, `setTheme`, `reshape`, `revertShell`, `resetShell` |
| `src/prompt.ts` | both prompts; the Hypen reference lives only in the render agent's |
| `src/theme.ts` | theme tokens, presets, validation |
| `src/voice.ts` | dictation, talk, read-aloud, and the model dropdowns |
| `src/voice-api.ts` | OpenRouter speech-to-text, text-to-speech, speech-to-speech and catalogue |
| `src/audio.ts` | microphone and speaker through system commands |
| `src/thread.ts` | threads: one agent, log and transcript each |
| `src/messages.ts` | the message model: markdown blocks, tool-step runs |
| `src/projects.ts` | the list of opened projects |
| `src/icons.ts` | the shell's icon set |
| `src/store.ts` | canonical state and session mirroring |
| `src/workspace.ts` | the `.astral/ui` directory, app cache, shell parts, validation |
| `src/seed.ts` | the stock shell embedded as text, so a compiled server carries it |
| `shell/` | the native window (Rust) |
| `src/demo.ts` | the model-free demo provider (plays both agents) |

## Voice

Speech models come from OpenRouter.

- **Dictate** (`Cmd/Ctrl+D`, or the button in the composer): the microphone
  as a keyboard. Record, press again, and the text lands in the composer for
  you to edit and send.
- **Voice mode** (`Cmd/Ctrl+Shift+D`, or the button): a spoken conversation.
  Your audio goes to a model that hears audio directly — there is no
  transcription step — and its answer is spoken; then it listens again. That
  model is not the agent: it has one tool, `ask_agent`, which hands a request
  to the thread's agent, and it then tells you the gist. Small talk it answers
  itself. The default pair is inexpensive: `google/gemini-2.5-flash-lite`
  listening and `hexgrad/kokoro-82m` speaking. Any audio-hearing model with
  tool calls can be chosen (listed cheapest first); one that also answers in
  audio (`openai/gpt-audio-mini`, `gpt-audio`) is played directly.
- **Read replies aloud** speaks replies to typed messages with a text-to-speech
  model; `Esc` stops speech.
- The sliders button at the bottom of the sidebar opens the voice settings: dropdowns (with a filter) for the
  voice-mode model, the voice model and voice, and the dictation model. The
  lists are fetched live from
  OpenRouter's catalogue, with a built-in shortlist offline. Choices are kept
  per project in `.astral/voice.json`.

![The chat hidden: the canvas and a composer](docs/voice.png)

The **microphone** is the window's own. The native app records through
Hypen's `mic.record` (built into the binary, no extra tools) and streams the
audio to the server, with the renderer's recording indicator and Stop button
showing for as long as it runs. Hypen normally asks for consent on every
recording; the Astral window pre-grants it, because it is the front end of its
own local server — the operating system's microphone permission still applies,
and the pre-grant only holds for a loopback server. A client with no
microphone of its own (the web client) falls back to a command-line recorder
on the server's machine: `rec` (sox), `pw-record`, `parecord`, `arecord` or
`ffmpeg`, or `ASTRAL_RECORD_CMD`. `ASTRAL_CLIENT_MIC=0` forces that fallback.

**Playback** is a command-line player on the server's machine: `afplay`
(built into macOS), `ffplay`, `mpv`, `play` and others, or `ASTRAL_PLAY_CMD`.

Checked against real models through OpenRouter, with synthesized speech
standing in for a microphone, on both routes (Gemini + Kokoro, and GPT Audio
mini): dictation transcribes correctly; a turn the voice model answers itself
takes about two seconds; a turn handed to the agent took 8–40 seconds, most of
it the agent; follow-up questions used the earlier turns. The spoken summary
of the agent's answer is a paraphrase and can be loose. Not yet exercised: a
physical microphone and speaker, and the end-of-speech detection.

## Native app

`shell/` is the native Astral window: a small Rust binary on the Hypen desktop
renderer (winit + wgpu + Vello), with no browser around it. One command starts
the server as a child process on a free port, waits for it, and opens the
window; closing the window (or killing it) stops the server.

```bash
cd packages/astral/shell
cargo build --release
./target/release/astral --demo          # same flags as the server, plus --connect <ws url>
```

![The native Astral window](docs/native.png)

The window finds its server in this order: an `astral-server` executable next
to it, `ASTRAL_SERVER`, then this checkout's `bin/astral.ts` run with `bun`.
For a self-contained pair that needs neither Bun nor the checkout:

```bash
bun build --compile bin/astral.ts --outfile shell/target/release/astral-server
```

Both files can then be copied anywhere together. The window is only a
renderer: the interface is still `.hypen` source parsed at runtime, so it
changes without rebuilding either binary.

The window has no title bar of its own on macOS: the content runs to the top
and the window buttons float over the sidebar (untried — there is no Mac
here). Checked on Linux under Xvfb with software Vulkan: typing and Enter to send, apps
mounting after a live reload, clicks inside apps, pin to stage, `ui.reshape`
and `ui.setTheme`. Known gaps:

- The renderer comes from a branch of the Hypen repository (it carries the
  `.onKey`, app-font and microphone pre-grant support Astral needs); pin a
  release once that has merged.
- Building on Linux needs `libasound2-dev` and `pkg-config` (the microphone).
- The compiled `astral-server` does not serve the web client (the bundle is
  built from `@hypen-space/web` on disk); the native window does not need it.
- macOS and Windows builds are untried.

## Not here yet

- **Free-form drawing.** Hypen has layout, controls and charts (`Path` takes
  SVG path data in chart units), but no general canvas primitive, so a
  node-link graph with edges has to be built from chart marks today.
- **Audio hardware.** Real models have driven the agent, the render agent and
  voice; a physical microphone and speaker have not been exercised.
- **Render agent visibility.** Its work shows only as a status line; its own
  event log is not kept or linked to the main conversation's.
- **Permissions.** Tool calls are auto-approved and there is no confirm
  dialog. The server binds to localhost and only accepts browser connections
  from its own origin.
