export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface Message {
  role: MessageRole;
  content: string;
  /**
   * Tool calls made by the assistant in this message (assistant role only).
   * Recorded so the model sees its own prior tool use in later requests.
   */
  toolCalls?: JsonToolCall[];
  /**
   * ID of the assistant tool call this message responds to (tool role only).
   * Must match a `toolCalls[].id` from the preceding assistant message.
   */
  toolCallId?: string;
  /**
   * The model's reasoning for this message (assistant role only), in the
   * provider's own structured form — text, summaries, signatures,
   * encrypted blocks.  It is sent back unchanged with later requests:
   * models that reason across tool calls need their earlier reasoning to
   * continue it, and some reject a tool-call message without it.
   */
  reasoningDetails?: ReasoningDetail[];
  /** The reasoning as plain text, when the provider gives it only that way. */
  reasoning?: string;
}

/** How hard a reasoning model should think.  `"none"` turns reasoning off where the model allows it. */
export type ReasoningEffort = "xhigh" | "high" | "medium" | "low" | "minimal" | "none";

/** Reasoning options for a request. */
export interface ReasoningConfig {
  effort?: ReasoningEffort;
  /** Ask for a summary of the reasoning (models that support it), e.g. `"auto"`. */
  summary?: string;
}

/** One block of a model's reasoning, as the provider structured it (`type` says which kind). */
export type ReasoningDetail = { type: string } & Record<string, unknown>;

/** What a model returned as reasoning for one response. */
export interface Reasoning {
  /** The readable reasoning text, if any was exposed. */
  text?: string;
  /** The structured blocks — what goes back to the model on `Message.reasoningDetails`. */
  details?: ReasoningDetail[];
}

export interface ProviderRouting {
  order?: string[];
  only?: string[];
  ignore?: string[];
  allowFallbacks?: boolean;
  sort?: "price" | "throughput" | "latency" | { by: "price" | "throughput" | "latency"; partition?: "model" | "none" };
  preferredMaxLatency?: number | { p50?: number; p75?: number; p90?: number; p99?: number };
}

// ---- JSON tool calling types (OpenAI-compatible format) ----

/** One parameter of a tool: a JSON Schema (type, enum, items, properties, …). */
export type JsonToolParameter = import("../tools/schema.js").JsonSchema;

export interface JsonToolFunction {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, JsonToolParameter>;
    required?: string[];
  };
}

export interface JsonTool {
  type: "function";
  function: JsonToolFunction;
}

export type ToolChoice = "auto" | "none" | "required" | { type: "function"; function: { name: string } };

/** A completed tool call returned by the model */
export interface JsonToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string; // JSON-encoded arguments
  };
}

export interface AIRequestConfig {
  model: string;
  messages: Message[];
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  stop?: string[];
  seed?: number;
  provider?: ProviderRouting;
  tools?: JsonTool[];
  toolChoice?: ToolChoice;
  /** Reasoning options for models that reason.  Omitted = the model's default. */
  reasoning?: ReasoningConfig;
  /**
   * Abort the HTTP request.  Honoured by `complete()`; `stream()` also links
   * it to the stream's own controller (which `StreamResult.cancel()` aborts).
   */
  signal?: AbortSignal;
}

/** Token counts for one model call (or running totals across calls). */
export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Prompt tokens served from the provider's cache, when reported. */
  cachedTokens?: number;
  /** Completion tokens spent on reasoning, when reported. */
  reasoningTokens?: number;
}

export type FinishReason = "stop" | "length" | "content_filter" | "tool_calls" | null;

export interface AIResponse {
  id: string;
  model: string;
  content: string | null;
  finishReason: FinishReason;
  toolCalls?: JsonToolCall[];
  usage?: Usage;
  /** The model's reasoning, when it returned any. */
  reasoning?: Reasoning;
}

/**
 * Result of a streaming request — provides concurrent text + tool call streams.
 *
 * Contract for providers:
 *  - `textStream` yields text deltas.  It MAY yield an empty string `""` as
 *    a heartbeat for a received chunk that carries no text (tool-call
 *    argument deltas, reasoning, keep-alives) so consumers can tell an
 *    active stream from a silent one — the interpreter's idle timeout counts
 *    `""` as activity but never emits or records it.  Consumers that only
 *    concatenate text are unaffected.
 *  - `toolCalls`, `finishReason` and `usage` resolve once the stream ends —
 *    and also after `cancel()` or a stream error (with whatever was
 *    received); they never reject.
 *  - `cancel()` aborts the underlying request and must never block, even
 *    when the server has not responded at all.
 */
export interface StreamResult {
  textStream: AsyncIterableIterator<string>;
  toolCalls: Promise<JsonToolCall[]>;
  /** Resolves with the finish reason from the final chunk, or null if absent. */
  finishReason: Promise<FinishReason>;
  /** Token usage for the request, if the provider reports it. */
  usage?: Promise<Usage | undefined>;
  /**
   * The model's reasoning for this response, if it returned any — resolves
   * when the stream ends, like `toolCalls`; never rejects.
   */
  reasoning?: Promise<Reasoning | undefined>;
  cancel(): Promise<void>;
}

export interface AIProvider {
  readonly name: string;
  complete(config: AIRequestConfig): Promise<AIResponse>;
  /** See `StreamResult` for the streaming contract (heartbeats, cancel). */
  stream(config: AIRequestConfig): StreamResult;
}

export interface AIProviderConfig {
  apiKey: string;
  /** Override the API root, e.g. `http://localhost:8080/v1` for a local OpenAI-compatible server. */
  baseUrl?: string;
  defaultModel?: string;
  /** Required for browser usage — identifies your app to OpenRouter */
  httpReferer?: string;
  /** Optional app name shown on OpenRouter dashboard */
  xTitle?: string;
  /**
   * Ask for token usage on streamed responses (`stream_options.include_usage`).
   * Default: true.  Set false for an OpenAI-compatible server that answers
   * with `usage: null` on every non-final chunk (OpenAI's own API does),
   * which the SDK's chunk schema rejects — the stream would fail.
   */
  streamUsage?: boolean;
  /** Accept EOF without a terminal reason from legacy streaming endpoints. */
  allowMissingFinishReason?: boolean;
}

/** A value or a function that returns a value (resolved at query time). */
export type Lazy<T> = T | (() => T);
