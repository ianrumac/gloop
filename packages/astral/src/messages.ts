/**
 * What a conversation is made of, as the shell renders it.
 *
 * Every message carries every field (templates bind to them all); which
 * ones mean something depends on `kind`:
 *
 *   user       text
 *   assistant  text, and `blocks` — the text split into paragraphs, headings,
 *              list items and code for display
 *   steps      one run of tool calls: `steps`, a one-line `text` summary,
 *              `state` of the run, `open` when the user expanded it
 *   app        `app`: the saved app mounted here, inline in the conversation
 *   ref        `app`: a one-line pointer to an app that is open in the canvas
 *   error      text
 *   note       text — a quiet line (interrupted, no reply)
 */

export type MessageKind = "user" | "assistant" | "steps" | "app" | "ref" | "error" | "note";
export type StepState = "running" | "ok" | "failed";

export interface Block {
  id: string;
  type: "p" | "h" | "li" | "code" | "quote";
  text: string;
}

export interface Step {
  id: string;
  label: string;
  state: StepState;
  /** A call made from inside a code run. */
  nested: boolean;
}

export interface Message {
  id: string;
  kind: MessageKind;
  text: string;
  app: string;
  blocks: Block[];
  steps: Step[];
  state: StepState | "";
  open: boolean;
}

export function message(id: string, kind: MessageKind, text = "", app = ""): Message {
  return { id, kind, text, app, blocks: kind === "assistant" ? toBlocks(text) : [], steps: [], state: "", open: false };
}

/** Inline markdown the UI cannot style is reduced to its words. */
function inline(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

/**
 * Split markdown into display blocks.  Deliberately small: models write
 * paragraphs, headings, lists and fenced code, and that is what is handled.
 * Called on every streamed chunk, so an unterminated fence is still code.
 */
export function toBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const add = (type: Block["type"], body: string) => {
    if (body.trim() === "" && type !== "code") return;
    blocks.push({ id: `b${blocks.length}`, type, text: type === "code" ? body.replace(/\s+$/, "") : body });
  };
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) add("p", inline(paragraph.join(" ")));
    paragraph = [];
  };
  let code: string[] | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (code) {
      if (/^\s*```/.test(line)) { add("code", code.join("\n")); code = null; }
      else code.push(raw);
      continue;
    }
    if (/^\s*```/.test(line)) { flush(); code = []; continue; }
    if (line.trim() === "") { flush(); continue; }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) { flush(); add("h", inline(heading[1]!)); continue; }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) { flush(); add("li", inline(item[1]!)); continue; }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) { flush(); add("quote", inline(quote[1]!)); continue; }
    paragraph.push(line.trim());
  }
  if (code) add("code", code.join("\n"));
  flush();
  return blocks;
}

/** "Ran 3 steps" — the collapsed line for a finished run of tool calls. */
export function summarizeSteps(steps: Step[]): string {
  const failed = steps.filter((s) => s.state === "failed").length;
  const running = steps.find((s) => s.state === "running");
  if (running) return running.label;
  const count = `${steps.length} step${steps.length === 1 ? "" : "s"}`;
  return failed ? `${count} · ${failed} failed` : count;
}

export function stepsState(steps: Step[]): StepState {
  if (steps.some((s) => s.state === "running")) return "running";
  // A failed call inside a code run that went on to succeed is not a failed run.
  const top = steps.filter((s) => !s.nested);
  return (top.length ? top : steps).some((s) => s.state === "failed") ? "failed" : "ok";
}
