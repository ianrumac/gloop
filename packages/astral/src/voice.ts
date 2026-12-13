/**
 * Voice, in two clearly different shapes:
 *
 *   Dictation    the microphone as a keyboard.  Record → transcribe → the
 *                text lands in the composer for you to edit and send.
 *
 *   Voice mode   a conversation out loud.  The composer gives way to a
 *                listening bar; what you say is sent as soon as you stop
 *                speaking, the answer is spoken, and it listens again.  It
 *                runs either through the agent (speech to text → the agent,
 *                tools and apps included → text to speech) or straight
 *                through a speech-to-speech model (faster and more natural,
 *                but a different model with no tools).
 *
 * Separately, "read replies aloud" speaks answers to typed messages too.
 * Which models do the work is chosen in the voice panel, from OpenRouter's
 * catalogue.
 */

import { pcm16ToWav, recordFromDevice, type AudioIO, type DeviceMic, type Recording } from "./audio.js";
import { FALLBACK_CATALOG, type VoiceApi, type VoiceCatalog, type VoiceModel } from "./voice-api.js";
import type { Store } from "./store.js";

export type SelectorId = "stt" | "tts" | "ttsVoice" | "engine" | "s2s" | "s2sVoice";

export interface VoiceSettings {
  speak: boolean;
  engine: "agent" | "direct";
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
  engine: "agent",
  stt: "openai/gpt-4o-mini-transcribe",
  tts: "elevenlabs/eleven-v4-turbo",
  ttsVoice: "george",
  s2s: "openai/gpt-audio-mini",
  s2sVoice: "alloy",
};

const SELECTOR_LABELS: Record<SelectorId, string> = {
  stt: "Speech to text",
  tts: "Text to speech",
  ttsVoice: "Voice",
  engine: "Talk mode",
  s2s: "Speech-to-speech model",
  s2sVoice: "Its voice",
};

const ENGINES: { id: VoiceSettings["engine"]; name: string; detail: string }[] = [
  { id: "agent", name: "Agent, spoken", detail: "speech to text → the agent → text to speech" },
  { id: "direct", name: "Speech-to-speech model", detail: "audio in, audio out — no tools or apps" },
];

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
  /** Hand a transcribed request to the agent, as if typed and sent. */
  send(text: string): void;
  saveSettings(settings: VoiceSettings): void;
}

export class Voice {
  private catalog: VoiceCatalog = FALLBACK_CATALOG;
  private recording: Recording | null = null;
  private playback: AbortController | null = null;
  /** The reply to the request in flight should be spoken. */
  private speakNextReply = false;
  /** The direct speech model's own short memory. */
  private history: { role: "system" | "user" | "assistant"; content: string }[] = [];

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
      s.voice.modeHint = s.voice.engine === "direct"
        ? "Speech-to-speech model · no tools"
        : "Through the agent · tools and apps available";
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
    const { speak, engine, stt, tts, ttsVoice, s2s, s2sVoice } = this.v;
    return { speak, engine, stt, tts, ttsVoice, s2s, s2sVoice };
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
      case "s2sVoice": return voices(this.catalog.s2s, this.v.s2s);
      case "engine": return ENGINES;
    }
  }

  private display(id: SelectorId): string {
    const value = this.v[id];
    if (id === "engine") return ENGINES.find((e) => e.id === value)?.name ?? value;
    if (id === "ttsVoice" || id === "s2sVoice") return value || "default";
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
    if (id === "tts" || id === "s2s") {
      const list = id === "tts" ? this.catalog.tts : this.catalog.s2s;
      const voices = list.find((m) => m.id === value)?.voices ?? [];
      const key = id === "tts" ? "ttsVoice" : "s2sVoice";
      if (!voices.includes(this.v[key])) patch[key] = voices[0] ?? "";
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
    const direct = this.v.engine === "direct";
    const label = {
      idle: "Tap to speak",
      listening: "Listening…",
      thinking: direct ? "Thinking…" : "Working…",
      speaking: "Speaking…",
    }[phase];
    this.set({ phase, phaseLabel: label });
  }

  /** Enter or leave voice mode.  Entering starts listening straight away. */
  async toggleMode(device?: DeviceMic): Promise<void> {
    if (this.v.mode) {
      this.cancelRecording();
      this.stopSpeaking();
      this.speakNextReply = false;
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

  private async finish(purpose: "dictate" | "talk"): Promise<void> {
    const recording = this.recording!;
    this.recording = null;
    this.set({ recording: "", status: purpose === "dictate" ? "Transcribing…" : "" });
    this.setPhase("thinking");
    try {
      const wav = await recording.stop();
      if (purpose === "talk" && this.v.engine === "direct") {
        await this.converse(wav);
        return;
      }
      const text = await this.o.api.transcribe(wav, this.v.stt);
      if (!text) {
        this.set({ status: purpose === "dictate" ? "Heard nothing" : "" });
        // Silence in voice mode waits for a tap rather than looping on an empty room.
        this.setPhase("idle");
        return;
      }
      this.set({ status: "" });
      if (purpose === "dictate") {
        this.o.store.appendInput(text);
      } else {
        this.speakNextReply = true;
        this.o.send(text);
      }
    } catch (err) {
      this.set({ status: "" });
      this.setPhase("idle");
      this.o.store.push("error", `Voice: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async converse(wav: Uint8Array): Promise<void> {
    if (this.history.length === 0) {
      this.history.push({ role: "system", content: "You are Astral's voice. Answer in a sentence or two, conversationally." });
    }
    const reply = await this.o.api.converse(this.history, wav, this.v.s2s, this.v.s2sVoice || "alloy");
    // The model heard audio; only its own words come back as text.
    this.o.store.push("user", "🎙 (spoken)");
    this.history.push({ role: "user", content: "(the user spoke)" });
    if (reply.transcript) {
      this.o.store.push("assistant", reply.transcript);
      this.history.push({ role: "assistant", content: reply.transcript });
    }
    await this.playAudio(pcm16ToWav(reply.pcm, S2S_SAMPLE_RATE), "wav", reply.pcm.length === 0);
    await this.nextTurn();
  }

  // ── Speaker ────────────────────────────────────────────────────────

  /** Called when the agent finishes a turn, with what it said. */
  async onReply(text: string): Promise<void> {
    const spokenTurn = this.speakNextReply;
    const wanted = this.v.speak || spokenTurn;
    this.speakNextReply = false;
    if (!wanted) return;
    const words = speakable(text);
    try {
      if (words) {
        const mp3 = await this.o.api.speak(words, this.v.tts, this.v.ttsVoice || undefined);
        await this.playAudio(mp3, "mp3", mp3.length === 0);
      }
    } catch (err) {
      this.o.store.push("error", `Voice: ${err instanceof Error ? err.message : err}`);
    }
    if (spokenTurn) await this.nextTurn();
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
    this.recording?.cancel();
    this.recording = null;
    this.stopSpeaking();
  }
}
