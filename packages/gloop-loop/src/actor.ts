/**
 * AgentLoop — the high-level, actor-style, event-sourced entry point.
 *
 * The loop is modeled as an **actor** with a fluent, chainable surface:
 *   - `start()` kicks off a single long-lived async loop.
 *   - `send(msg)` enqueues a message (does NOT auto-start).
 *   - `sendSync(msg)` enqueues, auto-starts, and awaits that turn's completion.
 *   - `on(type, handler)` subscribes to a specific event type with a typed
 *     handler.  `onEvent(listener)` subscribes to the full firehose.
 *   - `attach(hook)` attaches a hook (or another agent) that can never
 *     break the loop.
 *   - `interrupt()` aborts the current turn; the loop keeps running.
 *   - `stop()` drains and tears down.
 *
 * …and it is **event-sourced**: every input, output, tool call, memory op,
 * prompt change and lifecycle transition is appended to an `EventLog`
 * (`agent.log`).  `agent.snapshot()` folds the log back into state, and
 * `AgentLoop.resume({ store })` rebuilds an actor from a persisted log,
 * re-queueing whatever turn was cut off.
 *
 * @example Script — one message
 * ```ts
 * const agent = new AgentLoop({ provider, model, system });
 * agent.on("stream_chunk", e => process.stdout.write(e.text));
 * await agent.sendSync("What files are here?");
 * await agent.stop();
 * ```
 *
 * @example Durable + resumable
 * ```ts
 * const store = createJsonlEventStore(".gloop/session.jsonl");
 * const agent = await AgentLoop.resume({ provider, model, system, store });
 * agent.start();   // continues where the last process died
 * ```
 *
 * @example Attach a second agent
 * ```ts
 * bridgeAgents(coder, reviewer, { on: "task_complete", map: e => `Review: ${e.summary}` });
 * ```
 */

import type { AIProvider, ReasoningConfig, Usage } from "./ai/types.js";
import { AI, type AIConversation } from "./ai/builder.js";
import { ToolRegistry } from "./tools/registry.js";
import type { BuiltinIO } from "./tools/builtins.js";
import type { ToolDefinition } from "./tools/types.js";
import {
  run as runCore,
  resumeToolBatch,
  mkWorld,
  AbortError,
  raceAbort,
  type Effects,
  type LoopConfig,
  type World,
  type SpawnResult,
  type SpawnCall,
  type CoreEvent,
  normalizeCompactAt,
} from "./core/core.js";
import { llmContextStrategy } from "./defaults/context-manager.js";
import { describeTrim, contextProjector, trimContext, type CompactAtTokens, type ContextStrategy } from "./context.js";
import { mergeSkillsIntoSystem } from "./skills.js";
import { codeModeSdk, resolveCodeMode, sdkExclusions } from "./codemode/index.js";
import { Suspension, SuspendedCall, type PendingCall, type ContinuationState } from "./suspend.js";
import { JobManager, formatJobReport } from "./jobs.js";
import type { Job } from "./jobs.js";
import { DEFAULT_MAX_TOOL_OUTPUT_CHARS, toolOutput } from "./tools/output.js";
import type { CodeModeConfig, Sdk } from "./codemode/index.js";
import type { Skill } from "./skills.js";
import { withSpan } from "./trace.js";
import {
  type AgentEvent,
  type AgentEventType,
  type AgentMessage,
  type LogEvent,
  type AgentEventListener,
  type TurnStatus,
  type EventEnvelope,
  toErrorInfo,
} from "./events.js";
import { EventLog, type EventStore } from "./log.js";
import { projectState, messagesToRequeue, addUsage, type AgentState } from "./state.js";
import type { RetryConfig } from "./retry.js";
import type { AgentHook, HookTarget, SendOptions } from "./hooks.js";

// Re-exported so existing `import { AgentEvent } from "./agent.js"` keeps working.
export type {
  AgentMessage,
  AgentMessageRole,
  AgentEvent,
  AgentEventListener,
  LogEvent,
  MessageQueuedEvent,
  TurnStartEvent,
  TurnEndEvent,
  BusyEvent,
  IdleEvent,
  QueueChangedEvent,
  UserMessageEvent,
  AssistantMessageEvent,
  ToolMessageEvent,
  HistoryReplacedEvent,
  HistoryClearedEvent,
  SystemSetEvent,
  SystemRefreshedEvent,
  ToolsChangedEvent,
  LlmRequestEvent,
  StreamChunkEvent,
  StreamDoneEvent,
  LlmResponseEvent,
  LlmErrorEvent,
  ToolStartEvent,
  ToolDoneEvent,
  RetryEvent,
  MemoryEvent,
  ConfirmRequestEvent,
  ConfirmResponseEvent,
  AskRequestEvent,
  AskResponseEvent,
  SpawnStartEvent,
  SpawnDoneEvent,
  JobStartEvent,
  JobDoneEvent,
  TaskCompleteEvent,
  InterruptedEvent,
  ErrorEvent,
  FatalEvent,
  HookErrorEvent,
  RestoredEvent,
} from "./events.js";

// ============================================================================
// Options
// ============================================================================

/** A confirm / ask prompt waiting for the host's answer. */
interface PendingPrompt<T> {
  resolve: (value: T) => void;
  eventId: string;
  /** The asker's signal (the turn's, or a job's). */
  signal?: AbortSignal;
  /** Answer it with the "withdrawn" value on the asker's behalf. */
  withdraw: () => void;
}

/** Heading `mergeSkillsIntoSystem` writes — used to avoid merging twice. */
const SKILLS_MARKER = "==== AVAILABLE SKILLS ====";

export interface AgentLoopOptions {
  /** AI provider (e.g. new OpenRouterProvider({ apiKey: "..." })) */
  provider: AIProvider;
  /** Model identifier (e.g. "anthropic/claude-sonnet-5.5") */
  model: string;
  /** System prompt */
  system?: string;
  /**
   * Optional skills (discovered by the host). Names and descriptions are merged
   * into the system prompt; `/skill-name` input is resolved to the skill body.
   */
  skills?: Skill[];
  /**
   * Code mode: the model gets one `RunCode` tool and writes code against an
   * SDK generated from the tools and skills (`await fs.read(path)`,
   * `await skills.deploy.load()`), instead of one function call per tool.
   * `true` uses the defaults — see `CodeModeConfig`.  `agent.sdk()` returns
   * the current SDK, including methods loaded after the first request.
   */
  codeMode?: boolean | CodeModeConfig;
  /** Custom BuiltinIO for primitiveTools(). Only used when tools is not provided. */
  io?: BuiltinIO;
  /** Tools to use. Defaults to `primitiveTools(io)` on Node/Bun and an empty catalog on /core. */
  tools?: ToolDefinition[];

  // ---- Event sourcing ----

  /** Agent id stamped on every event.  Default: `"agent"`. */
  id?: string;
  /**
   * Share an existing log (e.g. a parent agent's) so this agent's events
   * join the same graph.  Default: a fresh `EventLog`.
   */
  eventLog?: EventLog;
  /**
   * Persist the log.  Ignored when `eventLog` is given (configure the store
   * on the shared log instead).  Use `AgentLoop.resume` to rebuild from it.
   */
  store?: EventStore;
  /** Opt out of retaining streaming chunks in long-lived agents. */
  retainChunks?: boolean;
  /** Fail the turn if persistence fails. */
  strictPersistence?: boolean;
  /** Optional shared concurrency admission, released when the job settles. */
  acquireJob?: () => () => void;
  /** Hooks attached at construction — same as calling `attach` for each. */
  hooks?: ReadonlyArray<AgentHook<AgentEventType>>;
  /**
   * Retry policies for the LLM and tool boundaries.  Off by default.
   *
   * @example
   * ```ts
   * retry: { llm: { attempts: 3, backoffMs: 500 } }
   * ```
   */
  retry?: RetryConfig;

  // ---- Injected dependencies ----
  //
  // All agent output is published via the event log.  The only callbacks the
  // actor still accepts are for behaviour that cannot be modelled as a pure
  // event — side-effecting writes (memory, system refresh) and subprocess
  // spawning.  For confirm / ask, prefer the default request-event flow
  // (`confirm_request` / `ask_request` + `respondToConfirm` / `respondToAsk`);
  // the direct callbacks below are kept only for non-interactive callers
  // (headless mode, tests) where there is no human to prompt.

  /**
   * Direct answer to a confirmation prompt.  If omitted (the default), the
   * actor emits a `confirm_request` event and the host answers via
   * `respondToConfirm(id, ok)`.
   */
  confirm?: (command: string) => Promise<boolean | Suspension> | Suspension;
  /**
   * Direct answer to a free-form question.  If omitted (the default), the
   * actor emits an `ask_request` event and the host answers via
   * `respondToAsk(id, answer)`.
   */
  ask?: (question: string) => Promise<string | Suspension> | Suspension;

  /**
   * Persist a memory entry.  **Default: no-op** — the lib does not write to
   * disk unless you explicitly opt in.  Use `createFileMemory()` for simple
   * file-backed memory, or pass your own persistence callback.
   *
   * The `memory` event still fires regardless, so subscribers know the
   * agent called Remember.
   */
  remember?: (content: string, signal?: AbortSignal) => Promise<void>;
  /**
   * Remove a memory entry.  **Default: no-op.**  See `remember`.
   */
  forget?: (content: string, signal?: AbortSignal) => Promise<void>;
  /**
   * Rebuild the system prompt.  May return the new prompt as a string, in
   * which case the actor wires it into the conversation for you.
   */
  refreshSystem?: (signal?: AbortSignal) => Promise<string | void>;
  /** Install a new tool at runtime.  Default: "not available" stub. */
  installTool?: (source: string, signal?: AbortSignal) => Promise<string>;
  /** Render a human-readable tool list.  Default: registry names. */
  listTools?: () => string;
  /**
   * Spawn a subagent to handle a sub-task.  Default: "not configured" stub.
   * `call.cause` references this agent's `spawn_start` event — hand it to the
   * child so its log links back; return `agent` / `log` in the result so
   * this log links forward.
   */
  spawn?: (task: string, call: SpawnCall) => Promise<SpawnResult>;

  /**
   * Classify a turn error as **fatal**.
   *
   * When the predicate returns `true`, the actor emits a `fatal` event
   * (not `error`), clears the inbox (rejecting queued `sendSync` calls), and
   * stops the loop so the host can tear down cleanly.  The most common use
   * is catching a self-modifying agent's `Reboot` signal.  Applies to errors
   * thrown by tools too: a fatal error from `execute` is not turned into a
   * failed tool result, and is never retried.
   *
   * Return `false` (or omit) for normal per-turn errors: the actor keeps
   * running and processes the next queued message.
   */
  isFatal?: (error: Error) => boolean;

  /** Debug logger — `(label, content)` pairs.  Not the event log (see `eventLog`). */
  log?: (label: string, content: string) => void;

  /**
   * Optional tracer.  When provided, every turn opens an `agent.turn` span
   * with child spans for each LLM call (`ai.stream`), tool execution
   * (`tool.{name}`), memory op (`memory.{op}`), and user request
   * (`request.confirm` / `request.ask`).  When omitted, tracing is a noop.
   */
  tracer?: import("./trace.js").Tracer;

  /**
   * Optional onion-style interceptors applied at every boundary
   * (LLM call, tool call, memory op, confirm/ask, spawn).  Each
   * interceptor can observe, mutate inputs, transform outputs,
   * short-circuit, or retry.  `interceptors[0]` is outermost.
   */
  interceptors?: ReadonlyArray<import("./interceptors.js").Interceptor>;

  /**
   * Context compaction — what trims the history and when it runs
   * automatically.  See `ContextOptions`.
   *
   * @example
   * ```ts
   * context: { strategy: keepLastTurns(5), compactAtTokens: 150_000 }
   * ```
   */
  context?: ContextOptions;

  /**
   * @deprecated Use `context.strategy`.
   *
   * How context is trimmed when the model calls `ManageContext` or
   * `contextPruneInterval` fires: receives the agent's context graph
   * (`projectContext` — every message with the event and turn that wrote
   * it), returns the trimmed graph.  The result becomes the new history and
   * is logged as `history_replaced`; the log itself is never trimmed.
   * Default: `llmContextStrategy()` — a forked agent prunes and summarises.
   *
   * @example
   * ```ts
   * contextStrategy: keepLastTurns(5)
   * ```
   */
  contextStrategy?: ContextStrategy;

  // ---- Loop config ----
  /** @deprecated Use `context.everyToolCalls`.  Number of tool calls between automatic context prune. 0 disables. Default: 0 */
  contextPruneInterval?: number;
  /** Classify tool calls as spawn tasks. */
  classifySpawn?: LoopConfig["classifySpawn"];
  /**
   * Maximum LLM calls per turn — when set (> 0), stops a runaway
   * think→invoke loop with a `MaxIterationsError` instead of spinning
   * forever.  Default: 0 (disabled) — opt in per host.
   */
  maxIterations?: number;
  /**
   * Idle timeout for a single LLM stream (ms).  If the provider produces no
   * chunk for this long the stream is cancelled and the turn fails with an
   * `LlmIdleTimeoutError` instead of hanging the request.  0 disables.
   * Default: 120000 (2 minutes).
   */
  llmIdleTimeoutMs?: number;
  /**
   * Cap completion tokens per request.  Passed to the provider as max_tokens.
   * Default: unset — no `max_tokens` is sent and the provider's own limit
   * applies (a large explicit cap is rejected by some OpenAI-compatible
   * servers and by low-balance OpenRouter accounts).  A tool call cut off
   * by the cap is answered with an error asking the model to retry smaller.
   */
  maxTokens?: number;
  /**
   * Reasoning options for models that reason — `{ effort: "high" }`.
   * Default: unset (the model's own default).  Whatever reasoning a model
   * returns is kept on its assistant message and sent back with later
   * requests, with or without this option.
   */
  reasoning?: ReasoningConfig;
  /**
   * Cap on each tool result as the model sees it, in characters.  Longer
   * output keeps its head and tail around a `… [N characters omitted …] …`
   * marker.  `ToolDefinition.maxOutputChars` overrides it per tool.
   * 0 disables.  Default: 50_000.
   */
  maxToolOutputChars?: number;
}

/** Grouped context-compaction options (`AgentLoopOptions.context`). */
export interface ContextOptions {
  /**
   * How the history is trimmed — graph in, trimmed graph out (see
   * `ContextStrategy`).  Used for the model's `ManageContext` calls and the
   * automatic triggers below.  Default: `llmContextStrategy()`.
   */
  strategy?: ContextStrategy;
  /**
   * Check before model calls and after tool results. Estimate the next
   * prompt using reported usage plus growth, or estimate from the request
   * when usage is unavailable. A no-op waits for meaningful growth before
   * retrying. 0 / undefined disables.
   *
   * A range `{ trigger, target }` fires at `trigger` and asks the strategy
   * to bring the context down to `target` (`ContextStrategyContext.targetTokens`;
   * `foldTurns` and `llmContextStrategy` honour it), so the context settles
   * between the two.  `target` must be below `trigger` — the constructor
   * throws otherwise.  A bare number is a trigger with no target.
   */
  compactAtTokens?: CompactAtTokens;
  /** Run the strategy automatically every N tool calls.  0 / undefined disables. */
  everyToolCalls?: number;
}

export interface HydrateOptions {
  /**
   * Re-queue the turn that was in flight plus everything still in the inbox.
   * Default: `true`.
   */
  requeue?: boolean;
  /** Require manual reconciliation if a crash left a tool-using turn unfinished. */
  recovery?: "review" | "retry";
  /**
   * `"committed"` (default): roll history back to the last turn boundary so a
   * half-finished turn is re-run from a consistent state.
   * `"latest"`: keep every recorded write, including a cut-off turn's.
   */
  history?: "committed" | "latest";
}

export interface ResumeOptions extends AgentLoopOptions, HydrateOptions {
  /** Cancel loading the session. Does not affect subsequent turns. */
  signal?: AbortSignal;
}

// ============================================================================
// AgentLoop
// ============================================================================

export class AgentLoop implements HookTarget {
  readonly id: string;
  readonly log: EventLog;
  readonly registry: ToolRegistry;
  readonly convo: AIConversation;
  readonly world: World;

  private options: AgentLoopOptions;
  private loopConfig: LoopConfig;
  private effects: Effects;
  private debugLog?: (label: string, content: string) => void;

  // ---- Event delivery ----
  //
  // ONE path: every subscriber — `onEvent`, `on(type)`, `attach(hook)` — is a
  // hook on the log.  Handlers that throw produce a `hook_error` event and
  // never break the loop.  `listenerDetach` lets `off` / `offEvent` find the
  // hook a handler was wrapped in.
  private listenerDetach = new Map<(event: LogEvent) => void, () => void>();

  private typedListeners = new Map<AgentEventType, Map<AgentEventListener, () => void>>();
  private stopping?: Promise<void>;
  private usedIds = new Set<string>();

  // ---- Inbox ----
  private inbox: AgentMessage[] = [];
  private inboxWakers: Array<() => void> = [];
  private running = false;
  private loopPromise: Promise<void> | null = null;
  /** `sendSync` promises still waiting for their turn — rejected by `stop()` / a fatal error. */
  private pendingSends = new Map<string, { resolve(): void; reject(err: Error): void }>();
  /** `awaitIdle()` callers — resolved when the loop exits (stop / fatal). */
  private idleWaiters = new Set<() => void>();
  /** Running token totals (see `usage()`). */
  private usageTotals: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  // ---- Per-turn state ----
  /** True from the moment a message is dequeued until its turn_end — see `awaitIdle`. */
  private turnPending = false;
  private parked?: PendingCall;
  private continuation?: ContinuationState;
  private currentAbort: AbortController | null = null;
  private currentTurn: string | null = null;
  private turnStatus: TurnStatus = "ok";
  /** Id of the most recent event in the current turn — default causal parent. */
  private cursor: string | undefined;
  /** Open tool invocations by id — how `toolDone` finds its `tool_start`. */
  private openTools = new Map<string, { eventId: string; job?: string }>();
  /** `job_start` event ids by job id, so `job_done` can point at them. */
  private jobEventIds = new Map<string, string>();
  /** Serialises confirm / ask prompts: a host shows one at a time, jobs may ask concurrently. */
  private humanQueue: Promise<unknown> = Promise.resolve();
  private jobReportScheduled = false;

  /**
   * Background jobs.  Code mode starts them (`agents.run.start(task)`,
   * `jobs.start(fn)`); a host can start its own with `agent.jobs.start({ kind,
   * title, run })`.  Jobs outlive the turn that started them and are
   * cancelled by `stop()`.  When one finishes without its result having been
   * collected, the agent is sent a message about it.
   */
  readonly jobs: JobManager = new JobManager({
    acquire: () => this.options.acquireJob?.(),
    onStart: (job) => {
      const event = this.emit({ type: "job_start", id: job.id, kind: job.kind, title: job.title }, undefined, false);
      this.jobEventIds.set(job.id, event.eventId);
    },
    onDone: (job) => {
      this.emit(
        {
          type: "job_done",
          id: job.id,
          kind: job.kind,
          title: job.title,
          status: job.status as Exclude<Job["status"], "running">,
          summary: job.summary ?? "",
          durationMs: (job.endedAt ?? Date.now()) - job.startedAt,
        },
        this.jobEventIds.get(job.id),
        false,
      );
      this.jobEventIds.delete(job.id);
      // Mid-turn the code may still collect the result; report at turn end.
      if (!this.turnPending) this.scheduleJobReport();
    },
  });
  private toolIdCounter = 0;
  private messageIdCounter = 0;
  private lastLlmRequestId: string | undefined;
  private queuedEventIds = new Map<string, string>();

  // ---- Pending UI requests (for the default confirm/ask flow) ----
  private pendingConfirms = new Map<string, PendingPrompt<boolean>>();
  private pendingAsks = new Map<string, PendingPrompt<string>>();
  private requestCounter = 0;

  private releaseWriter?: () => void;
  private writerClosed = false;
  private persistenceFailure?: Error;

  constructor(opts: AgentLoopOptions, localCode?: World["localCode"]) {
    // Fail at construction, not at the first compaction, on a bad range.
    normalizeCompactAt(opts.context?.compactAtTokens);
    const mode = resolveCodeMode(opts.codeMode);
    if (!localCode && mode && !mode.executor) {
      throw new Error("Provide codeMode.executor when using /core");
    }
    this.options = opts;
    this.debugLog = opts.log;
    this.id = opts.id ?? "agent";
    this.log = opts.eventLog ?? new EventLog({ store: opts.store, strict: opts.strictPersistence, retainChunks: opts.retainChunks });

    // 1. Build tool registry — tools override defaults entirely
    this.registry = new ToolRegistry(
      opts.tools ?? [],
      added => this.emit(added === undefined
        ? { type: "tools_changed", names: this.registry.names() }
        : { type: "tool_registered", name: added }),
      mode ? new Set(sdkExclusions(mode)) : undefined,
    );

    // 2. Build conversation
    const ai = new AI(opts.provider, opts.model);
    // An empty prompt is no prompt — keep the conversation and the log in agreement.
    const system = this.withSkills(opts.system) || undefined;
    this.convo = ai.conversation({ model: opts.model, system });
    // No default cap: only send max_tokens when the host asks for one.
    if (opts.maxTokens !== undefined) this.convo.setMaxTokens(opts.maxTokens);
    if (opts.reasoning) this.convo.setReasoning(opts.reasoning);

    // 3. Build world.  `world.signal` is swapped in per-turn by runLoop() so
    //    `interrupt()` only aborts the current turn and not the whole actor.
    //    `world.span` is also swapped in per-turn so each turn is a span tree.
    this.world = mkWorld(
      this.convo,
      this.registry,
      undefined,
      opts.tracer,
      opts.interceptors,
    );
    this.world.jobs = this.jobs;
    this.world.localCode = localCode;

    // 4. Build effects that route through the event log.
    this.effects = this.buildEffects();

    // 5. Loop config
    this.loopConfig = {
      contextPruneInterval: opts.context?.everyToolCalls ?? opts.contextPruneInterval,
      compactAtTokens: opts.context?.compactAtTokens,
      classifySpawn: opts.classifySpawn,
      maxIterations: opts.maxIterations,
      llmIdleTimeoutMs: opts.llmIdleTimeoutMs,
      maxToolOutputChars: opts.maxToolOutputChars,
      isFatal: opts.isFatal,
      skills: opts.skills,
      retry: opts.retry,
      codeMode: opts.codeMode,
    };

    for (const hook of opts.hooks ?? []) this.attach(hook);

    // A supplied shared event log is leased by its host (resume does this).
    if (!opts.eventLog) this.releaseWriter = this.log.acquireWriter();
    // Record the initial configuration so a log starts self-describing.
    if (system) this.emit({ type: "system_set", system });
    this.emit({ type: "tools_changed", names: this.registry.names() });
  }

  /**
   * Build an actor from a persisted log: loads the store, replays it into
   * the conversation, re-queues any cut-off turn, and returns the (not yet
   * started) agent.  New events continue in the same store.
   *
   * The host owns configuration on resume: the `system` and `tools` passed
   * here are what the agent runs with (and are logged after the replayed
   * events), not whatever the previous run last set — the `restored` event
   * and `snapshot().system` carry the host's prompt.  Without `system`, the
   * logged prompt is restored.  Conversation history and queued work come
   * from the log.
   *
   * Throws if the log belongs to a different agent id — resuming someone
   * else's log would silently produce an empty conversation.
   */
  static async resume(
    opts: ResumeOptions,
  ): Promise<AgentLoop> {
    const { requeue, history, recovery, signal, ...rest } = opts;
    signal?.throwIfAborted();
    const log = rest.eventLog ?? new EventLog({ store: rest.store, strict: rest.strictPersistence, retainChunks: rest.retainChunks });
    const release = log.acquireWriter();
    try {
      const loaded = await log.load(signal);
      signal?.throwIfAborted();
      const id = rest.id ?? "agent";
      const owners = new Set(loaded.map((e) => e.agent));
      if (owners.size > 0 && !owners.has(id)) {
        throw new Error(`Cannot resume "${id}" from a log written by ${[...owners].map((o) => `"${o}"`).join(", ")}`);
      }
      if (recovery === "review" && requeue !== false) {
        AgentLoop.checkRecovery(projectState(loaded, id));
      }
      const agent = new this({ ...rest, eventLog: log });
      if (loaded.length > 0) {
        // The constructor already installed (and logged) the host's prompt.
        const system = rest.system !== undefined ? agent.convo.getSystem() ?? "" : undefined;
        agent.restore(loaded, { requeue, history }, system);
      }
      agent.releaseWriter = release;
      return agent;
    } catch (error) {
      try { await log.flush(); } finally { release?.(); }
      throw error;
    }
  }

  // --------------------------------------------------------------------------
  // Public — event sourcing
  // --------------------------------------------------------------------------

  private static checkRecovery(state: AgentState): void {
    const active = state.currentTurn;
    if (active && active.toolCalls > 0) {
      throw new Error(`Unfinished turn ${active.id} ran tools. Inspect the session before resuming. Use recovery: 'retry' or requeue: false (CLI: GLOOP_RECOVERY=retry or skip).`);
    }
  }

  /** Fold this agent's events into a state snapshot. */
  snapshot(): AgentState {
    return projectState(this.log.events(), this.id);
  }

  /**
   * Rebuild the conversation from events (default: this agent's log) and
   * re-queue unfinished work.  Emits `restored`.  Returns the projected state.
   *
   * Call before `start()`; `resume` does this for you.  Hydrating a running
   * agent would splice re-queued messages into live work.
   */
  hydrate(events?: Iterable<LogEvent>, options: HydrateOptions = {}): AgentState {
    return this.restore(events, options);
  }

  /** `hydrate`, optionally keeping `systemOverride` instead of the logged prompt. */
  private restore(events: Iterable<LogEvent> | undefined, options: HydrateOptions, systemOverride?: string): AgentState {
    if (this.running || this.turnPending) {
      throw new Error("hydrate() must be called before start()");
    }
    const state = events ? projectState(events, this.id) : this.snapshot();
    if (options.recovery === "review" && options.requeue !== false) AgentLoop.checkRecovery(state);
    const useLatest = options.history === "latest";
    const history = useLatest ? state.history : state.committedHistory;
    const system = systemOverride ?? (useLatest ? state.system : state.committedSystem);

    this.convo.setHistory(history);
    if (system !== undefined) this.convo.setSystem(system);
    this.resetWorld();
    this.usageTotals = state.usage;
    this.parked = state.pendingCall;
    this.continuation = options.requeue === false ? undefined : state.continuation;
    const mode = resolveCodeMode(this.options.codeMode);
    this.world.codeTools = mode && state.codeTools?.[0]?.function.name === mode.toolName ? state.codeTools : undefined;

    const requeue = options.requeue ?? true;
    const messages = requeue ? messagesToRequeue(state) : [];
    // Keep the message id counter ahead of anything already in the log so
    // new ids never collide with replayed ones — including the cut-off turn
    // and queued messages that are NOT re-queued (`requeue: false`).
    const known = [...state.turns.map((t) => t.id), ...messagesToRequeue(state).map((m) => m.id ?? "")];
    for (const id of known) {
      this.usedIds.add(id);
      const n = /^msg_(\d+)$/.exec(id);
      if (n && Number.isSafeInteger(Number(n[1]))) {
        this.messageIdCounter = Math.max(this.messageIdCounter, Number(n[1]));
      }
    }

    this.emit({
      type: "restored",
      fromSeq: state.lastSeq,
      turns: state.turns.length,
      requeued: messages.length,
      inbox: messages,
      ...(this.parked && { pending: this.parked }),
      ...(this.continuation && { continuation: this.continuation }),
      history: [...history],
      ...(system !== undefined && { system }),
    });
    for (const m of messages) {
      if (m.id) this.usedIds.delete(m.id);
      this.enqueue(m, undefined, undefined, true);
    }
    return state;
  }

  /** Resolve once every event so far has been handed to the store. */
  flush(): Promise<void> {
    return this.log.flush();
  }

  /**
   * Attach a hook.  Hooks see events after they are logged and may drive
   * other agents; a throw or rejection becomes a `hook_error` event instead
   * of breaking the loop.  Returns a detach function.
   */
  attach<T extends AgentEventType>(hook: AgentHook<T>): () => void {
    const name = hook.name ?? "anonymous";
    const types = hook.types ? new Set<string>(hook.types) : null;
    const all = hook.scope === "all";
    return this.log.subscribe((event) => {
      if (!all && event.agent !== this.id) return;
      if (types && !types.has(event.type)) return;
      const fail = (err: unknown) => {
        if (event.type === "hook_error") return; // never cascade
        this.emit({ type: "hook_error", hook: name, eventType: event.type, error: toErrorInfo(err) }, undefined, false);
      };
      try {
        const r = hook.handle(event as LogEvent<T>, this);
        if (r && typeof (r as Promise<void>).then === "function") {
          (r as Promise<void>).catch(fail);
        }
      } catch (err) {
        fail(err);
      }
    });
  }

  // --------------------------------------------------------------------------
  // Public — event subscription
  // --------------------------------------------------------------------------

  /**
   * Subscribe to the full event firehose (this agent's events).  Chainable.
   *
   * Use `on(type, handler)` instead when you only care about one event type
   * — it avoids the `switch (event.type)` boilerplate and gives you a
   * narrowed handler parameter.
   */
  onEvent(listener: AgentEventListener): this {
    if (!this.listenerDetach.has(listener)) {
      this.listenerDetach.set(listener, this.attach({ name: "listener", handle: listener }));
    }
    return this;
  }

  /** Remove a firehose listener registered with `onEvent`.  Chainable. */
  offEvent(listener: AgentEventListener): this {
    this.listenerDetach.get(listener)?.();
    this.listenerDetach.delete(listener);
    return this;
  }

  /**
   * Subscribe to a specific event type.  The handler's event parameter is
   * narrowed to the matching variant (plus the log envelope).
   */
  on<T extends AgentEventType>(
    type: T,
    handler: (event: LogEvent<T>) => void,
  ): this {
    const key = handler as (event: LogEvent) => void;
    let handlers = this.typedListeners.get(type);
    if (!handlers) this.typedListeners.set(type, handlers = new Map());
    if (!handlers.has(key)) {
      handlers.set(key, this.attach({ name: `listener:${type}`, types: [type], handle: handler }));
    }
    return this;
  }

  /**
   * Remove a typed listener registered with `on(type, handler)`.
   * Pass the SAME handler reference you subscribed with.  Chainable.
   */
  off<T extends AgentEventType>(
    _type: T,
    handler: (event: LogEvent<T>) => void,
  ): this {
    const handlers = this.typedListeners.get(_type);
    const key = handler as AgentEventListener;
    handlers?.get(key)?.();
    handlers?.delete(key);
    return this;
  }

  // --------------------------------------------------------------------------
  // Public — actor lifecycle
  // --------------------------------------------------------------------------

  /** Start the actor's message loop.  Idempotent.  Chainable. */
  start(): this {
    if (this.persistenceFailure) throw this.persistenceFailure;
    if (this.writerClosed) throw new Error("Session closed. Resume it to start a new writer.");
    if (this.stopping) throw new AbortError();
    if (this.running) return this;
    this.running = true;
    this.loopPromise = this.runLoop();
    return this;
  }

  /** A durable foreground call waiting for an external result, if any. */
  get pendingCall(): PendingCall | undefined {
    return this.parked;
  }

  /** Supply the actual tool response. Never re-execute the paused tool or snippet. */
  async resolvePending(callId: string, result: unknown): Promise<void> {
    if (this.persistenceFailure) throw this.persistenceFailure;
    if (this.stopping || this.writerClosed) throw new Error("Session closed");
    const pending = this.parked;
    if (!pending || pending.callId !== callId) throw new Error(`No pending call with id ${callId}`);
    const text = typeof result === "string" ? result : JSON.stringify(result);
    if (text === undefined) throw new TypeError("Expected text or a JSON result");
    const cap = this.registry.get(pending.batch?.toolName ?? pending.toolName)?.maxOutputChars
      ?? this.options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;
    const content = toolOutput(text, cap, pending.loadedMethods);
    const message = pending.message;

    this.parked = undefined;
    this.continuation = { message, llmCalls: pending.llmCalls, batch: pending.batch };
    this.convo.append({ role: "tool", toolCallId: pending.toolCallId, content });
    const done = new Promise<void>((resolve, reject) => {
      this.pendingSends.set(pending.turnId, { resolve, reject });
    });
    this.emit({ type: "pending_resolved", callId, toolCallId: pending.toolCallId, result: content }, undefined, false);
    if (!this.running) this.start();
    else this.wakeInbox();
    return done;
  }

  /**
   * Enqueue a message for the actor to process.  Chainable.
   *
   * - A string is interpreted as `{ role: "user", content }`.
   * - An `id` is generated for the message if one was not provided.
   * - **Does NOT auto-start the actor.**  Call `.start()` (or use `sendSync`).
   */
  send(message: AgentMessage | string, options?: SendOptions): this {
    this.enqueue(message, options);
    return this;
  }

  /**
   * Enqueue a message, auto-start the actor if needed, and resolve when
   * *that specific message*'s turn ends (and its events are flushed to the
   * store).  Rejects with the turn's error, or `AbortError` on interrupt.
   */
  async sendSync(message: AgentMessage | string, options?: SendOptions): Promise<void> {
    if (this.parked) throw new Error("Resolve the pending call before sending another turn");
    if (!this.running) this.start();
    return new Promise<void>((resolve, reject) => {
      this.enqueue(message, options, { resolve, reject });
    });
  }

  /**
   * Resolve when the inbox is empty *and* no turn is in flight.
   * If the actor is not running (or running with no work) resolves immediately.
   */
  async awaitIdle(): Promise<void> {
    if (!this.running || (!this.hasWork() && !this.turnPending)) {
      return;
    }
    return new Promise<void>((resolve) => {
      // Settles on `idle`, or when the loop exits (stop / fatal) — whichever first.
      const done = (): void => {
        this.offEvent(handler);
        this.idleWaiters.delete(done);
        resolve();
      };
      const handler = (event: LogEvent): void => {
        if (event.type === "idle") done();
      };
      this.idleWaiters.add(done);
      this.onEvent(handler);
    });
  }

  /** Resolve on the next matching event (by type or predicate). */
  nextEvent<T extends AgentEventType>(type: T): Promise<LogEvent<T>>;
  nextEvent(filter: (event: LogEvent) => boolean): Promise<LogEvent>;
  nextEvent(
    typeOrFilter: string | ((event: LogEvent) => boolean),
  ): Promise<LogEvent> {
    const match = typeof typeOrFilter === "function"
      ? typeOrFilter
      : (e: LogEvent) => e.type === typeOrFilter;
    return new Promise<LogEvent>((resolve) => {
      const handler = (event: LogEvent): void => {
        if (match(event)) {
          this.offEvent(handler);
          resolve(event);
        }
      };
      this.onEvent(handler);
    });
  }

  /**
   * Interrupt the current turn.  The loop itself keeps running so the next
   * queued message will be picked up normally.  Chainable.
   */
  interrupt(): this {
    // Aborting the turn's signal withdraws the turn's own open prompt (see
    // `awaitHuman`) — a background job's prompt is not the turn's to answer.
    this.currentAbort?.abort();
    // Prompts raised without a signal have no owner to wait for: deny them.
    for (const p of [...this.pendingConfirms.values(), ...this.pendingAsks.values()]) {
      if (!p.signal) p.withdraw();
    }
    return this;
  }

  /**
   * Stop the actor.  Interrupts the current turn, clears the inbox, and
   * resolves once the loop has exited and the log is flushed.
   */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    let finish!: () => void;
    let fail!: (e: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    this.stopping = promise;
    this.shutdown().then(finish, fail);
    return promise;
  }

  private async shutdown(): Promise<void> {
    try {
      this.running = false;
      if (this.parked || this.continuation) {
        // Keep queued messages durable when a host releases a parked actor.
        for (const waiter of this.pendingSends.values()) waiter.reject(new AbortError());
        this.pendingSends.clear();
      } else this.dropInbox("stop");
      this.jobs.cancelAll();
      this.interrupt();
      this.wakeInbox();
      await this.loopPromise;
      this.loopPromise = null;
      await this.flush();
    } finally {
      this.stopping = undefined;
      if (this.releaseWriter) {
        this.writerClosed = true;
        const release = this.releaseWriter;
        this.releaseWriter = undefined;
        release();
      }
    }
  }

  /** Drain foreground work and all follow-up turns produced by background jobs. */
  async drain(): Promise<void> {
    while (this.running) {
      await this.awaitIdle();
      await this.jobs.idle();
      this.reportJobs();
      if (!this.turnPending && !this.hasWork() && !this.jobs.running().length) break;
    }
    await this.flush();
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Number of messages currently waiting in the inbox. */
  pending(): number {
    return this.inbox.length;
  }

  /**
   * Token usage summed over every LLM call that reported it — this run plus
   * whatever a `hydrate` / `resume` restored.  Per-turn figures are on
   * `snapshot().turns[i].usage`.  Zeros when the provider reports no usage.
   */
  usage(): Usage {
    return { ...this.usageTotals };
  }

  // --------------------------------------------------------------------------
  // Public — request responses (default confirm/ask flow)
  // --------------------------------------------------------------------------

  /** Resolve a pending `confirm_request` event.  Chainable. */
  respondToConfirm(id: string, ok: boolean): this {
    const p = this.pendingConfirms.get(id);
    if (p) {
      this.pendingConfirms.delete(id);
      this.emit({ type: "confirm_response", id, ok }, p.eventId);
      p.resolve(ok);
    }
    return this;
  }

  /** Resolve a pending `ask_request` event.  Chainable. */
  respondToAsk(id: string, answer: string): this {
    const p = this.pendingAsks.get(id);
    if (p) {
      this.pendingAsks.delete(id);
      this.emit({ type: "ask_response", id, answer }, p.eventId);
      p.resolve(answer);
    }
    return this;
  }

  // --------------------------------------------------------------------------
  // Public — mutators (chainable, each one logged)
  // --------------------------------------------------------------------------

  /** Clear the conversation history. */
  clear(): this {
    if (this.parked || this.continuation) throw new Error("Resolve the pending call before clearing history");
    if (this.turnPending) throw new Error('Cannot clear during a turn. Interrupt and awaitIdle() first.');
    this.convo.clear();
    this.resetWorld();
    this.emit({ type: "history_cleared" });
    return this;
  }

  /**
   * The code-mode SDK for the current tools and skills: `declarations` is
   * the TypeScript the model is shown, `bind(invoke)` builds the runtime
   * objects.  Available whether or not `codeMode` is on.
   */
  sdk(): Sdk {
    const mode = resolveCodeMode(this.options.codeMode || true)!;
    return codeModeSdk(this.registry.getAll(), this.options.skills ?? [], mode);
  }

  /** Change the reasoning options.  Takes effect on the next model call; `undefined` leaves it to the model. */
  setReasoning(reasoning: ReasoningConfig | undefined): this {
    this.convo.setReasoning(reasoning);
    return this;
  }

  /** Register a tool.  Takes effect on the next turn. */
  addTool(tool: ToolDefinition): this {
    this.registry.register(tool);
    return this;
  }

  /** Merge a batch atomically, publishing one catalog update. */
  addTools(tools: ToolDefinition[]): this {
    if (tools.length) this.registry.replace([...this.registry.getAll(), ...tools]);
    return this;
  }

  /** Remove a tool by name.  No-op if the tool isn't registered. */
  removeTool(name: string): this {
    this.registry.unregister(name);
    return this;
  }

  /** Replace the entire tool set atomically. */
  setTools(tools: ToolDefinition[]): this {
    this.registry.replace(tools);
    return this;
  }

  /**
   * Update the system prompt.  Takes effect on the next turn.  The skills
   * listing (when `skills` are configured) is appended, as at construction.
   */
  setSystem(prompt: string): this {
    const system = this.withSkills(prompt);
    this.convo.setSystem(system);
    this.emit({ type: "system_set", system });
    return this;
  }

  /**
   * Replace the conversation history wholesale (logged as `history_replaced`).
   * Prefer `hydrate` / `resume` for restoring from a log.
   */
  setHistory(history: import("./ai/types.js").Message[], reason = "host"): this {
    if (this.parked || this.continuation) throw new Error("Resolve the pending call before replacing history");
    this.convo.setHistory(history);
    this.world.lastUsage = undefined;
    this.world.compactArmed = undefined;
    this.emit({ type: "history_replaced", history: [...history], reason });
    return this;
  }

  // --------------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------------

  /** Merge the skills listing into a prompt — once (a prompt that already has it is kept). */
  private withSkills(prompt: string | undefined): string {
    const skills = this.options.skills ?? [];
    if (!skills.length || prompt?.includes(SKILLS_MARKER)) return prompt ?? "";
    return mergeSkillsIntoSystem(prompt, skills, { codeMode: !!this.options.codeMode });
  }

  /** Reset the interpreter's per-conversation counters. */
  private resetWorld(): void {
    this.world.toolCalls = 0;
    this.world.llmCalls = 0;
    this.world.pendingToolCalls = null;
    this.world.lastUsage = undefined;
    this.world.compactArmed = undefined;
  }

  /** Core enqueue step shared by `send` and `sendSync`.  Returns the id. */
  private enqueue(message: AgentMessage | string, options?: SendOptions,
    waiter?: { resolve(): void; reject(err: Error): void }, restored = false): string {
    if (this.persistenceFailure) throw this.persistenceFailure;
    if (this.writerClosed) throw new Error("Session closed. Resume it to start a new writer.");
    if (this.stopping) throw new AbortError();
    let id = typeof message === "object" ? message.id : undefined;
    while (!id || this.usedIds.has(id)) {
      if (this.messageIdCounter >= Number.MAX_SAFE_INTEGER) this.messageIdCounter = 0;
      id = `msg_${++this.messageIdCounter}`;
    }
    this.usedIds.add(id);
    if (waiter) this.pendingSends.set(id, waiter);
    const msg: AgentMessage = typeof message === "string"
      ? { id, role: "user", content: message }
      : { ...message, id };
    const c = options?.cause ?? msg.cause;
    if (c) msg.cause = { agent: c.agent, eventId: c.eventId, ...(c.log && { log: c.log }) };
    this.inbox.push(msg);
    // Inbox events are not produced by the running turn (a user can type
    // while the agent works) — they stay outside its causal chain.
    const queued = this.emit({ type: "message_queued", message: msg, ...(restored && { restored }) }, undefined, false);
    this.queuedEventIds.set(id, queued.eventId);
    this.emit({ type: "queue_changed", pending: this.inbox.length }, undefined, false);
    this.wakeInbox();
    return id;
  }

  /**
   * Append an event to the log.  `parent` defaults to the most recent event
   * of the current turn so a turn reads as a causal chain; pairs
   * (request/response, start/done) pass their explicit parent.
   */
  private emit<E extends AgentEvent>(payload: E, parent?: string, inTurn = true, onStamped?: (id: string) => void): LogEvent {
    if (this.writerClosed) throw new Error("Session closed.");
    const turn = inTurn ? this.currentTurn : null;
    const event = this.log.append(payload, {
      agent: this.id,
      turn,
      parent: parent ?? (turn ? this.cursor : undefined),
      onStamped: id => {
        if (turn && payload.type !== "stream_chunk") this.cursor = id;
        onStamped?.(id);
      },
    });
    return event as LogEvent;
  }

  /**
   * Discard everything still queued and record it (`messages_dropped`), so
   * the folded inbox matches the live one and a resume does not re-run it.
   */
  private dropInbox(reason: "stop" | "fatal", error: Error = new AbortError()): void {
    if (this.inbox.length === 0) return;
    const ids = this.inbox.map((m) => m.id ?? "");
    this.inbox.length = 0;
    for (const id of ids) {
      this.queuedEventIds.delete(id);
      this.pendingSends.get(id)?.reject(error);
      this.pendingSends.delete(id);
    }
    this.emit({ type: "messages_dropped", ids, reason }, undefined, false);
    this.emit({ type: "queue_changed", pending: 0 }, undefined, false);
  }

  private hasWork(): boolean {
    return !this.parked && (!!this.continuation || this.inbox.length > 0);
  }

  private wakeInbox(): void {
    if (this.running && !this.hasWork()) return;
    const wakers = this.inboxWakers;
    this.inboxWakers = [];
    for (const w of wakers) w();
  }

  private takeFromInbox(): Promise<AgentMessage | null> {
    const take = (): AgentMessage | null => {
      const msg = this.continuation?.message ?? this.inbox.shift() ?? null;
      if (msg) {
        // Mark the turn in flight the moment the message leaves the inbox so
        // `awaitIdle()` cannot slip through between dequeue and turn_start.
        this.turnPending = true;
        // …and give it its abort controller now, so an `interrupt()` that
        // lands before the loop resumes still cancels this turn.
        this.currentAbort = new AbortController();
        this.emit({ type: "queue_changed", pending: this.inbox.length }, undefined, false);
      }
      return msg;
    };
    if (this.hasWork()) return Promise.resolve(take());
    if (!this.running) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.inboxWakers.push(() => resolve(this.running ? take() : null));
    });
  }

  private async runLoop(): Promise<void> {
    this.emit({ type: "idle" });
    while (this.running) {
      const msg = await this.takeFromInbox();
      if (!msg) break;
      const continuation = this.continuation;
      this.continuation = undefined;
      // Even if stop() raced the dequeue, record the interrupted turn.
      const waiter = this.pendingSends.get(msg.id!);
      this.pendingSends.delete(msg.id!);
      let failure: Error | undefined;

      // Fresh abort controller per turn (created at dequeue) — `interrupt()`
      // only kills the turn, not the whole loop.
      this.currentAbort ??= new AbortController();
      const signal = this.currentAbort.signal;
      this.world.signal = signal;
      this.turnStatus = "ok";

      this.emit({ type: "busy" });
      const turnId = msg.id ?? `msg_${++this.messageIdCounter}`;
      this.currentTurn = turnId;
      this.cursor = undefined;
      const queuedId = this.queuedEventIds.get(turnId);
      this.queuedEventIds.delete(turnId);
      this.emit({ type: "turn_start", message: msg, ...(continuation && { continued: true }) }, queuedId);

      try {
        // Open the per-turn span; `withSpan` is a noop when no tracer.
        // Child spans inside `runCore` use `world.span` as their parent.
        await withSpan(
          this.options.tracer,
          "agent.turn",
          {
            attributes: {
              messageId: msg.id ?? "",
              role: msg.role,
              contentLength: msg.content.length,
            },
          },
          async (span) => {
            const previous = this.world.span;
            this.world.span = span;
            try {
              if (signal.aborted) throw new AbortError();
              if (continuation) {
                // Commit the response before the next provider request.
                await this.flush();
                await resumeToolBatch(this.world, this.effects, this.loopConfig, continuation);
              } else if (msg.role === "system") {
                // System messages update the conversation's system prompt and
                // do NOT call the LLM.  They still go through the normal
                // turn_start / turn_end lifecycle so `sendSync` and any other
                // per-turn correlation keeps working.
                const system = this.withSkills(msg.content);
                this.convo.setSystem(system);
                this.emit({ type: "system_set", system });
                this.emit({ type: "system_refreshed" });
              } else {
                await runCore(msg.content, this.world, this.effects, this.loopConfig);
              }
            } finally {
              this.world.span = previous;
            }
          },
        );
      } catch (err) {
        if (err instanceof SuspendedCall && err.toolCallId) {
          this.turnStatus = "waiting";
          const toolCallId = err.toolCallId;
          // Provider IDs may repeat across turns or imported histories.
          const callId = crypto.randomUUID();
          this.parked = { callId, toolCallId, toolName: err.toolName, args: err.args,
            payload: err.payload, message: msg, turnId, llmCalls: this.world.llmCalls, batch: err.batch,
            ...(err.loadedMethods && { loadedMethods: err.loadedMethods }) };
        } else if (err instanceof AbortError) {
          failure = err;
          this.turnStatus = "interrupted";
          this.emit({ type: "interrupted" });
        } else {
          // Coerce non-Error throws so subscribers don't have to narrow `unknown`.
          const error = err instanceof Error ? err : new Error(String(err));
          failure = error;
          if (this.options.isFatal?.(error)) {
            // Fatal error: stop the loop, clear the inbox, emit `fatal`.
            // The host listens for `fatal` and tears down.
            this.running = false;
            this.dropInbox("fatal", error);
            this.jobs.cancelAll();
            this.turnStatus = "fatal";
            this.emit({ type: "fatal", error });
          } else {
            this.turnStatus = "error";
            this.emit({ type: "error", error });
          }
        }
      } finally {
        this.currentAbort = null;
        this.world.signal = undefined;
        this.emit({ type: "turn_end", status: this.turnStatus, ...(this.parked && { pending: this.parked }) });
        this.currentTurn = null;
        this.cursor = undefined;
        this.turnPending = false;
      }

      // Jobs that finished during the turn and were not collected by it.
      this.reportJobs();

      // A turn is only "done" once it is durable.
      try {
        await this.flush();
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
        this.persistenceFailure = failure;
        this.running = false;
        this.dropInbox("fatal", failure);
        // A listener can resolve a card during turn_end, before the flush
        // fails. Its continuation is separate from the ordinary inbox.
        for (const send of this.pendingSends.values()) send.reject(failure);
        this.pendingSends.clear();
        this.jobs.cancelAll();
        this.emit({ type: "fatal", error: failure });
      }
      if (failure) waiter?.reject(failure);
      else waiter?.resolve();

      if (this.running && !this.hasWork()) {
        this.emit({ type: "idle" });
      }
    }
    // The loop is gone (stop / fatal) — nothing more will become idle.
    for (const done of [...this.idleWaiters]) done();
  }

  /** Report finished, uncollected jobs once the current tick's completions are in. */
  private scheduleJobReport(): void {
    if (this.jobReportScheduled) return;
    this.jobReportScheduled = true;
    queueMicrotask(() => {
      this.jobReportScheduled = false;
      if (!this.turnPending) this.reportJobs();
    });
  }

  /**
   * Tell the model about jobs that finished without their result being
   * collected: one message in the inbox, which starts a turn.
   */
  private reportJobs(): void {
    if (!this.running) return;
    const finished: Job[] = this.jobs.takeUnreported();
    if (finished.length === 0) return;
    const cap = Math.min(this.options.maxToolOutputChars || DEFAULT_MAX_TOOL_OUTPUT_CHARS, 20_000);
    const hint = this.options.codeMode
      ? "To see what a job did, run `return await jobs.get(\"<id>\").log()`."
      : undefined;
    this.enqueue({ role: "user", content: formatJobReport(finished, this.jobs.running(), cap, hint) });
  }

  /**
   * Run a confirm / ask prompt after any that is already open.  A prompt
   * whose asker was stopped while it waited its turn is never shown.
   */
  private oneAtATime<T>(signal: AbortSignal | undefined, withdrawn: T, prompt: () => Promise<T>): Promise<T> {
    const run = () => (signal?.aborted ? Promise.resolve(withdrawn) : prompt());
    const next = this.humanQueue.then(run, run);
    this.humanQueue = next.catch(() => {});
    return next;
  }

  /**
   * Emit a request event and wait for the host's answer (`respondToConfirm`
   * / `respondToAsk`), or for the asker's `signal` to abort — then the
   * prompt is answered with `withdrawn` on the asker's behalf.
   */
  private awaitHuman<T extends boolean | string>(
    pending: Map<string, PendingPrompt<T>>,
    id: string,
    signal: AbortSignal | undefined,
    withdrawn: T,
    request: Extract<AgentEvent, { type: "confirm_request" | "ask_request" }>,
  ): Promise<T> {
    return new Promise<T>((resolve) => {
      const entry: PendingPrompt<T> = {
        eventId: "",
        ...(signal && { signal }),
        resolve: (value) => {
          signal?.removeEventListener("abort", entry.withdraw);
          resolve(value);
        },
        withdraw: () => {
          if (!pending.delete(id)) return;
          this.emit(
            request.type === "confirm_request"
              ? { type: "confirm_response", id, ok: false }
              : { type: "ask_response", id, answer: "" },
            entry.eventId,
          );
          entry.resolve(withdrawn);
        },
      };
      // Register BEFORE emitting: a listener may answer synchronously from
      // inside the request handler.
      pending.set(id, entry);
      signal?.addEventListener("abort", entry.withdraw, { once: true });
      this.emit(request, undefined, true, id => { entry.eventId = id; });
    });
  }

  /**
   * `promise`, or `onInterrupt` as soon as the current turn is interrupted —
   * a host callback that never settles must not pin the turn open.
   */
  private untilInterrupted<T>(promise: Promise<T>, onInterrupt: T, signal = this.world.signal): Promise<T> {
    return raceAbort(signal, promise).catch((err) => {
      if (err instanceof AbortError && signal?.aborted) return onInterrupt;
      throw err;
    });
  }

  private nextToolId(): string {
    return `tool_${++this.toolIdCounter}`;
  }

  private buildEffects(): Effects {
    const opts = this.options;
    const project = contextProjector(this.id);
    let cursor = 0;

    const record = (event: CoreEvent): CoreEvent & EventEnvelope => {
      switch (event.type) {
        case "llm_request": {
          const e = this.emit(event);
          this.lastLlmRequestId = e.eventId;
          return e as CoreEvent & EventEnvelope;
        }
        case "llm_response":
          if (event.usage) this.usageTotals = addUsage(this.usageTotals, event.usage);
          return this.emit(event, this.lastLlmRequestId) as CoreEvent & EventEnvelope;
        case "llm_error":
          return this.emit(event, this.lastLlmRequestId) as CoreEvent & EventEnvelope;
        default:
          return this.emit(event) as CoreEvent & EventEnvelope;
      }
    };

    return {
      record,
      beforeTool: this.log.persistent ? () => this.flush() : undefined,

      streamChunk: (text) => { this.emit({ type: "stream_chunk", text }, this.lastLlmRequestId); },

      streamDone: () => { this.emit({ type: "stream_done" }, this.lastLlmRequestId); },

      toolStart: (name, preview, args, callId, meta) => {
        const id = this.nextToolId();
        const job = meta?.job;
        // A job's calls are not part of the running turn's causal chain.
        const event = this.emit(
          {
            type: "tool_start",
            id,
            name,
            preview,
            ...(args && { args }),
            ...(callId && { callId }),
            ...(job && { job }),
          },
          job ? this.jobEventIds.get(job) : undefined,
          !job,
        );
        this.openTools.set(id, { eventId: event.eventId, ...(job && { job }) });
        return id;
      },

      // The interpreter hands back the id `toolStart` returned, so a start
      // and its done pair up however tools overlap.
      toolDone: (name, ok, output, id = this.nextToolId(), waiting) => {
        const open = this.openTools.get(id);
        this.openTools.delete(id);
        this.emit(
          { type: "tool_done", id, name, ok, output, ...(waiting && { waiting }), ...(open?.job && { job: open.job }) },
          open?.eventId,
          !open?.job,
        );
      },

      confirm: (command, signal) => this.oneAtATime(signal, false, () => {
        const id = `confirm_${++this.requestCounter}`;
        if (opts.confirm) {
          const req = this.emit({ type: "confirm_request", id, command });
          // An interrupt answers "no" (as in the default flow) instead of
          // waiting on the host's callback; a late answer is ignored.
          return this.untilInterrupted(Promise.resolve(opts.confirm(command)), false, signal).then((ok) => {
            if (ok instanceof Suspension) throw ok;
            this.emit({ type: "confirm_response", id, ok }, req.eventId);
            return ok;
          });
        }
        return this.awaitHuman(this.pendingConfirms, id, signal, false, { type: "confirm_request", id, command });
      }),

      ask: (question, signal) => this.oneAtATime(signal, "", () => {
        const id = `ask_${++this.requestCounter}`;
        if (opts.ask) {
          const req = this.emit({ type: "ask_request", id, question });
          return this.untilInterrupted(Promise.resolve(opts.ask(question)), "", signal).then((answer) => {
            if (answer instanceof Suspension) throw answer;
            this.emit({ type: "ask_response", id, answer }, req.eventId);
            return answer;
          });
        }
        return this.awaitHuman(this.pendingAsks, id, signal, "", { type: "ask_request", id, question });
      }),

      remember: async (content, signal) => {
        if (opts.remember) await opts.remember(content, signal);
        if (signal?.aborted) throw new AbortError();
        this.emit({ type: "memory", op: "remember", content });
      },

      forget: async (content, signal) => {
        if (opts.forget) await opts.forget(content, signal);
        if (signal?.aborted) throw new AbortError();
        this.emit({ type: "memory", op: "forget", content });
      },

      refreshSystem: async (signal) => {
        if (opts.refreshSystem) {
          const next = await opts.refreshSystem(signal);
          if (signal?.aborted) throw new AbortError();
          if (typeof next === "string") {
            const merged = this.withSkills(next);
            this.convo.setSystem(merged);
            this.emit({ type: "system_set", system: merged });
          }
        }
        this.emit({ type: "system_refreshed" });
      },

      manageContext: async (instructions, trigger = "tool", info, signal = this.currentAbort?.signal) => {
        if (signal?.aborted) throw new AbortError();
        const graph = project(this.log.since(cursor), this.convo.getHistory());
        cursor = this.log.cursor;
        const log = this.log;
        this.debugLog?.("MANAGE_CONTEXT", `Starting context management, ${graph.nodes.length} messages: ${instructions}`);
        const strategy = opts.context?.strategy ?? opts.contextStrategy ?? llmContextStrategy();
        const trim = await trimContext(strategy, graph, {
          agent: this.id,
          instructions,
          trigger,
          ...(info?.tokens !== undefined && { tokens: info.tokens }),
          ...(info?.targetTokens !== undefined && { targetTokens: info.targetTokens }),
          get events() { return log.events(); },
          threshold: normalizeCompactAt(this.loopConfig.compactAtTokens).trigger,
          routing: this.convo.getProviderRouting(),
          retry: opts.retry,
          maxIterations: opts.maxIterations,
          llmIdleTimeoutMs: opts.llmIdleTimeoutMs,
          maxTokens: opts.maxTokens,
          eventLog: this.log,
          provider: this.convo.provider,
          model: this.convo.model,
          ...(signal && { signal }),
          ...(this.debugLog && { log: this.debugLog }),
        });
        if (signal?.aborted) throw new AbortError();
        if (trim.changed) {
          this.convo.setHistory(trim.history);
          this.emit({ type: "history_replaced", history: trim.history, reason: `context_pruned:${trim.removed}` });
        }
        const result = describeTrim(trim, graph.nodes.length);
        this.debugLog?.("MANAGE_CONTEXT", result);
        return result;
      },

      complete: (summary) => { this.emit({ type: "task_complete", summary }); },

      installTool: opts.installTool ?? (async () => "Tool installation not available"),

      listTools: opts.listTools ?? (() => {
        const names = this.registry.names();
        const listing = `${names.length} tools available: ${names.join(", ")}`;
        return this.options.codeMode ? `${listing}\n\nCode mode SDK:\n${this.sdk().declarations}` : listing;
      }),

      spawn: opts.spawn ?? (async () => ({
        success: false,
        summary: "Spawn not configured — provide a spawn handler in options",
        exitCode: 1,
        stdout: "",
        stderr: "",
      })),

      log: this.debugLog,
    };
  }
}
