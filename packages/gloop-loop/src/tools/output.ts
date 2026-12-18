/**
 * Tool output capping — one policy for every tool, applied by the
 * interpreter at the tool boundary (see `LoopConfig.maxToolOutputChars`).
 */

/** Default cap on a tool result as the model sees it, in characters. */
export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 50_000;

/**
 * Cap `text` at `max` characters, keeping the head and the tail (errors and
 * summaries tend to sit at the end of command output) with a marker in the
 * middle saying how much was dropped.  `max <= 0` (or a non-finite value)
 * returns `text` unchanged.
 */
export function truncateOutput(text: string, max: number): string {
  if (!(max > 0) || !Number.isFinite(max) || text.length <= max) return text;
  let head = Math.ceil(max / 2);
  let tail = max - head;
  // Never cut a surrogate pair in half: a lone surrogate is invalid UTF-16
  // and would reach the model (and the JSON request body) as garbage.
  if (isHigh(text.charCodeAt(head - 1))) head--;
  if (tail > 0 && isLow(text.charCodeAt(text.length - tail))) tail--;
  const omitted = text.length - head - tail;
  return (
    text.slice(0, head) +
    `\n… [${omitted} characters omitted — output capped at ${max}; narrow the command or read a range] …\n` +
    (tail > 0 ? text.slice(text.length - tail) : "")
  );
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** A loader and its declarations share one budget, including the separator.
 * Reserve space for both the actual response and the method list. */
export function toolOutput(text: string, cap: number, loaded?: string): string {
  if (!loaded) return truncateOutput(text, cap);
  const label = "\n\nLoaded SDK methods:\n";
  if (!(cap > 0) || !Number.isFinite(cap) || text.length + label.length + loaded.length <= cap) {
    return text + label + loaded;
  }
  const available = Math.floor(cap) - label.length;
  if (available < 2) return prefix(text, Math.floor(cap));
  const resultBudget = Math.max(Math.ceil(available / 2), available - loaded.length);
  const result = prefix(text, resultBudget);
  return result + label + prefix(loaded, available - result.length);
}

function prefix(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  const end = limit > 1 && isHigh(text.charCodeAt(limit - 2)) ? limit - 2 : limit - 1;
  return text.slice(0, end) + "…";
}
