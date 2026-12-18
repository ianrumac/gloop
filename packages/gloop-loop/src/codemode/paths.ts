import type { ToolDefinition } from "../tools/types.js";

/** Object used for tools without an `sdk` path. */
export const FALLBACK_OBJECT = "tools";
/** Globals the SDK defines itself — a tool cannot claim them as its object. */
const RESERVED_OBJECTS = new Set(["skills", "state", "jobs", "console", "ToolError", "globalThis"]);
export const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export function toIdentifier(raw: string): string {
  const s = raw.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[0-9]/.test(s) || s === "" ? `_${s}` : s;
}

function parseSdkPath(path: string | undefined): { object: string; method: string } | null {
  if (!path) return null;
  const parts = path.split(".");
  if (parts.length !== 2) return null;
  const [object, method] = parts as [string, string];
  if (!IDENT_RE.test(object) || !IDENT_RE.test(method) || RESERVED_OBJECTS.has(object)) return null;
  return { object, method };
}

/** Declared method plus the tools.<Name> alias exposed by both runtimes. */
export function sdkPath(tool: ToolDefinition) {
  const name = toIdentifier(tool.name);
  const place = parseSdkPath(tool.sdk) ?? { object: FALLBACK_OBJECT, method: name };
  return { ...place, path: `${place.object}.${place.method}`, alias: `${FALLBACK_OBJECT}.${name}` };
}

/** A single registration claims at most two paths. Validate both before releasing the old ones. */
export class SdkPathIndex {
  private owners = new Map<string, string>();
  private byName = new Map<string, ReturnType<typeof sdkPath>>();

  register(tool: ToolDefinition, replace = false) {
    const next = sdkPath(tool);
    for (const key of [next.path, next.alias]) {
      const owner = this.owners.get(key);
      if (owner !== undefined && !(replace && owner === tool.name)) {
        throw new Error(`Duplicate SDK path "${key}" for tools "${owner}" and "${tool.name}"`);
      }
    }
    this.remove(tool.name);
    this.owners.set(next.path, tool.name);
    this.owners.set(next.alias, tool.name);
    this.byName.set(tool.name, next);
    return next;
  }

  remove(name: string) {
    const old = this.byName.get(name);
    if (!old) return;
    this.owners.delete(old.path);
    this.owners.delete(old.alias);
    this.byName.delete(name);
  }
}
