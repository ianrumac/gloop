import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandAudio, pcm16ToWav, recordFromDevice, type AudioIO, type DeviceMic, type Recording } from "../src/audio.js";
import { OpenRouterVoice, readSpokenStream, FALLBACK_CATALOG, type VoiceApi } from "../src/voice-api.js";
import { Voice, speakable } from "../src/voice.js";
import { Store, type AstralState } from "../src/store.js";

const b64 = (s: string) => Buffer.from(s).toString("base64");

function sse(...events: unknown[]): ReadableStream<Uint8Array> {
  const text = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
  // Split mid-line to prove the reader reassembles chunks.
  const bytes = new TextEncoder().encode(text);
  const cut = Math.floor(bytes.length / 2) + 3;
  return new ReadableStream({
    start(c) { c.enqueue(bytes.slice(0, cut)); c.enqueue(bytes.slice(cut)); c.close(); },
  });
}

describe("OpenRouter voice client", () => {
  const calls: { url: string; body: any }[] = [];
  const fakeFetch = (async (url: any, init?: any) => {
    const u = String(url);
    calls.push({ url: u, body: init?.body ? JSON.parse(init.body) : null });
    if (u.endsWith("/audio/transcriptions")) return Response.json({ text: "  hello there " });
    if (u.endsWith("/audio/speech")) return new Response(new Uint8Array([1, 2, 3]));
    if (u.endsWith("/chat/completions")) {
      return new Response(sse(
        { choices: [{ delta: { audio: { data: b64("ab"), transcript: "Hi " } } }] },
        { choices: [{ delta: { audio: { data: b64("cd"), transcript: "you." } } }] },
        "[DONE]",
      ));
    }
    if (u.includes("output_modalities=transcription")) return Response.json({ data: [{ id: "a/stt", name: "STT" }] });
    if (u.includes("output_modalities=speech")) return Response.json({ data: [{ id: "a/tts", name: "TTS", supported_voices: ["v1", "v2"] }] });
    if (u.includes("output_modalities=audio")) {
      return Response.json({ data: [
        { id: "a/talk", name: "Talk", architecture: { input_modalities: ["text", "audio"] } },
        { id: "a/music", name: "Music", architecture: { input_modalities: ["text"] } },
      ] });
    }
    return new Response("nope", { status: 404 });
  }) as unknown as typeof fetch;
  const api = new OpenRouterVoice({ apiKey: "k", fetch: fakeFetch });

  test("transcribe sends base64 wav as input_audio and trims the text", async () => {
    expect(await api.transcribe(new Uint8Array([82, 73]), "a/stt")).toBe("hello there");
    const body = calls.at(-1)!.body;
    expect(body).toEqual({ model: "a/stt", input_audio: { data: Buffer.from([82, 73]).toString("base64"), format: "wav" } });
  });

  test("speak asks for mp3 and returns the bytes", async () => {
    expect([...(await api.speak("hi", "a/tts", "v1"))]).toEqual([1, 2, 3]);
    expect(calls.at(-1)!.body).toEqual({ model: "a/tts", input: "hi", voice: "v1", response_format: "mp3" });
  });

  test("converse streams pcm16 audio and joins audio and transcript", async () => {
    const reply = await api.converse([{ role: "system", content: "s" }], new Uint8Array([1]), "a/talk", "alloy");
    expect(reply.transcript).toBe("Hi you.");
    expect(Buffer.from(reply.pcm).toString()).toBe("abcd");
    const body = calls.at(-1)!.body;
    expect(body.modalities).toEqual(["text", "audio"]);
    expect(body.audio).toEqual({ voice: "alloy", format: "pcm16" });
    expect(body.stream).toBe(true);
    expect(body.messages.at(-1).content[0].type).toBe("input_audio");
  });

  test("the catalogue keeps only audio-in models as speech-to-speech", async () => {
    const catalog = await api.catalog();
    expect(catalog.stt.map((m) => m.id)).toEqual(["a/stt"]);
    expect(catalog.tts[0]).toEqual({ id: "a/tts", name: "TTS", voices: ["v1", "v2"] });
    expect(catalog.s2s.map((m) => m.id)).toEqual(["a/talk"]);
  });

  test("an API error carries the provider's message", async () => {
    const failing = new OpenRouterVoice({
      apiKey: "k",
      fetch: (async () => Response.json({ error: { message: "model not found" } }, { status: 404 })) as unknown as typeof fetch,
    });
    expect(failing.transcribe(new Uint8Array(), "x")).rejects.toThrow("Transcription failed (404): model not found");
  });

  test("audio deltas decode whether padded, unpadded or split mid-group", async () => {
    const whole = Buffer.from("hello, world").toString("base64"); // no padding, 16 chars
    const reply = await readSpokenStream(sse(
      { choices: [{ delta: { audio: { data: b64("a") } } }] },            // "YQ=="
      { choices: [{ delta: { audio: { data: whole.slice(0, 6) } } }] },   // ends mid-group
      { choices: [{ delta: { audio: { data: whole.slice(6) } } }] },
    ));
    expect(Buffer.from(reply.pcm).toString()).toBe("ahello, world");
  });

  test("an error event inside the stream is raised", async () => {
    expect(readSpokenStream(sse({ error: { message: "overloaded" } }))).rejects.toThrow("overloaded");
  });
});

describe("audio", () => {
  let dir = "";
  afterEach(() => {
    delete process.env.ASTRAL_RECORD_CMD;
    delete process.env.ASTRAL_PLAY_CMD;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("pcm16ToWav writes a valid header", () => {
    const wav = pcm16ToWav(new Uint8Array(8), 24000);
    const view = new DataView(wav.buffer);
    expect(Buffer.from(wav.slice(0, 4)).toString()).toBe("RIFF");
    expect(view.getUint32(24, true)).toBe(24000);
    expect(view.getUint32(40, true)).toBe(8);
    expect(wav.length).toBe(52);
  });

  test("records through a command until stopped, and plays through one", async () => {
    dir = mkdtempSync(join(tmpdir(), "astral-audio-"));
    // A recorder that writes on SIGINT, like the real ones finalise their file.
    const rec = join(dir, "rec.sh");
    writeFileSync(rec, `#!/bin/sh\ntrap 'printf RIFFdata > "$1"; exit 0' INT\ntouch "${dir}/ready"\nwhile :; do sleep 0.05; done\n`);
    const play = join(dir, "play.sh");
    writeFileSync(play, `#!/bin/sh\ncp "$1" "${dir}/played"\n`);
    chmodSync(rec, 0o755);
    chmodSync(play, 0o755);
    process.env.ASTRAL_RECORD_CMD = rec;
    process.env.ASTRAL_PLAY_CMD = `${play} {file}`;

    const audio = new CommandAudio();
    expect(audio.recordProblem()).toBeNull();
    const recording = audio.record();
    // Wait until the script has installed its handler: a signal that beats
    // it there would simply kill the shell (slow first exec on macOS).
    for (let i = 0; i < 200 && !existsSync(join(dir, "ready")); i++) await new Promise((r) => setTimeout(r, 25));
    expect(Buffer.from(await recording.stop()).toString()).toBe("RIFFdata");

    await audio.play(new Uint8Array([9, 8, 7]), "mp3");
    expect([...readFileSync(join(dir, "played"))]).toEqual([9, 8, 7]);
  });
});

/** A client microphone: feeds chunks, settles on cancel or when told to. */
function fakeDevice(supported = true) {
  let onData: (c: Uint8Array) => void = () => {};
  let settle: (r: any) => void = () => {};
  const calls: string[] = [];
  const device: DeviceMic = {
    supports: (c) => supported && c === "mic.record",
    mic: {
      record: (params, cb) => {
        calls.push(`record:${params.sampleRate}:${params.format}`);
        onData = cb;
        const settled = new Promise<any>((r) => { settle = r; });
        return { settled, cancel: () => { calls.push("cancel"); settle({ ok: false, error: { code: "cancelled" } }); } };
      },
    },
  };
  return {
    device, calls,
    feed: (bytes: number[]) => onData(new Uint8Array(bytes)),
    stopOnClient: () => settle({ ok: true, value: {} }),
    fail: (code: string, platformDetail?: string) => settle({ ok: false, error: { code, platformDetail } }),
  };
}

describe("client microphone", () => {
  test("collects the PCM stream into a WAV when stopped", async () => {
    const mic = fakeDevice();
    const recording = recordFromDevice(mic.device)!;
    expect(mic.calls).toEqual(["record:16000:pcm16"]);
    mic.feed([1, 2]);
    mic.feed([3, 4]);
    const wav = await recording.stop();
    expect(mic.calls).toContain("cancel");
    expect(Buffer.from(wav.slice(0, 4)).toString()).toBe("RIFF");
    expect([...wav.slice(44)]).toEqual([1, 2, 3, 4]);
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(16000);
  });

  test("a client without a microphone yields no recording, so the caller falls back", () => {
    expect(recordFromDevice(fakeDevice(false).device)).toBeNull();
    expect(recordFromDevice(undefined)).toBeNull();
  });

  test("a refused microphone is an error naming the reason", async () => {
    const mic = fakeDevice();
    const recording = recordFromDevice(mic.device)!;
    mic.fail("denied", "microphone");
    await recording.ended;
    expect(recording.stop()).rejects.toThrow("the microphone was not available: denied (microphone)");
  });
});

describe("voice controller", () => {
  function setup(overrides: Partial<VoiceApi> = {}) {
    const store = new Store("t");
    const session = structuredClone(store.state) as AstralState;
    store.attach(session);
    const log: string[] = [];
    const sent: string[] = [];
    let saved: unknown = null;
    const audio: AudioIO = {
      recordProblem: () => null,
      playProblem: () => null,
      record: (): Recording => { log.push("record"); return { stop: async () => new Uint8Array([1]), cancel: () => { log.push("cancel"); } }; },
      play: async (_a, format) => { log.push(`play:${format}`); },
    };
    const api: VoiceApi = {
      catalog: async () => FALLBACK_CATALOG,
      transcribe: async (_w, model) => { log.push(`stt:${model}`); return "open the tree"; },
      speak: async (text, model, voice) => { log.push(`tts:${model}:${voice}:${text}`); return new Uint8Array([1]); },
      converse: async (_h, _w, model, voice) => { log.push(`s2s:${model}:${voice}`); return { pcm: new Uint8Array([0, 0]), transcript: "Sure." }; },
      ...overrides,
    };
    const voice = new Voice({ store, api, audio, send: (t) => sent.push(t), saveSettings: (s) => { saved = s; } });
    return { store, session, voice, log, sent, saved: () => saved as any };
  }

  test("dictation puts the transcript in the composer, after what is there", async () => {
    const { voice, session, store, sent } = setup();
    session.input = "please";
    await voice.toggle("dictate");
    expect(store.state.voice.recording).toBe("dictate");
    await voice.toggle("dictate");
    expect(store.state.voice.recording).toBe("");
    expect(session.input).toBe("please open the tree");
    expect(sent).toEqual([]);
  });

  test("the client's microphone is preferred, and Stop on its indicator finishes the dictation", async () => {
    const { voice, session, store, log } = setup();
    const mic = fakeDevice();
    await voice.toggle("dictate", mic.device);
    expect(log).not.toContain("record"); // the system recorder was not used
    expect(store.state.voice.recording).toBe("dictate");
    mic.feed([5, 6]);
    mic.stopOnClient();
    await new Promise((r) => setTimeout(r, 20));
    expect(store.state.voice.recording).toBe("");
    expect(session.input).toBe("open the tree");
  });

  test("a microphone the client refuses is reported", async () => {
    const { voice, store } = setup();
    const mic = fakeDevice();
    await voice.toggle("dictate", mic.device);
    mic.fail("unavailable", "no-microphone");
    await new Promise((r) => setTimeout(r, 20));
    expect(store.state.voice.recording).toBe("");
    expect(store.state.messages.at(-1)!.text).toBe("Voice: the microphone was not available: unavailable (no-microphone)");
  });

  test("talk sends the transcript to the agent and speaks only that reply", async () => {
    const { voice, sent, log } = setup();
    await voice.toggle("talk");
    await voice.toggle("talk");
    expect(sent).toEqual(["open the tree"]);
    await voice.onReply("**Done** — see `ExperimentTree` above.");
    expect(log.at(-2)).toBe("tts:elevenlabs/eleven-v4-turbo:george:Done — see ExperimentTree above.");
    expect(log.at(-1)).toBe("play:mp3");
    // A later, typed turn stays silent while "read aloud" is off.
    const before = log.length;
    await voice.onReply("something else");
    expect(log.length).toBe(before);
  });

  test("read-aloud speaks every reply", async () => {
    const { voice, log, saved } = setup();
    voice.toggleSpeak();
    expect(saved().speak).toBe(true);
    await voice.onReply("hello");
    expect(log).toContain("play:mp3");
  });

  test("voice mode is a loop: speak, hear the answer, listen again — until it is ended", async () => {
    const { voice, store, sent, log } = setup();
    await voice.toggleMode();
    expect(store.state.voice).toMatchObject({ mode: true, typing: false, phase: "listening", phaseLabel: "Listening…" });
    await voice.tap(); // finished speaking
    expect(sent).toEqual(["open the tree"]);
    expect(store.state.voice.phase).toBe("thinking");
    await voice.onReply("Here it is.");
    expect(log).toContain("play:mp3");
    expect(store.state.voice.phase).toBe("listening"); // listening for the next turn
    await voice.toggleMode();
    expect(store.state.voice).toMatchObject({ mode: false, typing: true, recording: "" });
    expect(log.at(-1)).toBe("cancel");
  });

  test("dictation and voice mode are different things", async () => {
    const { voice, session, sent, store } = setup();
    await voice.toggle("dictate");
    expect(store.state.voice).toMatchObject({ dictating: true, mode: false });
    await voice.toggle("dictate");
    expect(session.input).toBe("open the tree"); // text to edit, nothing sent
    expect(sent).toEqual([]);
  });

  test("direct talk mode goes to the speech-to-speech model and plays its audio", async () => {
    const { voice, store, sent, log } = setup();
    voice.toggleSelector("engine");
    voice.pick("direct");
    await voice.toggle("talk");
    await voice.toggle("talk");
    expect(sent).toEqual([]);
    expect(log).toContain("s2s:openai/gpt-audio-mini:alloy");
    expect(log.at(-1)).toBe("play:wav");
    expect(store.state.messages.map((m) => [m.kind, m.text])).toEqual([["user", "🎙 (spoken)"], ["assistant", "Sure."]]);
  });

  test("the dropdowns list models, filter, and keep a voice valid for its model", () => {
    const { voice, store, saved } = setup();
    voice.toggleSelector("tts");
    expect(store.state.voice.selectors.find((s) => s.id === "tts")!.open).toBe(true);
    expect(store.state.voice.options.map((o) => o.id)).toEqual(FALLBACK_CATALOG.tts.map((m) => m.id));
    expect(store.state.voice.options.find((o) => o.selected)!.id).toBe("elevenlabs/eleven-v4-turbo");
    voice.filter("kokoro");
    expect(store.state.voice.options.map((o) => o.id)).toEqual(["hexgrad/kokoro-82m"]);
    voice.pick("hexgrad/kokoro-82m");
    expect(store.state.voice.tts).toBe("hexgrad/kokoro-82m");
    expect(store.state.voice.ttsVoice).toBe("af_heart"); // "george" is not a Kokoro voice
    expect(store.state.voice.selectors.every((s) => !s.open)).toBe(true);
    expect(saved().tts).toBe("hexgrad/kokoro-82m");
    voice.toggleSelector("tts");
    voice.pick("not/a-model");
    expect(store.state.voice.tts).toBe("hexgrad/kokoro-82m");
  });

  test("a failed transcription is reported, not swallowed", async () => {
    const { voice, store } = setup({ transcribe: async () => { throw new Error("Transcription failed (402): insufficient credits"); } });
    await voice.toggle("dictate");
    await voice.toggle("dictate");
    expect(store.state.messages.at(-1)).toMatchObject({ kind: "error", text: "Voice: Transcription failed (402): insufficient credits" });
    expect(store.state.voice.recording).toBe("");
  });

  test("speakable strips markdown and code", () => {
    expect(speakable("## Title\n- **bold** `code` [link](http://x)\n```js\nlet a;\n```")).toBe("Title bold code link");
  });
});
