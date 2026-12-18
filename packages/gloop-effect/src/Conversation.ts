/**
 * gloop-effect/Conversation — Effect-native replacement for AIConversation.
 *
 * Conversation state (history, system prompt, tools, maxTokens) is held in a
 * `Ref`. Sends and streams thread the current state through an `AIProvider`
 * request, then append the resulting assistant message back to history.
 *
 * Created per-agent via `makeConversation` — not a singleton service. This
 * mirrors the resource-ownership model of the actor.
 */

import { Effect, Ref, Stream } from "effect"
import {
  addUsage,
  type AIResponse,
  type JsonTool,
  type Message,
  type ProviderRouting,
  type Reasoning,
  type ReasoningConfig,
  type Usage,
} from "@hypen-space/gloop-loop"
import { AIProvider, type StreamResponse } from "./AIProvider.js"
import type { AIProviderError } from "./Errors.js"
import type { ModelId } from "./Schema.js"

// ============================================================================
// State
// ============================================================================

interface ConversationState {
  readonly systemPrompt: string | undefined
  readonly history: ReadonlyArray<Message>
  readonly maxTokens: number | undefined
  readonly reasoning: ReasoningConfig | undefined
  readonly usage: Usage
  readonly jsonTools: ReadonlyArray<JsonTool>
  readonly providerRouting: ProviderRouting | undefined
}

const initialState = (
  systemPrompt: string | undefined,
  maxTokens: number | undefined,
  reasoning: ReasoningConfig | undefined,
): ConversationState => ({
  systemPrompt,
  history: [],
  maxTokens,
  reasoning,
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  jsonTools: [],
  providerRouting: undefined,
})

// ============================================================================
// Public interface
// ============================================================================

export interface ConversationHandle {
  readonly model: ModelId

  /** Text only. Use sendResponse to receive and record tool calls. */
  readonly send: (
    content: string,
  ) => Effect.Effect<string, AIProviderError>
  /** Returns the full response and records assistant tool calls. Use append for their replies. */
  readonly sendResponse: (
    content: string,
  ) => Effect.Effect<AIResponse, AIProviderError>

  /**
   * Streaming request. The returned `StreamResponse` is a pointer to the
   * in-flight request; the assistant message is committed to history after
   * the result resolves (or when the stream is cancelled with partial text).
   */
  readonly stream: (
    content: string,
  ) => Effect.Effect<StreamResponse>

  /**
   * Streaming request from the CURRENT history without appending a new user
   * message.  Used after tool results have been written into history as
   * native `role: "tool"` messages — the model responds to those directly.
   */
  readonly streamContinue: Effect.Effect<StreamResponse>

  readonly clear: Effect.Effect<void>
  readonly fork: Effect.Effect<ConversationHandle>
  readonly setSystem: (prompt: string | undefined) => Effect.Effect<void>
  readonly getSystem: Effect.Effect<string | undefined>
  readonly setJsonTools: (tools: ReadonlyArray<JsonTool>) => Effect.Effect<void>
  readonly clearJsonTools: Effect.Effect<void>
  readonly setMaxTokens: (n: number | undefined) => Effect.Effect<void>
  readonly setReasoning: (config: ReasoningConfig | undefined) => Effect.Effect<void>
  /** Token totals for this conversation, including completed tool-call streams. */
  readonly getUsage: Effect.Effect<Usage>
  readonly getProviderRouting: Effect.Effect<ProviderRouting | undefined>
  readonly setProviderRouting: (
    routing: ProviderRouting | undefined,
  ) => Effect.Effect<void>
  readonly getHistory: Effect.Effect<ReadonlyArray<Message>>
  readonly setHistory: (messages: ReadonlyArray<Message>) => Effect.Effect<void>
  readonly append: (message: Message) => Effect.Effect<void>
  readonly appendAssistant: (text: string) => Effect.Effect<void>
}

// ============================================================================
// Factory
// ============================================================================

export interface ConversationOptions {
  readonly model: ModelId
  readonly system?: string
  readonly maxTokens?: number
  readonly reasoning?: ReasoningConfig
}

export function reasoningFields(reasoning?: Reasoning): Partial<Message> {
  if (reasoning?.details?.length) return { reasoningDetails: reasoning.details }
  return reasoning?.text ? { reasoning: reasoning.text } : {}
}

export const makeConversation = (
  options: ConversationOptions,
): Effect.Effect<ConversationHandle, never, AIProvider> =>
  Effect.gen(function* () {
    const provider = yield* AIProvider
    const state = yield* Ref.make(
      initialState(options.system, options.maxTokens, options.reasoning),
    )

    const buildMessages = (
      st: ConversationState,
      newUser: string,
    ): ReadonlyArray<Message> => {
      const msgs: Message[] = []
      if (st.systemPrompt) msgs.push({ role: "system", content: st.systemPrompt })
      msgs.push(...st.history)
      msgs.push({ role: "user", content: newUser })
      return msgs
    }

    const complete = Effect.fn("Conversation.complete")(function* (content: string, recordCalls: boolean) {
      const st = yield* Ref.get(state)
      yield* Effect.annotateCurrentSpan("model", options.model)
      yield* Effect.annotateCurrentSpan("historyLength", st.history.length)
      yield* Effect.annotateCurrentSpan("toolCount", st.jsonTools.length)
      const response = yield* provider.complete({
        model: options.model,
        messages: [...buildMessages(st, content)],
        maxTokens: st.maxTokens,
        reasoning: st.reasoning,
        tools: st.jsonTools.length > 0 ? [...st.jsonTools] : undefined,
        provider: st.providerRouting,
      })
      const assistant: Message = {
        role: "assistant",
        content: response.content ?? "",
        ...(recordCalls && response.toolCalls?.length && { toolCalls: response.toolCalls }),
        ...reasoningFields(response.reasoning),
      }
      yield* Ref.update(state, (s) => ({
        ...s,
        usage: response.usage ? addUsage(s.usage, response.usage) : s.usage,
        history: [
          ...s.history,
          { role: "user", content } as const,
          assistant,
        ],
      }))
      return response
    })

    // A caller receiving only text cannot supply replies to hidden tool IDs.
    const send = (content: string) =>
      Effect.map(complete(content, false), (response) => response.content ?? "")
    const sendResponse = (content: string) => complete(content, true)

    // Shared streaming body: request from the CURRENT state (system prompt +
    // history), commit the assistant text back when the stream resolves (or
    // is cancelled with partial text).
    const streamFromHistory = Effect.fn("Conversation.streamFromHistory")(function* () {
      const st = yield* Ref.get(state)
      yield* Effect.annotateCurrentSpan("model", options.model)
      yield* Effect.annotateCurrentSpan("historyLength", st.history.length)
      yield* Effect.annotateCurrentSpan("toolCount", st.jsonTools.length)
      const msgs: Message[] = []
      if (st.systemPrompt) msgs.push({ role: "system", content: st.systemPrompt })
      msgs.push(...st.history)
      const baseStream = provider.stream({
        model: options.model,
        messages: msgs,
        maxTokens: st.maxTokens,
        reasoning: st.reasoning,
        tools: st.jsonTools.length > 0 ? [...st.jsonTools] : undefined,
        provider: st.providerRouting,
      })

      // Capture chunks as they flow so a cancel can still write a partial
      // assistant message to history.
      const bufferRef = yield* Ref.make("")
      const chunks = baseStream.chunks.pipe(
        Stream.tap((chunk) => Ref.update(bufferRef, (b) => b + chunk)),
      )

      const committed = yield* Ref.make(false)
      // Completion and cancellation can race. Commit history and usage once,
      // including token counts from a tool-only response with no visible text.
      const commitAssistant = (response?: AIResponse) =>
        Effect.uninterruptible(Effect.gen(function* () {
          if (yield* Ref.getAndSet(committed, true)) return
          const text = yield* Ref.get(bufferRef)
          yield* Ref.update(state, (s) => ({
            ...s,
            usage: response?.usage ? addUsage(s.usage, response.usage) : s.usage,
            history: text.length === 0
              ? s.history
              : [...s.history, { role: "assistant", content: text, ...reasoningFields(response?.reasoning) } as const],
          }))
        }))

      const result = baseStream.result.pipe(Effect.tap(commitAssistant))
      const cancel = baseStream.cancel.pipe(Effect.ensuring(commitAssistant()))

      return { chunks, result, cancel } satisfies StreamResponse
    })

    const stream = Effect.fn("Conversation.stream")(function* (content: string) {
      // Commit user message eagerly so interrupts preserve the exchange
      // structure (user asked, assistant reply may be partial).
      yield* Ref.update(state, (s) => ({
        ...s,
        history: [...s.history, { role: "user", content } as const],
      }))
      return yield* streamFromHistory()
    })

    const streamContinue = streamFromHistory()

    const append = (message: Message) =>
      Ref.update(state, (s) => ({
        ...s,
        history: [...s.history, message],
      }))

    const appendAssistant = (text: string) => append({ role: "assistant", content: text })

    const clear = Ref.update(state, (s) => ({ ...s, history: [] }))

    const setSystem = (prompt: string | undefined) =>
      Ref.update(state, (s) => ({ ...s, systemPrompt: prompt }))

    const getSystem = Ref.get(state).pipe(Effect.map((s) => s.systemPrompt))

    const setJsonTools = (tools: ReadonlyArray<JsonTool>) =>
      Ref.update(state, (s) => ({ ...s, jsonTools: tools }))

    const clearJsonTools = Ref.update(state, (s) => ({ ...s, jsonTools: [] }))

    const setMaxTokens = (n: number | undefined) =>
      Ref.update(state, (s) => ({ ...s, maxTokens: n }))

    const setReasoning = (reasoning: ReasoningConfig | undefined) =>
      Ref.update(state, (s) => ({ ...s, reasoning }))

    const getUsage = Ref.get(state).pipe(Effect.map((s) => ({ ...s.usage })))

    const getProviderRouting = Ref.get(state).pipe(Effect.map((s) => s.providerRouting))

    const setProviderRouting = (routing: ProviderRouting | undefined) =>
      Ref.update(state, (s) => ({ ...s, providerRouting: routing }))

    const getHistory = Ref.get(state).pipe(Effect.map((s) => s.history))

    const setHistory = (messages: ReadonlyArray<Message>) =>
      Ref.update(state, (s) => ({ ...s, history: [...messages] }))

    const fork = Effect.gen(function* () {
      const st = yield* Ref.get(state)
      const forked = yield* makeConversation({
        model: options.model,
        system: st.systemPrompt,
        maxTokens: st.maxTokens,
        reasoning: st.reasoning,
      }).pipe(Effect.provideService(AIProvider, provider))
      // Mirror gloop-loop's AIConversation.fork: routing carries over.
      if (st.providerRouting) yield* forked.setProviderRouting(st.providerRouting)
      return forked
    })

    return {
      model: options.model,
      send,
      sendResponse,
      stream,
      streamContinue,
      clear,
      fork,
      setSystem,
      getSystem,
      setJsonTools,
      clearJsonTools,
      setMaxTokens,
      setReasoning,
      getUsage,
      getProviderRouting,
      setProviderRouting,
      getHistory,
      setHistory,
      append,
      appendAssistant,
    } satisfies ConversationHandle
  })
