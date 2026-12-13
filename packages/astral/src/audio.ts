/**
 * Microphone in, speaker out — on the machine Astral runs on.
 *
 * The server is local to the user (the window is its child), so audio is
 * done here with whatever command-line recorder and player the system has,
 * rather than in each client.  `ASTRAL_RECORD_CMD` / `ASTRAL_PLAY_CMD`
 * override detection; `{file}` in them is replaced by the audio file path.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Recording {
  /** Stop recording and return the captured audio as WAV bytes. */
  stop(): Promise<Uint8Array>;
  /** Stop and throw the audio away. */
  cancel(): void;
  /**
   * Resolves if the recording ends by itself — the user pressed Stop on the
   * client's recording indicator, or it could not start.  `stop()` then
   * returns what was captured (or throws why there is nothing).
   */
  ended?: Promise<void>;
}

/**
 * The part of Hypen's device plane a recording needs — `context.device` in
 * an action handler satisfies it.
 */
export interface DeviceMic {
  supports(capability: string): boolean;
  mic: {
    record(
      params: { sampleRate: number; format: "pcm16"; channels?: 1 | 2; maxDurationMs?: number },
      onData: (chunk: Uint8Array) => void,
    ): {
      settled: Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; platformDetail?: string } }>;
      cancel(): void;
    };
  };
}

/** Longest single recording asked of a client's microphone. */
const MAX_RECORDING_MS = 5 * 60_000;

/**
 * Record through the client's own microphone (Hypen `mic.record`): PCM16
 * streamed up from the window, with its recording indicator showing.
 * Returns null when this client offers no microphone, so the caller can
 * fall back to a system recorder.
 */
export function recordFromDevice(device: DeviceMic | undefined, options: { endOnSilence?: boolean } = {}): Recording | null {
  if (!device?.supports("mic.record")) return null;
  const chunks: Uint8Array[] = [];
  const listener = options.endOnSilence ? new SilenceDetector(RECORD_RATE) : null;
  let failure: string | null = null;
  let over = false;
  const stream = device.mic.record(
    { sampleRate: RECORD_RATE, format: "pcm16", channels: 1, maxDurationMs: MAX_RECORDING_MS },
    (chunk) => {
      chunks.push(chunk.slice());
      // Hands-free: the speaker pausing ends the recording, as Stop would.
      if (listener?.heard(chunk) && !over) stream.cancel();
    },
  );
  const ended = stream.settled.then((result) => {
    over = true;
    // Our own cancel() ends it as "cancelled": that is a stop, not a failure.
    if (!result.ok && result.error.code !== "cancelled") {
      failure = result.error.platformDetail ? `${result.error.code} (${result.error.platformDetail})` : result.error.code;
    }
  });
  const collected = () => {
    const pcm = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) { pcm.set(c, at); at += c.length; }
    return pcm;
  };
  return {
    ended,
    stop: async () => {
      if (!over) {
        // Let audio already captured finish its way up before ending the stream.
        await Promise.race([ended, new Promise((r) => setTimeout(r, 250))]);
        if (!over) stream.cancel();
        await ended;
      }
      if (failure) throw new Error(`the microphone was not available: ${failure}`);
      const pcm = collected();
      if (pcm.length === 0) throw new Error("the microphone captured nothing");
      return pcm16ToWav(pcm, RECORD_RATE);
    },
    cancel: () => { if (!over) stream.cancel(); },
  };
}

export interface AudioIO {
  /** Why recording is unavailable, or null when it can be started. */
  recordProblem(): string | null;
  record(): Recording;
  /** Why playback is unavailable for this format, or null. */
  playProblem(format: AudioFormat): string | null;
  /** Play to the end, or until `signal` aborts. */
  play(audio: Uint8Array, format: AudioFormat, signal?: AbortSignal): Promise<void>;
}

export type AudioFormat = "wav" | "mp3";

/** 16 kHz mono 16-bit: what speech models want, and small. */
export const RECORD_RATE = 16000;

type Argv = string[];

const RECORDERS: { bin: string; argv: (file: string) => Argv; platform?: NodeJS.Platform }[] = [
  { bin: "rec", argv: (f) => ["rec", "-q", "-r", String(RECORD_RATE), "-c", "1", "-b", "16", f] },
  { bin: "pw-record", argv: (f) => ["pw-record", "--rate", String(RECORD_RATE), "--channels", "1", "--format", "s16", f] },
  { bin: "parecord", argv: (f) => ["parecord", `--rate=${RECORD_RATE}`, "--channels=1", "--format=s16le", "--file-format=wav", f] },
  { bin: "arecord", argv: (f) => ["arecord", "-q", "-f", "S16_LE", "-r", String(RECORD_RATE), "-c", "1", f] },
  { bin: "ffmpeg", platform: "darwin", argv: (f) => ["ffmpeg", "-loglevel", "error", "-y", "-f", "avfoundation", "-i", ":default", "-ar", String(RECORD_RATE), "-ac", "1", f] },
  { bin: "ffmpeg", platform: "linux", argv: (f) => ["ffmpeg", "-loglevel", "error", "-y", "-f", "pulse", "-i", "default", "-ar", String(RECORD_RATE), "-ac", "1", f] },
  { bin: "ffmpeg", platform: "win32", argv: (f) => ["ffmpeg", "-loglevel", "error", "-y", "-f", "dshow", "-i", "audio=default", "-ar", String(RECORD_RATE), "-ac", "1", f] },
];

const PLAYERS: { bin: string; formats: AudioFormat[]; argv: (file: string) => Argv }[] = [
  { bin: "afplay", formats: ["wav", "mp3"], argv: (f) => ["afplay", f] },
  { bin: "ffplay", formats: ["wav", "mp3"], argv: (f) => ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", f] },
  { bin: "mpv", formats: ["wav", "mp3"], argv: (f) => ["mpv", "--no-video", "--really-quiet", f] },
  { bin: "play", formats: ["wav", "mp3"], argv: (f) => ["play", "-q", f] },
  { bin: "mpg123", formats: ["mp3"], argv: (f) => ["mpg123", "-q", f] },
  { bin: "pw-play", formats: ["wav"], argv: (f) => ["pw-play", f] },
  { bin: "paplay", formats: ["wav"], argv: (f) => ["paplay", f] },
  { bin: "aplay", formats: ["wav"], argv: (f) => ["aplay", "-q", f] },
];

/** `"cmd --flag {file}"` → argv with the file substituted (appended if absent). */
function fromTemplate(template: string, file: string): Argv {
  const parts = template.trim().split(/\s+/);
  return parts.some((p) => p.includes("{file}")) ? parts.map((p) => p.replaceAll("{file}", file)) : [...parts, file];
}

export class CommandAudio implements AudioIO {
  private readonly recordOverride = process.env.ASTRAL_RECORD_CMD;
  private readonly playOverride = process.env.ASTRAL_PLAY_CMD;

  private recorder(file: string): Argv | null {
    if (this.recordOverride) return fromTemplate(this.recordOverride, file);
    const found = RECORDERS.find((r) => (!r.platform || r.platform === process.platform) && Bun.which(r.bin));
    return found ? found.argv(file) : null;
  }

  private player(file: string, format: AudioFormat): Argv | null {
    if (this.playOverride) return fromTemplate(this.playOverride, file);
    const found = PLAYERS.find((p) => p.formats.includes(format) && Bun.which(p.bin));
    return found ? found.argv(file) : null;
  }

  recordProblem(): string | null {
    return this.recorder("x.wav")
      ? null
      : "no audio recorder found — install sox (`rec`) or ffmpeg, or set ASTRAL_RECORD_CMD";
  }

  playProblem(format: AudioFormat): string | null {
    return this.player(`x.${format}`, format)
      ? null
      : `no audio player found for ${format} — install ffmpeg (\`ffplay\`), mpv or sox, or set ASTRAL_PLAY_CMD`;
  }

  record(): Recording {
    const dir = mkdtempSync(join(tmpdir(), "astral-rec-"));
    const file = join(dir, "in.wav");
    const argv = this.recorder(file);
    if (!argv) throw new Error(this.recordProblem()!);
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const cleanup = () => rmSync(dir, { recursive: true, force: true });
    return {
      stop: async () => {
        // SIGINT lets the recorder finalise the WAV header before it exits.
        child.kill("SIGINT");
        const exited = await Promise.race([child.exited, new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
        if (exited === null) child.kill("SIGKILL");
        try {
          if (!existsSync(file)) {
            const err = (await new Response(child.stderr).text()).trim().split("\n").pop() ?? "";
            throw new Error(`the recorder produced no audio${err ? `: ${err}` : ""}`);
          }
          return new Uint8Array(readFileSync(file));
        } finally {
          cleanup();
        }
      },
      cancel: () => {
        child.kill("SIGKILL");
        cleanup();
      },
    };
  }

  async play(audio: Uint8Array, format: AudioFormat, signal?: AbortSignal): Promise<void> {
    if (audio.length === 0 || signal?.aborted) return;
    const dir = mkdtempSync(join(tmpdir(), "astral-play-"));
    const file = join(dir, `out.${format}`);
    try {
      const argv = this.player(file, format);
      if (!argv) throw new Error(this.playProblem(format)!);
      writeFileSync(file, audio);
      const child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const abort = () => child.kill("SIGKILL");
      signal?.addEventListener("abort", abort, { once: true });
      await child.exited;
      signal?.removeEventListener("abort", abort);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Decides when someone has finished speaking, from PCM16 loudness alone:
 * done after a stretch of quiet that follows some speech, or when nothing
 * was said for a while.  Crude next to a real voice-activity model, but it
 * needs nothing installed.
 */
export class SilenceDetector {
  private speechMs = 0;
  private quietMs = 0;
  private totalMs = 0;

  constructor(
    private readonly sampleRate: number,
    private readonly o = { speechRms: 700, quietRms: 350, endAfterQuietMs: 1400, minSpeechMs: 250, giveUpMs: 8000 },
  ) {}

  /** Feed mono PCM16; returns true once the utterance is over. */
  heard(chunk: Uint8Array): boolean {
    const samples = Math.floor(chunk.length / 2);
    if (samples === 0) return false;
    const view = new DataView(chunk.buffer, chunk.byteOffset, samples * 2);
    let sum = 0;
    for (let i = 0; i < samples; i++) {
      const v = view.getInt16(i * 2, true);
      sum += v * v;
    }
    const rms = Math.sqrt(sum / samples);
    const ms = (samples / this.sampleRate) * 1000;
    this.totalMs += ms;
    if (rms >= this.o.speechRms) {
      this.speechMs += ms;
      this.quietMs = 0;
    } else if (rms < this.o.quietRms) {
      this.quietMs += ms;
    }
    if (this.speechMs >= this.o.minSpeechMs) return this.quietMs >= this.o.endAfterQuietMs;
    return this.totalMs >= this.o.giveUpMs;
  }
}

/** Wrap raw little-endian PCM16 in a WAV container. */
export function pcm16ToWav(pcm: Uint8Array, sampleRate: number, channels = 1): Uint8Array {
  const header = new DataView(new ArrayBuffer(44));
  const ascii = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) header.setUint8(offset + i, text.charCodeAt(i)); };
  ascii(0, "RIFF");
  header.setUint32(4, 36 + pcm.length, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, channels, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * channels * 2, true);
  header.setUint16(32, channels * 2, true);
  header.setUint16(34, 16, true);
  ascii(36, "data");
  header.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(header.buffer), 0);
  out.set(pcm, 44);
  return out;
}
