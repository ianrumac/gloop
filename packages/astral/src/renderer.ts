/**
 * The render agent: a second, short-lived AgentLoop on the same model whose
 * only job is to turn a brief into Hypen source.  Each job gets a fresh
 * agent, so drawing never costs the main conversation any context — the
 * main agent sees a one-line result, not the source or the retries.
 */

import { AgentLoop, type AIProvider, type ToolDefinition } from "@hypen-space/gloop-loop";
import { renderPrompt } from "./prompt.js";

export interface RenderJob {
  /** The task, as the render agent's user message. */
  task: string;
  /**
   * Validate and store the source.  Returns an error for the render agent
   * to fix, or null once it is saved.
   */
  save: (source: string, shader?: string, logic?: string) => Promise<string | null>;
  signal?: AbortSignal;
}

export interface RenderResult {
  ok: boolean;
  /** The render agent's closing sentence, or why nothing was saved. */
  summary: string;
  /** How many times it tried to save. */
  attempts: number;
}

export interface RendererOptions {
  /** Read at each job, so a key or model changed in settings applies to the next one. */
  provider: () => AIProvider;
  model: () => string;
  /** Saves the render agent may attempt before the job is failed.  Default 4. */
  maxAttempts?: number;
  onStatus?: (status: string) => void;
}

export class Renderer {
  constructor(private readonly options: RendererOptions) {}

  async draw(job: RenderJob): Promise<RenderResult> {
    const maxAttempts = this.options.maxAttempts ?? 4;
    let attempts = 0;
    let saved = false;
    let lastError = "the render agent did not save anything";
    let reply = "";

    const save: ToolDefinition = {
      name: "Save",
      description: "Save the Hypen source for this job. Returns an error to fix, or confirms it is saved.",
      arguments: [
        { name: "source", description: "The complete Hypen source: exactly one root element" },
        { name: "shader", description: "Only for an app with a GpuCanvas: the complete WGSL shader it runs", optional: true },
        { name: "logic", description: "The app's own event handlers, as a JavaScript module: export default { eventName(data, payload) { ... } }. For every interaction that needs no agent.", optional: true },
      ],
      execute: async (args) => {
        attempts += 1;
        const problem = await job.save(args.source ?? "", args.shader?.trim() ? args.shader : undefined, args.logic?.trim() ? args.logic : undefined);
        if (problem === null) {
          saved = true;
          return "Saved.";
        }
        lastError = problem;
        if (attempts >= maxAttempts) {
          void agent.interrupt();
          return `Error: ${problem}\nNo attempts left.`;
        }
        this.options.onStatus?.(`Fixing the drawing (attempt ${attempts + 1})`);
        return `Error: ${problem}\nFix the source and call Save again.`;
      },
    };

    const agent = new AgentLoop({
      id: "render",
      provider: this.options.provider(),
      model: this.options.model(),
      system: renderPrompt(),
      tools: [save],
      confirm: async () => true,
    });
    agent.on("stream_chunk", (e) => { reply += e.text; });
    agent.on("stream_done", () => { if (!saved) reply = ""; });
    const abort = () => { void agent.interrupt(); };
    job.signal?.addEventListener("abort", abort, { once: true });

    try {
      await agent.sendSync(job.task);
    } catch (err) {
      // Running out of attempts ends the job by interrupting it; the reason
      // to report is then the last save error, not the interrupt.
      if (!saved && attempts < maxAttempts) lastError = err instanceof Error ? err.message : String(err);
    } finally {
      job.signal?.removeEventListener("abort", abort);
      await agent.stop();
    }

    if (!saved) return { ok: false, summary: lastError, attempts };
    return { ok: true, summary: reply.trim().slice(0, 400), attempts };
  }
}
