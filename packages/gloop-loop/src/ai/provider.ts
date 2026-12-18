import { OpenRouter } from "@openrouter/sdk";
import type {
  AIProvider,
  AIProviderConfig,
  AIRequestConfig,
  AIResponse,
  FinishReason,
  JsonTool,
  Reasoning,
  ReasoningDetail,
  JsonToolCall,
  StreamResult,
  Usage,
} from "./types.ts";

const FINISH_REASONS: ReadonlySet<string> = new Set([
  "stop", "length", "content_filter", "tool_calls",
]);

function coerceFinishReason(raw: unknown): FinishReason {
  return typeof raw === "string" && FINISH_REASONS.has(raw)
    ? (raw as FinishReason)
    : null;
}

export class OpenRouterProvider implements AIProvider {
  readonly name = "openrouter";
  private client: OpenRouter;
  private httpReferer?: string;
  private xTitle?: string;
  private streamUsage: boolean;
  private allowMissingFinishReason: boolean;

  constructor(config: AIProviderConfig) {
    this.client = new OpenRouter({
      apiKey: config.apiKey,
      // Any OpenAI-compatible chat-completions endpoint (a local model, a
      // proxy, a test double) — requests go to `${baseUrl}/chat/completions`.
      ...(config.baseUrl && { serverURL: config.baseUrl }),
      ...(config.httpReferer && { httpReferer: config.httpReferer }),
      ...(config.xTitle && { xTitle: config.xTitle }),
    });
    this.httpReferer = config.httpReferer;
    this.xTitle = config.xTitle;
    this.streamUsage = config.streamUsage ?? true;
    this.allowMissingFinishReason = config.allowMissingFinishReason ?? false;
  }

  async complete(config: AIRequestConfig): Promise<AIResponse> {
    const response: any = await this.client.chat.send(
      {
        ...(this.httpReferer && { httpReferer: this.httpReferer }),
        ...(this.xTitle && { xTitle: this.xTitle }),
        chatGenerationParams: buildChatParams(config),
      },
      config.signal ? { signal: config.signal } : undefined,
    );

    const choice = response.choices?.[0];
    const text = typeof choice?.message?.content === "string" ? choice.message.content : null;
    const toolCalls = extractChatToolCalls(choice?.message?.toolCalls);

    const apiFinish = coerceFinishReason(choice?.finishReason);
    const usage = toUsage(response.usage);
    const reasoning = toReasoning(choice?.message?.reasoning, choice?.message?.reasoningDetails);
    return {
      id: response.id ?? "",
      model: response.model ?? config.model,
      content: text,
      finishReason: apiFinish ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
      ...(toolCalls.length > 0 && { toolCalls }),
      ...(usage && { usage }),
      ...(reasoning && { reasoning }),
    };
  }

  stream(config: AIRequestConfig): StreamResult {
    // One controller per request: `cancel()` aborts it, which also unblocks
    // a request the server never answered.  A caller's signal is linked in.
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (config.signal?.aborted) controller.abort();
    else config.signal?.addEventListener("abort", onCallerAbort, { once: true });

    // Request a streaming response from the Chat Completions API
    const streamPromise: Promise<AsyncIterable<any>> = this.client.chat.send(
      {
        ...(this.httpReferer && { httpReferer: this.httpReferer }),
        ...(this.xTitle && { xTitle: this.xTitle }),
        chatGenerationParams: {
          ...buildChatParams(config),
          stream: true,
          // OpenRouter always reports usage; OpenAI-compatible servers only
          // put it on the final chunk when asked.  `streamUsage: false`
          // opts out, for servers whose `usage: null` chunks the SDK rejects.
          ...(this.streamUsage && { streamOptions: { includeUsage: true } }),
        },
      },
      { signal: controller.signal },
    ) as any;
    // Errors surface through `textStream.next()`.  A request that fails is
    // settled for good: finalize right away (unlinks the caller's signal and
    // settles the side promises) even if nobody ever iterates or cancels —
    // otherwise the listener stays on a long-lived signal forever.  This
    // also keeps a request cancelled before anyone iterates from becoming
    // an unhandled rejection.
    streamPromise.catch(() => finalize());

    // Accumulate tool call deltas across chunks
    const toolCallAcc = new Map<number, { id: string; name: string; arguments: string }>();
    let resolveToolCalls: (calls: JsonToolCall[]) => void;
    const toolCallsPromise = new Promise<JsonToolCall[]>((resolve) => {
      resolveToolCalls = resolve;
    });

    // Capture finish reason from the final chunk(s). Providers usually send it
    // on the last delta, sometimes split across two chunks — keep the latest.
    let lastFinishReason: FinishReason = null;
    let resolveFinishReason: (r: FinishReason) => void;
    const finishReasonPromise = new Promise<FinishReason>((resolve) => {
      resolveFinishReason = resolve;
    });

    // Usage arrives on the last chunk (often one with no choices).
    let lastUsage: Usage | undefined;
    let resolveUsage: (u: Usage | undefined) => void;
    const usagePromise = new Promise<Usage | undefined>((resolve) => {
      resolveUsage = resolve;
    });

    // Reasoning arrives in pieces too: plain text deltas, and structured
    // blocks that are stitched back together by kind and index.
    let reasoningText = "";
    const reasoningDetails: ReasoningDetail[] = [];
    let resolveReasoning: (r: Reasoning | undefined) => void;
    const reasoningPromise = new Promise<Reasoning | undefined>((resolve) => {
      resolveReasoning = resolve;
    });

    // Get the underlying async iterator once and reuse across next() calls
    let iteratorPromise: Promise<AsyncIterator<any>> | null = null;
    function getIterator() {
      if (!iteratorPromise) {
        iteratorPromise = streamPromise.then((es) =>
          (es as any)[Symbol.asyncIterator]()
        );
      }
      return iteratorPromise;
    }

    // Settle the side promises exactly once — on completion, error or
    // cancel — so nothing awaiting them can hang.
    const allowMissingFinishReason = this.allowMissingFinishReason;
    let finalized = false;
    function finalize() {
      if (finalized) return;
      finalized = true;
      config.signal?.removeEventListener("abort", onCallerAbort);
      const calls: JsonToolCall[] = [];
      for (const [, tc] of toolCallAcc) {
        if (tc.name) {
          calls.push({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments },
          });
        }
      }
      resolveToolCalls(calls);
      // Only a legacy endpoint can imply success from tool deltas alone.
      const finish = lastFinishReason ?? (allowMissingFinishReason && calls.length > 0 ? "tool_calls" : null);
      resolveFinishReason(finish);
      resolveUsage(lastUsage);
      resolveReasoning(toReasoning(reasoningText, reasoningDetails));
    }

    const textStream: AsyncIterableIterator<string> = {
      [Symbol.asyncIterator]() { return textStream; },
      async next(): Promise<IteratorResult<string>> {
        try {
          const iter = await getIterator();
          const result = await iter.next();
          if (result.done) {
            if (!finalized && lastFinishReason === null && !allowMissingFinishReason) {
              toolCallAcc.clear();
              throw new Error("Incomplete model response (stream ended without a finish reason)");
            }
            finalize();
            return { value: undefined as any, done: true };
          }

          const chunk = result.value;
          const usage = toUsage(chunk?.usage);
          if (usage) lastUsage = usage;
          const choice = chunk?.choices?.[0];
          const reason = coerceFinishReason(choice?.finishReason);
          if (reason !== null) lastFinishReason = reason;
          const delta = choice?.delta;

          if (typeof delta?.reasoning === "string") reasoningText += delta.reasoning;
          if (Array.isArray(delta?.reasoningDetails)) mergeReasoningDetails(reasoningDetails, delta.reasoningDetails);

          // Accumulate tool call deltas
          if (delta?.toolCalls) {
            for (const tc of delta.toolCalls) {
              const idx = tc.index ?? 0;
              const existing = toolCallAcc.get(idx);
              if (!existing) {
                toolCallAcc.set(idx, {
                  id: tc.id ?? "",
                  name: tc.function?.name ?? "",
                  arguments: tc.function?.arguments ?? "",
                });
              } else {
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.name += tc.function.name;
                if (tc.function?.arguments) existing.arguments += tc.function.arguments;
              }
            }
          }

          // Yield text content — or "" as a heartbeat for a chunk without
          // text (tool-call / reasoning deltas, usage), so an idle timeout
          // can tell an active stream from a silent one.
          const text = delta?.content;
          return { value: typeof text === "string" ? text : "", done: false };
        } catch (err) {
          finalize();
          throw err;
        }
      },
      async return() {
        // The consumer stopped early (`break` out of `for await`): tear the
        // request down, or the response body stays open and leaks.
        if (!finalized) controller.abort();
        finalize();
        return { value: undefined as any, done: true };
      },
      async throw(e) { throw e; },
    };

    return {
      textStream,
      toolCalls: toolCallsPromise,
      finishReason: finishReasonPromise,
      usage: usagePromise,
      reasoning: reasoningPromise,
      cancel: async () => {
        // Never await the request: a server that never answered would
        // block forever.  Aborting the fetch tears down the body stream too.
        controller.abort();
        finalize();
      },
    };
  }
}

/** `Reasoning` from a response's text and structured blocks; undefined when there is neither. */
function toReasoning(text: unknown, details: unknown): Reasoning | undefined {
  const blocks = Array.isArray(details) ? (details.filter((d) => d && typeof d === "object") as ReasoningDetail[]) : [];
  const plain = typeof text === "string" && text.length > 0 ? text : readableReasoning(blocks);
  if (!plain && blocks.length === 0) return undefined;
  return { ...(plain && { text: plain }), ...(blocks.length > 0 && { details: blocks }) };
}

/** The human-readable part of structured reasoning: its text and summary blocks. */
function readableReasoning(details: ReasoningDetail[]): string {
  return details
    .map((d) => (typeof d.text === "string" ? d.text : typeof d.summary === "string" ? d.summary : ""))
    .filter(Boolean)
    .join("\n");
}

/** Fields of a reasoning block that stream as fragments to concatenate. */
const REASONING_TEXT_FIELDS = ["text", "summary", "data"] as const;

/**
 * Fold streamed reasoning blocks into `acc`: a block continues the earlier
 * one with the same type and index (its text, summary or data is appended;
 * a signature, id or format arriving later is set), else it starts a new one.
 */
export function mergeReasoningDetails(acc: ReasoningDetail[], chunk: ReadonlyArray<unknown>): void {
  for (const raw of chunk) {
    if (!raw || typeof raw !== "object") continue;
    const piece = raw as ReasoningDetail;
    const existing = acc.find((d) => d.type === piece.type && (d.index ?? 0) === (piece.index ?? 0));
    if (!existing) {
      acc.push({ ...piece });
      continue;
    }
    for (const [key, value] of Object.entries(piece)) {
      if (value === undefined || value === null) continue;
      const prior = existing[key];
      if ((REASONING_TEXT_FIELDS as readonly string[]).includes(key) && typeof value === "string" && typeof prior === "string") {
        existing[key] = prior + value;
      } else {
        existing[key] = value;
      }
    }
  }
}

/** Map the SDK's usage object onto `Usage`; undefined when absent. */
function toUsage(raw: any): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const cached = raw.promptTokensDetails?.cachedTokens;
  const reasoning = raw.completionTokensDetails?.reasoningTokens;
  return {
    promptTokens: raw.promptTokens ?? 0,
    completionTokens: raw.completionTokens ?? 0,
    totalTokens: raw.totalTokens ?? 0,
    ...(typeof cached === "number" && { cachedTokens: cached }),
    ...(typeof reasoning === "number" && { reasoningTokens: reasoning }),
  };
}

/** Build ChatGenerationParams from AIRequestConfig */
function buildChatParams(config: AIRequestConfig) {
  return {
    model: config.model,
    messages: config.messages.map((m) => {
      if (m.role === "tool") {
        return { role: "tool" as const, content: m.content, toolCallId: m.toolCallId ?? "" };
      }
      return {
        role: m.role as "system" | "user" | "assistant",
        content: m.content,
        ...(m.role === "assistant" && m.toolCalls?.length && {
          toolCalls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: { name: tc.function.name, arguments: tc.function.arguments },
          })),
        }),
        // The model's earlier reasoning goes back as it came: the structured
        // blocks when there are any, else the plain text.
        ...(m.role === "assistant" && m.reasoningDetails?.length
          ? { reasoningDetails: m.reasoningDetails as any }
          : m.role === "assistant" && m.reasoning
            ? { reasoning: m.reasoning }
            : {}),
      };
    }),
    ...(config.tools?.length && { tools: toSdkTools(config.tools) }),
    ...(config.temperature !== undefined && { temperature: config.temperature }),
    ...(config.maxTokens !== undefined && { maxTokens: config.maxTokens }),
    ...(config.topP !== undefined && { topP: config.topP }),
    ...(config.frequencyPenalty !== undefined && { frequencyPenalty: config.frequencyPenalty }),
    ...(config.presencePenalty !== undefined && { presencePenalty: config.presencePenalty }),
    ...(config.stop?.length && { stop: config.stop }),
    ...(config.seed !== undefined && { seed: config.seed }),
    ...(config.provider && { provider: config.provider as any }),
    ...(config.toolChoice !== undefined && { toolChoice: config.toolChoice as any }),
    ...(config.reasoning && { reasoning: config.reasoning as any }),
  };
}

/** Convert JsonTool definitions to SDK ToolDefinitionJson format */
function toSdkTools(jsonTools: JsonTool[]) {
  return jsonTools.map((jt) => ({
    type: "function" as const,
    function: {
      name: jt.function.name,
      description: jt.function.description,
      parameters: jt.function.parameters as Record<string, any>,
    },
  }));
}

/** Extract JsonToolCall[] from ChatMessageToolCall[] */
function extractChatToolCalls(
  toolCalls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>,
): JsonToolCall[] {
  if (!toolCalls?.length) return [];
  return toolCalls.map((tc) => ({
    id: tc.id,
    type: "function" as const,
    function: { name: tc.function.name, arguments: tc.function.arguments },
  }));
}
