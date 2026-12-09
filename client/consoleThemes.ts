import type { ConsoleThemeId } from "../shared/contracts";
import type { Colors } from "./theme";

/** Five heat levels, idle to busiest. */
export type HeatmapScale = readonly [string, string, string, string, string];

/**
 * The console screen's own look. It never registers a Paseo theme: dialogs keep the host colors,
 * everything drawn on the console canvas reads these tokens.
 */
export interface ConsoleVisualTheme {
  readonly id: ConsoleThemeId;
  readonly isDark: boolean;
  readonly colors: Colors;
  /** Inset cells, table header bands and segmented-control wells inside a card. */
  readonly subtleSurface: string;
  /** Border for hovered and selected controls. */
  readonly borderStrong: string;
  /** One hue from idle to busiest. */
  readonly heatmapScale: HeatmapScale;
  /** Muted categorical colors for per-model and per-account share bars. */
  readonly seriesPalette: readonly string[];
  /** Light themes lift cards with a faint physical shadow; dark themes rely on surface steps and hairlines. */
  readonly cardShadow: { readonly color: string; readonly opacity: number; readonly radius: number; readonly offsetY: number } | null;
}

export type StaticConsoleThemeId = Exclude<ConsoleThemeId, "host">;

const DAYLIGHT_SHADOW = { color: "#0F172A", opacity: 0.04, radius: 10, offsetY: 2 } as const;

export const CONSOLE_THEMES: Readonly<Record<StaticConsoleThemeId, ConsoleVisualTheme>> = {
  obsidian: {
    id: "obsidian",
    isDark: true,
    colors: {
      surface0: "#0A0B0E",
      surface1: "#111318",
      surface2: "#181B22",
      border: "rgba(255, 255, 255, 0.08)",
      foreground: "#F3F4F6",
      foregroundMuted: "#8B929E",
      accent: "#6366F1",
      accentForeground: "#FFFFFF",
      statusSuccess: "#10B981",
      statusWarning: "#F59E0B",
      statusDanger: "#EF4444",
    },
    subtleSurface: "#14171D",
    borderStrong: "rgba(255, 255, 255, 0.16)",
    heatmapScale: ["rgba(255, 255, 255, 0.05)", "#252850", "#3B3F8C", "#5458D6", "#818CF8"],
    seriesPalette: ["#6366F1", "#3B82F6", "#14B8A6", "#8B5CF6", "#F59E0B", "#EC4899"],
    cardShadow: null,
  },
  slate: {
    id: "slate",
    isDark: true,
    colors: {
      surface0: "#0D1117",
      surface1: "#151B23",
      surface2: "#1C2430",
      border: "rgba(240, 246, 252, 0.09)",
      foreground: "#E6EDF3",
      foregroundMuted: "#848D97",
      accent: "#3B82F6",
      accentForeground: "#FFFFFF",
      statusSuccess: "#2EA043",
      statusWarning: "#D29922",
      statusDanger: "#F85149",
    },
    subtleSurface: "#18202B",
    borderStrong: "rgba(240, 246, 252, 0.18)",
    heatmapScale: ["rgba(240, 246, 252, 0.05)", "#132F4C", "#1D4ED8", "#3B82F6", "#7DD3FC"],
    seriesPalette: ["#3B82F6", "#0EA5E9", "#6366F1", "#10B981", "#A855F7", "#F59E0B"],
    cardShadow: null,
  },
  "graphite-teal": {
    id: "graphite-teal",
    isDark: true,
    colors: {
      surface0: "#0B0D0D",
      surface1: "#121615",
      surface2: "#191F1E",
      border: "rgba(255, 255, 255, 0.08)",
      foreground: "#EDEDED",
      foregroundMuted: "#87928F",
      accent: "#10B981",
      accentForeground: "#041E13",
      statusSuccess: "#10B981",
      statusWarning: "#F59E0B",
      statusDanger: "#EF4444",
    },
    subtleSurface: "#151A19",
    borderStrong: "rgba(255, 255, 255, 0.16)",
    heatmapScale: ["rgba(255, 255, 255, 0.05)", "#0D382B", "#047857", "#10B981", "#6EE7B7"],
    seriesPalette: ["#10B981", "#0EA5E9", "#6366F1", "#14B8A6", "#F59E0B", "#8B5CF6"],
    cardShadow: null,
  },
  daylight: {
    id: "daylight",
    isDark: false,
    colors: {
      surface0: "#F6F8FA",
      surface1: "#FFFFFF",
      surface2: "#EEF1F6",
      border: "#E2E8F0",
      foreground: "#0F172A",
      foregroundMuted: "#64748B",
      accent: "#2563EB",
      accentForeground: "#FFFFFF",
      statusSuccess: "#059669",
      statusWarning: "#D97706",
      statusDanger: "#DC2626",
    },
    subtleSurface: "#F8FAFC",
    borderStrong: "#CBD5E1",
    heatmapScale: ["#EBEDF0", "#BFDBFE", "#60A5FA", "#2563EB", "#1E40AF"],
    seriesPalette: ["#2563EB", "#4F46E5", "#0891B2", "#059669", "#7C3AED", "#D97706"],
    cardShadow: DAYLIGHT_SHADOW,
  },
};

/** RGBA channels of a #RGB, #RRGGBB(AA) or rgb()/rgba() color; null for other syntaxes. */
function parseColor(color: string): [number, number, number, number] | null {
  const value = color.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(value)?.[1];
  if (hex && (hex.length === 3 || hex.length === 6 || hex.length === 8)) {
    const full = hex.length === 3 ? hex.replace(/./g, (digit) => digit + digit) : hex;
    const alpha = full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1;
    return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16), alpha];
  }
  const parts = /^rgba?\(([^)]+)\)$/i.exec(value)?.[1]?.split(/[\s,/]+/).filter(Boolean).map(Number);
  if (parts && parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
    return [parts[0]!, parts[1]!, parts[2]!, Number.isFinite(parts[3]) ? parts[3]! : 1];
  }
  return null;
}

/**
 * `color` at the given opacity. Same result as theme.ts `tint`, kept here so this module stays free of
 * react-native and loads in node tests. An unreadable color is returned unchanged, as `tint` does.
 */
function alpha(color: string, amount: number): string {
  const parsed = parseColor(color);
  return parsed ? `rgba(${parsed[0]}, ${parsed[1]}, ${parsed[2]}, ${Math.max(0, Math.min(1, parsed[3] * amount))})` : color;
}

/** Relative luminance, 0 (black) to 1 (white); null when the color cannot be read. */
function luminance(color: string): number | null {
  const parsed = parseColor(color);
  if (!parsed) return null;
  const [r, g, b] = parsed.slice(0, 3).map((channel) => {
    const unit = Math.max(0, Math.min(255, channel)) / 255;
    return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/**
 * `color` with its HSL lightness raised `amount` of the way to white, hue and saturation kept, as opaque
 * hex. An unreadable color is returned unchanged.
 */
function brighten(color: string, amount: number): string {
  const parsed = parseColor(color);
  if (!parsed) return color;
  const [r, g, b] = parsed.slice(0, 3).map((channel) => Math.max(0, Math.min(255, channel)) / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const delta = max - min;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  const hue =
    delta === 0 ? 0 : max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  const next = lightness + (1 - lightness) * Math.max(0, Math.min(1, amount));
  const chroma = (1 - Math.abs(2 * next - 1)) * saturation;
  const x = chroma * (1 - Math.abs((hue % 2) - 1));
  const [r1, g1, b1] =
    hue < 1 ? [chroma, x, 0] : hue < 2 ? [x, chroma, 0] : hue < 3 ? [0, chroma, x] : hue < 4 ? [0, x, chroma] : hue < 5 ? [x, 0, chroma] : [chroma, 0, x];
  const offset = next - chroma / 2;
  return `#${[r1, g1, b1].map((channel) => Math.round((channel + offset) * 255).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

let hostTheme: { readonly key: string; readonly theme: ConsoleVisualTheme } | null = null;

/** "Follow Paseo": the host's own palette, with the console-only tokens derived from it. */
function followHost(hostColors: Colors): ConsoleVisualTheme {
  const key = Object.values(hostColors).join("|");
  if (hostTheme?.key === key) return hostTheme.theme;
  // A surface color the parser cannot read (hsl(), named colors) keeps the dark treatment Paseo ships by default.
  const isDark = (luminance(hostColors.surface0) ?? 0) < 0.4;
  const base = isDark ? CONSOLE_THEMES.obsidian : CONSOLE_THEMES.daylight;
  const climbsPastAccent = isDark && (luminance(hostColors.accent) ?? 1) < 0.2;
  const theme: ConsoleVisualTheme = {
    id: "host",
    isDark,
    colors: hostColors,
    subtleSurface: alpha(hostColors.foreground, isDark ? 0.03 : 0.025),
    borderStrong: alpha(hostColors.foreground, isDark ? 0.18 : 0.2),
    // Scales end on the accent. A deep accent on a dark canvas would end too dim (Paseo's #20744A on
    // #1E2120 is under 3:1), so there the scale climbs past it to lighter shades of its hue, as the static
    // dark themes do, keeping the busiest days the brightest cells.
    heatmapScale: climbsPastAccent
      ? [
          alpha(hostColors.foreground, 0.06),
          alpha(hostColors.accent, 0.4),
          hostColors.accent,
          brighten(hostColors.accent, 0.2),
          brighten(hostColors.accent, 0.42),
        ]
      : [
          alpha(hostColors.foreground, isDark ? 0.06 : 0.07),
          alpha(hostColors.accent, 0.28),
          alpha(hostColors.accent, 0.5),
          alpha(hostColors.accent, 0.75),
          hostColors.accent,
        ],
    seriesPalette: [hostColors.accent, ...base.seriesPalette.slice(1)],
    cardShadow: base.cardShadow,
  };
  hostTheme = { key, theme };
  return theme;
}

/** The look for a stored theme choice; "host" follows Paseo's current palette. */
export function resolveConsoleTheme(id: ConsoleThemeId, hostColors: Colors): ConsoleVisualTheme {
  return id === "host" ? followHost(hostColors) : CONSOLE_THEMES[id];
}
