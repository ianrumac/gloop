import { readdirSync } from "fs";
import { join } from "path";
import type { ToolDefinition } from "./types.ts";
import { ToolRegistry } from "./registry.ts";
import {
  createNodeIO,
  createInvokeSkillTool,
  registerBuiltins as libRegisterBuiltins,
  type BuiltinIO,
  type ExecOptions,
  type ShellResult,
  type Skill,
} from "@hypen-space/gloop-loop";
import { readSessionTranscript } from "../core/task-mode.ts";
import { exec as shellExec, formatBackgrounded, readTailLines, type ShellResult as GloopShellResult } from "../../bin/shell.ts";

/** Thrown by the Reboot tool — caught by the outer run loop to trigger process restart. */
export class RebootError extends Error {
  constructor(public readonly reason: string) {
    super(`Reboot: ${reason}`);
    this.name = "RebootError";
  }
}

const BUILTIN_NAMES = new Set([
  "ReadFile",
  "WriteFile",
  "Patch_file",
  "Bash",
  "CompleteTask",
  "Reload",
  "Reboot",
  "AskUser",
  "ManageContext",
  "Remember",
  "Forget",
  "InvokeSkill",
  "Subagent",
  "SessionTranscript",
]);

/**
 * Map a shell.ts result onto the lib's `ShellResult`, which the lib's Bash
 * tool formats for the model.  A command left running in the background is
 * not a failure: it reports exit code 0 with the "still running, PID …"
 * status as its output, so the model sees that instead of `(exit code 1)`.
 */
export function toBuiltinShellResult(r: GloopShellResult): ShellResult {
  if (r.backgrounded) return { stdout: formatBackgrounded(r), stderr: "", exitCode: 0, backgrounded: true };
  return {
    stdout: r.stdout,
    stderr: r.stderr,
    exitCode: r.exitCode ?? 1,
    timedOut: r.timedOut,
  };
}

/** A command job's log: its output, with stderr set apart when there is any. */
function formatJobTail(out: string, err: string): string {
  return err.trim() ? `${out}\n[stderr]\n${err}` : out;
}

export interface BunIOOptions {
  /** Leave a Bash command without `timeoutMs` running in the background after this long.  Default 60s. */
  bashBackgroundAfterMs?: number;
}

/** Bun-specific IO adapter for the lib's builtin tools */
export function createBunIO(options: BunIOOptions = {}): BuiltinIO {
  return {
    ...createNodeIO(),
    async exec(command: string, timeoutMs?: number, signal?: AbortSignal, execOptions?: ExecOptions) {
      const job = execOptions?.job;
      const result = await shellExec({
        command,
        timeoutMs,
        signal,
        bgTimeoutMs: options.bashBackgroundAfterMs,
        // As a job the command is already in the background: wait for it,
        // and let the job's log read the files it writes to.
        ...(job && {
          noBackground: true,
          onStart: (files) => {
            job.setInfo({ pid: files.pid });
            job.setTail(async () => formatJobTail(
              ...(await Promise.all([readTailLines(files.stdout, 200), readTailLines(files.stderr, 50, 16 * 1024)])),
            ));
          },
        }),
      });
      if (job) {
        // The output files are gone once the command exits — keep the log
        // readable from what was collected.
        const lastLines = (text: string, n: number) => text.replace(/\n$/, "").split("\n").slice(-n).join("\n");
        const final = `${formatJobTail(lastLines(result.stdout, 200), lastLines(result.stderr, 50))}\n[exit code ${result.exitCode}]`;
        job.setTail(() => final);
      }
      return toBuiltinShellResult(result);
    },
  };
}

export interface BuiltinOptions extends BunIOOptions {
  clone?: boolean;
  /** When set, registers InvokeSkill so the agent can load skill bodies by name. */
  skills?: Skill[];
}

export function registerBuiltins(registry: ToolRegistry, options: BuiltinOptions = {}): void {
  // Register all portable builtins from the lib
  const toolsDir = join(process.cwd(), ".gloop", "tools");
  const builtins = new ToolRegistry();
  libRegisterBuiltins(builtins, createBunIO(options));

  const invokeSkill = createInvokeSkillTool(options.skills ?? []);
  if (invokeSkill) builtins.register(invokeSkill);

  // Gloop-specific: Subagent.  The loop's `classifySpawn` (taskSpawnOptions)
  // turns a call into a linked `gloop --task` child, so `execute` only runs
  // in a host that did not wire spawning.
  builtins.register({
    name: "Subagent",
    sdk: "agents.run",
    description:
      "Hand a self-contained task to a fresh gloop subagent and wait for its summary. Use it for long or separable work (explore, refactor, plan). The subagent starts with no knowledge of this conversation — put everything it needs in the task.",
    arguments: [
      { name: "task", description: "What the subagent should do, with all the context it needs" },
      { name: "model", description: "OpenRouter model id for the subagent, e.g. vendor/model-name. Leave it out to use the current model.", optional: true },
    ],
    // The engine attaches the spawn result; a failed subagent is a failed call.
    returns: "{ summary: string; exitCode: number; /** Its session log — read it with agents.transcript(log). */ log?: string }",
    execute: async () => {
      throw new Error("Subagents are not available in this session.");
    },
  });

  // Gloop-specific: read a session log (a subagent's, or any under
  // .gloop/sessions/) as a transcript instead of raw JSONL events.
  builtins.register({
    name: "SessionTranscript",
    sdk: "agents.transcript",
    description:
      "Read a gloop session log as a readable transcript: the messages, tool calls and results of that agent, most recent last. Use it to see what a subagent actually did — its log path is in the Subagent result (`log`) and in a running job's `info.log`.",
    arguments: [
      { name: "log", description: "Path of the session log (.jsonl), e.g. .gloop/sessions/<name>.jsonl" },
      { name: "maxChars", description: "Keep at most this many characters, from the end. Default 12000; 0 = everything.", optional: true, type: "number" },
    ],
    retryable: true,
    execute: async (args) => {
      const path = args.log?.trim() ?? "";
      if (!path || !(await Bun.file(path).exists())) throw new Error(`No session log at ${path || "(empty path)"}`);
      const max = args.maxChars !== undefined && args.maxChars !== "" ? Number(args.maxChars) : undefined;
      if (max !== undefined && (!Number.isFinite(max) || max < 0)) throw new Error(`Invalid maxChars: ${args.maxChars}`);
      return (await readSessionTranscript(path, max)) || "(the log has no events yet)";
    },
  });

  // Gloop-specific: Reboot tool (only in clone mode)
  if (options.clone) {
    builtins.register({
      name: "Reboot",
      sdk: "gloop.reboot",
      description:
        "Save the current conversation history, restart with fresh code, and resume where you left off. Use this after modifying the agent's own codebase so changes take effect.",
      arguments: [
        { name: "reason", description: "Why you are rebooting (shown on resume)" },
      ],
      execute: async (args) => {
        throw new RebootError(args.reason || "Reboot requested");
      },
    });
  }

  // Gloop-specific: Reload custom tools from .gloop/tools/
  builtins.register({
    name: "Reload",
    sdk: "gloop.reload",
    description: "Reload custom tools from .gloop/tools/ directory",
    arguments: [],
    returns: "{ loaded: number; tools: string[]; errors: string[] }",
    execute: async (_args, ctx) => {
      const custom = new Map<string, ToolDefinition>();
      const errors: string[] = [];

      try {
        const files = readdirSync(toolsDir).filter((f) => f.endsWith(".ts"));

        for (const file of files) {
          const absPath = join(toolsDir, file);
          try {
            const module = await import(`${absPath}?t=${crypto.randomUUID()}`);
            const def: ToolDefinition | undefined = module.default;

            if (!def || typeof def.name !== "string" || !def.name || !Array.isArray(def.arguments) || typeof def.execute !== "function") {
              errors.push(`${file}: expected a default export with name, arguments and execute`);
              continue;
            }

            if (builtins.has(def.name) || BUILTIN_NAMES.has(def.name)) {
              errors.push(`${file}: can't shadow builtin "${def.name}"`);
              continue;
            }

            if (custom.has(def.name)) throw new Error(`duplicate tool "${def.name}"`);
            custom.set(def.name, def);

            if (typeof module.setToolExecutor === "function") {
              module.setToolExecutor(async (name: string, args: Record<string, string>) => {
                const tool = registry.get(name);
                if (!tool) return `Unknown tool: ${name}`;
                return tool.execute(args);
              });
            }
          } catch (err: any) {
            errors.push(`${file}: ${err.message}`);
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(String(error));
      }

      if (ctx?.signal?.aborted) throw ctx.signal.reason;
      if (!errors.length) {
        try {
          registry.replace([...builtins.getAll(), ...custom.values()]);
        } catch (error) {
          // A path conflict is a failed reload, including on CLI startup.
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
      if (errors.length) ctx?.deferCompletion?.();
      const loaded = errors.length ? 0 : custom.size;
      let result = `${errors.length ? "Reload failed. Previous tools retained." : "Reloaded."} ${loaded} custom tool(s) loaded. ${registry.getAll().length} total tools available: [${registry.names().join(", ")}]`;
      if (errors.length) {
        result += `\nErrors:\n${errors.map((e) => `  - ${e}`).join("\n")}`;
      }
      ctx?.setData?.({ loaded, tools: registry.names(), errors });
      return result;
    },
  });
  registry.replace([...registry.getAll(), ...builtins.getAll()]);
}
