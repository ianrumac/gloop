import type {
  AIProvider,
  AIRequestConfig,
  AIResponse,
  StreamResult,
  Message,
  ProviderRouting,
  Lazy,
  JsonTool,
  ToolChoice,
  ReasoningConfig,
} from "./types.js";

function resolve<T>(value: Lazy<T>): T {
  return typeof value === "function" ? (value as () => T)() : value;
}

export class AIBuilder {
  private provider: AIProvider;
  private config: Partial<{
    model: Lazy<string>;
    temperature: Lazy<number>;
    maxTokens: Lazy<number>;
    topP: Lazy<number>;
    frequencyPenalty: Lazy<number>;
    presencePenalty: Lazy<number>;
    stop: Lazy<string[]>;
    seed: Lazy<number>;
    provider: Lazy<ProviderRouting>;
    tools: Lazy<JsonTool[]>;
    toolChoice: Lazy<ToolChoice>;
    reasoning: Lazy<ReasoningConfig>;
  }> = {};
  private _messages: (Message | Lazy<Message[]>)[] = [];
  private _signal?: AbortSignal;

  constructor(provider: AIProvider, defaultModel?: string) {
    this.provider = provider;
    if (defaultModel) this.config.model = defaultModel;
  }

  model(value: Lazy<string>): this {
    this.config.model = value;
    return this;
  }

  temperature(value: Lazy<number>): this {
    this.config.temperature = value;
    return this;
  }

  /** Reasoning options (effort, summary) for models that reason. */
  reasoning(value: Lazy<ReasoningConfig>): this {
    this.config.reasoning = value;
    return this;
  }

  maxTokens(value: Lazy<number>): this {
    this.config.maxTokens = value;
    return this;
  }

  topP(value: Lazy<number>): this {
    this.config.topP = value;
    return this;
  }

  frequencyPenalty(value: Lazy<number>): this {
    this.config.frequencyPenalty = value;
    return this;
  }

  presencePenalty(value: Lazy<number>): this {
    this.config.presencePenalty = value;
    return this;
  }

  stop(value: Lazy<string[]>): this {
    this.config.stop = value;
    return this;
  }

  seed(value: Lazy<number>): this {
    this.config.seed = value;
    return this;
  }

  providerRouting(value: Lazy<ProviderRouting>): this {
    this.config.provider = value;
    return this;
  }

  tools(value: Lazy<JsonTool[]>): this {
    this.config.tools = value;
    return this;
  }

  toolChoice(value: Lazy<ToolChoice>): this {
    this.config.toolChoice = value;
    return this;
  }

  /** Abort the request when `value` fires (see `AIRequestConfig.signal`). */
  signal(value: AbortSignal | undefined): this {
    this._signal = value;
    return this;
  }

  system(content: Lazy<string>): this {
    if (typeof content === "function") {
      this._messages.push(() => [{ role: "system" as const, content: (content as () => string)() }]);
    } else {
      this._messages.push({ role: "system", content });
    }
    return this;
  }

  prompt(content: Lazy<string>): this {
    if (typeof content === "function") {
      this._messages.push(() => [{ role: "user" as const, content: (content as () => string)() }]);
    } else {
      this._messages.push({ role: "user", content });
    }
    return this;
  }

  user(content: Lazy<string>): this {
    return this.prompt(content);
  }

  assistant(content: Lazy<string>): this {
    if (typeof content === "function") {
      this._messages.push(() => [{ role: "assistant" as const, content: (content as () => string)() }]);
    } else {
      this._messages.push({ role: "assistant", content });
    }
    return this;
  }

  messages(msgs: Lazy<Message[]>): this {
    this._messages.push(msgs);
    return this;
  }

  async query(): Promise<AIResponse> {
    return this.provider.complete(this.buildConfig());
  }

  stream(): StreamResult {
    return this.provider.stream(this.buildConfig());
  }

  async streamToCompletion(): Promise<AIResponse> {
    const result = this.stream();
    let fullContent = "";

    for await (const delta of result.textStream) {
      fullContent += delta;
    }

    const toolCalls = await result.toolCalls;
    const finishReason = await result.finishReason;
    const usage = await result.usage;
    const model = this.config.model ? resolve(this.config.model) : "";

    return {
      id: "",
      model,
      content: fullContent || null,
      finishReason: finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
      ...(toolCalls.length > 0 && { toolCalls }),
      ...(usage && { usage }),
    };
  }

  private buildConfig(): AIRequestConfig {
    const model = this.config.model ? resolve(this.config.model) : undefined;
    if (!model) {
      throw new Error("Model must be specified. Use .model() to set it.");
    }

    const messages: Message[] = [];
    for (const entry of this._messages) {
      if (typeof entry === "function") {
        messages.push(...(entry as () => Message[])());
      } else if (Array.isArray(entry)) {
        messages.push(...entry);
      } else {
        messages.push(entry);
      }
    }

    const temperature = this.config.temperature !== undefined ? resolve(this.config.temperature) : undefined;
    const maxTokens = this.config.maxTokens !== undefined ? resolve(this.config.maxTokens) : undefined;
    const topP = this.config.topP !== undefined ? resolve(this.config.topP) : undefined;
    const frequencyPenalty = this.config.frequencyPenalty !== undefined ? resolve(this.config.frequencyPenalty) : undefined;
    const presencePenalty = this.config.presencePenalty !== undefined ? resolve(this.config.presencePenalty) : undefined;
    const stop = this.config.stop !== undefined ? resolve(this.config.stop) : undefined;
    const seed = this.config.seed !== undefined ? resolve(this.config.seed) : undefined;
    const provider = this.config.provider !== undefined ? resolve(this.config.provider) : undefined;
    const tools = this.config.tools !== undefined ? resolve(this.config.tools) : undefined;
    const toolChoice = this.config.toolChoice !== undefined ? resolve(this.config.toolChoice) : undefined;
    const reasoning = this.config.reasoning !== undefined ? resolve(this.config.reasoning) : undefined;

    return {
      model, messages, temperature, maxTokens, topP, frequencyPenalty, presencePenalty, stop, seed, provider, tools, toolChoice,
      ...(reasoning && { reasoning }),
      ...(this._signal && { signal: this._signal }),
    };
  }
}

export class AI {
  private provider: AIProvider;
  private defaultModel?: string;

  constructor(provider: AIProvider, defaultModel?: string) {
    this.provider = provider;
    this.defaultModel = defaultModel;
  }

  model(modelId: string): AIBuilder {
    return new AIBuilder(this.provider, modelId);
  }

  chat(): AIBuilder {
    if (!this.defaultModel) throw new Error("No default model set. Use .model() instead.");
    return new AIBuilder(this.provider, this.defaultModel);
  }

  conversation(options?: { model?: string; system?: string }): AIConversation {
    const modelId = options?.model ?? this.defaultModel;
    if (!modelId) throw new Error("No model specified. Provide model in options or set default model.");
    return new AIConversation(this.provider, modelId, options?.system);
  }
}

export class AIConversation {
  private _provider: AIProvider;
  private _modelId: string;
  private systemPrompt?: string;
  private history: Message[] = [];
  private routing?: ProviderRouting;
  private jsonTools?: JsonTool[];
  private _maxTokens?: number;
  private _reasoning?: ReasoningConfig;

  constructor(provider: AIProvider, modelId: string, systemPrompt?: string) {
    this._provider = provider;
    this._modelId = modelId;
    this.systemPrompt = systemPrompt;
  }

  /** The AI provider backing this conversation. */
  get provider(): AIProvider { return this._provider; }
  /** The model identifier used for every request. */
  get model(): string { return this._modelId; }

  async send(message: string): Promise<AIResponse> {
    this.history.push({ role: "user", content: message });

    const builder = new AIBuilder(this._provider, this._modelId);
    if (this.systemPrompt) builder.system(this.systemPrompt);
    if (this.routing) builder.providerRouting(this.routing);
    if (this.jsonTools) builder.tools(this.jsonTools);
    if (this._maxTokens !== undefined) builder.maxTokens(this._maxTokens);
    if (this._reasoning) builder.reasoning(this._reasoning);
    builder.messages(this.history);

    const response = await builder.query();
    if (response.content) {
      this.history.push({
        role: "assistant",
        content: response.content,
        ...(response.reasoning?.details?.length && { reasoningDetails: response.reasoning.details }),
      });
    }
    return response;
  }

  stream(message: string): StreamResult {
    this.history.push({ role: "user", content: message });
    return this.streamFromHistory();
  }

  /**
   * Stream a continuation from the existing history WITHOUT appending a new
   * user message.  Used after tool results have been written into history as
   * native `role: "tool"` messages — the model should respond to those, not
   * to a synthetic user turn.
   */
  streamContinue(): StreamResult {
    return this.streamFromHistory();
  }

  /**
   * Stream from the current history WITHOUT touching it — no user message
   * is appended and the assistant's reply is not recorded.  The caller owns
   * every history write (the event-sourced interpreter uses this together
   * with `append` so each mutation is paired with a logged event).
   * `signal` aborts the underlying HTTP request.
   */
  request(options?: { signal?: AbortSignal }): StreamResult {
    const builder = new AIBuilder(this._provider, this._modelId);
    if (options?.signal) builder.signal(options.signal);
    if (this.systemPrompt) builder.system(this.systemPrompt);
    if (this.routing) builder.providerRouting(this.routing);
    if (this.jsonTools) builder.tools(this.jsonTools);
    if (this._maxTokens !== undefined) builder.maxTokens(this._maxTokens);
    if (this._reasoning) builder.reasoning(this._reasoning);
    builder.messages(this.history);
    return builder.stream();
  }

  /** Append one message to the history in place (no copy of the whole array). */
  append(message: Message): this {
    this.history.push(message);
    return this;
  }

  /** The current system prompt, if any. */
  getSystem(): string | undefined {
    return this.systemPrompt;
  }

  private streamFromHistory(): StreamResult {
    const result = this.request();

    // Wrap the text stream to capture content for conversation history
    const self = this;
    let fullContent = "";
    let recorded = false;
    // Record the reply once, however the stream ends (done, then a cleanup
    // `return()`, must not push it twice).
    const record = () => {
      if (recorded) return;
      recorded = true;
      if (fullContent) self.history.push({ role: "assistant", content: fullContent });
    };
    const wrappedTextStream: AsyncIterableIterator<string> = {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        if (recorded) return { done: true, value: undefined };
        const { done, value } = await result.textStream.next();
        if (done) {
          record();
          return { done: true, value: undefined };
        }
        fullContent += value;
        return { done: false, value };
      },
      async return(v?: unknown) {
        record();
        return result.textStream.return?.(v) ?? { done: true, value: undefined };
      },
    };

    return {
      textStream: wrappedTextStream,
      toolCalls: result.toolCalls,
      finishReason: result.finishReason,
      ...(result.usage && { usage: result.usage }),
      cancel: () => result.cancel(),
    };
  }

  getHistory(): Message[] {
    return [...this.history];
  }

  setHistory(messages: Message[]): this {
    this.history = [...messages];
    return this;
  }

  clear(): this {
    this.history = [];
    return this;
  }

  setSystem(prompt: string): this {
    this.systemPrompt = prompt;
    return this;
  }

  getProviderRouting(): ProviderRouting | undefined { return this.routing; }

  setProviderRouting(routing: ProviderRouting): this {
    this.routing = routing;
    return this;
  }

  /** Set JSON tools to forward to the provider (for native tool calling) */
  setJsonTools(tools: JsonTool[]): this {
    this.jsonTools = tools.length > 0 ? tools : undefined;
    return this;
  }

  /** Clear JSON tools */
  clearJsonTools(): this {
    this.jsonTools = undefined;
    return this;
  }

  /** Cap completion tokens for every request on this conversation.  `undefined` sends no cap. */
  setMaxTokens(n: number | undefined): this {
    this._maxTokens = n;
    return this;
  }

  /** Reasoning options for every request on this conversation.  `undefined` leaves it to the model. */
  setReasoning(config: ReasoningConfig | undefined): this {
    this._reasoning = config;
    return this;
  }

  /** Create a new conversation with the same provider/model but a fresh history */
  fork(systemPrompt: string): AIConversation {
    const forked = new AIConversation(this._provider, this._modelId, systemPrompt);
    if (this.routing) forked.setProviderRouting(this.routing);
    if (this._reasoning) forked.setReasoning(this._reasoning);
    return forked;
  }
}
