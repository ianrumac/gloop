import type { AgentMessage } from "./events.js";

/** Only data crosses the pause boundary. Never store a promise or continuation. */
export interface PendingCall {
  /** Opaque card ID. Pass this to resolvePending, even if the provider reuses IDs. */
  callId: string;
  /** Provider-facing id (the outer RunCode call for an SDK invocation). */
  toolCallId: string;
  toolName: string;
  args: Record<string, string>;
  payload: unknown;
  /** SDK declarations loaded before the snippet paused. */
  loadedMethods?: string;
  message: AgentMessage;
  turnId: string;
  llmCalls: number;
}

export interface ContinuationState {
  message: AgentMessage;
  llmCalls: number;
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
  loadedMethods?: string;
  constructor(
    readonly toolName: string,
    readonly args: Record<string, string>,
    readonly payload: unknown,
  ) {
    super("Waiting for a response");
  }
}
