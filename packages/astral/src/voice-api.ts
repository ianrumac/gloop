/**
 * OpenRouter's audio endpoints, as documented at openrouter.ai/docs
 * (multimodal: stt, tts, audio):
 *
 *   POST /audio/transcriptions   { model, input_audio: { data, format } }  -> { text }
 *   POST /audio/speech           { model, input, voice, response_format } -> audio bytes
 *   POST /chat/completions       modalities ["text","audio"], stream      -> delta.audio.{data,transcript}
 *   GET  /models?output_modalities=transcription | speech | audio          (public)
 */

export interface VoiceModel {
  id: string;
  name: string;
  /** Voices a TTS / speech model offers; empty when the model has a default. */
  voices: string[];
  /** A conversation model that answers in audio itself (true speech-to-speech). */
  speaks?: boolean;
}

export interface VoiceCatalog {
  stt: VoiceModel[];
  tts: VoiceModel[];
  /**
   * Models voice mode can talk to: chat models that take audio in and can
   * call tools.  Those with `speaks` answer in audio; the rest answer in
   * text, which a text-to-speech model then says.
   */
  s2s: VoiceModel[];
}

export interface SpokenReply {
  /** Raw PCM16 audio. */
  pcm: Uint8Array;
  transcript: string;
  /** Tools the model asked for instead of (or before) answering. */
  toolCalls: { id: string; name: string; arguments: string }[];
}

/** A chat message for a speech model: text, or text and audio parts. */
export type SpeechMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "user"; content: ({ type: "text"; text: string } | { type: "input_audio"; input_audio: { data: string; format: string } })[] }
  | { role: "assistant"; content: string | null; tool_calls: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; name?: string; content: string };

export interface SpeechTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** An audio clip as a message part. */
export function audioPart(audio: Uint8Array, format = "wav"): { type: "input_audio"; input_audio: { data: string; format: string } } {
  return { type: "input_audio", input_audio: { data: base64(audio), format } };
}

export interface VoiceApi {
  catalog(): Promise<VoiceCatalog>;
  transcribe(wav: Uint8Array, model: string, signal?: AbortSignal): Promise<string>;
  /** Returns MP3 bytes. */
  speak(text: string, model: string, voice: string | undefined, signal?: AbortSignal): Promise<Uint8Array>;
  /** One turn of a speech-to-speech model: messages in, spoken reply (or tool calls) out. */
  converse(
    messages: SpeechMessage[],
    options: { model: string; voice: string; tools?: SpeechTool[]; audioOut?: boolean },
    signal?: AbortSignal,
  ): Promise<SpokenReply>;
}

/** Used when the catalogue cannot be fetched (offline, demo). */
export const FALLBACK_CATALOG: VoiceCatalog = {
  stt: [
    { id: "openai/gpt-4o-mini-transcribe", name: "GPT-4o mini Transcribe", voices: [] },
    { id: "openai/whisper-large-v3-turbo", name: "Whisper Large v3 Turbo", voices: [] },
    { id: "elevenlabs/scribe-v2", name: "ElevenLabs Scribe v2", voices: [] },
    { id: "deepgram/nova-3", name: "Deepgram Nova 3", voices: [] },
  ],
  tts: [
    { id: "elevenlabs/eleven-v4-turbo", name: "ElevenLabs v4 Turbo", voices: ["george", "sarah", "adam", "alice", "bella", "brian", "jessica", "lily"] },
    { id: "hexgrad/kokoro-82m", name: "Kokoro 82M", voices: ["af_heart", "af_bella", "am_adam", "bf_emma"] },
    { id: "x-ai/grok-voice-tts-1.0", name: "Grok Voice TTS", voices: ["eve", "ara", "rex", "sal", "leo"] },
  ],
  s2s: [
    { id: "google/gemini-2.5-flash-lite", name: "Gemini 2.5 Flash Lite", voices: [] },
    { id: "qwen/qwen3.8-omni-flash", name: "Qwen 3.8 Omni Flash", voices: [] },
    { id: "openai/gpt-audio-mini", name: "GPT Audio mini", voices: ["alloy", "echo", "fable", "onyx", "nova", "shimmer"], speaks: true },
  ],
};

const S2S_VOICES = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"];

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/** Prompt price of a model in a listing, for ordering cheapest first. */
function price(list: any[], id: string): number {
  const p = Number(list.find((m) => m.id === id)?.pricing?.prompt);
  return Number.isFinite(p) && p >= 0 ? p : Number.MAX_VALUE;
}

export interface OpenRouterVoiceOptions {
  /** The key, or where to read it: a function is asked at each call, so a key saved in settings applies at once. */
  apiKey: string | (() => string);
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class OpenRouterVoice implements VoiceApi {
  private readonly base: string;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: OpenRouterVoiceOptions) {
    this.base = (options.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/$/, "");
    this.fetch = options.fetch ?? fetch;
  }

  private headers(): Record<string, string> {
    const key = typeof this.options.apiKey === "function" ? this.options.apiKey() : this.options.apiKey;
    if (!key) throw new Error("no OpenRouter key is set — add one in Settings");
    return { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Title": "Astral" };
  }

  private async fail(what: string, res: Response): Promise<never> {
    let detail = "";
    try {
      const body = await res.text();
      detail = (JSON.parse(body)?.error?.message as string | undefined) ?? body.slice(0, 200);
    } catch {
      // The status alone will have to do.
    }
    throw new Error(`${what} failed (${res.status})${detail ? `: ${detail}` : ""}`);
  }

  async catalog(): Promise<VoiceCatalog> {
    const list = async (query: string): Promise<any[]> => {
      const res = await this.fetch(`${this.base}/models?${query}`);
      if (!res.ok) await this.fail("Listing models", res);
      return ((await res.json()) as { data?: any[] }).data ?? [];
    };
    const model = (m: any, fallbackVoices: string[] = []): VoiceModel => ({
      id: String(m.id),
      name: String(m.name ?? m.id),
      voices: Array.isArray(m.supported_voices) && m.supported_voices.length > 0 ? m.supported_voices.map(String) : fallbackVoices,
    });
    const [stt, tts, hears] = await Promise.all([
      list("output_modalities=transcription"),
      list("output_modalities=speech"),
      list("input_modalities=audio"),
    ]);
    return {
      stt: stt.map((m) => model(m)),
      tts: tts.map((m) => model(m)),
      // Voice mode needs a model that hears audio and can call the hand-off
      // tool.  Routers, batch endpoints and aliases are not real choices.
      s2s: hears
        .filter((m) => (m.supported_parameters ?? []).includes("tools"))
        .filter((m) => !/^~|:batch$|^openrouter\/|router/.test(String(m.id)))
        .map((m) => {
          const speaks = (m.architecture?.output_modalities ?? []).includes("audio");
          return { ...model(m, speaks ? S2S_VOICES : []), speaks };
        })
        .sort((a, b) => price(hears, a.id) - price(hears, b.id)),
    };
  }

  async transcribe(wav: Uint8Array, model: string, signal?: AbortSignal): Promise<string> {
    const res = await this.fetch(`${this.base}/audio/transcriptions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ model, input_audio: { data: base64(wav), format: "wav" } }),
      signal,
    });
    if (!res.ok) await this.fail("Transcription", res);
    return String(((await res.json()) as { text?: string }).text ?? "").trim();
  }

  async speak(text: string, model: string, voice: string | undefined, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await this.fetch(`${this.base}/audio/speech`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ model, input: text, ...(voice ? { voice } : {}), response_format: "mp3" }),
      signal,
    });
    if (!res.ok) await this.fail("Speech", res);
    return new Uint8Array(await res.arrayBuffer());
  }

  async converse(
    messages: SpeechMessage[],
    options: { model: string; voice: string; tools?: SpeechTool[]; audioOut?: boolean },
    signal?: AbortSignal,
  ): Promise<SpokenReply> {
    const res = await this.fetch(`${this.base}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        model: options.model,
        messages,
        // Audio output is only served streamed, and only as pcm16.  A model
        // that answers in text is asked for nothing special.
        ...(options.audioOut === false ? {} : { modalities: ["text", "audio"], audio: { voice: options.voice, format: "pcm16" } }),
        stream: true,
        ...(options.tools?.length
          ? { tools: options.tools.map((t) => ({ type: "function", function: t })) }
          : {}),
      }),
      signal,
    });
    if (!res.ok || !res.body) await this.fail("Speech-to-speech", res);
    return readSpokenStream(res.body!);
  }
}

/** Collect the audio and transcript out of a chat-completions SSE stream. */
export async function readSpokenStream(body: ReadableStream<Uint8Array>): Promise<SpokenReply> {
  const decoder = new TextDecoder();
  let buffer = "";
  // Each delta is its own base64 string, usually padded: decoding the
  // concatenation would stop at the first padding.  Decode as it arrives,
  // carrying over only an incomplete 4-character group.
  const audio: Buffer[] = [];
  let pending = "";
  const takeAudio = (data: string) => {
    pending += data;
    for (;;) {
      const pad = pending.indexOf("=");
      const end = pad >= 0 ? pad + (pending[pad + 1] === "=" ? 2 : 1) : pending.length - (pending.length % 4);
      if (end === 0) return;
      audio.push(Buffer.from(pending.slice(0, end), "base64"));
      pending = pending.slice(end);
      if (pad < 0) return;
    }
  };
  let transcript = "";
  let text = "";
  // Tool calls arrive in pieces, keyed by index: a name once, arguments as fragments.
  const calls: { id: string; name: string; arguments: string }[] = [];
  const take = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let chunk: any;
    try { chunk = JSON.parse(data); } catch { return; }
    if (chunk?.error) throw new Error(String(chunk.error.message ?? "the model returned an error"));
    const delta = chunk?.choices?.[0]?.delta;
    if (typeof delta?.audio?.data === "string") takeAudio(delta.audio.data);
    if (typeof delta?.audio?.transcript === "string") transcript += delta.audio.transcript;
    if (typeof delta?.content === "string") text += delta.content;
    for (const call of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
      const slot = (calls[call.index ?? 0] ??= { id: "", name: "", arguments: "" });
      if (typeof call.id === "string" && call.id) slot.id = call.id;
      if (typeof call.function?.name === "string") slot.name += call.function.name;
      if (typeof call.function?.arguments === "string") slot.arguments += call.function.arguments;
    }
  };
  for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(part, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      take(buffer.slice(0, newline).trimEnd());
      buffer = buffer.slice(newline + 1);
    }
  }
  take(buffer.trim());
  if (pending) audio.push(Buffer.from(pending, "base64"));
  return {
    pcm: new Uint8Array(Buffer.concat(audio)),
    transcript: (transcript || text).trim(),
    toolCalls: calls.filter((c) => c && c.name),
  };
}
