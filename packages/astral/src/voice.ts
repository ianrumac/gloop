/**
 * Voice, in two clearly different shapes:
 *
 *   Dictation    the microphone as a keyboard.  Record → transcribe → the
 *                text lands in the composer for you to edit and send.
 *
 *   Voice mode   a conversation with a speech-to-speech model: your audio
 *                goes to it as audio and its answer comes back as audio, so
 *                it hears tone and answers at speaking pace.  It is not the
 *                agent — it cannot read files or draw — but it has one tool,
 *                `ask_agent`, to hand a request to the thread's agent (which
 *                can), and it then tells you what the agent found or did
 *                while the result appears on screen.
 *
 * Separately, "read replies aloud" speaks answers to typed messages with a
 * text-to-speech model.  Which models do the work is chosen in the voice
 * settings, from OpenRouter's catalogue.
 */

import { pcm16ToWav, recordFromDevice, type AudioIO, type DeviceMic, type Recording } from "./audio.js";
import {
  audioPart, FALLBACK_CATALOG,
  type SpeechMessage, type SpeechTool, type VoiceApi, type VoiceCatalog, type VoiceModel,
} from "./voice-api.js";
import type { Store } from "./store.js";

export type SelectorId = "s2s" | "tts" | "ttsVoice" | "stt";

export interface VoiceSettings {
  speak: boolean;
  stt: string;
  tts: string;
  ttsVoice: string;
  s2s: string;
  s2sVoice: string;
}

export interface VoiceState extends VoiceSettings {
  /** The settings panel is showing. */
  open: boolean;
  /** What is being recorded for, or "" when the microphone is off. */
  recording: "" | "dictate" | "talk";
  speaking: boolean;
  status: string;
  /** Voice mode is on: the composer is replaced by the listening bar. */
  mode: boolean;
  /** Where a voice-mode turn is. */
  phase: "idle" | "listening" | "thinking" | "speaking";
  /** The phase in words, for the bar. */
  phaseLabel: string;
  /** Which path voice mode is using, in words. */
  modeHint: string;
  /** Not in voice mode: the composer is the text card. */
  typing: boolean;
  /** Dictation is recording. */
  dictating: boolean;
  selectors: { id: SelectorId; label: string; value: string; open: boolean }[];
  /** Choices for the open selector, filtered by `query`. */
  options: { id: string; name: string; detail: string; selected: boolean }[];
  query: string;
}

export const DEFAULT_VOICE: VoiceSettings = {
  speak: false,
  stt: "openai/gpt-4o-mini-transcribe",
  // Inexpensive by default: a small model that hears audio directly, and a
  // small voice.  Anything in the catalogue can be picked instead.
  tts: "hexgrad/kokoro-82m",
  ttsVoice: "af_heart",
  s2s: "google/gemini-2.5-flash-lite",
  s2sVoice: "alloy",
};

const SELECTOR_LABELS: Record<SelectorId, string> = {
  s2s: "Voice mode model (hears you)",
  tts: "Voice model (speaks)",
  ttsVoice: "Voice",
  stt: "Dictation model",
};

/** The one thing the speech model can do besides talk. */
const ASK_AGENT: SpeechTool = {
  name: "ask_agent",
  description:
    "Hand a request to Astral's agent, which can read and change the project's files, run commands, and put things on the user's screen (trees, tables, dashboards). " +
    "Use it for anything about the project or anything to be shown or done. Returns what the agent said or did.",
  parameters: {
    type: "object",
    properties: { request: { type: "string", description: "The request, complete and specific, in plain words" } },
    required: ["request"],
  },
};

const VOICE_PROMPT = `You are the voice of Astral, an agent workspace, talking with the user out loud.

Speak the way people talk: short, direct, one or two sentences unless asked for more. Never read out code, file paths in full, or long lists — say the gist and point to the screen.

You cannot see the project or do anything in it yourself. For anything about the project, its files, running something, or showing or drawing something, call ask_agent with a complete request, then tell the user briefly what the agent found or did — only what its answer says, without adding features or details it did not mention. Do not guess at answers the agent could look up. Small talk and questions you can answer from the conversation need no tool.`;

/** How many past spoken turns keep their audio in the model's context. */
const AUDIO_TURNS_KEPT = 3;
/** Hand-offs to the agent allowed within one spoken turn. */
const MAX_HANDOFFS = 3;

/** Sample rate assumed for pcm16 from audio chat models (OpenAI's; OpenRouter does not document one). */
const S2S_SAMPLE_RATE = 24000;

export function initialVoiceState(settings: VoiceSettings = DEFAULT_VOICE): VoiceState {
  return {
    ...settings, open: false, recording: "", speaking: false, status: "", mode: false, phase: "idle", phaseLabel: "",
    modeHint: "", typing: true, dictating: false,
    selectors: [], options: [], query: "",
  };
}

/** Markdown and tool noise read badly aloud; keep the words. */
export function speakable(text: string, max = 1200): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[#>\-*]+\s*/gm, "")
    .replace(/[*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, max - 200)).trim();
}

/** The first `count` sentences of a text. */
export function firstSentences(text: string, count: number): string {
  const parts = text.match(/[^.!?]+[.!?]+(?=\s|$)/g) ?? [text];
  return parts.slice(0, count).join(" ").replace(/\s+/g, " ").trim() || text.slice(0, 200);
}

export interface VoiceOptions {
  store: Store;
  api: VoiceApi;
  audio: AudioIO;
  settings?: Partial<VoiceSettings>;
  /**
   * Record through the acting client's microphone when it has one.
   * Default true; false always uses `audio` (the demo, which must not
   * open a real microphone).
   */
  clientMic?: boolean;
  /** Hand a request to the thread's agent and get its reply. */
  ask(request: string): Promise<string>;
  /** What the conversation on screen is about, for the speech model's context. */
  context?(): string;
  saveSettings(settings: VoiceSettings): void;
}

export class Voice {
  private catalog: VoiceCatalog = FALLBACK_CATALOG;
  private recording: Recording | null = null;
  private playback: AbortController | null = null;
  /** The speech model's side of the conversation. */
  private history: SpeechMessage[] = [];

  constructor(private readonly o: VoiceOptions) {
    const settings = { ...DEFAULT_VOICE, ...o.settings };
    o.store.mutate((s) => { s.voice = initialVoiceState(settings); });
    this.refreshSelectors();
  }

  private get v(): VoiceState {
    return this.o.store.state.voice;
  }

  private set(patch: Partial<VoiceState>): void {
    this.o.store.mutate((s) => {
      Object.assign(s.voice, structuredClone(patch));
      // Derived flags the templates branch on.
      s.voice.typing = !s.voice.mode;
      s.voice.dictating = s.voice.recording === "dictate";
      s.voice.modeHint = `${s.voice.s2s.split("/").pop()} · can hand work to the agent`;
    });
  }

  /** Fetch the model catalogue; the built-in shortlist stays if that fails. */
  async loadCatalog(): Promise<void> {
    try {
      const fetched = await this.o.api.catalog();
      this.catalog = {
        stt: fetched.stt.length ? fetched.stt : FALLBACK_CATALOG.stt,
        tts: fetched.tts.length ? fetched.tts : FALLBACK_CATALOG.tts,
        s2s: fetched.s2s.length ? fetched.s2s : FALLBACK_CATALOG.s2s,
      };
    } catch {
      this.catalog = FALLBACK_CATALOG;
    }
    this.refreshSelectors();
  }

  // ── Settings panel ─────────────────────────────────────────────────

  private settings(): VoiceSettings {
    const { speak, stt, tts, ttsVoice, s2s, s2sVoice } = this.v;
    return { speak, stt, tts, ttsVoice, s2s, s2sVoice };
  }

  private choices(id: SelectorId): { id: string; name: string; detail: string }[] {
    const models = (list: VoiceModel[]) => list.map((m) => ({ id: m.id, name: m.name, detail: m.id }));
    const voices = (list: VoiceModel[], model: string) =>
      (list.find((m) => m.id === model)?.voices ?? []).map((voice) => ({ id: voice, name: voice, detail: "" }));
    switch (id) {
      case "stt": return models(this.catalog.stt);
      case "tts": return models(this.catalog.tts);
      case "s2s": return models(this.catalog.s2s);
      case "ttsVoice": return voices(this.catalog.tts, this.v.tts);
    }
  }

  private display(id: SelectorId): string {
    const value = this.v[id];
    if (id === "ttsVoice") return value || "default";
    const list = id === "stt" ? this.catalog.stt : id === "tts" ? this.catalog.tts : this.catalog.s2s;
    return list.find((m) => m.id === value)?.name ?? value;
  }

  private refreshSelectors(openId: SelectorId | "" = ""): void {
    const ids = Object.keys(SELECTOR_LABELS) as SelectorId[];
    const query = openId ? this.v.query.trim().toLowerCase() : "";
    const options = openId
      ? this.choices(openId)
          .filter((c) => !query || `${c.name} ${c.detail}`.toLowerCase().includes(query))
          .map((c) => ({ ...c, selected: c.id === this.v[openId] }))
      : [];
    this.set({
      selectors: ids.map((id) => ({ id, label: SELECTOR_LABELS[id], value: this.display(id), open: id === openId })),
      options,
      ...(openId ? {} : { query: "" }),
    });
  }

  private openSelector(): SelectorId | "" {
    return this.v.selectors.find((s) => s.open)?.id ?? "";
  }

  togglePanel(): void {
    this.set({ open: !this.v.open });
    if (!this.v.open) this.refreshSelectors();
  }

  /** Open one dropdown (closing the others), or close it if it is open. */
  toggleSelector(id: string): void {
    if (!(id in SELECTOR_LABELS)) return;
    const next = this.openSelector() === id ? "" : (id as SelectorId);
    this.set({ query: "" });
    this.refreshSelectors(next);
  }

  filter(query: string): void {
    this.set({ query });
    this.refreshSelectors(this.openSelector());
  }

  pick(value: string): void {
    const id = this.openSelector();
    if (!id || !this.choices(id).some((c) => c.id === value)) return;
    const patch: Partial<VoiceState> = { [id]: value };
    // A voice belongs to its model: changing the model picks one it has.
    if (id === "tts") {
      const voices = this.catalog.tts.find((m) => m.id === value)?.voices ?? [];
      if (!voices.includes(this.v.ttsVoice)) patch.ttsVoice = voices[0] ?? "";
    }
    this.set(patch);
    this.refreshSelectors();
    this.o.saveSettings(this.settings());
  }

  toggleSpeak(): void {
    this.set({ speak: !this.v.speak });
    if (!this.v.speak) this.stopSpeaking();
    this.o.saveSettings(this.settings());
  }

  // ── Voice mode ─────────────────────────────────────────────────────

  private device: DeviceMic | undefined;

  private setPhase(phase: VoiceState["phase"]): void {
    if (!this.v.mode) return;
    const label = { idle: "Tap to speak", listening: "Listening…", thinking: "Thinking…", speaking: "Speaking…" }[phase];
    this.set({ phase, phaseLabel: label });
  }

  /** Enter or leave voice mode.  Entering starts listening straight away. */
  async toggleMode(device?: DeviceMic): Promise<void> {
    if (this.v.mode) {
      this.cancelRecording();
      this.stopSpeaking();
      this.turn?.abort();
      this.set({ mode: false, phase: "idle", phaseLabel: "", status: "" });
      return;
    }
    this.device = device;
    this.cancelRecording();
    this.set({ mode: true, open: false });
    this.setPhase("idle");
    await this.listen();
  }

  /** The bar's button: start speaking, finish speaking, or cut the answer short. */
  async tap(device?: DeviceMic): Promise<void> {
    if (!this.v.mode) return;
    if (device) this.device = device;
    if (this.recording) return this.finish("talk");
    if (this.v.speaking) {
      this.stopSpeaking();
      return this.listen();
    }
    if (this.v.phase === "idle") return this.listen();
  }

  private async listen(): Promise<void> {
    if (!this.v.mode || this.recording) return;
    await this.toggle("talk", this.device, true);
    this.setPhase(this.recording ? "listening" : "idle");
  }

  /** A voice-mode turn is over: listen for the next one. */
  private async nextTurn(): Promise<void> {
    if (!this.v.mode) return;
    this.setPhase("idle");
    await this.listen();
  }

  // ── Microphone ─────────────────────────────────────────────────────

  /** Start recording for `purpose`, or finish the recording under way. */
  /**
   * `device` is the acting client's device plane (`context.device`): its own
   * microphone is used when it offers one, else the system recorder.
   */
  async toggle(purpose: "dictate" | "talk", device?: DeviceMic, handsFree = false): Promise<void> {
    if (this.recording) {
      // Whichever control ends it, the recording is used for what it was started for.
      await this.finish(this.v.recording || purpose);
      return;
    }
    this.stopSpeaking();
    let recording: Recording | null = null;
    try {
      recording = this.o.clientMic === false ? null : recordFromDevice(device, { endOnSilence: handsFree });
      if (!recording) {
        const problem = this.o.audio.recordProblem();
        if (problem) {
          this.o.store.push("error", `Can't record: ${problem}.`);
          return;
        }
        recording = this.o.audio.record();
      }
    } catch (err) {
      this.o.store.push("error", `Can't record: ${err instanceof Error ? err.message : err}`);
      return;
    }
    this.recording = recording;
    // Stop pressed on the client's indicator (or a microphone that never
    // started) finishes the recording just as the second key press does.
    void recording.ended?.then(() => {
      if (this.recording === recording) void this.finish(this.v.recording || purpose);
    });
    this.set({ recording: purpose, status: purpose === "dictate" ? "Listening — press again when you are done" : "" });
  }

  cancelRecording(): void {
    this.recording?.cancel();
    this.recording = null;
    this.set({ recording: "", status: "" });
  }

  private turn: AbortController | null = null;

  private async finish(purpose: "dictate" | "talk"): Promise<void> {
    const recording = this.recording!;
    this.recording = null;
    this.set({ recording: "", status: purpose === "dictate" ? "Transcribing…" : "" });
    this.setPhase("thinking");
    try {
      const wav = await recording.stop();
      if (purpose === "talk") {
        await this.converse(wav);
        return;
      }
      const text = await this.o.api.transcribe(wav, this.v.stt);
      this.set({ status: text ? "" : "Heard nothing" });
      if (text) this.o.store.appendInput(text);
    } catch (err) {
      this.set({ status: "" });
      this.setPhase("idle");
      if (!this.turn?.signal.aborted) this.o.store.push("error", `Voice: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** One spoken turn: the user's audio in, the model's audio out, the agent in between if needed. */
  private async converse(wav: Uint8Array): Promise<void> {
    if (wav.length === 0) return this.setPhase("idle");
    const turn = (this.turn = new AbortController());
    // A model that answers in audio is played as is; one that answers in
    // text is given a voice by the text-to-speech model.
    const native = this.catalog.s2s.find((m) => m.id === this.v.s2s)?.speaks === true;
    const options = { model: this.v.s2s, voice: this.v.s2sVoice || "alloy", tools: [ASK_AGENT], audioOut: native };
    const say = async (reply: { pcm: Uint8Array; transcript: string }) => {
      if (native) return this.playAudio(pcm16ToWav(reply.pcm, S2S_SAMPLE_RATE), "wav", reply.pcm.length === 0);
      const words = speakable(reply.transcript);
      if (!words) return;
      const mp3 = await this.o.api.speak(words, this.v.tts, this.v.ttsVoice || undefined, turn.signal);
      return this.playAudio(mp3, "mp3", mp3.length === 0);
    };
    const context = this.o.context?.().trim();
    const system: SpeechMessage = { role: "system", content: context ? `${VOICE_PROMPT}\n\nOn screen now:\n${context}` : VOICE_PROMPT };
    const spoken: SpeechMessage = { role: "user", content: [audioPart(wav)] };
    const exchange: SpeechMessage[] = [];
    let handedOff = false;
    let agentSaid = "";

    let reply = await this.o.api.converse([system, ...this.history, spoken], options, turn.signal);
    for (let round = 0; reply.toolCalls.length > 0 && round < MAX_HANDOFFS; round++) {
      // Anything it said first ("let me check") is heard before the wait.
      if (reply.pcm.length > 0 || reply.transcript) await say(reply);
      this.setPhase("thinking");
      this.set({ phaseLabel: "Working…" });
      exchange.push({
        role: "assistant",
        content: reply.transcript || null,
        tool_calls: reply.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })),
      });
      for (const call of reply.toolCalls) {
        let result: string;
        if (call.name !== ASK_AGENT.name) {
          result = `There is no tool named ${call.name}.`;
        } else {
          let request = "";
          try { request = String(JSON.parse(call.arguments || "{}").request ?? "").trim(); } catch { /* unparseable arguments: no request */ }
          if (!request) {
            result = "The request was empty.";
          } else {
            handedOff = true;
            // Shown in the thread as the user's message; the agent's work and reply follow it there.
            result = speakable(await this.o.ask(request), 2000) || "Done.";
            agentSaid = result;
          }
        }
        if (turn.signal.aborted) return;
        exchange.push({ role: "tool", tool_call_id: call.id, name: call.name, content: result });
      }
      try {
        reply = await this.o.api.converse([system, ...this.history, spoken, ...exchange], options, turn.signal);
      } catch (err) {
        if (turn.signal.aborted || !agentSaid) throw err;
        reply = { pcm: new Uint8Array(), transcript: "", toolCalls: [] };
      }
      // Some models return nothing after a tool result: the agent's own
      // opening words are a better answer than silence.
      if (!reply.transcript && reply.pcm.length === 0 && reply.toolCalls.length === 0 && agentSaid) {
        reply = { pcm: new Uint8Array(), transcript: firstSentences(agentSaid, 2), toolCalls: [] };
        if (native) {
          const mp3 = await this.o.api.speak(reply.transcript, this.v.tts, this.v.ttsVoice || undefined, turn.signal);
          await this.playAudio(mp3, "mp3", mp3.length === 0);
          this.remember(spoken, exchange, reply.transcript);
          return this.nextTurn();
        }
      }
    }
    if (turn.signal.aborted) return;

    // A turn the model answered itself is a spoken exchange; one handed to the
    // agent is already in the thread as a request and its reply.
    if (!handedOff) {
      this.o.store.push("user", "Spoken");
      if (reply.transcript) this.o.store.push("assistant", reply.transcript);
    }
    this.remember(spoken, exchange, reply.transcript);
    await say(reply);
    await this.nextTurn();
  }

  /** Keep the turn for context; only the most recent turns keep their audio. */
  private remember(spoken: SpeechMessage, exchange: SpeechMessage[], transcript: string): void {
    this.history.push(spoken, ...exchange);
    if (transcript) this.history.push({ role: "assistant", content: transcript });
    const audioTurns = this.history.filter((m) => m.role === "user" && Array.isArray(m.content));
    for (const old of audioTurns.slice(0, Math.max(0, audioTurns.length - AUDIO_TURNS_KEPT))) {
      this.history[this.history.indexOf(old)] = { role: "user", content: "(an earlier spoken turn)" };
    }
    // Bound the context: drop whole turns from the front.
    while (this.history.length > 40) {
      this.history.shift();
      while (this.history.length && this.history[0]!.role !== "user") this.history.shift();
    }
  }

  // ── Speaker ────────────────────────────────────────────────────────

  /** Called when the agent finishes a turn the user typed, with what it said. */
  async onReply(text: string): Promise<void> {
    // In voice mode the speech model does the talking.
    if (!this.v.speak || this.v.mode) return;
    const words = speakable(text);
    if (!words) return;
    try {
      const mp3 = await this.o.api.speak(words, this.v.tts, this.v.ttsVoice || undefined);
      await this.playAudio(mp3, "mp3", mp3.length === 0);
    } catch (err) {
      this.o.store.push("error", `Voice: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async playAudio(audio: Uint8Array, format: "wav" | "mp3", silent: boolean): Promise<void> {
    if (silent) return;
    const problem = this.o.audio.playProblem(format);
    if (problem) {
      this.o.store.push("error", `Can't play audio: ${problem}.`);
      return;
    }
    this.stopSpeaking();
    const playback = (this.playback = new AbortController());
    this.set({ speaking: true });
    this.setPhase("speaking");
    try {
      await this.o.audio.play(audio, format, playback.signal);
    } finally {
      if (this.playback === playback) {
        this.playback = null;
        this.set({ speaking: false });
      }
    }
  }

  stopSpeaking(): void {
    this.playback?.abort();
    this.playback = null;
    if (this.v.speaking) this.set({ speaking: false });
  }

  dispose(): void {
    this.turn?.abort();
    this.recording?.cancel();
    this.recording = null;
    this.stopSpeaking();
  }
}
