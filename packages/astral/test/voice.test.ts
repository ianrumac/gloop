import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandAudio, pcm16ToWav, recordFromDevice, type AudioIO, type DeviceMic, type Recording } from "../src/audio.js";
import { audioPart, OpenRouterVoice, readSpokenStream, FALLBACK_CATALOG, type SpeechMessage, type VoiceApi } from "../src/voice-api.js";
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
    if (u.includes("input_modalities=audio")) {
      return Response.json({ data: [
        { id: "a/talk", name: "Talk", pricing: { prompt: "0.000002" }, supported_parameters: ["tools"], architecture: { output_modalities: ["text", "audio"] } },
        { id: "a/cheap-hears", name: "Hears", pricing: { prompt: "0.0000001" }, supported_parameters: ["tools"], architecture: { output_modalities: ["text"] } },
        { id: "a/no-tools", name: "NoTools", pricing: { prompt: "0" }, supported_parameters: [], architecture: { output_modalities: ["text"] } },
        { id: "a/talk:batch", name: "Batch", pricing: { prompt: "0" }, supported_parameters: ["tools"], architecture: { output_modalities: ["text"] } },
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

  test("converse streams pcm16 audio, joins audio and transcript, and offers tools", async () => {
    const reply = await api.converse(
      [{ role: "system", content: "s" }, { role: "user", content: [audioPart(new Uint8Array([1]))] }],
      { model: "a/talk", voice: "alloy", tools: [{ name: "ask_agent", description: "d", parameters: { type: "object" } }] },
    );
    expect(reply.transcript).toBe("Hi you.");
    expect(Buffer.from(reply.pcm).toString()).toBe("abcd");
    expect(reply.toolCalls).toEqual([]);
    const body = calls.at(-1)!.body;
    expect(body.modalities).toEqual(["text", "audio"]);
    expect(body.audio).toEqual({ voice: "alloy", format: "pcm16" });
    expect(body.stream).toBe(true);
    expect(body.messages.at(-1).content[0].type).toBe("input_audio");
    expect(body.tools[0]).toEqual({ type: "function", function: { name: "ask_agent", description: "d", parameters: { type: "object" } } });
  });

  test("a tool call split across stream chunks is reassembled", async () => {
    const reply = await readSpokenStream(sse(
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "ask_agent", arguments: '{"requ' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'est":"list files"}' } }] } }] },
      "[DONE]",
    ));
    expect(reply.toolCalls).toEqual([{ id: "call_1", name: "ask_agent", arguments: '{"request":"list files"}' }]);
  });

  test("voice-mode models are audio-hearing chat models with tools, cheapest first", async () => {
    const catalog = await api.catalog();
    expect(catalog.stt.map((m) => m.id)).toEqual(["a/stt"]);
    expect(catalog.tts[0]).toEqual({ id: "a/tts", name: "TTS", voices: ["v1", "v2"] });
    expect(catalog.s2s.map((m) => [m.id, m.speaks])).toEqual([["a/cheap-hears", false], ["a/talk", true]]);
  });

  test("a model that answers in text is not asked for audio", async () => {
    await api.converse([{ role: "user", content: "hi" }], { model: "a/cheap-hears", voice: "x", audioOut: false });
    const body = calls.at(-1)!.body;
    expect(body.modalities).toBeUndefined();
    expect(body.audio).toBeUndefined();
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
    const conversations: SpeechMessage[][] = [];
    const script: { pcm: Uint8Array; transcript: string; toolCalls: { id: string; name: string; arguments: string }[] }[] = [];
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
      converse: async (messages, o) => {
        conversations.push(messages);
        log.push(`s2s:${o.model}:${o.voice}`);
        return script.shift() ?? { pcm: new Uint8Array([0, 0]), transcript: "Sure.", toolCalls: [] };
      },
      ...overrides,
    };
    const voice = new Voice({
      store, api, audio,
      ask: async (t) => { sent.push(t); return "**Three** files changed."; },
      context: () => "Thread: demo",
      saveSettings: (s) => { saved = s; },
    });
    return { store, session, voice, log, sent, script, conversations, saved: () => saved as any };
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

  test("read-aloud speaks every reply", async () => {
    const { voice, log, saved } = setup();
    voice.toggleSpeak();
    expect(saved().speak).toBe(true);
    await voice.onReply("hello");
    expect(log).toContain("play:mp3");
  });

  test("voice mode talks to the speech-to-speech model: audio in, audio out, then listens again", async () => {
    const { voice, store, sent, log, conversations } = setup();
    await voice.toggleMode();
    expect(store.state.voice).toMatchObject({ mode: true, typing: false, phase: "listening" });
    await voice.tap(); // finished speaking
    expect(log).toContain("s2s:google/gemini-2.5-flash-lite:alloy");
    expect(log).not.toContain("stt:openai/gpt-4o-mini-transcribe"); // the model hears the audio itself
    // This model answers in text, so the voice model says it.
    expect(log).toContain("tts:hexgrad/kokoro-82m:af_heart:Sure.");
    expect(log).toContain("play:mp3");
    expect(sent).toEqual([]); // it answered itself
    const first = conversations[0]!;
    expect(first[0]).toMatchObject({ role: "system" });
    expect((first[0] as any).content).toContain("Thread: demo");
    expect((first.at(-1) as any).content[0].type).toBe("input_audio");
    expect(store.state.messages.map((m) => [m.kind, m.text])).toEqual([["user", "Spoken"], ["assistant", "Sure."]]);
    expect(store.state.voice.phase).toBe("listening"); // next turn
    await voice.toggleMode();
    expect(store.state.voice).toMatchObject({ mode: false, typing: true, recording: "" });
  });

  test("the speech model hands work to the agent and speaks its answer", async () => {
    const { voice, store, sent, script, conversations, log } = setup();
    script.push(
      { pcm: new Uint8Array([1, 1]), transcript: "Let me check.", toolCalls: [{ id: "c1", name: "ask_agent", arguments: '{"request":"what changed today?"}' }] },
      { pcm: new Uint8Array([2, 2]), transcript: "Three files changed.", toolCalls: [] },
    );
    await voice.toggleMode();
    await voice.tap();
    expect(sent).toEqual(["what changed today?"]);
    // The agent's answer went back to the speech model as the tool result, markdown stripped.
    const second = conversations[1]!;
    expect(second.at(-2)).toMatchObject({ role: "assistant", tool_calls: [{ id: "c1" }] });
    expect(second.at(-1)).toEqual({ role: "tool", tool_call_id: "c1", name: "ask_agent", content: "Three files changed." });
    // "Let me check" was heard before the wait, the answer after.
    expect(log.filter((l) => l === "play:mp3")).toHaveLength(2);
    // The thread already shows the request and the agent's reply; nothing is duplicated.
    expect(store.state.messages).toEqual([]);
    await voice.toggleMode();
  });

  test("earlier spoken turns stay in context, with audio only for the recent ones", async () => {
    const { voice, conversations } = setup();
    await voice.toggleMode();
    for (let i = 0; i < 5; i++) await voice.tap();
    const last = conversations.at(-1)!;
    const users = last.filter((m) => m.role === "user");
    expect(users).toHaveLength(5);
    expect(users.filter((m) => Array.isArray(m.content))).toHaveLength(4); // 3 kept + the one being said
    expect(users[0]!.content).toBe("(an earlier spoken turn)");
    await voice.toggleMode();
  });

  test("a model that speaks for itself is played as audio, with no voice model involved", async () => {
    const { voice, log } = setup();
    voice.toggleSelector("s2s");
    voice.pick("openai/gpt-audio-mini");
    await voice.toggleMode();
    await voice.tap();
    expect(log).toContain("play:wav");
    expect(log.some((l) => l.startsWith("tts:"))).toBe(false);
    await voice.toggleMode();
  });

  test("silence from the voice model after a hand-off falls back to the agent's own words", async () => {
    const { voice, script, log } = setup();
    script.push(
      { pcm: new Uint8Array(), transcript: "", toolCalls: [{ id: "c1", name: "ask_agent", arguments: '{"request":"what changed?"}' }] },
      { pcm: new Uint8Array(), transcript: "", toolCalls: [] },
    );
    await voice.toggleMode();
    await voice.tap();
    expect(log).toContain("tts:hexgrad/kokoro-82m:af_heart:Three files changed.");
    await voice.toggleMode();
  });

  test("typed replies are not read aloud by the text-to-speech model while in voice mode", async () => {
    const { voice, log } = setup();
    voice.toggleSpeak();
    await voice.toggleMode();
    await voice.onReply("hello");
    expect(log.some((l) => l.startsWith("tts:"))).toBe(false);
    await voice.toggleMode();
  });

  test("dictation is a different thing: text to edit, nothing sent, no speech model", async () => {
    const { voice, session, sent, store, log } = setup();
    await voice.toggle("dictate");
    expect(store.state.voice).toMatchObject({ dictating: true, mode: false });
    await voice.toggle("dictate");
    expect(session.input).toBe("open the tree");
    expect(sent).toEqual([]);
    expect(log.some((l) => l.startsWith("s2s:"))).toBe(false);
  });

  test("the dropdowns list models, filter, and keep a voice valid for its model", () => {
    const { voice, store, saved } = setup();
    voice.toggleSelector("tts");
    expect(store.state.voice.selectors.find((s) => s.id === "tts")!.open).toBe(true);
    expect(store.state.voice.options.map((o) => o.id)).toEqual(FALLBACK_CATALOG.tts.map((m) => m.id));
    expect(store.state.voice.options.find((o) => o.selected)!.id).toBe("hexgrad/kokoro-82m");
    voice.filter("eleven");
    expect(store.state.voice.options.map((o) => o.id)).toEqual(["elevenlabs/eleven-v4-turbo"]);
    voice.pick("elevenlabs/eleven-v4-turbo");
    expect(store.state.voice.tts).toBe("elevenlabs/eleven-v4-turbo");
    expect(store.state.voice.ttsVoice).toBe("george"); // "af_heart" is not an ElevenLabs voice
    expect(store.state.voice.selectors.every((s) => !s.open)).toBe(true);
    expect(saved().tts).toBe("elevenlabs/eleven-v4-turbo");
    voice.toggleSelector("tts");
    voice.pick("not/a-model");
    expect(store.state.voice.tts).toBe("elevenlabs/eleven-v4-turbo");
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
