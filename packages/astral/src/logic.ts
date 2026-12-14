/**
 * App logic: the code an app runs itself, without the agent.
 *
 * An app is a Hypen template over its data.  Anything that only changes
 * what is on screen — zoom, pan, expand and collapse, selection, sorting,
 * filtering, paging — is a function of that data, and sending it through a
 * model makes every click take seconds.  So an app may ship handlers:
 *
 *   // apps/<Name>.mjs
 *   export default {
 *     zoom_in(data) { data.zoom = Math.min(2, data.zoom * 1.25); },
 *     toggle(data, { id }) { const n = data.nodes.find((n) => n.id === id); if (n) n.open = !n.open; },
 *   };
 *
 * `@actions.emit(event: "zoom_in", app: "<Name>")` then runs `zoom_in` here;
 * an event with no handler goes to the agent as before.  A handler changes
 * `data` in place.  It runs once per open window on that window's copy of
 * the data, so it must be deterministic: no Math.random(), no Date, no I/O.
 *
 * This is the agent's own code, written by the same agent that can already
 * run shell commands in the project; it is loaded in-process.
 */

import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type Handler = (data: any, payload: Record<string, unknown>) => unknown;
export type Logic = Record<string, Handler>;

async function load(file: string): Promise<Logic> {
  // The query makes each saved version its own module.
  const mod = await import(`${pathToFileURL(file).href}?v=${statSync(file).mtimeMs}`);
  const logic = mod.default;
  if (logic === null || typeof logic !== "object" || Array.isArray(logic)) {
    throw new Error("the logic must `export default { eventName(data, payload) { ... }, ... }`");
  }
  for (const [name, fn] of Object.entries(logic)) {
    if (typeof fn !== "function") throw new Error(`"${name}" is not a function: every entry of the default export is a handler`);
  }
  return logic as Logic;
}

/**
 * Check logic source before it is saved: it must load, and every handler
 * must run on a copy of the app's data without throwing.  Returns what is
 * wrong, or null.
 */
export async function checkLogic(source: string, data: unknown): Promise<string | null> {
  if (source.trim() === "") return "the logic is empty";
  const dir = mkdtempSync(join(tmpdir(), "astral-logic-"));
  try {
    const file = join(dir, "logic.mjs");
    writeFileSync(file, source);
    let logic: Logic;
    try {
      logic = await load(file);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    if (Object.keys(logic).length === 0) return "the logic has no handlers";
    for (const [name, fn] of Object.entries(logic)) {
      try {
        fn(structuredClone(data), {});
      } catch (err) {
        return `handler "${name}" throws when called with the app's data and an empty payload ({}): ${err instanceof Error ? err.message : String(err)}. Handlers must tolerate a missing payload field.`;
      }
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The handlers of each app, loaded from `<appsDir>/<Name>.mjs` and reloaded when the file changes. */
export class AppLogic {
  private readonly cache = new Map<string, { mtime: number; logic: Logic }>();

  constructor(private readonly appsDir: string) {}

  /** The handler for `event` in `app`, or null (no logic, no such handler, or the file does not load). */
  async handler(app: string, event: string): Promise<Handler | null> {
    if (!/^[A-Z][A-Za-z0-9]*$/.test(app)) return null;
    const file = join(this.appsDir, `${app}.mjs`);
    if (!existsSync(file)) return null;
    const mtime = statSync(file).mtimeMs;
    let entry = this.cache.get(app);
    if (!entry || entry.mtime !== mtime) {
      try {
        entry = { mtime, logic: await load(file) };
      } catch {
        return null;
      }
      this.cache.set(app, entry);
    }
    return Object.hasOwn(entry.logic, event) ? entry.logic[event]! : null;
  }
}
