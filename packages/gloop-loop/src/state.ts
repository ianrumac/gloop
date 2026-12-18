/**
 * gloop-loop/state — Rebuild agent state from the event log.
 *
 * `projectState(events)` is a pure left fold of `reduce` over the log.  It
 * yields everything the actor needs to pick up where it left off:
 *
 *   - `history` / `system`      — the conversation as the model would see it
 *   - `committedHistory`        — the history as of the last turn boundary
 *                                 (the safe point to resume from after a crash)
 *   - `inbox` / `currentTurn`   — work that was queued or in flight
 *   - `turns`                   — every finished turn with its status
 *   - `memory`, `tools`         — what the agent remembered / had registered
 *   - `usage`                   — token totals summed over every `llm_response`
 *   - `pendingConfirms/Asks`    — unanswered human-in-the-loop requests
 *
 * The reducer is immutable (every step returns a new object) so snapshots
 * taken at different points never alias each other.
 */

import type { PendingCall, ContinuationState } from "./suspend.js";
import type { JsonTool, Message, Usage } from "./ai/types.js";
import type { AgentMessage, LogEvent, TurnStatus } from "./events.js";

// ============================================================================
// Shapes
// ============================================================================

export interface TurnRecord {
  /** Message id (== `LogEvent.turn`). */
  id: string;
  message: AgentMessage;
  /** `seq` of the `turn_start` event. */
  startSeq: number;
  /** `seq` of the `turn_end` event; undefined while running. */
  endSeq?: number;
  /** `abandoned`: the turn was cut off (crash) and closed by a later restore. */
  status: TurnStatus | "running" | "abandoned";
  /** Summary passed to CompleteTask, if the turn completed a task. */
  summary?: string;
  /** Number of LLM calls made during the turn. */
  llmCalls: number;
  /** Number of tool invocations started during the turn. */
  toolCalls: number;
  /** Token usage summed over the turn's LLM calls (only those that reported usage). */
  usage?: Usage;
}

export interface AgentState {
  /** Agent id the state was projected for (or `"*"` when unfiltered). */
  agent: string;
  /** Live conversation history — includes writes from an unfinished turn. */
  history: Message[];
  /** History as of the last completed turn (or last out-of-turn change). */
  committedHistory: Message[];
  system?: string;
  committedSystem?: string;
  /** Remembered entries still present (forget removes matching entries). */
  memory: string[];
  /** Registered tool names in registry order. */
  tools: string[];
  /** Messages queued but not yet started. */
  inbox: AgentMessage[];
  /** The turn that was in flight when the log ended, if any. */
  currentTurn: TurnRecord | null;
  /** Finished turns, oldest first. */
  turns: TurnRecord[];
  pendingCall?: PendingCall;
  continuation?: ContinuationState;
  codeTools?: JsonTool[];
  pendingConfirms: Array<{ id: string; command: string }>;
  pendingAsks: Array<{ id: string; question: string }>;
  /** Summaries from every `task_complete`. */
  completions: string[];
  /** Token usage summed over every LLM call that reported it. */
  usage: Usage;
  /** Highest `seq` folded in. */
  lastSeq: number;
  /** Total events folded in. */
  eventCount: number;
}

export function initialState(agent = "*"): AgentState {
  return {
    agent,
    history: [],
    committedHistory: [],
    system: undefined,
    committedSystem: undefined,
    memory: [],
    tools: [],
    inbox: [],
    currentTurn: null,
    turns: [],
    pendingConfirms: [],
    pendingAsks: [],
    completions: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    lastSeq: 0,
    eventCount: 0,
  };
}

// ============================================================================
// Reducer
// ============================================================================

/** Sum two usage records (optional counters stay absent until one reports them). */
export function addUsage(a: Usage | undefined, b: Usage): Usage {
  const sum = (x?: number, y?: number) =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const cached = sum(a?.cachedTokens, b.cachedTokens);
  const reasoning = sum(a?.reasoningTokens, b.reasoningTokens);
  return {
    promptTokens: (a?.promptTokens ?? 0) + b.promptTokens,
    completionTokens: (a?.completionTokens ?? 0) + b.completionTokens,
    totalTokens: (a?.totalTokens ?? 0) + b.totalTokens,
    ...(cached !== undefined && { cachedTokens: cached }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

function withTurn(state: AgentState, patch: Partial<TurnRecord>): AgentState {
  if (!state.currentTurn) return state;
  return { ...state, currentTurn: { ...state.currentTurn, ...patch } };
}

/**
 * Arrays a fold owns outright (created by it and not shared with any other
 * public state), which may therefore be appended to in
 * place.  `reduce` passes none, so every step copies; `projectState` passes
 * one, so a long log folds in linear time instead of copying the whole
 * history on every message.
 */
export type OwnedArrays = WeakSet<unknown[]>;

/** `[...arr, item]`, or an in-place push when the fold owns `arr`. */
function pushed<T>(arr: T[], item: T, own: OwnedArrays | null): T[] {
  if (own?.has(arr)) {
    arr.push(item);
    return arr;
  }
  const next = [...arr, item];
  own?.add(next);
  return next;
}

/** `arr` with its last element replaced, in place when the fold owns `arr`. */
function withLast<T>(arr: T[], item: T, own: OwnedArrays | null): T[] {
  if (own?.has(arr)) {
    arr[arr.length - 1] = item;
    return arr;
  }
  const next = [...arr.slice(0, -1), item];
  own?.add(next);
  return next;
}

/** Apply one event.  Pure — returns a new state. */
export function reduce(state: AgentState, event: LogEvent): AgentState {
  return reduceOwned(state, event, null);
}

/**
 * `reduce` for a fold that owns its intermediate states: arrays in `own`
 * may be mutated in place, so earlier intermediate states must not be kept.
 * With `own === null` this is exactly `reduce`.
 * @internal
 */
export function reduceOwned(state: AgentState, event: LogEvent, own: OwnedArrays | null): AgentState {
  let next = step(state, event, own);
  next = { ...next, lastSeq: Math.max(next.lastSeq, event.seq), eventCount: next.eventCount + 1 };
  // Outside a turn every change is immediately "committed" — there is no
  // half-finished work to roll back past it.
  if (!next.currentTurn) {
    if (next.committedHistory !== next.history || next.committedSystem !== next.system) {
      next = { ...next, committedHistory: next.history, committedSystem: next.system };
    }
  }
  return next;
}

function step(s: AgentState, e: LogEvent, own: OwnedArrays | null): AgentState {
  switch (e.type) {
    // ---- inbox / turns -----------------------------------------------------
    case "message_queued":
      if (e.restored) return s; // Already committed atomically in restored.inbox.
      return { ...s, inbox: pushed(s.inbox, e.message, own) };

    case "messages_dropped": {
      const dropped = new Set(e.ids);
      return { ...s, inbox: s.inbox.filter((m) => !dropped.has(m.id ?? "")) };
    }

    case "turn_start": {
      const id = e.message.id ?? e.turn ?? `seq_${e.seq}`;
      return {
        ...s,
        inbox: s.inbox.filter((m) => m.id !== e.message.id),
        currentTurn: { id, message: e.message, startSeq: e.seq, status: "running", llmCalls: 0, toolCalls: 0 },
      };
    }

    case "turn_end": {
      if (!s.currentTurn) return s;
      const finished: TurnRecord = { ...s.currentTurn, endSeq: e.seq, status: e.status };
      return {
        ...s,
        currentTurn: null,
        turns: pushed(s.turns, finished, own),
        pendingCall: e.pending,
        continuation: undefined,
        // Unanswered requests die with the turn.
        pendingConfirms: [],
        pendingAsks: [],
      };
    }

    case "code_tools":
      return { ...s, codeTools: e.tools };

    case "pending_resolved": {
      const pending = s.pendingCall;
      if (!pending || e.callId !== pending.callId) return s;
      return {
        ...s,
        pendingCall: undefined,
        continuation: { message: pending.message, llmCalls: pending.llmCalls, batch: pending.batch },
        history: pushed<Message>(s.history, { role: "tool", toolCallId: pending.toolCallId, content: e.result }, own),
      };
    }

    case "task_complete":
      return { ...withTurn(s, { summary: e.summary }), completions: pushed(s.completions, e.summary, own) };

    // ---- history -----------------------------------------------------------
    case "user_message":
      return { ...s, history: pushed<Message>(s.history, { role: "user", content: e.content }, own) };

    case "assistant_message": {
      const msg: Message = {
        role: "assistant",
        content: e.content,
        ...(e.toolCalls?.length && { toolCalls: e.toolCalls }),
        ...(e.reasoningDetails?.length && { reasoningDetails: e.reasoningDetails }),
        ...(e.reasoning && { reasoning: e.reasoning }),
      };
      return { ...s, history: pushed(s.history, msg, own) };
    }

    case "assistant_tool_calls": {
      const last = s.history[s.history.length - 1];
      if (!last || last.role !== "assistant") return s;
      return { ...s, history: withLast(s.history, { ...last, toolCalls: e.toolCalls }, own) };
    }

    case "tool_message":
      return { ...s, history: pushed<Message>(s.history, { role: "tool", toolCallId: e.toolCallId, content: e.content }, own) };

    case "history_replaced":
      return { ...s, history: [...e.history] };

    case "history_cleared":
      return { ...s, history: [] };

    case "system_set":
      return { ...s, system: e.system };

    case "tool_registered":
      return { ...s, tools: pushed(s.tools, e.name, own) };

    case "tools_changed":
      return { ...s, tools: [...e.names] };

    // ---- counters ----------------------------------------------------------
    case "llm_request":
      return withTurn(s, { llmCalls: (s.currentTurn?.llmCalls ?? 0) + 1 });

    case "tool_start":
      return withTurn(s, { toolCalls: (s.currentTurn?.toolCalls ?? 0) + 1 });

    case "llm_response": {
      if (!e.usage) return s;
      const next = { ...s, usage: addUsage(s.usage, e.usage) };
      return s.currentTurn ? withTurn(next, { usage: addUsage(s.currentTurn.usage, e.usage) }) : next;
    }

    // ---- memory ------------------------------------------------------------
    case "memory": {
      if (e.op === "remember") {
        const entry = e.content.trim();
        if (!entry || s.memory.includes(entry)) return s;
        return { ...s, memory: [...s.memory, entry] };
      }
      const needle = e.content.trim().toLowerCase();
      if (!needle) return s;
      return { ...s, memory: s.memory.filter((m) => !m.toLowerCase().includes(needle)) };
    }

    // ---- human-in-the-loop -------------------------------------------------
    case "confirm_request":
      return { ...s, pendingConfirms: [...s.pendingConfirms, { id: e.id, command: e.command }] };
    case "confirm_response":
      return { ...s, pendingConfirms: s.pendingConfirms.filter((c) => c.id !== e.id) };
    case "ask_request":
      return { ...s, pendingAsks: [...s.pendingAsks, { id: e.id, question: e.question }] };
    case "ask_response":
      return { ...s, pendingAsks: s.pendingAsks.filter((a) => a.id !== e.id) };

    // ---- outcomes (status is finalised by turn_end) ------------------------
    case "error":
      return withTurn(s, { status: "error" });
    case "fatal":
      return withTurn(s, { status: "fatal" });
    case "interrupted":
      return withTurn(s, { status: "interrupted" });

    // ---- restore -------------------------------------------------------------
    case "restored": {
      // Old logs repopulate the inbox via ordinary message_queued events.
      const turns = s.currentTurn
        ? [...s.turns, { ...s.currentTurn, endSeq: e.seq, status: "abandoned" as const }]
        : s.turns;
      return {
        ...s,
        turns,
        currentTurn: null,
        inbox: [...(e.inbox ?? [])],
        pendingCall: e.pending,
        continuation: e.continuation,
        pendingConfirms: [],
        pendingAsks: [],
        history: [...e.history],
        system: e.system ?? s.system,
      };
    }

    // ---- everything else carries no state ----------------------------------
    default:
      return s;
  }
}

// ============================================================================
// Projection
// ============================================================================

/**
 * Fold a log into state.  Pass `agent` to project a single agent out of a
 * shared log; omit it to fold every event. Supply a previous projection
 * with the same filter to fold only its subsequent events.
 */
export function projectState(events: Iterable<LogEvent>, agent?: string, checkpoint?: AgentState): AgentState {
  let state = checkpoint ? { ...checkpoint } : initialState(agent ?? "*");
  // Intermediate states are private to this loop, so arrays it created can
  // grow in place — linear in the log instead of quadratic.
  const own: OwnedArrays = new WeakSet();
  // During a turn only appends and a last-message replacement can mutate
  // the committed array. Save its boundary and materialize it only if the
  // projection actually ends on an unfinished turn.
  let length = state.committedHistory.length;
  let last = state.committedHistory.at(-1);
  for (const event of events) {
    if (agent !== undefined && event.agent !== agent) continue;
    state = reduceOwned(state, event, own);
    if (!state.currentTurn) {
      length = state.history.length;
      last = state.history.at(-1);
    }
  }
  if (state.currentTurn) {
    state.committedHistory = state.committedHistory.slice(0, length);
    if (last) state.committedHistory[length - 1] = last;
  }
  return state;
}

/**
 * The messages a resumed actor should re-run: the turn that was in flight
 * (its history writes are rolled back to `committedHistory`) followed by
 * everything still queued.
 */
export function messagesToRequeue(state: AgentState): AgentMessage[] {
  const out: AgentMessage[] = [];
  if (state.currentTurn && !state.continuation) out.push(state.currentTurn.message);
  out.push(...state.inbox);
  return out;
}
