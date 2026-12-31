import React, { createContext, useState, useContext, useCallback, useEffect, useMemo, useRef } from 'react';
import { api } from '../lib/api';

export type ThemeMode = 'dark' | 'gray' | 'light' | 'custom';

export type ChatMaxWidth = number | 'full';

/**
 * Typography and chat layout preferences. Applied in every theme mode.
 */
export interface AppearanceSettings {
  /** UI and chat font family, applied through --font-sans. Code stays on --font-mono. */
  fontFamily: string;
  /** Font for the prompt box you type into (DFO fork), via --dfo-prompt-font. */
  promptFontFamily: string;
  /** Font for your sent messages. Empty = the chat font. */
  userFontFamily: string;
  /** Font for Claude's replies. Empty = the chat font. */
  assistantFontFamily: string;
  /** Text colors (hex). Empty = the theme's normal text color. */
  promptTextColor: string;
  userTextColor: string;
  assistantTextColor: string;
  /** Soft shadow (light themes) or glow (dark themes) around message boxes. */
  messageDepth: boolean;
  /** DFO fork (12.30.26): Codex chat colors (hex). Empty = automatic: the
   *  accent and your messages take the Claude color turned green, replies and
   *  the prompt box match Claude's. */
  codexAccentColor: string;
  codexUserTextColor: string;
  codexAssistantTextColor: string;
  codexPromptTextColor: string;
  /** DFO fork: show the cost, time and turns line under replies. Off by default. */
  showReplyStats: boolean;
  /** Chat text size in px (16 = 100%). Scales only the chat messages, via --dfo-chat-zoom. */
  fontSize: number;
  /** Max width of the chat column in px, or 'full'. Exposed as --dfo-chat-max-width. */
  chatMaxWidth: ChatMaxWidth;
  /** Space between chat messages in px. Exposed as --dfo-message-gap. */
  messageGap: number;
  /** DFO fork: retro pixel video game HUD over the whole app (data-hud on <html>). Chat text keeps its font. */
  hudMode: boolean;
}

export interface CustomThemeColors {
  background: string;
  foreground: string;
  card: string;
  cardForeground: string;
  primary: string;
  primaryForeground: string;
  secondary: string;
  secondaryForeground: string;
  muted: string;
  mutedForeground: string;
  accent: string;
  accentForeground: string;
  destructive: string;
  destructiveForeground: string;
  border: string;
  input: string;
  ring: string;
}

/** A named palette the user saved. Lives in its own setting, so presets and modes never touch it. */
export interface SavedTheme {
  id: string;
  name: string;
  colors: CustomThemeColors;
}

interface ThemeContextType {
  theme: ThemeMode;
  customColors: CustomThemeColors;
  appearance: AppearanceSettings;
  /** Named palettes saved by the user, oldest first. */
  savedThemes: SavedTheme[];
  /** True when the active palette is light (the built-in light theme or a light custom palette). */
  isLightTheme: boolean;
  setTheme: (theme: ThemeMode) => Promise<void>;
  /** Applies color changes live. React state and storage are committed after a short pause. */
  setCustomColors: (colors: Partial<CustomThemeColors>) => Promise<void>;
  /** Replaces every custom color at once and switches to the custom theme. */
  applyColorPreset: (colors: CustomThemeColors) => Promise<void>;
  /** Saves the current custom palette under a name. Returns the new theme, or null if the name is empty. */
  saveCurrentAsTheme: (name: string) => SavedTheme | null;
  /** Applies a saved theme's palette and switches to the custom theme. */
  applySavedTheme: (id: string) => Promise<void>;
  renameSavedTheme: (id: string, name: string) => void;
  deleteSavedTheme: (id: string) => void;
  /** Applies typography and layout changes live. Committed after a short pause. */
  setAppearance: (patch: Partial<AppearanceSettings>) => void;
  /** Restores theme mode, custom colors, and appearance to their defaults. */
  resetToDefaults: () => Promise<void>;
  isLoading: boolean;
}

/** DFO fork: oklch hue for Codex chats' green (Claude chats keep the theme's own hue) */
const CODEX_HUE = 150;

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

const THEME_STORAGE_KEY = 'theme_preference';
const CUSTOM_COLORS_STORAGE_KEY = 'theme_custom_colors';
const APPEARANCE_STORAGE_KEY = 'theme_appearance';
const SAVED_THEMES_STORAGE_KEY = 'theme_saved_themes';
const MAX_SAVED_THEMES = 50;
const MAX_THEME_NAME_LENGTH = 40;
/** Prefix api.saveSetting uses for its synchronous localStorage mirror. */
const LOCAL_MIRROR_PREFIX = 'app_setting:';
/**
 * Flat snapshot of the CSS we applied last. public/theme-boot.js replays it
 * from <head> before the bundle loads, so the window never paints the default theme.
 */
const BOOT_SNAPSHOT_KEY = 'opcode_theme_boot';
/** Live edits (color drags, sliders) commit to React state and storage after this pause. */
const COMMIT_DELAY_MS = 250;

export const DEFAULT_THEME: ThemeMode = 'gray';
export const DEFAULT_FONT_FAMILY = 'Inter';
export const DEFAULT_PROMPT_FONT_FAMILY = 'Inter';
export const FONT_SIZE_RANGE = { min: 13, max: 32, default: 16 };
export const CHAT_WIDTH_RANGE = { min: 640, max: 1400, default: 1152 };
export const MESSAGE_GAP_RANGE = { min: 0, max: 48, default: 16 };

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  fontFamily: DEFAULT_FONT_FAMILY,
  promptFontFamily: DEFAULT_PROMPT_FONT_FAMILY,
  userFontFamily: '',
  assistantFontFamily: '',
  promptTextColor: '',
  userTextColor: '',
  assistantTextColor: '',
  messageDepth: true,
  codexAccentColor: '',
  codexUserTextColor: '',
  codexAssistantTextColor: '',
  codexPromptTextColor: '',
  showReplyStats: false,
  fontSize: FONT_SIZE_RANGE.default,
  chatMaxWidth: CHAT_WIDTH_RANGE.default,
  messageGap: MESSAGE_GAP_RANGE.default,
  hudMode: false,
};

export interface ThemePreset {
  id: string;
  name: string;
  description: string;
  colors: CustomThemeColors;
}

/**
 * Preset palettes. Every text/background pair clears WCAG AA (4.5:1), including
 * muted text on cards and hover surfaces.
 */
export const THEME_PRESETS: ThemePreset[] = [
  {
    id: 'midnight',
    name: 'Midnight',
    description: 'Deep dark, cool neutral',
    colors: {
      background: '#0e1013', foreground: '#e8eaed',
      card: '#15181c', cardForeground: '#e8eaed',
      primary: '#e8eaed', primaryForeground: '#0e1013',
      secondary: '#1c2026', secondaryForeground: '#e8eaed',
      muted: '#1c2026', mutedForeground: '#9ba3ae',
      accent: '#232830', accentForeground: '#e8eaed',
      destructive: '#f07178', destructiveForeground: '#0e1013',
      border: '#2a3038', input: '#333a44', ring: '#7d8794',
    },
  },
  {
    id: 'graphite',
    name: 'Graphite',
    description: 'Softer dark, less glare',
    colors: {
      background: '#1f2125', foreground: '#e3e5e8',
      card: '#272a2f', cardForeground: '#e3e5e8',
      primary: '#e3e5e8', primaryForeground: '#1f2125',
      secondary: '#2f3238', secondaryForeground: '#e3e5e8',
      muted: '#2f3238', mutedForeground: '#a9afb8',
      accent: '#353940', accentForeground: '#e3e5e8',
      destructive: '#f2777c', destructiveForeground: '#1f2125',
      border: '#3a3e45', input: '#454a52', ring: '#858c96',
    },
  },
  {
    id: 'ember',
    name: 'Ember',
    description: 'Warm dark, amber accents',
    colors: {
      background: '#1c1916', foreground: '#ece4d8',
      card: '#24201c', cardForeground: '#ece4d8',
      primary: '#e8c08a', primaryForeground: '#1c1916',
      secondary: '#2d2823', secondaryForeground: '#ece4d8',
      muted: '#2d2823', mutedForeground: '#b3a796',
      accent: '#352f29', accentForeground: '#ece4d8',
      destructive: '#ef7b6c', destructiveForeground: '#1c1916',
      border: '#3b342d', input: '#463e36', ring: '#9c8c76',
    },
  },
  {
    id: 'high-contrast',
    name: 'High Contrast',
    description: 'Pure black, maximum legibility',
    colors: {
      background: '#000000', foreground: '#ffffff',
      card: '#0b0b0b', cardForeground: '#ffffff',
      primary: '#ffffff', primaryForeground: '#000000',
      secondary: '#1a1a1a', secondaryForeground: '#ffffff',
      muted: '#1a1a1a', mutedForeground: '#d0d0d0',
      accent: '#262626', accentForeground: '#ffffff',
      destructive: '#ff7a7a', destructiveForeground: '#000000',
      border: '#6b6b6b', input: '#808080', ring: '#ffffff',
    },
  },
  {
    id: 'daylight',
    name: 'Daylight',
    description: 'Clean light, neutral gray',
    colors: {
      background: '#fbfbfc', foreground: '#1b1d21',
      card: '#f2f3f5', cardForeground: '#1b1d21',
      primary: '#1b1d21', primaryForeground: '#fbfbfc',
      secondary: '#e9ebee', secondaryForeground: '#1b1d21',
      muted: '#e9ebee', mutedForeground: '#555b66',
      accent: '#e3e6ea', accentForeground: '#1b1d21',
      destructive: '#c42b1c', destructiveForeground: '#ffffff',
      border: '#d8dbe0', input: '#c9cdd4', ring: '#6b7280',
    },
  },
  {
    id: 'paper',
    name: 'Paper',
    description: 'Warm cream, easy on the eyes',
    colors: {
      background: '#f6f1e7', foreground: '#2a251f',
      card: '#eee7da', cardForeground: '#2a251f',
      primary: '#2a251f', primaryForeground: '#f6f1e7',
      secondary: '#e7dfd0', secondaryForeground: '#2a251f',
      muted: '#e7dfd0', mutedForeground: '#625949',
      accent: '#e0d7c6', accentForeground: '#2a251f',
      destructive: '#a8321f', destructiveForeground: '#ffffff',
      border: '#d6ccba', input: '#cbbfaa', ring: '#8a7d68',
    },
  },
  {
    id: 'dracula',
    name: 'Dracula',
    description: 'Purple and pink on charcoal',
    colors: {
      background: '#282a36', foreground: '#f8f8f2',
      card: '#21222c', cardForeground: '#f8f8f2',
      primary: '#bd93f9', primaryForeground: '#282a36',
      secondary: '#343746', secondaryForeground: '#f8f8f2',
      muted: '#343746', mutedForeground: '#b6bedf',
      accent: '#44475a', accentForeground: '#f8f8f2',
      destructive: '#ff5555', destructiveForeground: '#282a36',
      border: '#44475a', input: '#525569', ring: '#bd93f9',
    },
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    description: 'Soft mauve on warm dark',
    colors: {
      background: '#1e1e2e', foreground: '#cdd6f4',
      card: '#181825', cardForeground: '#cdd6f4',
      primary: '#cba6f7', primaryForeground: '#1e1e2e',
      secondary: '#313244', secondaryForeground: '#cdd6f4',
      muted: '#313244', mutedForeground: '#bac2de',
      accent: '#45475a', accentForeground: '#cdd6f4',
      destructive: '#f38ba8', destructiveForeground: '#1e1e2e',
      border: '#45475a', input: '#585b70', ring: '#b4befe',
    },
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    description: 'Violet and blue after dark',
    colors: {
      background: '#1a1b26', foreground: '#c0caf5',
      card: '#16161e', cardForeground: '#c0caf5',
      primary: '#bb9af7', primaryForeground: '#1a1b26',
      secondary: '#292e42', secondaryForeground: '#c0caf5',
      muted: '#292e42', mutedForeground: '#a9b1d6',
      accent: '#3b4261', accentForeground: '#c0caf5',
      destructive: '#f7768e', destructiveForeground: '#1a1b26',
      border: '#3b4261', input: '#414868', ring: '#7aa2f7',
    },
  },
  {
    id: 'blood-moon',
    name: 'Blood Moon',
    description: 'Near black with crimson',
    colors: {
      background: '#0a0709', foreground: '#ece4e4',
      card: '#130c0e', cardForeground: '#ece4e4',
      primary: '#e5383b', primaryForeground: '#0a0709',
      secondary: '#1d1215', secondaryForeground: '#ece4e4',
      muted: '#1d1215', mutedForeground: '#b8a3a6',
      accent: '#2a171b', accentForeground: '#ece4e4',
      destructive: '#ff6b6b', destructiveForeground: '#0a0709',
      border: '#3a2024', input: '#4a2a2f', ring: '#e5383b',
    },
  },
];

/** Starting palette for the custom theme (same as the Midnight preset). */
export const DEFAULT_CUSTOM_COLORS: CustomThemeColors = { ...THEME_PRESETS[0].colors };

export const CUSTOM_COLOR_KEYS = Object.keys(DEFAULT_CUSTOM_COLORS) as (keyof CustomThemeColors)[];

/** cardForeground -> --color-card-foreground */
export const colorKeyToCssVar = (key: string): string =>
  `--color-${key.replace(/([A-Z])/g, '-$1').toLowerCase()}`;

// ---------------------------------------------------------------------------
// Color helpers
// ---------------------------------------------------------------------------

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

export const isHexColor = (value: string): boolean => HEX_RE.test(value.trim());

const normalizeHex = (value: string): string => {
  let hex = value.trim().slice(1).toLowerCase();
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return `#${hex}`;
};

const channelToHex = (v: number): string =>
  Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');

const linearToSrgb = (v: number): number =>
  v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.max(v, 0), 1 / 2.4) - 0.055;

const oklchToHex = (L: number, C: number, H: number): string => {
  const h = (H * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return `#${[r, g, bl].map((c) => channelToHex(linearToSrgb(c))).join('')}`;
};

let colorCanvas: CanvasRenderingContext2D | null | undefined;

/**
 * Converts a stored CSS color (hex, rgb, oklch, or a named color) to #rrggbb.
 * Returns null when the value is not a color the browser understands.
 */
export const toHexColor = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const v = value.trim();
  if (HEX_RE.test(v)) return normalizeHex(v);
  if (/^#[0-9a-f]{8}$/i.test(v)) return v.slice(0, 7).toLowerCase();

  const ok = v.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*(?:\/\s*[\d.]+%?\s*)?\)$/i);
  if (ok) {
    const L = parseFloat(ok[1]) / (ok[2] ? 100 : 1);
    return oklchToHex(L, parseFloat(ok[3]), parseFloat(ok[4]));
  }

  const rgb = v.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (rgb) return `#${[rgb[1], rgb[2], rgb[3]].map((n) => channelToHex(parseFloat(n) / 255)).join('')}`;

  // Named colors and anything else: let the browser normalize it.
  try {
    if (colorCanvas === undefined) colorCanvas = document.createElement('canvas').getContext('2d');
    if (!colorCanvas) return null;
    colorCanvas.fillStyle = '#000000';
    colorCanvas.fillStyle = v;
    const first = String(colorCanvas.fillStyle);
    colorCanvas.fillStyle = '#ffffff';
    colorCanvas.fillStyle = v;
    const second = String(colorCanvas.fillStyle);
    if (first !== second) return null; // invalid value, the sentinel survived
    return HEX_RE.test(first) ? normalizeHex(first) : null;
  } catch {
    return null;
  }
};

/** WCAG relative luminance (0 to 1) of a CSS color, or null if it cannot be parsed. */
export const relativeLuminance = (color: string): number | null => {
  const hex = toHexColor(color);
  if (!hex) return null;
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** WCAG contrast ratio between two colors (1 to 21), or null if either cannot be parsed. */
export const contrastRatio = (a: string, b: string): number | null => {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  if (la === null || lb === null) return null;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

const isLightPalette = (theme: ThemeMode, colors: CustomThemeColors): boolean => {
  if (theme === 'light') return true;
  if (theme !== 'custom') return false;
  return (relativeLuminance(colors.background) ?? 0) > 0.4;
};

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

const FALLBACK_SANS_STACK =
  '"Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, "Helvetica Neue", Arial, sans-serif';
const GENERIC_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded',
]);

/** Strips characters that could break out of a CSS font-family value. */
export const sanitizeFontName = (name: string): string =>
  name.replace(/["'`;{}()<>\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);

/** "Atkinson Hyperlegible, serif" -> '"Atkinson Hyperlegible", serif, <fallback stack>' */
export const buildFontStack = (family: string): string => {
  const names = family
    .split(',')
    .map(sanitizeFontName)
    .filter(Boolean)
    .map((n) => (GENERIC_FAMILIES.has(n.toLowerCase()) ? n.toLowerCase() : `"${n}"`));
  return [...names, FALLBACK_SANS_STACK].join(', ');
};

// ---------------------------------------------------------------------------
// Sanitizing saved values
// ---------------------------------------------------------------------------

const THEME_MODES: ThemeMode[] = ['dark', 'gray', 'light', 'custom'];

const parseTheme = (raw: string | null): ThemeMode =>
  raw && (THEME_MODES as string[]).includes(raw) ? (raw as ThemeMode) : DEFAULT_THEME;

const safeJson = (raw: string | null): unknown => {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/** Fills missing keys from the defaults and converts legacy oklch values to hex. */
const sanitizeColors = (raw: unknown): CustomThemeColors => {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out: CustomThemeColors = { ...DEFAULT_CUSTOM_COLORS };
  CUSTOM_COLOR_KEYS.forEach((key) => {
    const v = src[key];
    if (typeof v === 'string' && v.trim()) out[key] = toHexColor(v) ?? v.trim();
  });
  return out;
};

const clampInt = (v: unknown, range: { min: number; max: number; default: number }): number =>
  typeof v === 'number' && Number.isFinite(v)
    ? Math.min(range.max, Math.max(range.min, Math.round(v)))
    : range.default;

export const sanitizeThemeName = (name: string): string =>
  name.replace(/\s+/g, ' ').trim().slice(0, MAX_THEME_NAME_LENGTH);

/** Drops malformed entries and duplicate ids, clamps the list, and repairs each palette. */
const sanitizeSavedThemes = (raw: unknown): SavedTheme[] => {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SavedTheme[] = [];
  for (const item of raw) {
    if (out.length >= MAX_SAVED_THEMES) break;
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    const id = typeof t.id === 'string' ? t.id.trim().slice(0, 64) : '';
    const name = typeof t.name === 'string' ? sanitizeThemeName(t.name) : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name, colors: sanitizeColors(t.colors) });
  }
  return out;
};

const makeThemeId = (): string =>
  `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Optional font: '' (use the chat font) or a usable family name. */
const optionalFont = (v: unknown): string => {
  const f = typeof v === 'string' ? v.trim().slice(0, 200) : '';
  return f && buildFontStack(f) !== FALLBACK_SANS_STACK ? f : '';
};

/** Optional color: '' (theme default) or #rrggbb. */
const optionalColor = (v: unknown): string =>
  typeof v === 'string' && v.trim() ? toHexColor(v) ?? '' : '';

const sanitizeAppearance = (raw: unknown): AppearanceSettings => {
  const a = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const family = typeof a.fontFamily === 'string' ? a.fontFamily.trim().slice(0, 200) : '';
  const promptFamily =
    typeof a.promptFontFamily === 'string' ? a.promptFontFamily.trim().slice(0, 200) : '';
  return {
    fontFamily: family && buildFontStack(family) !== FALLBACK_SANS_STACK ? family : DEFAULT_FONT_FAMILY,
    promptFontFamily:
      promptFamily && buildFontStack(promptFamily) !== FALLBACK_SANS_STACK
        ? promptFamily
        : DEFAULT_PROMPT_FONT_FAMILY,
    userFontFamily: optionalFont(a.userFontFamily),
    assistantFontFamily: optionalFont(a.assistantFontFamily),
    promptTextColor: optionalColor(a.promptTextColor),
    userTextColor: optionalColor(a.userTextColor),
    assistantTextColor: optionalColor(a.assistantTextColor),
    messageDepth: a.messageDepth !== false,
    codexAccentColor: optionalColor(a.codexAccentColor),
    codexUserTextColor: optionalColor(a.codexUserTextColor),
    codexAssistantTextColor: optionalColor(a.codexAssistantTextColor),
    codexPromptTextColor: optionalColor(a.codexPromptTextColor),
    showReplyStats: a.showReplyStats === true,
    fontSize: clampInt(a.fontSize, FONT_SIZE_RANGE),
    chatMaxWidth: a.chatMaxWidth === 'full' ? 'full' : clampInt(a.chatMaxWidth, CHAT_WIDTH_RANGE),
    messageGap: clampInt(a.messageGap, MESSAGE_GAP_RANGE),
    hudMode: a.hudMode === true,
  };
};

// ---------------------------------------------------------------------------
// Applying to the document
// ---------------------------------------------------------------------------

interface DocumentStyle {
  themeClass: string;
  tone: 'light' | 'dark';
  /** DFO fork: HUD mode flag, mirrored to data-hud on <html>. */
  hud: boolean;
  /** CSS custom properties set inline on <html>. null means remove. */
  vars: Record<string, string | null>;
}

const THEME_CLASSES = THEME_MODES.map((m) => `theme-${m}`);

const computeDocumentStyle = (
  theme: ThemeMode,
  colors: CustomThemeColors,
  appearance: AppearanceSettings,
): DocumentStyle => {
  const light = isLightPalette(theme, colors);
  const custom = theme === 'custom';
  const vars: Record<string, string | null> = {};

  CUSTOM_COLOR_KEYS.forEach((key) => {
    vars[colorKeyToCssVar(key)] = custom ? colors[key] : null;
  });
  // Popovers and status greens are not separately editable; derive them for custom palettes.
  vars['--color-popover'] = custom ? colors.card : null;
  vars['--color-popover-foreground'] = custom ? colors.cardForeground : null;
  vars['--color-green-500'] = custom ? (light ? 'oklch(0.62 0.20 142)' : 'oklch(0.72 0.20 142)') : null;
  vars['--color-green-600'] = custom ? (light ? 'oklch(0.54 0.22 142)' : 'oklch(0.64 0.22 142)') : null;

  vars['--font-sans'] =
    appearance.fontFamily === DEFAULT_FONT_FAMILY ? null : buildFontStack(appearance.fontFamily);
  vars['--dfo-prompt-font'] = buildFontStack(appearance.promptFontFamily);
  // Per-part conversation fonts and colors (DFO, 11.21.26). null = theme default.
  vars['--dfo-user-font'] = appearance.userFontFamily ? buildFontStack(appearance.userFontFamily) : null;
  vars['--dfo-assistant-font'] = appearance.assistantFontFamily
    ? buildFontStack(appearance.assistantFontFamily)
    : null;
  vars['--dfo-prompt-text'] = appearance.promptTextColor || null;
  vars['--dfo-user-text'] = appearance.userTextColor || null;
  vars['--dfo-assistant-text'] = appearance.assistantTextColor || null;
  vars['--dfo-bubble-shadow'] = !appearance.messageDepth
    ? null
    : light
      ? '0 1px 3px rgba(0, 0, 0, 0.08), 0 2px 8px rgba(0, 0, 0, 0.05)'
      : '0 0 18px -6px color-mix(in srgb, var(--color-primary) 45%, transparent)';
  // DFO fork (12.30.26): Codex chats use the same colors turned green (same
  // lightness and strength, hue only). Applied by .dfo-engine-codex in styles.css.
  const codexPrimary = appearance.codexAccentColor || `oklch(from var(--color-primary) l c ${CODEX_HUE})`;
  vars['--dfo-codex-primary'] = codexPrimary;
  vars['--dfo-user-text-codex'] =
    appearance.codexUserTextColor ||
    (appearance.userTextColor ? `oklch(from ${appearance.userTextColor} l c ${CODEX_HUE})` : null);
  vars['--dfo-assistant-text-codex'] = appearance.codexAssistantTextColor || appearance.assistantTextColor || null;
  vars['--dfo-prompt-text-codex'] = appearance.codexPromptTextColor || appearance.promptTextColor || null;
  vars['--dfo-bubble-shadow-codex'] = !appearance.messageDepth
    ? null
    : light
      ? '0 1px 3px rgba(0, 0, 0, 0.08), 0 2px 8px rgba(0, 0, 0, 0.05)'
      : `0 0 18px -6px color-mix(in srgb, ${codexPrimary} 45%, transparent)`;
  // Chat-only scaling (11.21.26): the old whole-app root font size is cleared.
  vars['--dfo-base-font-size'] = null;
  vars['--dfo-chat-zoom'] = String(appearance.fontSize / FONT_SIZE_RANGE.default);
  vars['--dfo-chat-max-width'] =
    appearance.chatMaxWidth === 'full' ? '100%' : `${appearance.chatMaxWidth}px`;
  vars['--dfo-message-gap'] = `${appearance.messageGap}px`;

  return { themeClass: `theme-${theme}`, tone: light ? 'light' : 'dark', hud: appearance.hudMode, vars };
};

const applyDocumentStyle = (style: DocumentStyle): void => {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  THEME_CLASSES.forEach((c) => {
    if (c !== style.themeClass) root.classList.remove(c);
  });
  root.classList.add(style.themeClass);
  Object.entries(style.vars).forEach(([name, value]) => {
    if (value === null) root.style.removeProperty(name);
    else root.style.setProperty(name, value);
  });
  root.style.colorScheme = style.tone;
  root.dataset.themeTone = style.tone;
  if (style.hud) root.dataset.hud = 'on';
  else delete root.dataset.hud;
};

const writeBootSnapshot = (style: DocumentStyle): void => {
  try {
    const vars: Record<string, string> = {};
    Object.entries(style.vars).forEach(([name, value]) => {
      if (value !== null) vars[name] = value;
    });
    window.localStorage.setItem(
      BOOT_SNAPSHOT_KEY,
      JSON.stringify({ themeClass: style.themeClass, tone: style.tone, hud: style.hud, vars }),
    );
  } catch {
    // best effort; the module level apply below still runs before React renders
  }
};

const readLocalSetting = (key: string): string | null => {
  try {
    return window.localStorage.getItem(LOCAL_MIRROR_PREFIX + key);
  } catch {
    return null;
  }
};

interface ThemeState {
  theme: ThemeMode;
  colors: CustomThemeColors;
  appearance: AppearanceSettings;
}

/**
 * Read the saved theme from the synchronous localStorage mirror and apply it at
 * import time, before React renders anything. This (plus public/theme-boot.js)
 * is what keeps the default theme from flashing on startup.
 */
const INITIAL_STATE: ThemeState = (() => {
  const state: ThemeState = {
    theme: parseTheme(readLocalSetting(THEME_STORAGE_KEY)),
    colors: sanitizeColors(safeJson(readLocalSetting(CUSTOM_COLORS_STORAGE_KEY))),
    appearance: sanitizeAppearance(safeJson(readLocalSetting(APPEARANCE_STORAGE_KEY))),
  };
  try {
    const style = computeDocumentStyle(state.theme, state.colors, state.appearance);
    applyDocumentStyle(style);
    writeBootSnapshot(style);
  } catch (error) {
    console.error('Failed to apply saved theme on startup:', error);
  }
  return state;
})();

const INITIAL_SAVED_THEMES: SavedTheme[] = sanitizeSavedThemes(
  safeJson(readLocalSetting(SAVED_THEMES_STORAGE_KEY)),
);

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [theme, setThemeState] = useState<ThemeMode>(INITIAL_STATE.theme);
  const [customColors, setCustomColorsState] = useState<CustomThemeColors>(INITIAL_STATE.colors);
  const [appearance, setAppearanceState] = useState<AppearanceSettings>(INITIAL_STATE.appearance);
  const [savedThemes, setSavedThemesState] = useState<SavedTheme[]>(INITIAL_SAVED_THEMES);
  const [isLoading, setIsLoading] = useState(true);

  // Live values. DOM updates read these, so rapid edits never see stale closures,
  // and a color drag does not re-render every theme consumer on each tick.
  const themeRef = useRef<ThemeMode>(INITIAL_STATE.theme);
  const colorsRef = useRef<CustomThemeColors>(INITIAL_STATE.colors);
  const appearanceRef = useRef<AppearanceSettings>(INITIAL_STATE.appearance);
  const savedThemesRef = useRef<SavedTheme[]>(INITIAL_SAVED_THEMES);
  const savedTouched = useRef(false);
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSaved = useRef<Record<string, string>>({});

  const applyLive = useCallback((): DocumentStyle => {
    const style = computeDocumentStyle(themeRef.current, colorsRef.current, appearanceRef.current);
    applyDocumentStyle(style);
    return style;
  }, []);

  const persist = useCallback((key: string, value: string) => {
    if (lastSaved.current[key] === value) return;
    lastSaved.current[key] = value;
    // saveSetting writes the localStorage mirror synchronously, then the app_settings table.
    api.saveSetting(key, value).catch((error) => {
      delete lastSaved.current[key];
      console.error(`Failed to save ${key}:`, error);
    });
  }, []);

  const updateSavedThemes = useCallback((next: SavedTheme[]) => {
    savedTouched.current = true;
    savedThemesRef.current = next;
    setSavedThemesState(next);
    persist(SAVED_THEMES_STORAGE_KEY, JSON.stringify(next));
  }, [persist]);

  /** Push live values into React state, the boot snapshot, and persistent storage. */
  const commit = useCallback(() => {
    if (commitTimer.current) {
      clearTimeout(commitTimer.current);
      commitTimer.current = null;
    }
    writeBootSnapshot(applyLive());
    setThemeState(themeRef.current);
    setCustomColorsState(colorsRef.current);
    setAppearanceState(appearanceRef.current);
    persist(THEME_STORAGE_KEY, themeRef.current);
    persist(CUSTOM_COLORS_STORAGE_KEY, JSON.stringify(colorsRef.current));
    persist(APPEARANCE_STORAGE_KEY, JSON.stringify(appearanceRef.current));
  }, [applyLive, persist]);

  const scheduleCommit = useCallback(() => {
    if (commitTimer.current) clearTimeout(commitTimer.current);
    commitTimer.current = setTimeout(commit, COMMIT_DELAY_MS);
  }, [commit]);

  // Flush a pending edit if the window closes mid drag.
  useEffect(() => {
    const flush = () => {
      if (commitTimer.current) commit();
    };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      flush();
    };
  }, [commit]);

  // Confirm against persistent storage. The localStorage mirror normally already
  // matched (and was applied before first paint); this covers a cleared mirror,
  // where the values only exist in the app_settings table.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [savedTheme, savedColors, savedAppearance, savedList] = await Promise.all([
          api.getSetting(THEME_STORAGE_KEY),
          api.getSetting(CUSTOM_COLORS_STORAGE_KEY),
          api.getSetting(APPEARANCE_STORAGE_KEY),
          api.getSetting(SAVED_THEMES_STORAGE_KEY),
        ]);
        if (cancelled) return;

        if (!savedTouched.current) {
          const nextList = sanitizeSavedThemes(safeJson(savedList));
          if (JSON.stringify(nextList) !== JSON.stringify(savedThemesRef.current)) {
            savedThemesRef.current = nextList;
            setSavedThemesState(nextList);
          }
          lastSaved.current[SAVED_THEMES_STORAGE_KEY] = JSON.stringify(nextList);
        }
        if (commitTimer.current) return; // user already editing; keep their changes

        const nextTheme = parseTheme(savedTheme);
        const nextColors = sanitizeColors(safeJson(savedColors));
        const nextAppearance = sanitizeAppearance(safeJson(savedAppearance));
        const changed =
          nextTheme !== themeRef.current ||
          JSON.stringify(nextColors) !== JSON.stringify(colorsRef.current) ||
          JSON.stringify(nextAppearance) !== JSON.stringify(appearanceRef.current);
        if (!changed) return;

        themeRef.current = nextTheme;
        colorsRef.current = nextColors;
        appearanceRef.current = nextAppearance;
        writeBootSnapshot(applyLive());
        setThemeState(nextTheme);
        setCustomColorsState(nextColors);
        setAppearanceState(nextAppearance);
      } catch (error) {
        console.error('Failed to load theme settings:', error);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyLive]);

  const setTheme = useCallback(async (newTheme: ThemeMode) => {
    themeRef.current = newTheme;
    commit();
  }, [commit]);

  const setCustomColors = useCallback(async (colors: Partial<CustomThemeColors>) => {
    colorsRef.current = { ...colorsRef.current, ...colors };
    applyLive();
    scheduleCommit();
  }, [applyLive, scheduleCommit]);

  const applyColorPreset = useCallback(async (colors: CustomThemeColors) => {
    colorsRef.current = sanitizeColors(colors);
    themeRef.current = 'custom';
    commit();
  }, [commit]);

  const saveCurrentAsTheme = useCallback((name: string): SavedTheme | null => {
    const clean = sanitizeThemeName(name);
    if (!clean) return null;
    const entry: SavedTheme = { id: makeThemeId(), name: clean, colors: { ...colorsRef.current } };
    updateSavedThemes([...savedThemesRef.current, entry].slice(-MAX_SAVED_THEMES));
    return entry;
  }, [updateSavedThemes]);

  const applySavedTheme = useCallback(async (id: string) => {
    const found = savedThemesRef.current.find((t) => t.id === id);
    if (!found) return;
    colorsRef.current = sanitizeColors(found.colors);
    themeRef.current = 'custom';
    commit();
  }, [commit]);

  const renameSavedTheme = useCallback((id: string, name: string) => {
    const clean = sanitizeThemeName(name);
    if (!clean) return;
    updateSavedThemes(savedThemesRef.current.map((t) => (t.id === id ? { ...t, name: clean } : t)));
  }, [updateSavedThemes]);

  const deleteSavedTheme = useCallback((id: string) => {
    updateSavedThemes(savedThemesRef.current.filter((t) => t.id !== id));
  }, [updateSavedThemes]);

  const setAppearance = useCallback((patch: Partial<AppearanceSettings>) => {
    appearanceRef.current = sanitizeAppearance({ ...appearanceRef.current, ...patch });
    applyLive();
    scheduleCommit();
  }, [applyLive, scheduleCommit]);

  // DFO fork: Ctrl+Shift+H toggles HUD mode from anywhere in the app.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && !e.altKey && (e.key === 'H' || e.key === 'h')) {
        e.preventDefault();
        appearanceRef.current = { ...appearanceRef.current, hudMode: !appearanceRef.current.hudMode };
        commit();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [commit]);

  const resetToDefaults = useCallback(async () => {
    themeRef.current = DEFAULT_THEME;
    colorsRef.current = { ...DEFAULT_CUSTOM_COLORS };
    appearanceRef.current = { ...DEFAULT_APPEARANCE };
    commit();
  }, [commit]);

  const isLightTheme = useMemo(() => isLightPalette(theme, customColors), [theme, customColors]);

  const value = useMemo<ThemeContextType>(() => ({
    theme,
    customColors,
    appearance,
    savedThemes,
    isLightTheme,
    setTheme,
    setCustomColors,
    applyColorPreset,
    saveCurrentAsTheme,
    applySavedTheme,
    renameSavedTheme,
    deleteSavedTheme,
    setAppearance,
    resetToDefaults,
    isLoading,
  }), [
    theme, customColors, appearance, savedThemes, isLightTheme, setTheme, setCustomColors,
    applyColorPreset, saveCurrentAsTheme, applySavedTheme, renameSavedTheme, deleteSavedTheme,
    setAppearance, resetToDefaults, isLoading,
  ]);

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
};

export const useThemeContext = () => {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useThemeContext must be used within a ThemeProvider');
  }
  return context;
};
