/**
 * A canned provider for `astral --demo`: no API key, no model.  It answers
 * "show me a tree of the experiments" the way real models would — the main
 * agent with a code run that calls `ui.render`, the render agent with Hypen
 * source — so the whole canvas path can be seen and tested.
 */

import type { AudioIO, Recording } from "./audio.js";
import { FALLBACK_CATALOG, type SpeechMessage, type SpokenReply, type VoiceApi, type VoiceCatalog } from "./voice-api.js";
import type { AIProvider, AIRequestConfig, AIResponse, StreamResult, JsonToolCall } from "@hypen-space/gloop-loop";

export const EXPERIMENT_TREE_SOURCE = `Column {
  Row {
    Text("@{state.data.ExperimentTree.title}").fontSize(16).fontWeight(600).color(@state.theme.text)
    Spacer()
    Text("@{state.data.ExperimentTree.summary}").fontSize(12).color(@state.theme.textDim)
  }.alignItems("center")
  Column {
    ForEach(items: @state.data.ExperimentTree.rows, key: "id") {
      Row {
        Text("@{item.branch}").color(@state.theme.textMuted).fontFamily(@state.theme.mono).fontSize(13).whiteSpace("pre")
        Text("●").fontSize(10).color("@{item.color}")
        Text("@{item.name}").fontSize(13).color(@state.theme.text)
        Spacer()
        Text("@{item.metric}").fontSize(12).color(@state.theme.textDim).fontFamily(@state.theme.mono)
        Text("@{item.status}").fontSize(11).color("@{item.color}").width(64).textAlign("right")
      }
        .gap(8).alignItems("center").padding(5).paddingLeft(8).paddingRight(8).borderRadius(6).cursor("pointer")
        .backgroundColor("@{item.id == state.data.ExperimentTree.selected ? state.theme.accentSoft : 'transparent'}")
        .boxShadow({default: "none", hover: "inset 0 0 0 1px rgba(128,128,128,0.35)"}).transition(120)
        .onClick(@actions.set, path: "data.ExperimentTree.selected", value: @item.id)
    }
  }.gap(2)
  Row {
    Button { Text("Refresh").fontSize(12).color(@state.theme.accent) }
      .onClick(@actions.emit, event: "refresh", app: "ExperimentTree")
      .padding(6).paddingLeft(12).paddingRight(12).backgroundColor(@state.theme.accentSoft)
      .border("1px solid @{state.theme.accentBorder}").borderRadius(8).cursor("pointer")
    Button { Text("Explain selected").fontSize(12).color(@state.theme.accent) }
      .onClick(@actions.emit, event: "explain", app: "ExperimentTree", id: @state.data.ExperimentTree.selected)
      .padding(6).paddingLeft(12).paddingRight(12).backgroundColor(@state.theme.accentSoft)
      .border("1px solid @{state.theme.accentBorder}").borderRadius(8).cursor("pointer")
  }.gap(8)
}.gap(12)`;

const COLORS: Record<string, string> = { running: "#7fb2e6", done: "#7fc99a", failed: "#e8776a", queued: "#8a887f" };

function row(id: string, branch: string, name: string, status: string, metric: string) {
  return { id, branch, name, status, metric, color: COLORS[status] };
}

export function experimentData(tick = 0) {
  const loss = (0.412 - tick * 0.013).toFixed(3);
  return {
    title: "Experiments",
    summary: `7 runs · 2 running · refreshed ${tick}×`,
    selected: "lr-3e4",
    rows: [
      row("baseline", "", "baseline", "done", "loss 0.481"),
      row("lr-sweep", "├─ ", "lr-sweep", "running", ""),
      row("lr-1e4", "│  ├─ ", "lr=1e-4", "done", "loss 0.455"),
      row("lr-3e4", "│  ├─ ", "lr=3e-4", "running", `loss ${loss}`),
      row("lr-1e3", "│  └─ ", "lr=1e-3", "failed", "diverged"),
      row("aug", "└─ ", "augmentation", "queued", ""),
      row("aug-mix", "   └─ ", "mixup α=0.2", "queued", ""),
    ],
  };
}

function call(name: string, args: Record<string, string>): JsonToolCall {
  return { id: `demo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

type Reply = { text: string; toolCalls: JsonToolCall[] };
const say = (text: string): Reply => ({ text, toolCalls: [] });
const run = (code: string): Reply => ({ text: "", toolCalls: [call("RunCode", { code })] });

export const EXPERIMENT_BRIEF =
  "Tree of the running experiments: one row per run, drawn with its branch prefix, a status dot, name, latest metric and status. " +
  "Clicking a row selects it. A Refresh button emits 'refresh' and an Explain button emits 'explain' with the selected id.";

/**
 * Plays both agents.  Which one is being asked is read off the tools on
 * offer: the render agent is the one holding `Save`.
 */
export class DemoProvider implements AIProvider {
  readonly name = "astral-demo";
  private ticks = 0;

  private respond(config: AIRequestConfig): Reply {
    const last = config.messages[config.messages.length - 1];
    if (!last) return say("");
    const isRenderAgent = (config.tools ?? []).some((t) => t.function.name === "Save");
    return isRenderAgent ? this.renderAgent(last.role, last.content) : this.mainAgent(last.role, last.content);
  }

  /** The main agent: writes code against the ui SDK, never UI source. */
  private mainAgent(role: string, content: string): Reply {
    if (role === "tool") {
      if (/error/i.test(content.slice(0, 200))) return say(`That failed: ${content.slice(0, 300)}`);
      if (content.includes("Updated data")) return say("Refreshed.");
      if (content.includes("Theme set") || content.includes('"accentFill"')) return say("Theme changed — the shell and every app follow it.");
      if (content.includes("Reshaped") || content.includes('"part"') || content.includes("Shell reset")) return say("Done — the chat itself just changed.");
      return say("Done — it's on the board. Drag cards by their headers; hide the chat if you want the whole board for it.");
    }
    const text = content.toLowerCase();
    if (text.startsWith("[ui event]")) {
      if (text.includes('"refresh"')) {
        this.ticks += 1;
        return run(`return await ui.setData("ExperimentTree", ${JSON.stringify(experimentData(this.ticks))});`);
      }
      return say("lr=3e-4 is the only branch of the sweep still improving; lr=1e-3 diverged in the first epoch.");
    }
    if (/reset/.test(text)) return run("return await ui.resetShell();");
    const preset = /\b(paper|light|terminal|midnight|dark)\b/.exec(text)?.[1];
    if (preset) {
      const name = preset === "light" ? "paper" : preset === "dark" ? "midnight" : preset;
      return run(`return await ui.setTheme(${JSON.stringify(name)});`);
    }
    if (/bubble|chat box|message/.test(text)) {
      return run(`return await ui.reshape("Message", ${JSON.stringify(content)});`);
    }
    if (/experiment|tree|runs/.test(text)) {
      // A real agent would read these from the project; the demo has them inline.
      return run(
        `const data = ${JSON.stringify(experimentData(this.ticks))};\n` +
        `const cached = (await ui.list()).find((a) => a.name === "ExperimentTree");\n` +
        `if (cached) { await ui.setData("ExperimentTree", data); return await ui.show("ExperimentTree"); }\n` +
        `return await ui.render("ExperimentTree", ${JSON.stringify(EXPERIMENT_BRIEF)}, data);`,
      );
    }
    return say(
      "This is **demo mode** — no model is attached, so I only know a few tricks:\n\n" +
      "## Things to try\n" +
      "- `show me a tree of all the experiments we are running` draws an app onto the board\n" +
      "- `switch to the paper theme` restyles everything\n" +
      "- `make my chat bubbles green` rewrites part of this interface\n\n" +
      "Start with a key to talk to a real agent:\n" +
      "```bash\nOPENROUTER_API_KEY=… astral\n```",
    );
  }

  /** The render agent: turns a job into Hypen source and saves it. */
  private renderAgent(role: string, content: string): Reply {
    if (role === "tool") {
      return say(content.startsWith("Saved") ? "Built it as asked." : "I could not produce source that saves.");
    }
    if (content.startsWith('Build the app "ExperimentTree"')) {
      return { text: "", toolCalls: [call("Save", { source: EXPERIMENT_TREE_SOURCE })] };
    }
    const shell = /Current source of Message\.hypen:\n([\s\S]*?)\n\nThe other parts/.exec(content);
    if (shell) {
      const green = shell[1]!.replace(".backgroundColor(@state.theme.userBubble).borderRadius(18)", '.backgroundColor("#065f46").borderRadius(4)');
      return { text: "", toolCalls: [call("Save", { source: green })] };
    }
    return say("The demo render agent only knows the experiment tree and the message bubbles.");
  }

  async complete(config: AIRequestConfig): Promise<AIResponse> {
    const r = this.respond(config);
    return {
      id: "demo", model: config.model, content: r.text || null,
      finishReason: r.toolCalls.length ? "tool_calls" : "stop",
      ...(r.toolCalls.length ? { toolCalls: r.toolCalls } : {}),
    };
  }

  stream(config: AIRequestConfig): StreamResult {
    const r = this.respond(config);
    const textStream: AsyncIterableIterator<string> = (async function* () {
      for (let i = 0; i < r.text.length; i += 6) {
        await new Promise((res) => setTimeout(res, 12));
        yield r.text.slice(i, i + 6);
      }
    })();
    return {
      textStream,
      toolCalls: Promise.resolve(r.toolCalls),
      finishReason: Promise.resolve(r.toolCalls.length ? "tool_calls" : "stop"),
      usage: Promise.resolve(undefined),
      cancel: async () => {},
    };
  }
}

/** Demo speech models: a fixed transcript, no sound. */
export class DemoVoiceApi implements VoiceApi {
  async catalog(): Promise<VoiceCatalog> {
    return FALLBACK_CATALOG;
  }
  async transcribe(): Promise<string> {
    return "show me a tree of all the experiments we are running";
  }
  async speak(): Promise<Uint8Array> {
    return new Uint8Array();
  }
  /** Plays a speech model that hands the request to the agent, then reports back. */
  async converse(messages: SpeechMessage[]): Promise<SpokenReply> {
    const last = messages.at(-1);
    if (last?.role === "tool") {
      return { pcm: new Uint8Array(), transcript: "The experiment tree is on screen now.", toolCalls: [] };
    }
    return {
      pcm: new Uint8Array(),
      transcript: "",
      toolCalls: [{ id: "demo-call", name: "ask_agent", arguments: JSON.stringify({ request: "show me a tree of all the experiments we are running" }) }],
    };
  }
}

/** A microphone that hears nothing and a speaker that says nothing. */
export class SilentAudio implements AudioIO {
  recordProblem(): string | null { return null; }
  playProblem(): string | null { return null; }
  record(): Recording {
    return { stop: async () => new Uint8Array(44), cancel: () => {} };
  }
  async play(): Promise<void> {}
}
