# Gloop runtime specification

## Execution

The CLI creates one [AgentLoop](../packages/gloop-loop/src/agent.ts) per session. A user message enters the inbox, starts a turn, and produces zero or more model requests and tool batches. The actor handles one foreground turn at a time. Background jobs may run concurrently and queue a report when they finish. A headless task drains outstanding jobs and reports before returning a summary.

The [interpreter](../packages/gloop-loop/src/core/core.ts) evaluates tagged forms. The host supplies the provider, tool registry and callbacks for effects such as memory, prompts and spawning. Native mode exposes individual tools. Code mode builds an SDK from the registry and exposes it through `RunCode`. Tool calls must resolve to registered definitions or the configured code tool. Tool output and structured return data are separate.

The [portable entry point](../packages/gloop-loop/README.md#workers-and-custom-executors) accepts a code executor and explicit tools. The provider receives a stable code tool description. Loading tools adds their declarations to the load result. A foreground tool can return or throw `Suspend(payload)`. The waiting turn records the pending call. After a restore, `resolvePending(callId, result)` logs the response and continues the turn. For a tool invoked from code, the response replaces the whole snippet's result.

## Completion and cancellation

A task can finish with an explicit `CompleteTask` or with a nonempty final text answer after a successful turn. A shell command can return useful output even when it fails. A nonzero exit, timeout or backgrounded command defers a completion requested in that batch so the model can review the result. Unsuccessful tool calls also defer completion.

The OpenRouter streaming adapter expects a recognized finish reason. A stream ending without one fails before the interpreter executes its tool calls. For compatible servers that deliberately omit this field, `GLOOP_ALLOW_MISSING_FINISH_REASON=1` accepts the risk of treating a truncated stream as complete. Library clients can set `allowMissingFinishReason` on the provider.

Interrupting a turn aborts its foreground work. Host callbacks should honor the supplied signal. Cancellation cannot undo effects that have already happened. Shutdown waits for tracked foreground process groups to terminate or receive a final kill signal. Shell commands deliberately detached into the background have a separate lifetime.

| CLI outcome | Exit code |
|---|---:|
| Completed task or ordinary interactive quit | 0 |
| Failed task or fatal interactive error | 1 |
| Reboot requested by the interactive child | 75 |
| Task deadline exceeded | 124 |
| Signal shutdown | 128 plus signal number |

## Persistence and recovery

The CLI appends events to `.gloop/sessions/*.jsonl`. Top-level tasks and interactive sessions are discoverable by `gloop graph`. Linked child tasks have separate logs with a task suffix and causal links to their parent. A turn can have several attempts. The viewer identifies an attempt by agent, turn and sequence range.

An actor resuming a local JSONL session acquires a writer lease before loading the log and holds it through its final flush. Readers can inspect the log while the actor runs. Stop an actor before resuming the same file with a new one. Local leases use process IDs and assume a shared host PID namespace. Distributed stores need their own coordination.

[Replay](../packages/gloop-loop/src/state.ts) reconstructs the conversation, committed history, inbox and current attempt. An unfinished turn rolls back to its last committed history. The CLI asks for a recovery decision if that turn started tools. Inspect side effects before choosing `GLOOP_RECOVERY=retry` or `GLOOP_RECOVERY=skip`. The restore event persists the entire chosen inbox. Subsequent queue events establish causal links for the new attempts. Earlier logs without an embedded inbox still replay their ordinary queue events.

Project memory lives in `.gloop/memory.md`. File writers take a local lease around read-modify-write and publish updates by renaming a temporary file. The library only writes memory when a host provides persistence callbacks.
