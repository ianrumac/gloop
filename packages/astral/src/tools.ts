/**
 * The `ui` object the main agent programs against in code mode.
 *
 * None of these take or return UI source: drawing is delegated to the
 * render agent, and the main agent deals in names, briefs and data.
 */

import type { ToolDefinition } from "@hypen-space/gloop-loop";
import type { Store } from "./store.js";
import { checkLogic } from "./logic.js";
import { APP_CARD, CARD_MIN, CHAT_CARD, type TranscriptData } from "./thread.js";
import type { Renderer } from "./renderer.js";
import { appJob, shellJob } from "./prompt.js";
import { PRESETS, resolveTheme, THEME_TOKENS, type Theme } from "./theme.js";
import { checkAppName, checkShader, isShellPart, resolveImages, sampleOf, shapeOf, SHELL_PARTS, type Workspace } from "./workspace.js";

export interface CanvasHost {
  store: Store;
  /** The thread these tools draw into — the one whose agent calls them. */
  transcript: TranscriptData & { mutate(fn: (d: TranscriptData) => void): void; push(kind: "app" | "ref", text: string, app: string): unknown };
  workspace: Workspace;
  renderer: Renderer;
  /** Persist the theme for the project. */
  saveTheme(theme: Theme): void;
  /** Re-discover templates and reconnect every surface. */
  reload(): Promise<void>;
}

type Placement = "inline" | "canvas";

function parseData(raw: string | undefined): { data: unknown } | { error: string } {
  if (raw === undefined || raw.trim() === "") return { data: {} };
  try {
    return { data: JSON.parse(raw) };
  } catch (err) {
    return { error: `data is not valid JSON: ${err instanceof Error ? err.message : err}` };
  }
}

type Surface = CanvasHost["transcript"];

/**
 * Put an app on screen for a thread.  "canvas" opens it as a card on the
 * board (and leaves a one-line pointer in the conversation the first time),
 * or brings its card to the front; "inline" embeds it in the conversation.
 */
export function showApp(thread: Surface, name: string, placement: Placement, announce = true): void {
  if (placement === "inline") {
    thread.push("app", "", name);
    return;
  }
  const isOpen = thread.pinned.some((p) => p.app === name);
  thread.mutate((d) => {
    const open = d.pinned.find((p) => p.app === name);
    if (open) {
      // Already there: on top (last is drawn last).
      d.pinned = [...d.pinned.filter((p) => p !== open), open];
      return;
    }
    // A free spot: to the right of the chat card, stepping down and across.
    const n = d.pinned.length;
    d.pinned.push({
      id: `card-${name}`, app: name, w: APP_CARD.w,
      x: CHAT_CARD.x + CHAT_CARD.w + APP_CARD.gap + (n % 6) * APP_CARD.step,
      y: CHAT_CARD.y + (n % 6) * APP_CARD.step,
    });
  });
  if (announce && !isOpen) thread.push("ref", "", name);
}

export function closeApp(thread: Surface, name: string): void {
  thread.mutate((d) => { d.pinned = d.pinned.filter((p) => p.app !== name); });
}

/**
 * One of a card's resize grips was dragged by (dx, dy). `edge` says which
 * ("n", "s", "e", "w" or a corner such as "nw"); `was` is the card's size
 * before.  The opposite edge stays where it is, so a grip on the top or left
 * also moves the card.  Only the dimension the grip controls is changed: an
 * app card resized sideways stays as tall as its app.
 */
export function resizeCard(thread: Surface, id: string, edge: string, dx: number, dy: number, was: { w: number; h: number }): void {
  thread.mutate((d) => {
    const card = id === "chat" ? d.chatAt : d.pinned.find((p) => p.id === id);
    if (!card) return;
    if (edge.includes("e") || edge.includes("w")) {
      const w = Math.max(CARD_MIN.w, Math.round(was.w + (edge.includes("w") ? -dx : dx)));
      if (edge.includes("w")) card.x = Math.max(0, Math.round(card.x + was.w - w));
      card.w = w;
    }
    if (edge.includes("n") || edge.includes("s")) {
      const h = Math.max(CARD_MIN.h, Math.round(was.h + (edge.includes("n") ? -dy : dy)));
      if (edge.includes("n")) card.y = Math.max(0, Math.round(card.y + was.h - h));
      card.h = h;
    }
    if (id !== "chat") d.pinned = [...d.pinned.filter((p) => p !== card), card as typeof d.pinned[number]];
  });
}

/** A card was dropped somewhere on the board: it moves there and comes to the front. */
export function moveCard(thread: Surface, id: string, x: number, y: number): void {
  const at = { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
  thread.mutate((d) => {
    if (id === "chat") {
      d.chatAt = { ...d.chatAt, ...at };
      return;
    }
    const card = d.pinned.find((p) => p.id === id);
    if (!card) return;
    Object.assign(card, at);
    d.pinned = [...d.pinned.filter((p) => p !== card), card];
  });
}

function isVisible(thread: Surface, name: string): boolean {
  return thread.messages.some((m) => m.kind === "app" && m.app === name) || thread.pinned.some((p) => p.app === name);
}

/** Bring the launcher, and data for apps not yet loaded, in line with the cache on disk. */
export function syncApps(host: Pick<CanvasHost, "store" | "workspace">): void {
  const apps = host.workspace.list();
  host.store.mutate((s) => {
    s.apps = apps.map((a) => ({ id: a.name, name: a.name, description: a.description }));
    for (const a of apps) if (!(a.name in s.data)) s.data[a.name] = resolveImages(structuredClone(a.data), host.workspace.projectDir);
    s.shaders = Object.fromEntries(apps.flatMap((a) => {
      const wgsl = host.workspace.shader(a.name);
      return wgsl === null ? [] : [[a.name, wgsl]];
    }));
  });
}

export function canvasTools(host: CanvasHost): ToolDefinition[] {
  const { store, workspace, renderer, transcript } = host;

  return [
    {
      name: "RenderApp",
      sdk: "ui.render",
      description:
        "Build an app from a brief and open it as a card on the board beside the conversation. A render agent writes the UI; you supply what to show and the data. " +
        "The app is saved in the project's cache under `name`; calling again with the same name changes it.",
      arguments: [
        { name: "name", description: "PascalCase name, e.g. ExperimentTree" },
        { name: "brief", description: "What the app shows and how it behaves (not how to code it)" },
        { name: "data", description: "The data to display — any JSON value; omit to keep an existing app's data", optional: true },
      ],
      returns: "{ name: string; shape: string; summary: string }",
      execute: async (args, ctx) => {
        const name = (args.name ?? "").trim();
        const nameProblem = checkAppName(name);
        if (nameProblem) return `Error: ${nameProblem}`;
        const brief = (args.brief ?? "").trim();
        if (!brief) return "Error: brief is empty — say what the app should show.";
        const parsed = parseData(args.data);
        if ("error" in parsed) return `Error: ${parsed.error}`;

        const existing = workspace.read(name);
        const data = args.data === undefined && existing ? existing.data : parsed.data;
        const shape = shapeOf(data);

        store.mutate((s) => { s.status = `Drawing ${name}`; });
        const result = await renderer.draw({
          task: appJob({
            name, brief, shape,
            sample: JSON.stringify(sampleOf(data), null, 2),
            existing: workspace.source(name),
            shader: workspace.shader(name),
            logic: workspace.logic(name),
          }),
          signal: ctx?.signal,
          save: async (source, shader, logic) => {
            if (source.trim() === "") return "the source is empty";
            const problem = await workspace.check(source);
            if (problem) return `the source does not parse: ${problem}`;
            const drawsOnGpu = /\bGpuCanvas\s*\(/.test(source);
            if (drawsOnGpu && !shader) return "the source has a GpuCanvas but no shader was given: pass the WGSL in Save's shader argument";
            if (shader && !drawsOnGpu) return "a shader was given but the source has no GpuCanvas to run it";
            if (shader) {
              const wrong = checkShader(shader);
              if (wrong) return `the shader does not compile:\n${wrong}`;
            }
            if (logic) {
              const wrong = await checkLogic(logic, data);
              if (wrong) return `the logic does not work: ${wrong}`;
            }
            workspace.save({ name, description: existing?.description ?? brief.split(/(?<=[.!?])\s/)[0]!.slice(0, 140), data, brief }, source, shader, logic);
            return null;
          },
        });
        if (!result.ok) return `Error: ${name} was not built — ${result.summary}`;

        store.mutate((s) => { s.data[name] = resolveImages(structuredClone(data), workspace.projectDir); });
        syncApps(host);
        await host.reload();
        // An app already on screen changes in place; a new one opens in the canvas.
        if (!isVisible(transcript, name)) showApp(transcript, name, "canvas");
        else if (transcript.pinned.some((p) => p.app === name)) showApp(transcript, name, "canvas");
        ctx?.setData?.({ name, shape, summary: result.summary });
        return `${existing ? "Updated" : "Built"} ${name} and showed it. ${result.summary}\nData shape: ${shape}`;
      },
    },
    {
      name: "SetAppData",
      sdk: "ui.setData",
      description: "Replace an app's data. The app re-renders live; keep the shape it was built for (see ui.list).",
      arguments: [
        { name: "name", description: "App name" },
        { name: "data", description: "The new data — any JSON value" },
      ],
      execute: async (args) => {
        const name = (args.name ?? "").trim();
        const app = workspace.read(name);
        if (!app) return `Error: no app named "${name}". ui.list() shows what exists.`;
        const parsed = parseData(args.data);
        if ("error" in parsed) return `Error: ${parsed.error}`;
        workspace.saveData({ ...app, data: parsed.data });
        store.mutate((s) => { s.data[name] = resolveImages(structuredClone(parsed.data), workspace.projectDir); });
        return `Updated data for ${name}.`;
      },
    },
    {
      name: "ShowApp",
      sdk: "ui.show",
      description: 'Show a cached app again: in the "canvas" beside the conversation (default), or "inline" inside the conversation when it belongs in the flow of the answer.',
      arguments: [
        { name: "name", description: "App name" },
        { name: "placement", description: '"canvas" or "inline"', optional: true },
      ],
      execute: async (args) => {
        const name = (args.name ?? "").trim();
        if (!workspace.read(name)) return `Error: no app named "${name}". ui.list() shows what exists.`;
        showApp(transcript, name, args.placement === "inline" ? "inline" : "canvas");
        return `Showing ${name}.`;
      },
    },
    {
      name: "ListApps",
      sdk: "ui.list",
      description: "The apps cached for this project, with what each shows and the shape of the data it expects.",
      arguments: [],
      returns: "Array<{ name: string; description: string; brief: string; shape: string; visible: boolean }>",
      retryable: true,
      execute: async (_args, ctx) => {
        const apps = workspace.list().map((a) => ({
          name: a.name,
          description: a.description,
          brief: a.brief ?? "",
          shape: shapeOf(a.data),
          visible: isVisible(transcript, a.name),
        }));
        ctx?.setData?.(apps);
        if (apps.length === 0) return "No apps cached yet.";
        return apps.map((a) => `${a.name} — ${a.description}\n  data: ${a.shape}`).join("\n");
      },
    },
    {
      name: "SetTheme",
      sdk: "ui.setTheme",
      description:
        `Restyle everything at once — the chat and every app follow the theme. Pass a preset name (${Object.keys(PRESETS).map((p) => `"${p}"`).join(", ")}) ` +
        `or an object with the tokens to change: ${THEME_TOKENS.join(", ")}. Colours are CSS values, radius is px. Takes effect immediately and is kept for the project.`,
      arguments: [{ name: "theme", description: 'A preset name, or tokens to change, e.g. { accent: "#f59e0b", radius: 4 }' }],
      returns: "Record<string, string | number>",
      execute: async (args, ctx) => {
        const raw = (args.theme ?? "").trim();
        let request: unknown = raw;
        if (raw.startsWith("{")) {
          try { request = JSON.parse(raw); } catch { return "Error: theme is not valid JSON."; }
        } else if (raw.startsWith('"')) {
          try { request = JSON.parse(raw); } catch { /* a bare name with a stray quote: resolved (and refused) as written */ }
        }
        const resolved = resolveTheme(store.state.theme, request);
        if ("error" in resolved) return `Error: ${resolved.error}`;
        store.mutate((s) => { s.theme = { ...resolved.theme }; });
        host.saveTheme(resolved.theme);
        ctx?.setData?.(resolved.theme);
        return `Theme set to ${resolved.theme.name}.`;
      },
    },
    {
      name: "GetTheme",
      sdk: "ui.theme",
      description: "The current theme tokens.",
      arguments: [],
      returns: "Record<string, string | number>",
      retryable: true,
      execute: async (_args, ctx) => {
        ctx?.setData?.({ ...store.state.theme });
        return JSON.stringify(store.state.theme, null, 2);
      },
    },
    {
      name: "ReshapeShell",
      sdk: "ui.reshape",
      description:
        `Change the chat interface itself. part is one of ${SHELL_PARTS.map((p) => `"${p}"`).join(", ")}: ` +
        '"Message" is how each message looks, "Composer" the input card, "Sidebar" the project and thread list, "Chat" the conversation pane, "Canvas" the app tabs, "Voice" the voice panel, "App" the layout of the whole window.',
      arguments: [
        { name: "part", description: SHELL_PARTS.join(" | ") },
        { name: "brief", description: "What should change" },
      ],
      returns: "{ part: string; summary: string }",
      execute: async (args, ctx) => {
        const part = (args.part ?? "").trim();
        if (!isShellPart(part)) return `Error: part must be one of ${SHELL_PARTS.join(", ")}.`;
        const brief = (args.brief ?? "").trim();
        if (!brief) return "Error: brief is empty.";

        store.mutate((s) => { s.status = `Reshaping ${part}`; });
        const result = await renderer.draw({
          task: shellJob({
            part, brief,
            current: workspace.readShell(part),
            others: SHELL_PARTS.filter((p) => p !== part).map((p) => `// ${p}.hypen\n${workspace.readShell(p)}`).join("\n"),
          }),
          signal: ctx?.signal,
          save: async (source) => {
            if (source.trim() === "") return "the source is empty";
            const problem = (await workspace.check(source)) ?? workspace.shellProblem(part, source);
            if (problem) return problem.startsWith("the shell") ? problem : `the source does not parse: ${problem}`;
            workspace.saveShell(part, source);
            return null;
          },
        });
        if (!result.ok) return `Error: ${part} was not changed — ${result.summary}`;
        await host.reload();
        ctx?.setData?.({ part, summary: result.summary });
        return `Reshaped ${part}. ${result.summary}`;
      },
    },
    {
      name: "RevertShell",
      sdk: "ui.revertShell",
      description: "Undo the last ui.reshape of one shell part.",
      arguments: [{ name: "part", description: SHELL_PARTS.join(" | ") }],
      execute: async (args) => {
        const part = (args.part ?? "").trim();
        if (!isShellPart(part)) return `Error: part must be one of ${SHELL_PARTS.join(", ")}.`;
        if (!workspace.revertShell(part)) return `Error: ${part} has not been changed, nothing to revert.`;
        await host.reload();
        return `Reverted ${part}.`;
      },
    },
    {
      name: "ResetShell",
      sdk: "ui.resetShell",
      description: "Restore the original chat interface. Apps are kept.",
      arguments: [],
      execute: async () => {
        workspace.resetShell();
        await host.reload();
        return "Shell reset.";
      },
    },
  ];
}
