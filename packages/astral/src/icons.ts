/**
 * The shell's icons: 24×24 stroke paths, served to clients as Hypen
 * resources (`Icon(@resources.plus)`).  A neutral grey that reads on both
 * dark and light themes, since an SVG resource cannot follow the theme.
 */

const icon = (d: string, stroke = "#8f8d85") =>
  `<svg viewBox="0 0 24 24"><path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const PATHS = {
  plus: "M12 5V19M5 12H19",
  folder: "M3 7A2 2 0 0 1 5 5H9L11 7H19A2 2 0 0 1 21 9V17A2 2 0 0 1 19 19H5A2 2 0 0 1 3 17Z",
  chevronDown: "M6 9L12 15L18 9",
  chevronRight: "M9 6L15 12L9 18",
  mic: "M12 3A3 3 0 0 0 9 6V12A3 3 0 0 0 15 12V6A3 3 0 0 0 12 3M5 11A7 7 0 0 0 19 11M12 18V21",
  wave: "M4 10V14M8 6V18M12 3V21M16 7V17M20 10V14",
  settings: "M4 6H14M18 6H20M4 12H8M12 12H20M4 18H13M17 18H20M16 4V8M10 10V14M15 16V20",
  stop: "M7 7H17V17H7Z",
  close: "M6 6L18 18M18 6L6 18",
  pin: "M9 4H15L14 10L17 13H7L10 10ZM12 13V20",
  check: "M5 12L10 17L19 7",
  alert: "M12 8V13M12 16.5V17M4 19L12 5L20 19Z",
  terminal: "M5 8L9 12L5 16M12 16H19",
  app: "M4 5H20V19H4ZM4 9H20M8 5V9",
  message: "M5 5H19V15H11L7 19V15H5Z",
  trash: "M5 7H19M9 7V5H15V7M7 7L8 19H16L17 7",
  file: "M7 3H14L18 7V21H7ZM14 3V7H18",
  search: "M17 10A7 7 0 1 1 3 10A7 7 0 1 1 17 10M15 15L21 21",
  refresh: "M20 11A8 8 0 0 0 5.5 7L4 8.5M4 4V8.5H8.5M4 13A8 8 0 0 0 18.5 17L20 15.5M20 20V15.5H15.5",
  play: "M8 5V19L19 12Z",
  clock: "M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12M12 7V12L15 14",
  branch: "M7 4V20M7 8A8 8 0 0 0 17 14M17 6A2 2 0 1 1 17 10A2 2 0 1 1 17 6",
  panel: "M4 5H20V19H4ZM9.5 5V19",
  chat: "M4 5H20V16H12L8 20V16H4Z",
  arrowRight: "M5 12H19M13 6L19 12L13 18",
  resize: "M4 12H20M8 8L4 12L8 16M16 8L20 12L16 16",
  corner: "M20 10L10 20M20 16L16 20",
  grip: "M9 6V6.01M15 6V6.01M9 12V12.01M15 12V12.01M9 18V18.01M15 18V18.01",
  minus: "M5 12H19",
  square: "M6 6H18V18H6Z",
  key: "M15 9A3 3 0 1 1 9 9A3 3 0 1 1 15 9M12 12V20M12 16H15M12 19H14",
  download: "M12 4V15M7 10L12 15L17 10M5 20H19",
  cpu: "M7 7H17V17H7ZM10 3V7M14 3V7M10 17V21M14 17V21M3 10H7M3 14H7M17 10H21M17 14H21",
  sparkle: "M12 3L14 10L21 12L14 14L12 21L10 14L3 12L10 10Z",
} as const;

export const ICONS: Record<string, string> = Object.fromEntries(
  Object.entries(PATHS).map(([name, d]) => [name, icon(d)]),
);

export const ICON_NAMES = Object.keys(PATHS);
