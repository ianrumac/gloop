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

// Geist ships inside the native window; on the web it is used when
// installed and otherwise falls through to the system UI face.
const SANS = "Geist, Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
const MONO = "'Geist Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace";

export const PRESETS: Record<string, Theme> = {
  // Warm graphite with a single apricot accent; neutral bubbles.
  graphite: {
    name: "graphite", bg: "#0f0f0e", panel: "#181816", border: "#2b2a27",
    text: "#ecebe6", textDim: "#a8a69d", textMuted: "#6f6d65",
    accent: "#f0b072", accentFill: "#f0b072", accentText: "#1c1408", accentSoft: "#2a2218", accentBorder: "#4d3a26",
    userBubble: "#262521", userText: "#f4f3ee", danger: "#ef6b5b", radius: 10, font: SANS, mono: MONO,
  },
  // Off-white paper, ink text, one deep green accent.
  paper: {
    name: "paper", bg: "#f7f6f2", panel: "#ffffff", border: "#e3e0d8",
    text: "#1d1c1a", textDim: "#5f5c55", textMuted: "#9a968c",
    accent: "#1f6f5c", accentFill: "#1f6f5c", accentText: "#ffffff", accentSoft: "#e4f0ec", accentBorder: "#b9d8cf",
    userBubble: "#1d1c1a", userText: "#f7f6f2", danger: "#c2412d", radius: 10, font: SANS, mono: MONO,
  },
  // Deep blue-black with a cool sky accent.
  midnight: {
    name: "midnight", bg: "#0b0e13", panel: "#12161d", border: "#222a35",
    text: "#e6ebf2", textDim: "#98a4b3", textMuted: "#5f6b7a",
    accent: "#7cc0f5", accentFill: "#7cc0f5", accentText: "#06121c", accentSoft: "#14222f", accentBorder: "#25405a",
    userBubble: "#1a2230", userText: "#e6ebf2", danger: "#f0766a", radius: 10, font: SANS, mono: MONO,
  },
  terminal: {
    name: "terminal", bg: "#050605", panel: "#0b0d0b", border: "#1c2a1f",
    text: "#b8e3c0", textDim: "#7fb08a", textMuted: "#4a6b52",
    accent: "#8ff0a4", accentFill: "#8ff0a4", accentText: "#04120a", accentSoft: "#0f2416", accentBorder: "#1f4a2c",
    userBubble: "#0f2416", userText: "#c9f2d1", danger: "#f0766a", radius: 2, font: MONO, mono: MONO,
  },
};

export const DEFAULT_THEME: Theme = PRESETS.graphite!;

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
