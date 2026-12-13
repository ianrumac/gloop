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
}

export interface VoiceCatalog {
  stt: VoiceModel[];
  tts: VoiceModel[];
  /** Chat models that take audio in and give audio out. */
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
  | { role: "tool"; tool_call_id: string; content: string };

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
    options: { model: string; voice: string; tools?: SpeechTool[] },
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
    { id: "hexgrad/kokoro-82m", name: "Kokoro 82M", voices: ["af_heart", "am_adam", "bf_emma"] },
    { id: "x-ai/grok-voice-tts-1.0", name: "Grok Voice TTS", voices: ["eve", "ara", "rex", "sal", "leo"] },
  ],
  s2s: [
    { id: "openai/gpt-audio-mini", name: "GPT Audio mini", voices: ["alloy", "echo", "fable", "onyx", "nova", "shimmer"] },
    { id: "openai/gpt-audio", name: "GPT Audio", voices: ["alloy", "echo", "fable", "onyx", "nova", "shimmer"] },
  ],
};

const S2S_VOICES = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"];

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export interface OpenRouterVoiceOptions {
  apiKey: string;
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
    return { Authorization: `Bearer ${this.options.apiKey}`, "Content-Type": "application/json", "X-Title": "Astral" };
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
    const [stt, tts, audio] = await Promise.all([
      list("output_modalities=transcription"),
      list("output_modalities=speech"),
      list("output_modalities=audio"),
    ]);
    return {
      stt: stt.map((m) => model(m)),
      tts: tts.map((m) => model(m)),
      // Audio out alone is not a conversation (music models): require audio in too.
      s2s: audio
        .filter((m) => (m.architecture?.input_modalities ?? []).includes("audio"))
        .map((m) => model(m, S2S_VOICES)),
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
    options: { model: string; voice: string; tools?: SpeechTool[] },
    signal?: AbortSignal,
  ): Promise<SpokenReply> {
    const res = await this.fetch(`${this.base}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        model: options.model,
        messages,
        modalities: ["text", "audio"],
        // Audio output is only served streamed, and only as pcm16.
        audio: { voice: options.voice, format: "pcm16" },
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
