/**
 * The tools that let the agent draw: save an app, feed it data, put it on
 * screen, and reload the shell after editing it.
 */

import type { ToolDefinition } from "@hypen-space/gloop-loop";
import type { Store } from "./store.js";
import { checkAppName, type Workspace } from "./workspace.js";

export interface CanvasHost {
  store: Store;
  workspace: Workspace;
  /** Re-discover templates and reconnect every surface. */
  reload(): Promise<void>;
}

type Placement = "inline" | "stage" | "none";

function parsePlacement(raw: string | undefined): Placement {
  return raw === "stage" || raw === "none" ? raw : "inline";
}

function parseData(raw: string | undefined): { data: unknown } | { error: string } {
  if (raw === undefined || raw.trim() === "") return { data: {} };
  try {
    return { data: JSON.parse(raw) };
  } catch (err) {
    return { error: `data is not valid JSON: ${err instanceof Error ? err.message : err}` };
  }
}

/** Put an app on screen. */
export function showApp(store: Store, name: string, placement: Placement): void {
  if (placement === "inline") {
    store.push("app", "", name);
  } else if (placement === "stage") {
    store.mutate((s) => {
      if (!s.pinned.some((p) => p.app === name)) s.pinned.push({ id: `pin-${name}`, app: name });
    });
  }
}

export function syncApps(host: CanvasHost): void {
  const apps = host.workspace.list();
  host.store.mutate((s) => {
    s.apps = apps.map((a) => ({ id: a.name, name: a.name, description: a.description }));
    for (const a of apps) if (!(a.name in s.data)) s.data[a.name] = structuredClone(a.data);
    s.pinned = s.pinned.filter((p) => apps.some((a) => a.name === p.app));
  });
}

export function canvasTools(host: CanvasHost): ToolDefinition[] {
  const { store, workspace } = host;

  return [
    {
      name: "RenderApp",
      description:
        "Create or replace an app (a Hypen component) and show it in the UI. The app is saved and can be reopened later. " +
        "It reads its data from @state.data.<name>.",
      arguments: [
        { name: "name", description: "PascalCase component name, e.g. ExperimentTree" },
        { name: "source", description: "Hypen source: exactly one root element" },
        { name: "data", description: "JSON value exposed as @state.data.<name>", optional: true },
        { name: "description", description: "One line saying what the app shows", optional: true },
        { name: "placement", description: '"inline" in the chat (default), "stage" beside it, or "none"', optional: true },
      ],
      execute: async (args) => {
        const name = (args.name ?? "").trim();
        const nameProblem = checkAppName(name);
        if (nameProblem) return `Error: ${nameProblem}`;
        const source = args.source ?? "";
        if (source.trim() === "") return "Error: source is empty.";
        const parsed = parseData(args.data);
        if ("error" in parsed) return `Error: ${parsed.error}`;
        const problem = await workspace.check(source);
        if (problem) return `Error: the Hypen source does not parse, nothing was changed.\n${problem}`;

        const existing = workspace.read(name);
        const data = args.data === undefined && existing ? existing.data : parsed.data;
        workspace.save({ name, description: args.description ?? existing?.description ?? "", data }, source);
        store.mutate((s) => { s.data[name] = structuredClone(data); });
        syncApps(host);
        await host.reload();
        // A replaced app that is already on screen updates in place.
        const visible = store.state.messages.some((m) => m.app === name) || store.state.pinned.some((p) => p.app === name);
        const placement = parsePlacement(args.placement);
        if (!(existing && visible && args.placement === undefined)) showApp(store, name, placement);
        return `${existing ? "Updated" : "Saved"} ${name} at ${workspace.appsDir}/${name}.hypen and showed it (${placement}).`;
      },
    },
    {
      name: "SetAppData",
      description: "Replace an app's data (@state.data.<name>). The app re-renders live; its template is untouched.",
      arguments: [
        { name: "name", description: "App name" },
        { name: "data", description: "JSON value" },
      ],
      execute: async (args) => {
        const name = (args.name ?? "").trim();
        const app = workspace.read(name);
        if (!app) return `Error: no app named "${name}". ListApps shows what exists.`;
        const parsed = parseData(args.data);
        if ("error" in parsed) return `Error: ${parsed.error}`;
        workspace.saveData({ ...app, data: parsed.data });
        store.mutate((s) => { s.data[name] = structuredClone(parsed.data); });
        return `Updated data for ${name}.`;
      },
    },
    {
      name: "ShowApp",
      description: "Show a saved app again, inline in the chat or on the stage beside it.",
      arguments: [
        { name: "name", description: "App name" },
        { name: "placement", description: '"inline" (default) or "stage"', optional: true },
      ],
      execute: async (args) => {
        const name = (args.name ?? "").trim();
        if (!workspace.read(name)) return `Error: no app named "${name}". ListApps shows what exists.`;
        showApp(store, name, parsePlacement(args.placement));
        return `Showing ${name}.`;
      },
    },
    {
      name: "ListApps",
      description: "List the saved apps.",
      arguments: [],
      retryable: true,
      execute: async () => {
        const apps = workspace.list();
        if (apps.length === 0) return "No apps saved yet.";
        return apps.map((a) => `${a.name}${a.description ? ` — ${a.description}` : ""}`).join("\n");
      },
    },
    {
      name: "ReadApp",
      description: "Read a saved app's Hypen source and current data.",
      arguments: [{ name: "name", description: "App name" }],
      retryable: true,
      execute: async (args) => {
        const name = (args.name ?? "").trim();
        const source = workspace.source(name);
        if (source === null) return `Error: no app named "${name}".`;
        return `# ${name}.hypen\n${source}\n# data\n${JSON.stringify(store.state.data[name] ?? {}, null, 2)}`;
      },
    },
    {
      name: "ReloadUI",
      description:
        "Apply edits made to the UI workspace files (the shell App.hypen, or an app's .hypen) to the running interface. " +
        "Refuses, changing nothing, if a template does not parse.",
      arguments: [],
      execute: async () => {
        const problems = await workspace.checkAll();
        if (problems.length > 0) {
          return `Error: not reloaded, fix these first:\n${problems.join("\n")}`;
        }
        workspace.writeAppHost();
        syncApps(host);
        await host.reload();
        return "UI reloaded.";
      },
    },
  ];
}
