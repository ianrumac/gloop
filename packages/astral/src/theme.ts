/**
 * The theme: a flat set of tokens in `@state.theme`.  The shell and every
 * app bind to them instead of literal colours, so setting the theme
 * restyles everything on screen at once — live, with no reload and no
 * render agent.
 */

export interface Theme {
  /** Name of the preset this started from, or "custom". */
  name: string;
  bg: string;
  panel: string;
  border: string;
  text: string;
  textDim: string;
  textMuted: string;
  accent: string;
  /** Background of primary buttons. */
  accentFill: string;
  /** Text on `accentFill`. */
  accentText: string;
  /** Tinted background: chips, selected rows, secondary buttons. */
  accentSoft: string;
  accentBorder: string;
  userBubble: string;
  userText: string;
  danger: string;
  /** Corner radius of cards, bubbles and inputs, in px. */
  radius: number;
  font: string;
  mono: string;
}

const SANS = "Inter, system-ui, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

export const PRESETS: Record<string, Theme> = {
  midnight: {
    name: "midnight", bg: "#0a0c12", panel: "#12151d", border: "#262b38",
    text: "#e5e7eb", textDim: "#9ca3af", textMuted: "#6b7280",
    accent: "#a78bfa", accentFill: "#6d28d9", accentText: "#ffffff", accentSoft: "#1e1b4b", accentBorder: "#3730a3",
    userBubble: "#312e81", userText: "#f3f4f6", danger: "#f87171", radius: 12, font: SANS, mono: MONO,
  },
  paper: {
    name: "paper", bg: "#faf9f6", panel: "#ffffff", border: "#e4e1d9",
    text: "#1c1917", textDim: "#57534e", textMuted: "#a8a29e",
    accent: "#b45309", accentFill: "#b45309", accentText: "#ffffff", accentSoft: "#fef3c7", accentBorder: "#fcd34d",
    userBubble: "#1c1917", userText: "#faf9f6", danger: "#dc2626", radius: 8, font: "Georgia, 'Times New Roman', serif", mono: MONO,
  },
  terminal: {
    name: "terminal", bg: "#000000", panel: "#050805", border: "#14532d",
    text: "#4ade80", textDim: "#22c55e", textMuted: "#166534",
    accent: "#86efac", accentFill: "#16a34a", accentText: "#000000", accentSoft: "#052e16", accentBorder: "#15803d",
    userBubble: "#052e16", userText: "#86efac", danger: "#f87171", radius: 0, font: MONO, mono: MONO,
  },
};

export const DEFAULT_THEME: Theme = PRESETS.midnight!;

export const THEME_TOKENS = Object.keys(DEFAULT_THEME).filter((k) => k !== "name") as (keyof Theme)[];

/**
 * Resolve what the agent asked for — a preset name, or tokens to change —
 * against the current theme.  Unknown tokens and unusable values are
 * errors rather than silently dropped: a typo should not look like success.
 */
export function resolveTheme(current: Theme, request: unknown): { theme: Theme } | { error: string } {
  if (typeof request === "string") {
    const preset = PRESETS[request.trim().toLowerCase()];
    if (!preset) return { error: `no preset "${request}" — presets: ${Object.keys(PRESETS).join(", ")}` };
    return { theme: { ...preset } };
  }
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    return { error: "pass a preset name or an object of tokens" };
  }
  const input = request as Record<string, unknown>;
  let base = current;
  if (typeof input.name === "string" && PRESETS[input.name.toLowerCase()]) base = PRESETS[input.name.toLowerCase()]!;
  const next: Record<string, unknown> = { ...base };
  let changed = false;
  for (const [key, value] of Object.entries(input)) {
    if (key === "name") continue;
    if (!(THEME_TOKENS as string[]).includes(key)) {
      return { error: `unknown token "${key}" — tokens: ${THEME_TOKENS.join(", ")}` };
    }
    if (key === "radius") {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || n > 64) return { error: "radius must be a number of px between 0 and 64" };
      next.radius = n;
    } else {
      // Values end up in style properties; keep them to plain CSS values.
      if (typeof value !== "string" || value.length === 0 || value.length > 120 || /[;{}<>]/.test(value)) {
        return { error: `${key} must be a CSS value such as "#1c1917"` };
      }
      next[key] = value;
    }
    changed = true;
  }
  if (changed) next.name = base === current && current.name !== "custom" ? `${current.name}*` : next.name;
  return { theme: next as unknown as Theme };
}
