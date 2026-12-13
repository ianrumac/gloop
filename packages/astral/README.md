# Astral

A canvas for the agent instead of a CLI.

Astral starts as a chat box. The chat is a [Hypen](https://github.com/hypen-lang/hypen)
app, and the agent on the other end (a [gloop-loop](../gloop-loop) `AgentLoop`) can
change it: ask *"show me a tree of all the experiments we are running"* and it
writes a Hypen component, saves it, and mounts it inline in the conversation —
not an artifact in a side frame, but a live part of the same UI, with its own
data and buttons that talk back to the agent.

```bash
bun install
cd packages/astral

bun run demo                       # no API key: a canned agent that draws an experiment tree
OPENROUTER_API_KEY=… bun start     # the real thing, in the current project
```

![Astral showing an experiment tree inline in the chat and pinned to the stage](docs/demo.png)

Then open `http://localhost:4321`. `astral --help` lists the flags
(`--dir`, `--port`, `--model`, `--reset-shell`).

## How it works

```
gloop-loop AgentLoop ──events──▶ Store ──mirrors──▶ Hypen sessions ──patches──▶ any Hypen client
       ▲                                                                         (web today,
       └───────────── send / emit actions ◀──────────────────────────────────────  native next)
```

- **The UI is data, not code.** Everything on screen lives in `<project>/.astral/ui`
  as `.hypen` files that the engine parses at runtime. Changing the interface —
  in a release build, mid-conversation — is writing a file and reloading.
- **Apps.** `RenderApp(name, source, data)` validates the source, saves
  `.astral/ui/apps/<Name>.hypen` (+ `<Name>.json` for its data), and mounts it
  inline or on the stage beside the chat. Apps persist across restarts and show
  up in the launcher row. `SetAppData` refreshes one live without touching its
  template.
- **Apps talk back.** `@actions.emit(event: …)` in an app arrives at the agent
  as a `[ui event] {…}` message; `@actions.set(path: "data.<Name>.x", value: …)`
  is local state with no round trip.
- **The shell is editable too.** `.astral/ui/App.hypen` is the whole window.
  The agent can rewrite it with the ordinary file tools and call `ReloadUI`,
  which refuses a template that does not parse so the chat cannot be bricked
  by a typo. `astral --reset-shell` restores the stock one.
- **One conversation, many surfaces.** State is canonical in the Astral
  process and mirrored into every connected Hypen session, so two windows show
  the same thing and a UI reload loses nothing.

| File | What it is |
| --- | --- |
| `ui/App.hypen` | the stock shell, copied into a project on first run |
| `src/astral.ts` | wiring: agent ⇄ store ⇄ Hypen `RemoteServer` |
| `src/store.ts` | canonical state and session mirroring |
| `src/workspace.ts` | the `.astral/ui` directory, app persistence, source validation |
| `src/tools.ts` | `RenderApp`, `SetAppData`, `ShowApp`, `ListApps`, `ReadApp`, `ReloadUI` |
| `src/prompt.ts` | system prompt, including a one-page Hypen reference |
| `src/demo.ts` | the model-free demo provider |

## Not here yet

- **Native shell.** Astral serves the standard Hypen remote protocol, so the
  Rust desktop renderer (`hypen-renderer-desktop`: winit + wgpu + Vello) should
  be able to render it as-is by pointing Hypen Browser at `ws://localhost:4321`.
  That has not been tried yet; the stock shell leans on a few CSS-only
  applicators (`100vh`, `column-reverse`) that will need native equivalents.
- **Free-form drawing.** Hypen has layout, controls and charts (`Path` takes
  SVG path data in chart units), but no general canvas primitive, so a
  node-link graph with edges has to be built from chart marks today.
- **Session persistence.** Apps and their data persist; the conversation does
  not (gloop-loop's event store is not wired up).
- **Permissions.** Tool calls are auto-approved and there is no confirm
  dialog. The server binds to localhost and only accepts browser connections
  from its own origin.
