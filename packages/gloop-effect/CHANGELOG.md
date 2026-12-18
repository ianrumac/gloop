# Changelog

All notable changes to `@hypen-space/gloop-effect` are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning follows [SemVer](https://semver.org/).

## [0.5.0]

### Breaking changes
- Upgrade the host and provider layers to `effect@^4.2.1`. Effect 3 is no longer supported. See [Upgrading from Effect 3](https://github.com/ianrumac/gloop/blob/gloop-effect-v0.5.0/packages/gloop-effect/README.md#upgrading-from-effect-3) for the service, fiber, error and schema changes.

### Added
- Use scoped `makeLoop` and `resumeLoop` handles for the shared engine’s code executor, durable approvals and event log. Interrupting a resume releases its writer lease.
- Use `conversation.sendResponse` to handle full provider replies and append tool results. The text-only `send` keeps hidden tool calls out of history.

### Fixed
- Native agents use one tool catalog per turn. Replacing a tool takes effect on the next turn.
- Interrupting a tool aborts its external work before cleanup. Fatal errors from siblings or finalizers stop the agent even when another error is recoverable.
- Partial streams emit `StreamDone` before an error or interruption. Tool batches retain results when a completion lacks a call ID.
- The README and website examples now compile against the built package in CI.

## [0.4.0]

### Added
- Tools receive an optional execution context and can defer completion for review.

### Fixed
- Each synchronous send waits for its own queue entry, including when message IDs repeat.
- The interpreter checks the registry before dispatching built-ins and defers completion when a tool requests it.

### Changed
- Uses `@hypen-space/gloop-loop` 0.9.0. Durable suspension is available in the loop engine only.

## [0.3.0]

### Fixed
- Preserve streamed reasoning and usage, return reasoning with native tool calls, and omit the completion limit unless configured.
- Record subagent results under their native call IDs. Interrupted batches retain completed results and placeholders for unfinished calls.
- Use gloop-loop 0.8.0 for argument validation and completion handling. Shared contract tests cover malformed completions, truncation, reasoning and subagents.

## [0.2.3]

### Changed
- Built against `@hypen-space/gloop-loop` 0.7.0. No API changes.

## [0.2.2]

### Changed
- Built against `@hypen-space/gloop-loop` 0.6.0. No API changes; code mode and background jobs are features of gloop-loop's own `AgentLoop` and are not available through this package's interpreter.

## [0.2.1]

### Fixed
- `Agent.awaitIdle` resolves on an idle, stopped or failed agent (it could hang, or interrupt the caller after `stop`), and no longer returns while a just-sent message is about to start.
- `Agent.sendSync` fails with `AgentInterruptedError` when the loop has stopped or its queued message is discarded by `stop` / a fatal error, instead of hanging.
- `interrupt()` right after `send()` interrupts that message's turn. The inbox is a `TQueue`: taking a message and marking it in flight is one transaction.
- Tool calls with malformed (e.g. truncated) JSON arguments are answered with an error and never executed; 0.2.0 bound the raw string to the first argument.
- A tool that throws (a defect) fails only that call instead of stopping the agent.
- Every `ToolDone` has a matching `ToolStart` (unknown and denied tools).
- `Conversation.fork` keeps the provider routing.
- Object and array tool-call argument values are JSON-encoded (parity with gloop-loop).
- `tsc --noEmit` works without a gloop-loop `dist/` build.

## [0.2.0]

### Breaking
- **Native tool-call conversation history** (mirrors `@hypen-space/gloop-loop` 0.2.0). Tool results are no longer fed back to the model as a synthetic `role: "user"` message wrapped in `<tool_result>` XML. When the provider supplies tool call ids, the assistant's tool calls are recorded on the assistant message (`Message.toolCalls`) and each result is recorded as a `role: "tool"` message keyed by `toolCallId`. Calls without provider ids still use the legacy user-message path.
- `ConversationHandle` gains `streamContinue` — a streaming request from the current history without appending a new user message.

### Added
- `jsonToolCallsToToolCalls` preserves the provider call `id` on each `ToolCall`, and malformed (non-JSON) argument strings now bind to the tool's first declared argument, matching gloop-loop's fallback.
- `LoopConfig.maxIterations` / `AgentMakeOptions.maxIterations` — opt-in cap on LLM calls per turn; exceeding it fails the turn with a `FatalAgentError` (phase `"interpreter"`) instead of spinning forever. Disabled by default.
- `LoopConfig.llmIdleTimeoutMs` / `AgentMakeOptions.llmIdleTimeoutMs` — idle timeout for a single LLM stream (default 120 s, 0 disables); a provider that stops producing chunks now fails the turn with an `AIProviderError` instead of hanging the whole request.

### Fixed
- Removed the dead `Object.values()` single-arg fallback in the tool-call parser — arguments are mapped strictly by key name against the tool's declared argument list.

## [0.1.0]

Initial release.
