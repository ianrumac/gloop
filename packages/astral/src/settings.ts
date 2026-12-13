/**
 * Settings: how Astral is set up for this user, across projects.  Kept in
 * `~/.astral/settings.json`, readable only by the user since it holds an
 * API key.  The key itself is never sent to a window — the interface is
 * told only whether one is set and its last four characters.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { EngineKind } from "./engine.js";

export interface Settings {
  /** The agent new threads run on. */
  engine: EngineKind;
  /** OpenRouter key: the gloop engine, the render agent and voice. */
  openrouterKey: string;
  /** OpenRouter model id for the gloop engine and the render agent. */
  model: string;
  /** Model for the Claude Code engine; empty means its own default. */
  claudeModel: string;
  /** Model for the Codex engine; empty means its own default. */
  codexModel: string;
  /**
   * How the Claude Code and Codex engines are paid for: "login" uses each
   * tool's own sign-in or API key as already set up on this machine;
   * "openrouter" points them at OpenRouter with the key above.
   */
  claudeAuth: "login" | "openrouter";
  codexAuth: "login" | "openrouter";
  /** Bring this project's Claude Code / Codex sessions in as threads. */
  importClaude: boolean;
  importCodex: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  engine: "gloop",
  openrouterKey: "",
  model: "anthropic/claude-sonnet-5.5",
  claudeModel: "",
  codexModel: "",
  claudeAuth: "login",
  codexAuth: "login",
  importClaude: true,
  importCodex: true,
};

export function astralHome(): string {
  return process.env.ASTRAL_HOME ?? join(homedir(), ".astral");
}

export class SettingsStore {
  current: Settings;

  constructor(private readonly file: string = join(astralHome(), "settings.json"), overrides: Partial<Settings> = {}) {
    let saved: Partial<Settings> = {};
    try {
      if (existsSync(file)) saved = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // Unreadable settings fall back to the defaults rather than stopping Astral.
    }
    this.current = { ...DEFAULT_SETTINGS, ...saved };
    // A key in the environment is used when none has been saved.
    if (!this.current.openrouterKey && process.env.OPENROUTER_API_KEY) this.fromEnv = process.env.OPENROUTER_API_KEY;
    Object.assign(this.current, overrides);
  }

  private fromEnv = "";

  /** The key to use: the saved one, else the environment's. */
  get openrouterKey(): string {
    return this.current.openrouterKey || this.fromEnv;
  }

  /** How the key is described to the interface: never the key itself. */
  get keyHint(): string {
    const key = this.openrouterKey;
    if (!key) return "";
    return `${this.current.openrouterKey ? "saved" : "from the environment"} · ends in ${key.slice(-4)}`;
  }

  update(patch: Partial<Settings>): void {
    Object.assign(this.current, patch);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.current, null, 2) + "\n", { mode: 0o600 });
      chmodSync(this.file, 0o600);
    } catch {
      // A read-only home keeps the change for this run only.
    }
  }
}
