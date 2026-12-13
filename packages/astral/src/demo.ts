/**
 * A canned provider for `astral --demo`: no API key, no model.  It answers
 * "show me a tree of the experiments" the way a real model would — with a
 * RenderApp tool call — so the whole canvas path can be seen and tested.
 */

import type { AIProvider, AIRequestConfig, AIResponse, StreamResult, JsonToolCall } from "@hypen-space/gloop-loop";

export const EXPERIMENT_TREE_SOURCE = `Column {
  Row {
    Text("@{state.data.ExperimentTree.title}").fontSize(16).fontWeight(600).color("#e5e7eb")
    Spacer()
    Text("@{state.data.ExperimentTree.summary}").fontSize(12).color("#9ca3af")
  }.alignItems("center")
  Column {
    ForEach(items: @state.data.ExperimentTree.rows, key: "id") {
      Row {
        Text("@{item.branch}").color("#3f4657").fontFamily("ui-monospace, monospace").fontSize(13).whiteSpace("pre")
        Text("●").fontSize(10).color("@{item.color}")
        Text("@{item.name}").fontSize(13).color("#e5e7eb")
        Spacer()
        Text("@{item.metric}").fontSize(12).color("#9ca3af").fontFamily("ui-monospace, monospace")
        Text("@{item.status}").fontSize(11).color("@{item.color}").width(64).textAlign("right")
      }
        .gap(8).alignItems("center").padding(5).paddingLeft(8).paddingRight(8).borderRadius(6).cursor("pointer")
        .backgroundColor("@{item.id == state.data.ExperimentTree.selected ? '#1e1b4b' : 'transparent'}")
        .onClick(@actions.set, path: "data.ExperimentTree.selected", value: @item.id)
    }
  }.gap(2)
  Row {
    Button { Text("Refresh").fontSize(12).color("#c4b5fd") }
      .onClick(@actions.emit, event: "refresh", app: "ExperimentTree")
      .padding(6).paddingLeft(12).paddingRight(12).backgroundColor("#1e1b4b")
      .border("1px solid #3730a3").borderRadius(8).cursor("pointer")
    Button { Text("Explain selected").fontSize(12).color("#c4b5fd") }
      .onClick(@actions.emit, event: "explain", app: "ExperimentTree", id: @state.data.ExperimentTree.selected)
      .padding(6).paddingLeft(12).paddingRight(12).backgroundColor("#1e1b4b")
      .border("1px solid #3730a3").borderRadius(8).cursor("pointer")
  }.gap(8)
}.gap(12)`;

const COLORS: Record<string, string> = { running: "#60a5fa", done: "#34d399", failed: "#f87171", queued: "#9ca3af" };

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

export class DemoProvider implements AIProvider {
  readonly name = "astral-demo";
  private ticks = 0;

  private respond(config: AIRequestConfig): { text: string; toolCalls: JsonToolCall[] } {
    const last = config.messages[config.messages.length - 1];
    if (!last) return { text: "", toolCalls: [] };
    if (last.role === "tool") {
      if (last.content.startsWith("Error")) return { text: `That failed: ${last.content}`, toolCalls: [] };
      if (last.content.startsWith("Updated data")) return { text: "Refreshed.", toolCalls: [] };
      return { text: "Done — it's live above. Click a row to select it, or pin it to keep it beside the chat.", toolCalls: [] };
    }
    const text = last.content.toLowerCase();
    if (text.startsWith("[ui event]")) {
      if (text.includes('"refresh"')) {
        this.ticks += 1;
        return { text: "", toolCalls: [call("SetAppData", { name: "ExperimentTree", data: JSON.stringify(experimentData(this.ticks)) })] };
      }
      return { text: "lr=3e-4 is the only branch of the sweep still improving; lr=1e-3 diverged in the first epoch.", toolCalls: [] };
    }
    if (/experiment|tree|runs/.test(text)) {
      return {
        text: "",
        toolCalls: [call("RenderApp", {
          name: "ExperimentTree",
          source: EXPERIMENT_TREE_SOURCE,
          data: JSON.stringify(experimentData(this.ticks)),
          description: "Tree of running experiments with status and latest metric",
        })],
      };
    }
    return { text: 'This is demo mode (no model attached). Try: "show me a tree of all the experiments we are running".', toolCalls: [] };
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
