/**
 * The UI workspace: `<project>/.astral/ui`.
 *
 * It holds the shell (`App.hypen`, seeded from this package and then owned
 * by the project) and every app the agent has saved:
 *
 *   .astral/ui/App.hypen            the shell: layout of the window
 *   .astral/ui/Message.hypen        the shell: one conversation entry
 *   .astral/ui/Composer.hypen       the shell: the input row
 *   .astral/ui/Voice.hypen          the shell: voice status and settings
 *   .astral/ui/AppHost.hypen        generated: mounts an app by name
 *   .astral/ui/apps/<Name>.hypen    a saved app — the project's component cache
 *   .astral/ui/apps/<Name>.json     its data, description, brief and data shape
 *   .astral/backup/<Part>.hypen     the shell part as it was before the last edit
 *
 * Hypen resolves component names statically, so "mount whichever app this
 * message names" is a generated `When` with one `Case` per saved app.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { Engine } from "@hypen-space/server";

export interface SavedApp {
  name: string;
  description: string;
  data: unknown;
  /** What the app was asked to show — the request the renderer worked from. */
  brief?: string;
}

/** The files that make up the shell, each replaceable on its own. */
export const SHELL_PARTS = ["App", "Sidebar", "Chat", "Message", "Composer", "Canvas", "Voice", "Settings"] as const;
export type ShellPart = (typeof SHELL_PARTS)[number];

export function isShellPart(name: string): name is ShellPart {
  return (SHELL_PARTS as readonly string[]).includes(name);
}

/**
 * What the shell must keep for the user to be able to talk to the agent,
 * wherever among its parts it lives.
 */
const SHELL_CONTRACT: { needle: RegExp; missing: string }[] = [
  { needle: /\.bind\(\s*@state\.input\s*\)/, missing: "an input bound with .bind(@state.input)" },
  { needle: /@actions\.send\b/, missing: "a control that fires @actions.send" },
  { needle: /@state\.messages\b/, missing: "the conversation (@state.messages)" },
];

/** Names an app may not take: they would shadow the shell or a built-in. */
const RESERVED = new Set([
  "app", "apphost", "sidebar", "chat", "message", "composer", "canvas", "voice", "settings", "column", "row", "box", "container", "center", "stack", "grid", "list", "spacer",
  "divider", "text", "heading", "paragraph", "image", "icon", "button", "input", "textarea", "checkbox",
  "switch", "select", "slider", "link", "card", "badge", "avatar", "spinner", "progressbar", "chart",
  "line", "area", "bars", "points", "axis", "rule", "marker", "path", "video", "audio", "router", "route",
  "hypenapp", "foreach", "when", "case", "if", "else",
]);

export function checkAppName(name: string): string | null {
  if (!/^[A-Z][A-Za-z0-9]{1,47}$/.test(name)) {
    return `"${name}" is not a valid app name: use PascalCase letters and digits, e.g. ExperimentTree.`;
  }
  if (RESERVED.has(name.toLowerCase())) return `"${name}" is reserved; pick a more specific name.`;
  return null;
}

export class Workspace {
  readonly uiDir: string;
  readonly appsDir: string;
  private engine: Engine | null = null;

  readonly projectDir: string;

  constructor(projectDir: string, private readonly seed: Record<ShellPart, string>) {
    this.projectDir = resolve(projectDir);
    this.uiDir = resolve(projectDir, ".astral", "ui");
    this.appsDir = join(this.uiDir, "apps");
  }

  /**
   * Create the workspace on first run, and bring an existing one up to date:
   * a shell part the project has not changed follows this package's version,
   * one the agent has reshaped is left alone.  "Not changed" means the file
   * still is the seed it was written from (recorded in .astral/shell.json);
   * a workspace from before that record counts a part as unchanged when it
   * has never been reshaped (no backup of it exists).
   */
  init(options: { resetShell?: boolean } = {}): void {
    mkdirSync(this.appsDir, { recursive: true });
    const recordFile = join(this.uiDir, "..", "shell.json");
    let record: Record<string, string> | null = null;
    try { record = JSON.parse(readFileSync(recordFile, "utf8")); } catch { /* no record yet */ }
    const seeded: Record<string, string> = { ...(record ?? {}) };
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    for (const part of SHELL_PARTS) {
      const file = this.shellFile(part);
      const pristine = () => {
        if (record?.[part]) return digest(readFileSync(file, "utf8")) === record[part];
        return !existsSync(join(this.uiDir, "..", "backup", `${part}.hypen`));
      };
      if (!existsSync(file) || options.resetShell || pristine()) {
        writeFileSync(file, this.seed[part]);
        seeded[part] = digest(this.seed[part]);
      }
    }
    writeFileSync(recordFile, JSON.stringify(seeded, null, 2));
    this.writeAppHost();
  }

  list(): SavedApp[] {
    if (!existsSync(this.appsDir)) return [];
    return readdirSync(this.appsDir)
      .filter((f) => f.endsWith(".hypen"))
      .map((f) => f.slice(0, -".hypen".length))
      .filter((name) => checkAppName(name) === null)
      .sort()
      .map((name) => this.read(name)!);
  }

  read(name: string): SavedApp | null {
    if (!existsSync(join(this.appsDir, `${name}.hypen`))) return null;
    let meta: { description?: string; data?: unknown; brief?: string } = {};
    try {
      meta = JSON.parse(readFileSync(join(this.appsDir, `${name}.json`), "utf8"));
    } catch {
      // No sidecar, or a hand-edited one that no longer parses: no data.
    }
    return { name, description: meta.description ?? "", data: meta.data ?? {}, ...(meta.brief ? { brief: meta.brief } : {}) };
  }

  source(name: string): string | null {
    const file = join(this.appsDir, `${name}.hypen`);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  /** The WGSL shader an app's GpuCanvas runs, if it has one. */
  shader(name: string): string | null {
    const file = join(this.appsDir, `${name}.wgsl`);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  /** The handlers an app runs itself (see logic.ts), if it has any. */
  logic(name: string): string | null {
    const file = join(this.appsDir, `${name}.mjs`);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  save(app: SavedApp, source: string, shader?: string, logic?: string): void {
    const logicFile = join(this.appsDir, `${app.name}.mjs`);
    if (logic) writeFileSync(logicFile, logic.trimEnd() + "\n");
    else rmSync(logicFile, { force: true });
    writeFileSync(join(this.appsDir, `${app.name}.hypen`), source.trimEnd() + "\n");
    const shaderFile = join(this.appsDir, `${app.name}.wgsl`);
    if (shader) writeFileSync(shaderFile, shader.trimEnd() + "\n");
    else rmSync(shaderFile, { force: true });
    this.saveData(app);
    this.writeAppHost();
  }

  saveData(app: SavedApp): void {
    writeFileSync(
      join(this.appsDir, `${app.name}.json`),
      JSON.stringify({ description: app.description, brief: app.brief, shape: shapeOf(app.data), data: app.data }, null, 2) + "\n",
    );
  }

  // ── Shell ──────────────────────────────────────────────────────────

  private shellFile(part: ShellPart): string {
    return join(this.uiDir, `${part}.hypen`);
  }

  readShell(part: ShellPart): string {
    return readFileSync(this.shellFile(part), "utf8");
  }

  /**
   * Why the shell would be unusable with `part` replaced by `source`, or
   * null.  Checked across all parts: the input may move from the composer
   * into the layout, but it may not disappear.
   */
  shellProblem(part: ShellPart, source: string): string | null {
    const whole = SHELL_PARTS.map((p) => (p === part ? source : this.readShell(p))).join("\n");
    const code = whole.replace(/\/\/.*$/gm, "");
    const missing = SHELL_CONTRACT.filter((rule) => !rule.needle.test(code)).map((rule) => rule.missing);
    return missing.length > 0 ? `the shell would lose ${missing.join(" and ")}` : null;
  }

  /** Replace one shell part, keeping the previous version for `revertShell`. */
  saveShell(part: ShellPart, source: string): void {
    const backupDir = join(this.uiDir, "..", "backup");
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(this.shellFile(part), join(backupDir, `${part}.hypen`));
    writeFileSync(this.shellFile(part), source.trimEnd() + "\n");
  }

  /** Put back what `saveShell` last replaced.  False when there is nothing to put back. */
  revertShell(part: ShellPart): boolean {
    const backup = join(this.uiDir, "..", "backup", `${part}.hypen`);
    if (!existsSync(backup)) return false;
    copyFileSync(backup, this.shellFile(part));
    return true;
  }

  resetShell(): void {
    this.init({ resetShell: true });
  }

  /** Regenerate the name -> component switch from what is on disk. */
  writeAppHost(): void {
    const cases = this.list().map((a) => `  Case("${a.name}") { ${a.name}() }`);
    const body = cases.length > 0 ? cases.join("\n") : `  Case("") { Spacer() }`;
    writeFileSync(
      join(this.uiDir, "AppHost.hypen"),
      `// Generated by Astral from apps/*.hypen — do not edit.\nWhen(@item.app) {\n${body}\n}\n`,
    );
  }

  /**
   * Parse Hypen source without touching the live UI.  Returns the parser's
   * message, or null when the source is well-formed.
   */
  async check(source: string): Promise<string | null> {
    if (!this.engine) {
      this.engine = new Engine();
      await this.engine.init();
    }
    try {
      this.engine.renderSource(source);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      try { this.engine.clearTree(); } catch { /* a failed render leaves nothing to clear */ }
    }
  }

  /** Check every template in the workspace; returns `file: message` lines. */
  async checkAll(): Promise<string[]> {
    const problems: string[] = [];
    const files = [
      ...SHELL_PARTS.map((part) => this.shellFile(part)),
      ...this.list().map((a) => join(this.appsDir, `${a.name}.hypen`)),
    ];
    for (const file of files) {
      const problem = await this.check(readFileSync(file, "utf8"));
      if (problem) problems.push(`${file}: ${problem}`);
    }
    return problems;
  }
}

/**
 * A compact TypeScript-ish description of a JSON value: enough for an agent
 * to know what an app's data looks like without reading the data.
 */
/**
 * Compile a GpuCanvas shader with the native window's own compiler.
 * Returns what is wrong with it, or null when it compiles — and also null
 * when there is no native binary to ask (Astral running in a browser only):
 * the canvas is native, so there is nothing to draw it there anyway.
 */
export function checkShader(wgsl: string, shell = process.env.ASTRAL_SHELL): string | null {
  if (wgsl.trim() === "") return "the shader is empty";
  if (!/@fragment\s+fn\s+fs_main\b/.test(wgsl)) return "the shader needs a fragment entry point: @fragment fn fs_main(...) -> @location(0) vec4f";
  if (!shell || !existsSync(shell)) return null;
  const dir = mkdtempSync(join(tmpdir(), "astral-wgsl-"));
  try {
    const file = join(dir, "shader.wgsl");
    writeFileSync(file, wgsl);
    const run = spawnSync(shell, ["--check-shader", file], { encoding: "utf8", timeout: 20_000 });
    if (run.status === 0) return null;
    if (run.status === 1) return (run.stdout || "the shader does not compile").trim().slice(0, 2000);
    return null; // the checker itself failed; do not block the save on it
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
};
const IMAGE_MAX_BYTES = 6 * 1024 * 1024;

/** `{ "$image": "plots/loss.png" }` — a picture on disk that an app shows. */
function imageRef(value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  const path = (value as { $image?: unknown }).$image;
  return keys.length === 1 && typeof path === "string" ? path : null;
}

/**
 * App data as the screen needs it: every `{ "$image": path }` becomes the
 * picture itself (a data URI an Image can show).  The saved data keeps the
 * reference, so a picture that is regenerated shows its new contents the
 * next time the data is set.  Only files inside the project are read; one
 * that is missing, too large or not a picture becomes "".
 */
export function resolveImages(value: unknown, projectDir: string): unknown {
  const path = imageRef(value);
  if (path !== null) {
    const root = resolve(projectDir);
    const file = resolve(root, path);
    const type = IMAGE_TYPES[extname(file).toLowerCase()];
    if (!type || !(file === root || file.startsWith(root + sep))) return "";
    try {
      if (statSync(file).size > IMAGE_MAX_BYTES) return "";
      return `data:${type};base64,${readFileSync(file).toString("base64")}`;
    } catch {
      return "";
    }
  }
  if (Array.isArray(value)) return value.map((v) => resolveImages(v, projectDir));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveImages(v, projectDir)]));
  }
  return value;
}

/**
 * `live` is app data as the screen has it (pictures resolved); `saved` is
 * what is on disk.  Returns `live` with every picture put back as the
 * `{ "$image": path }` reference `saved` has in the same place.
 */
export function keepImageRefs(live: unknown, saved: unknown): unknown {
  if (imageRef(saved) !== null && typeof live === "string") return saved;
  if (Array.isArray(live)) return live.map((v, i) => keepImageRefs(v, Array.isArray(saved) ? saved[i] : undefined));
  if (live !== null && typeof live === "object") {
    const from = saved !== null && typeof saved === "object" ? (saved as Record<string, unknown>) : {};
    return Object.fromEntries(Object.entries(live).map(([k, v]) => [k, keepImageRefs(v, from[k])]));
  }
  return live;
}

export function shapeOf(value: unknown, depth = 0): string {
  if (value === null) return "null";
  if (imageRef(value) !== null) return "image";
  if (Array.isArray(value)) {
    return value.length === 0 ? "[]" : `Array<${shapeOf(value[0], depth + 1)}>`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (depth >= 4) return "{…}";
    const shown = entries.slice(0, 24).map(([k, v]) => `${k}: ${shapeOf(v, depth + 1)}`);
    if (entries.length > shown.length) shown.push("…");
    return `{ ${shown.join("; ")} }`;
  }
  return typeof value;
}

/** A small, representative cut of a JSON value: short arrays, short strings. */
export function sampleOf(value: unknown, depth = 0): unknown {
  if (imageRef(value) !== null) return "data:image/png;base64,…";
  if (typeof value === "string") return value.length > 80 ? `${value.slice(0, 80)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 3).map((v) => sampleOf(v, depth + 1));
  if (value !== null && typeof value === "object") {
    if (depth >= 5) return "…";
    return Object.fromEntries(Object.entries(value).slice(0, 24).map(([k, v]) => [k, sampleOf(v, depth + 1)]));
  }
  return value;
}
