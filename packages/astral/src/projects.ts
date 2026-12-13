/**
 * Projects: the directories Astral has been opened in.  A project is its
 * own world — its threads, cached apps, shell and theme all live in its
 * `.astral` directory — so switching project restarts Astral on another
 * directory.  This file only remembers which ones there are.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface ProjectEntry {
  path: string;
  name: string;
  openedAt: number;
}

export function defaultRegistryFile(): string {
  return join(process.env.ASTRAL_HOME ?? join(homedir(), ".astral"), "projects.json");
}

export class Projects {
  constructor(private readonly file: string = defaultRegistryFile()) {}

  /** Most recently opened first. */
  list(): ProjectEntry[] {
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as ProjectEntry[];
      return saved.filter((p) => typeof p?.path === "string").sort((a, b) => b.openedAt - a.openedAt);
    } catch {
      return [];
    }
  }

  /** Record that `path` was opened; returns its entry. */
  touch(path: string): ProjectEntry {
    const full = resolve(path);
    const entry: ProjectEntry = { path: full, name: basename(full) || full, openedAt: Date.now() };
    const rest = this.list().filter((p) => p.path !== full);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify([entry, ...rest].slice(0, 30), null, 2) + "\n");
    } catch {
      // The list of recents is a convenience; a read-only home is not an error.
    }
    return entry;
  }

  /** Add a directory to the list without marking it as just opened. */
  know(path: string): void {
    const full = resolve(path);
    const list = this.list();
    if (list.some((p) => p.path === full)) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify([...list, { path: full, name: basename(full) || full, openedAt: 0 }].slice(0, 30), null, 2) + "\n");
    } catch {
      // As with `touch`: a convenience, not a requirement.
    }
  }

  /** Why `path` cannot be opened as a project, or null. */
  static problem(path: string): string | null {
    const typed = path.trim();
    if (!typed) return "Type a folder path.";
    const full = resolve(typed.replace(/^~(?=$|\/)/, homedir()));
    if (!existsSync(full)) return `${full} does not exist.`;
    if (!statSync(full).isDirectory()) return `${full} is not a folder.`;
    return null;
  }

  static resolve(path: string): string {
    return resolve(path.trim().replace(/^~(?=$|\/)/, homedir()));
  }
}
