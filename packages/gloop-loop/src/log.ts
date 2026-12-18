/**
 * gloop-loop/log — The append-only event log.
 *
 * An `EventLog` is the single place every agent event goes through:
 *
 *   1. The envelope is stamped (seq / id / ts / run / agent / turn / parent).
 *   2. The event is kept in memory (`events()`), so the log can be projected
 *      into state at any time (`projectState`).
 *   3. Subscribers are notified synchronously — this is the hook point for
 *      UIs, other agents, tracing, anything.
 *   4. The event is handed to the optional `EventStore` for persistence.
 *      Writes are serialised in order; `flush()` resolves once every append
 *      so far has been persisted.
 *
 * One log can be shared by several agents (each event carries `agent`), so
 * a parent and the sub-agents it forks end up in one causal graph.
 */

import { raceAbort } from "./core/abort.js";
import {
  type AgentEvent,
  type EventEnvelope,
  type LogEvent,
  serializeEvent,
} from "./events.js";

// ============================================================================
// Store
// ============================================================================

/** Pluggable persistence for the log.  Implement two methods. */
export interface EventStore {
  /** Optional exclusive lease for an actor, held until its final flush. */
  acquireWriter?(): () => void;
  /** Persist one event.  Called in log order; the next call waits for this one. */
  append(event: LogEvent): void | Promise<void>;
  appendMany?(events: LogEvent[]): Promise<void>;
  /** Return every event previously persisted, in order. */
  /** A cancelled load must not write to the session. Stop reading when possible. */
  load(signal?: AbortSignal): LogEvent[] | Promise<LogEvent[]>;
}

/** In-memory store — useful for tests and for cloning a log. */
export class MemoryEventStore implements EventStore {
  readonly events: LogEvent[] = [];
  constructor(seed: LogEvent[] = []) {
    this.events.push(...seed);
  }
  append(event: LogEvent): void {
    this.events.push(event);
  }
  load(): LogEvent[] {
    return [...this.events];
  }
}

/**
 * Parse JSON-lines text into events.  Blank lines, corrupt lines (a crash
 * mid-write) and objects that are not events are skipped.  This is THE
 * definition of "a valid persisted event": `type`, `eventId` and `seq`.
 */
export function parseJsonlEvents(text: string): LogEvent[] {
  const out: LogEvent[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t) as LogEvent;
      if (e && typeof e === "object" && typeof e.type === "string" && typeof e.eventId === "string" && typeof e.seq === "number") {
        out.push(e);
      }
    } catch {
      /* partial trailing line */
    }
  }
  return out;
}

// ============================================================================
// EventLog
// ============================================================================

export type LogSubscriber = (event: LogEvent) => void;

export interface EventLogOptions {
  /** Persistence.  Omit for an in-memory-only log. */
  store?: EventStore;
  /** Run id stamped on every event.  Default: random. */
  run?: string;
  /** Reject flush after persistence failure. Defaults to true unless a handler is supplied. */
  strict?: boolean;
  /** Deliver chunks to subscribers without retaining them in memory. */
  retainChunks?: boolean;
  /** Called with the first event of a failed write or batch. */
  onStoreError?: (error: unknown, event: LogEvent) => void;
}

export interface AppendOptions {
  /** Agent producing the event. */
  agent: string;
  /** Turn (message id) the event belongs to, or `null` outside a turn. */
  turn: string | null;
  /** Causal parent event id. */
  parent?: string;
  /** Called after stamping, before synchronous subscribers can respond. */
  onStamped?: (id: string) => void;
}

function randomId(len = 6): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

export class EventLog {
  readonly run: string;
  private readonly store?: EventStore;
  private readonly onStoreError: (error: unknown, event: LogEvent) => void;
  private readonly _events: LogEvent[] = [];
  private readonly byId = new Map<string, LogEvent>();
  /** `eventId` → its direct effects (see `children`), in log order. */
  private readonly childIndex = new Map<string, LogEvent[]>();
  private readonly subscribers = new Set<LogSubscriber>();
  private seq = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;
  private readonly strict: boolean;
  private readonly retainChunks: boolean;
  private batch: LogEvent[] | undefined;
  private error?: Error;
  get persistent(): boolean { return !!this.store; }
  get persistenceError(): Error | undefined { return this.error; }
  /** Events waiting to reach subscribers (see `append`). */
  private readonly deliveryQueue: Array<{ event: LogEvent; subs: LogSubscriber[] }> = [];
  private delivering = false;

  constructor(options: EventLogOptions = {}) {
    this.store = options.store;
    this.strict = options.strict ?? !options.onStoreError;
    this.retainChunks = options.retainChunks ?? true;
    this.run = options.run ?? randomId();
    this.onStoreError = options.onStoreError ?? (() => {});
  }

  /**
   * Seed the log from its store.  Safe to call once; subsequent calls are
   * no-ops.  Duplicate ids (a store that replays the same line twice) are
   * dropped; `seq` continues after the highest loaded value so ids stay
   * unique across restarts.
   */
  async load(signal?: AbortSignal): Promise<LogEvent[]> {
    signal?.throwIfAborted();
    if (this.loaded || !this.store) {
      this.loaded = true;
      return this.events();
    }
    // A failing load leaves the log unloaded so the caller can retry.
    // Race before seeding the log. A store that ignores cancellation may
    // finish late, after another writer has acquired this session.
    const persisted = await raceAbort(signal, Promise.resolve(this.store.load(signal)));
    signal?.throwIfAborted();
    this.loaded = true;
    for (const event of persisted) {
      if (!event || typeof event.seq !== "number" || typeof event.eventId !== "string") continue;
      if (event.seq > this.seq) this.seq = event.seq;
      if (!this.retainChunks && event.type === "stream_chunk") continue;
      if (this.byId.has(event.eventId)) continue;
      this.byId.set(event.eventId, event);
      this._events.push(event);
      this.indexChild(event);
    }
    return this.events();
  }

  acquireWriter(): (() => void) | undefined {
    return this.store?.acquireWriter?.();
  }

  /** Stamp the envelope, keep, notify, persist.  Synchronous. */
  append<E extends AgentEvent>(payload: E, opts: AppendOptions): E & EventEnvelope {
    const seq = ++this.seq;
    const envelope: EventEnvelope = {
      seq,
      eventId: `${this.run}-${seq}`,
      ts: Date.now(),
      run: this.run,
      agent: opts.agent,
      turn: opts.turn,
      ...(opts.parent !== undefined && { parent: opts.parent }),
    };
    const event = { ...payload, ...envelope } as E & EventEnvelope;
    if (this.retainChunks || event.type !== "stream_chunk") {
      this._events.push(event as LogEvent);
      this.byId.set(event.eventId, event as LogEvent);
      this.indexChild(event as LogEvent);
    }

    // Queue the persistent write BEFORE notifying, so a subscriber that
    // calls `flush()` (e.g. sendSync settling on turn_end) waits for this
    // very event too.
    if (this.store) {
      // Stores receive plain data — `Error` instances are already flattened.
      const store = this.store;
      const plain = serializeEvent(event as LogEvent);
      if (store.appendMany) {
        if (!this.batch) {
          this.batch = [];
          this.writeChain = this.writeChain.then(async () => {
            const batch = this.batch!;
            this.batch = undefined;
            if (this.strict && this.error) return;
            try { await store.appendMany!(batch); }
            catch (err) { this.failed(err, batch[0]!); }
          });
        }
        this.batch.push(plain);
      } else {
        this.writeChain = this.writeChain
          .then(() => this.strict && this.error ? undefined : store.append(plain))
          .catch((err) => this.failed(err, plain));
      }
    }

    opts.onStamped?.(event.eventId);

    // Notify.  The subscriber set is snapshotted at append time ("every
    // event appended from now on"), and a subscriber removed before its turn
    // is skipped.  An event appended FROM a subscriber is queued and
    // delivered once the current event has reached everyone, so every
    // subscriber sees events in seq order.  A broken subscriber never kills
    // the loop.
    this.deliveryQueue.push({ event: event as LogEvent, subs: [...this.subscribers] });
    if (!this.delivering) this.drain();
    return event;
  }

  private drain(): void {
    this.delivering = true;
    try {
      for (let i = 0; i < this.deliveryQueue.length; i++) {
        const { event, subs } = this.deliveryQueue[i]!;
        for (const sub of subs) {
          if (!this.subscribers.has(sub)) continue;
          try {
            sub(event);
          } catch {
            /* isolated */
          }
        }
      }
    } finally {
      this.deliveryQueue.length = 0;
      this.delivering = false;
    }
  }

  /** Subscribe to every event appended from now on.  Returns an unsubscribe fn. */
  subscribe(fn: LogSubscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  /** Resolve when every append so far has been handed to the store. */
  async flush(): Promise<void> {
    await this.writeChain;
    if (this.strict && this.error) throw this.error;
  }

  private failed(err: unknown, event: LogEvent): void {
    this.error ??= new Error(`Session persistence failed: ${String(err)}`, { cause: err });
    try { this.onStoreError(err, event); } catch { /* preserve the original failure */ }
  }

  /** Stable cursor for incremental consumers. */
  get cursor(): number { return this._events.length; }
  since(cursor: number): LogEvent[] { return this._events.slice(cursor); }

  /** Copy of the in-memory events, optionally filtered. */
  events(filter?: (event: LogEvent) => boolean): LogEvent[] {
    return filter ? this._events.filter(filter) : [...this._events];
  }

  /** Events produced by one agent. */
  eventsFor(agent: string): LogEvent[] {
    return this._events.filter((e) => e.agent === agent);
  }

  /** Look an event up by `eventId`.  O(1). */
  get(eventId: string): LogEvent | undefined {
    return this.byId.get(eventId);
  }

  /**
   * The event that caused `event`: its `parent` within the same turn, or —
   * for a `message_queued` that was sent in reaction to another agent's
   * event — that event, via `message.cause`.  Undefined at a root.
   */
  causeOf(event: LogEvent): LogEvent | undefined {
    if (event.parent) return this.get(event.parent);
    if (event.type === "message_queued" && event.message.cause) {
      return this.get(event.message.cause.eventId);
    }
    return undefined;
  }

  /**
   * Walk causes from an event back to its root (inclusive).  Follows
   * `parent` within a turn and `cause` across agents, so from a sub-agent's
   * tool call you reach the user message that ultimately triggered it.
   */
  ancestors(eventId: string): LogEvent[] {
    const out: LogEvent[] = [];
    let cur = this.get(eventId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.eventId)) {
      seen.add(cur.eventId);
      out.push(cur);
      cur = this.causeOf(cur);
    }
    return out;
  }

  /**
   * Direct effects of an event: events whose `parent` is `eventId`, plus
   * every `message_queued` (in any agent) whose `cause` is `eventId`.  A
   * fan-out to several agents shows up here as several children.
   */
  children(eventId: string): LogEvent[] {
    return [...(this.childIndex.get(eventId) ?? [])];
  }

  /** Every event (transitively) caused by `eventId`, in log order. */
  descendants(eventId: string): LogEvent[] {
    const out: LogEvent[] = [];
    const seen = new Set<string>([eventId]);
    const stack = [eventId];
    while (stack.length) {
      const kids = this.childIndex.get(stack.pop()!);
      if (!kids) continue;
      for (const child of kids) {
        if (seen.has(child.eventId)) continue;
        seen.add(child.eventId);
        out.push(child);
        stack.push(child.eventId);
      }
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  /**
   * Record `event` under the events it is a direct effect of: its `parent`
   * and, for a `message_queued`, its `message.cause` (once if they agree).
   * Keeps `children` / `descendants` proportional to the answer, not the log.
   */
  private indexChild(event: LogEvent): void {
    const add = (id: string): void => {
      const list = this.childIndex.get(id);
      if (list) list.push(event);
      else this.childIndex.set(id, [event]);
    };
    if (event.parent !== undefined) add(event.parent);
    const cause = event.type === "message_queued" ? event.message.cause?.eventId : undefined;
    if (cause !== undefined && cause !== event.parent) add(cause);
  }

  get size(): number {
    return this._events.length;
  }

  get lastSeq(): number {
    return this.seq;
  }
}
