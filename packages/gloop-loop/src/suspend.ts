import type { Usage } from "./ai/types.js";
import type { AgentMessage } from "./events.js";

/** Only data crosses the pause boundary. Never store a promise or continuation. */
export interface PendingCall extends ContinuationState {
  /** Opaque card ID. Pass this to resolvePending, even if the provider reuses IDs. */
  callId: string;
  /** Provider-facing id (the outer RunCode call for an SDK invocation). */
  toolCallId: string;
  toolName: string;
  args: Record<string, string>;
  payload: unknown;
  /** SDK declarations loaded before the snippet paused. */
  loadedMethods?: string;
  turnId: string;
}

interface PausedBatch {
  /** The provider-facing tool can differ from the SDK tool that suspended. */
  toolName: string;
  /** Calls since last prune, including this call but excluding skipped calls. */
  toolCalls: number;
  refreshPending?: boolean;
  /** Preserve the provider-based estimate and compaction retry policy. */
  toolSchemaChars?: number;
  lastUsage?: Usage;
  requestEstimate?: number;
  compactArmed?: boolean;
  compactRetryAt?: number;
}

export interface ContinuationState {
  message: AgentMessage;
  llmCalls: number;
  /** Optional for logs written before batch state was persisted. */
  batch?: PausedBatch;
}

/** Return or throw Suspend(payload) from a foreground tool to request a durable answer. */
export function Suspend<T>(payload: T): Suspension<T> {
  return new Suspension(payload);
}

export class Suspension<T = unknown> {
  readonly payload: T;
  constructor(payload: T) {
    // Take the same snapshot an event store will see, before parking the turn.
    const json = JSON.stringify(payload);
    if (json === undefined) throw new TypeError("Suspend requires a JSON payload");
    this.payload = JSON.parse(json);
  }
}

/** Internal unwind. Preserve the innermost tool across the code executor boundary. */
export class SuspendedCall extends Error {
  toolCallId?: string;
  batch?: PausedBatch;
  loadedMethods?: string;
  constructor(
    readonly toolName: string,
    readonly args: Record<string, string>,
    readonly payload: unknown,
  ) {
    super("Waiting for a response");
  }
}
