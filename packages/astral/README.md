# Astral

A canvas for the agent instead of a CLI.

Astral starts as a chat box. The chat is a [Hypen](https://github.com/hypen-lang/hypen)
app, and the agent on the other end (a [gloop-loop](../gloop-loop) `AgentLoop`) can
change it: ask *"show me a tree of all the experiments we are running"* and a
Hypen component is written, cached, and mounted inline in the conversation —
not an artifact in a side frame, but a live part of the same UI, with its own
data and buttons that talk back to the agent.

```bash
bun install
cd packages/astral

bun run demo                       # no API key: a canned agent that draws an experiment tree
OPENROUTER_API_KEY=… bun start     # the real thing, in the current project
```

![Astral with an experiment tree inline and pinned, after the agent restyled its own chat bubbles](docs/demo.png)

Then open `http://localhost:4321`. `astral --help` lists the flags
(`--dir`, `--port`, `--model`, `--resume`, `--reset-shell`). In the demo, try
*"show me a tree of all the experiments we are running"*, then *"make my chat
bubbles green"*.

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
  is the input row. `ui.reshape(part, brief)` sends one part to the render
  agent. A change is refused if it does not parse or if the shell would lose
  the conversation, the bound input, or the send action; the previous version
  is kept for `ui.revertShell(part)`, and `ui.resetShell()` / `--reset-shell`
  restore the stock one.
- **Theme.** The shell and apps bind to tokens in `@state.theme` (colours,
  radius, fonts) rather than literals, so `ui.setTheme("paper")` or
  `ui.setTheme({ accent: "#f59e0b", radius: 4 })` restyles everything at once,
  live, with no reload and no render agent. Presets: `midnight`, `paper`,
  `terminal`. The theme is kept per project in `.astral/theme.json`.
- **Apps talk back.** `@actions.emit(event: …)` arrives at the main agent as a
  `[ui event] {…}` message; `@actions.set(path: "data.<Name>.x", value: …)` is
  local state with no round trip.
- **Conversations.** Each run is a conversation in
  `.astral/conversations/<id>/` (the agent's event log and the transcript,
  including which apps were shown). `astral --resume` continues the latest.
- **One conversation, many surfaces.** State is canonical in the Astral
  process and mirrored into every connected Hypen session, so two windows show
  the same thing and a UI reload loses nothing.

| File | What it is |
| --- | --- |
| `ui/{App,Message,Composer}.hypen` | the stock shell, copied into a project on first run |
| `src/astral.ts` | wiring: agents ⇄ store ⇄ Hypen `RemoteServer`, conversations |
| `src/renderer.ts` | the render agent |
| `src/tools.ts` | the `ui.*` SDK: `render`, `setData`, `show`, `list`, `setTheme`, `reshape`, `revertShell`, `resetShell` |
| `src/prompt.ts` | both prompts; the Hypen reference lives only in the render agent's |
| `src/theme.ts` | theme tokens, presets, validation |
| `src/store.ts` | canonical state and session mirroring |
| `src/workspace.ts` | the `.astral/ui` directory, app cache, shell parts, validation |
| `src/demo.ts` | the model-free demo provider (plays both agents) |

## Native shell

Astral serves the standard Hypen remote protocol, so the Rust desktop renderer
(`hypen-renderer-desktop`: winit + wgpu + Vello) renders it unchanged. From a
Hypen checkout:

```bash
cargo run --release -p hypen-browser -- ws://localhost:4321
```

![Astral in Hypen Browser, with the experiment tree pinned to the stage](docs/native.png)

Checked under Xvfb with software Vulkan: typing and sending, apps mounting
after a live reload, clicks inside apps, pin to stage, `ui.reshape` and
`ui.setTheme` all work. Known differences from the web client:

- Enter-to-send needs the `.onKey` support added to the desktop renderer on
  the Hypen branch of the same name; without it only the Send button sends.
- Theme `font` / `mono` are ignored (one built-in face); colours and radius apply.
- Hypen Browser draws its address pill over the top of the window. A real
  Astral binary would be the same renderer without the browser chrome.

## Not here yet

- **Free-form drawing.** Hypen has layout, controls and charts (`Path` takes
  SVG path data in chart units), but no general canvas primitive, so a
  node-link graph with edges has to be built from chart marks today.
- **A real model.** Everything here has been exercised with the demo provider
  only; how well a model writes Hypen from the one-page reference is untested.
- **Render agent visibility.** Its work shows only as a status line; its own
  event log is not kept or linked to the main conversation's.
- **Permissions.** Tool calls are auto-approved and there is no confirm
  dialog. The server binds to localhost and only accepts browser connections
  from its own origin.
