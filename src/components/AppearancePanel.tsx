import React, { useEffect, useState } from "react";
import { Check, ChevronDown, Pencil, RotateCcw, Trash2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useTheme } from "@/hooks";
import {
  THEME_PRESETS,
  CUSTOM_COLOR_KEYS,
  FONT_SIZE_RANGE,
  CHAT_WIDTH_RANGE,
  MESSAGE_GAP_RANGE,
  DEFAULT_FONT_FAMILY,
  DEFAULT_PROMPT_FONT_FAMILY,
  contrastRatio,
  isHexColor,
  toHexColor,
  type CustomThemeColors,
  type SavedTheme,
  type ThemeMode,
} from "@/contexts/ThemeContext";

/** Fonts that ship with Windows 11 (plus the bundled Inter), offered as suggestions. */
const FONT_SUGGESTIONS = [
  "Inter",
  "Segoe UI",
  "Segoe UI Variable",
  "Calibri",
  "Cambria",
  "Candara",
  "Corbel",
  "Constantia",
  "Georgia",
  "Verdana",
  "Tahoma",
  "Trebuchet MS",
  "Arial",
  "Bahnschrift",
  "Sitka Text",
  "Consolas",
  "Cascadia Code",
];

const MODES: { id: ThemeMode; label: string }[] = [
  { id: "dark", label: "Dark" },
  { id: "gray", label: "Gray" },
  { id: "light", label: "Light" },
  { id: "custom", label: "Custom" },
];

const sameColors = (a: CustomThemeColors, b: CustomThemeColors) =>
  CUSTOM_COLOR_KEYS.every((k) => toHexColor(a[k]) === toHexColor(b[k]));

/** Small swatch strip so a saved theme is recognizable at a glance. */
const Swatches: React.FC<{ colors: CustomThemeColors }> = ({ colors }) => (
  <div className="flex gap-1">
    {[colors.background, colors.card, colors.primary, colors.accent, colors.destructive].map((c, i) => (
      <span
        key={i}
        className="h-4 w-4 rounded-full border"
        style={{ backgroundColor: c, borderColor: colors.border }}
      />
    ))}
  </div>
);

const prettyKey = (key: string) =>
  key.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase());

/** Color swatch + hex box. Keeps its own draft so typing a half-finished hex never hits the theme. */
const ColorField: React.FC<{
  name: keyof CustomThemeColors;
  value: string;
  pairWith?: string;
  onChange: (hex: string) => void;
}> = ({ name, value, pairWith, onChange }) => {
  const hex = toHexColor(value) ?? "#000000";
  const [draft, setDraft] = useState(hex);
  useEffect(() => setDraft(hex), [hex]);

  const ratio = pairWith ? contrastRatio(value, pairWith) : null;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <div>
          <Label htmlFor={`color-${name}`} className="text-caption">{prettyKey(name)}</Label>
          {COLOR_HINTS[name] && (
            <p className="text-[11px] leading-tight text-muted-foreground">{COLOR_HINTS[name]}</p>
          )}
        </div>
        {ratio !== null && (
          <span
            className={cn(
              "text-[10px] font-mono",
              ratio >= 4.5 ? "text-muted-foreground" : "text-destructive"
            )}
            title="Contrast against its paired color. 4.5 or higher reads well."
          >
            {ratio.toFixed(1)}:1
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={`${prettyKey(name)} color`}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            onChange(e.target.value);
          }}
          className="h-9 w-10 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
        />
        <Input
          id={`color-${name}`}
          value={draft}
          spellCheck={false}
          onChange={(e) => {
            const v = e.target.value;
            setDraft(v);
            if (isHexColor(v)) onChange(v);
          }}
          onBlur={() => setDraft(hex)}
          className="h-9 font-mono text-xs"
        />
      </div>
    </div>
  );
};

/** Slider with a local value so dragging stays smooth while the theme commits in the background. */
/** Suggested trios for dark themes (typing, sent, replies). The button cycles through them. */
const SUGGESTED_TEXT_SETS = [
  { name: "Amber, blue, soft white", promptTextColor: "#f5c97a", userTextColor: "#8ab4f8", assistantTextColor: "#d9d6e0" },
  { name: "Dracula", promptTextColor: "#ffb86c", userTextColor: "#bd93f9", assistantTextColor: "#8ff0a4" },
  { name: "Lemon, lilac, mint", promptTextColor: "#f1fa8c", userTextColor: "#caa9fa", assistantTextColor: "#b8f2c8" },
  { name: "Ember", promptTextColor: "#ff9e64", userTextColor: "#f7768e", assistantTextColor: "#e0def4" },
  { name: "Ocean", promptTextColor: "#7dcfff", userTextColor: "#9ece6a", assistantTextColor: "#c0caf5" },
];

/** Plain-English meaning of each theme color, shown under its name. */
const COLOR_HINTS: Record<string, string> = {
  background: "Window background",
  foreground: "Normal text everywhere (Conversation text below can override it)",
  card: "Panels and cards",
  cardForeground: "Text on panels and cards",
  primary: "Buttons, links, highlights, and the tint of Claude's reply box",
  primaryForeground: "Text on main buttons",
  secondary: "Secondary buttons",
  secondaryForeground: "Text on secondary buttons",
  muted: "Subtle fills, including the tint of your message box",
  mutedForeground: "Hints, labels, and small print",
  accent: "Hovered and selected items",
  accentForeground: "Text on hovered items",
  destructive: "Errors and delete buttons",
  destructiveForeground: "Text on delete buttons",
  border: "Borders and dividers",
  input: "Borders of input boxes, including the prompt box",
  ring: "Outline around the focused control",
};

/** One row of the Conversation text card: a font box and a color picker, each with a default. */
const ConversationRow: React.FC<{
  id: string;
  label: string;
  hint: string;
  font: string;
  fontPlaceholder: string;
  color: string;
  sample: string;
  onFont: (v: string) => void;
  onColor: (v: string) => void;
}> = ({ id, label, hint, font, fontPlaceholder, color, sample, onFont, onColor }) => {
  const [fontDraft, setFontDraft] = useState(font);
  useEffect(() => setFontDraft(font), [font]);
  const [hexDraft, setHexDraft] = useState(color);
  useEffect(() => setHexDraft(color), [color]);
  const commitFont = () => onFont(fontDraft.trim());

  return (
    <div className="space-y-2 rounded-lg border border-border p-4">
      <div>
        <Label>{label}</Label>
        <p className="text-caption text-muted-foreground mt-0.5">{hint}</p>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${id}-font`} className="text-caption">Font</Label>
          <Input
            id={`${id}-font`}
            list="dfo-font-suggestions"
            value={fontDraft}
            placeholder={fontPlaceholder}
            onChange={(e) => setFontDraft(e.target.value)}
            onBlur={commitFont}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitFont();
            }}
            style={{ fontFamily: fontDraft || undefined }}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-color`} className="text-caption">Text color</Label>
          <div className="flex items-center gap-2">
            <input
              type="color"
              aria-label={`${label} text color`}
              value={color || "#e8eaed"}
              onChange={(e) => onColor(e.target.value)}
              className="h-9 w-10 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
            />
            <Input
              id={`${id}-color`}
              value={hexDraft}
              placeholder="Theme default"
              spellCheck={false}
              onChange={(e) => {
                setHexDraft(e.target.value);
                if (isHexColor(e.target.value)) onColor(e.target.value);
              }}
              onBlur={() => setHexDraft(color)}
              className="h-9 font-mono text-xs"
            />
            <Button
              variant="ghost"
              size="sm"
              disabled={!color}
              onClick={() => onColor("")}
              title="Use the theme's normal text color"
            >
              Default
            </Button>
          </div>
        </div>
      </div>
      <div
        className="rounded-md bg-background px-3 py-2 text-sm"
        style={{ fontFamily: fontDraft || undefined, color: color || undefined }}
      >
        {sample}
      </div>
    </div>
  );
};

/**
 * DFO fork (12.31.26): the colors a Codex chat really shows right now, as hex,
 * so each swatch matches the chat instead of a fixed green. Read from a hidden
 * probe inside .dfo-engine-codex, the same CSS the chats use.
 */
const CODEX_PROBES = {
  accent: "var(--color-primary)",
  user: "var(--dfo-user-text, var(--color-foreground))",
  assistant: "var(--dfo-assistant-text, var(--color-foreground))",
  prompt: "var(--dfo-prompt-text, var(--color-foreground))",
} as const;
type CodexShown = Record<keyof typeof CODEX_PROBES, string>;

function toHex(css: string): string {
  const c = document.createElement("canvas");
  c.width = c.height = 1;
  const ctx = c.getContext("2d");
  if (!ctx) return "";
  ctx.fillStyle = "#000";
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return "#" + [r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("");
}

function readCodexColors(): CodexShown {
  const wrap = document.createElement("div");
  wrap.className = "dfo-engine-codex";
  wrap.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
  const out = {} as CodexShown;
  document.body.appendChild(wrap);
  try {
    for (const k of Object.keys(CODEX_PROBES) as Array<keyof CodexShown>) {
      const p = document.createElement("span");
      p.style.color = CODEX_PROBES[k];
      wrap.appendChild(p);
      out[k] = toHex(getComputedStyle(p).color);
    }
  } finally {
    wrap.remove();
  }
  return out;
}

function useCodexShown(deps: unknown): CodexShown | null {
  const [shown, setShown] = useState<CodexShown | null>(null);
  useEffect(() => {
    // After the theme's style vars are applied for this change
    const id = requestAnimationFrame(() => setShown(readCodexColors()));
    return () => cancelAnimationFrame(id);
  }, [deps]);
  return shown;
}

/** DFO fork (12.30.26): one color of the Codex chat profile. Empty = automatic. */
const CodexColorRow: React.FC<{
  id: string;
  label: string;
  hint: string;
  color: string;
  /** The color the chat shows now (12.31.26) */
  shown?: string;
  autoLabel: string;
  onColor: (v: string) => void;
}> = ({ id, label, hint, color, shown, autoLabel, onColor }) => {
  const [hexDraft, setHexDraft] = useState(color);
  useEffect(() => setHexDraft(color), [color]);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
      <div className="min-w-0">
        <Label htmlFor={`codex-${id}`}>{label}</Label>
        <p className="text-caption text-muted-foreground mt-0.5">{hint}</p>
      </div>
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={`Codex ${label}`}
          value={color || shown || "#000000"}
          onChange={(e) => onColor(e.target.value)}
          className="h-9 w-10 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
        />
        <Input
          id={`codex-${id}`}
          value={hexDraft}
          placeholder={autoLabel}
          spellCheck={false}
          onChange={(e) => {
            setHexDraft(e.target.value);
            if (isHexColor(e.target.value)) onColor(e.target.value);
          }}
          onBlur={() => setHexDraft(color)}
          className="h-9 w-40 font-mono text-xs"
        />
        <Button variant="ghost" size="sm" disabled={!color} onClick={() => onColor("")} title={autoLabel}>
          Auto
        </Button>
      </div>
    </div>
  );
};

const SliderRow: React.FC<{
  label: string;
  hint?: string;
  value: number;
  range: { min: number; max: number };
  step?: number;
  unit?: string;
  disabled?: boolean;
  onChange: (v: number) => void;
}> = ({ label, hint, value, range, step = 1, unit = "px", disabled, onChange }) => {
  const [local, setLocal] = useState(value);
  useEffect(() => setLocal(value), [value]);
  return (
    <div className={cn("space-y-2", disabled && "opacity-50")}>
      <div className="flex items-center justify-between">
        <div>
          <Label>{label}</Label>
          {hint && <p className="text-caption text-muted-foreground mt-0.5">{hint}</p>}
        </div>
        <span className="text-sm font-mono tabular-nums">{local}{unit}</span>
      </div>
      <input
        type="range"
        min={range.min}
        max={range.max}
        step={step}
        value={local}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => {
          const v = Number(e.target.value);
          setLocal(v);
          onChange(v);
        }}
        className="w-full accent-primary cursor-pointer disabled:cursor-default"
      />
    </div>
  );
};

/**
 * Theme panel: mode, preset palettes, per-color pickers, font, font size,
 * chat width, and message spacing. Everything applies live and is saved.
 */
export const AppearancePanel: React.FC = () => {
  const {
    theme,
    setTheme,
    customColors,
    setCustomColors,
    applyColorPreset,
    appearance,
    setAppearance,
    resetToDefaults,
    savedThemes,
    saveCurrentAsTheme,
    applySavedTheme,
    renameSavedTheme,
    deleteSavedTheme,
  } = useTheme();
  // DFO fork (12.31.26): what a Codex chat shows now, re-read on any look change
  const codexShown = useCodexShown(JSON.stringify([theme, customColors, appearance]));

  // Saved themes: name box for saving, inline rename, and a two-click delete.
  const [newName, setNewName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const handleSaveTheme = () => {
    if (saveCurrentAsTheme(newName)) setNewName("");
  };

  const commitRename = () => {
    if (renamingId) renameSavedTheme(renamingId, renameDraft);
    setRenamingId(null);
  };

  const [fontDraft, setFontDraft] = useState(appearance.fontFamily);
  useEffect(() => setFontDraft(appearance.fontFamily), [appearance.fontFamily]);

  const activePresetId =
    theme === "custom"
      ? THEME_PRESETS.find((p) => sameColors(p.colors, customColors))?.id
      : undefined;

  const activeSavedId =
    theme === "custom"
      ? savedThemes.find((t) => sameColors(t.colors, customColors))?.id
      : undefined;

  // DFO fork: Custom colors accordion, collapsed by default, remembered in localStorage
  const [colorsOpen, setColorsOpen] = useState(() => {
    try {
      return localStorage.getItem("opcode.customColorsOpen") === "true";
    } catch {
      return false;
    }
  });
  const toggleColors = () => {
    const next = !colorsOpen;
    setColorsOpen(next);
    try {
      localStorage.setItem("opcode.customColorsOpen", String(next));
    } catch {
      /* ignore */
    }
  };

  const fullWidth = appearance.chatMaxWidth === "full";
  const [suggestIndex, setSuggestIndex] = useState(0);
  const [suggestName, setSuggestName] = useState<string | null>(null);

  return (
    <div className="space-y-6">
      {/* Mode */}
      <Card className="p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-heading-4">Theme</h3>
            <p className="text-caption text-muted-foreground mt-1">
              Built-in themes, or Custom to use a preset or your own colors
            </p>
          </div>
          <div className="flex items-center gap-1 p-1 bg-muted/30 rounded-lg">
            {MODES.map((m) => (
              <button
                key={m.id}
                onClick={() => setTheme(m.id)}
                className={cn(
                  "flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-all",
                  theme === m.id ? "bg-background shadow-sm" : "hover:bg-background/50"
                )}
              >
                {theme === m.id && <Check className="h-3 w-3" />}
                {m.label}
              </button>
            ))}
          </div>
        </div>

        {/* Presets */}
        <div>
          <Label>Preset color pairings</Label>
          <div className="mt-2 grid grid-cols-2 md:grid-cols-3 gap-3">
            {THEME_PRESETS.map((p) => {
              const active = activePresetId === p.id;
              return (
                <button
                  key={p.id}
                  onClick={() => applyColorPreset(p.colors)}
                  className={cn(
                    "text-left rounded-lg border p-3 transition-colors hover:border-ring",
                    active ? "border-primary ring-1 ring-primary" : "border-border"
                  )}
                  style={{ backgroundColor: p.colors.background, color: p.colors.foreground }}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">{p.name}</span>
                    {active && <Check className="h-3.5 w-3.5" />}
                  </div>
                  <div className="text-xs mt-0.5" style={{ color: p.colors.mutedForeground }}>
                    {p.description}
                  </div>
                  <div className="flex gap-1.5 mt-2">
                    {[p.colors.card, p.colors.primary, p.colors.accent, p.colors.destructive].map(
                      (c, i) => (
                        <span
                          key={i}
                          className="h-3.5 w-3.5 rounded-full border"
                          style={{ backgroundColor: c, borderColor: p.colors.border }}
                        />
                      )
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Saved themes */}
        <div>
          <Label>My themes</Label>
          <p className="text-caption text-muted-foreground mt-0.5">
            Save the current custom colors under a name. Presets and mode changes never touch these.
          </p>
          <div className="mt-2 flex gap-2">
            <Input
              value={newName}
              maxLength={40}
              placeholder="Name this palette"
              aria-label="Theme name"
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSaveTheme();
              }}
              className="max-w-xs h-9"
            />
            <Button size="sm" onClick={handleSaveTheme} disabled={!newName.trim()}>
              Save as theme
            </Button>
          </div>
          {savedThemes.length > 0 && (
            <ul className="mt-3 space-y-2">
              {savedThemes.map((t: SavedTheme) => {
                const active = activeSavedId === t.id;
                const renaming = renamingId === t.id;
                const confirming = confirmDeleteId === t.id;
                return (
                  <li
                    key={t.id}
                    className={cn(
                      "flex items-center gap-3 rounded-lg border p-2.5",
                      active ? "border-primary ring-1 ring-primary" : "border-border"
                    )}
                  >
                    <Swatches colors={t.colors} />
                    <div className="flex-1 min-w-0">
                      {renaming ? (
                        <Input
                          autoFocus
                          value={renameDraft}
                          maxLength={40}
                          aria-label="Rename theme"
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={commitRename}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitRename();
                            if (e.key === "Escape") setRenamingId(null);
                          }}
                          className="h-8"
                        />
                      ) : (
                        <span className="text-sm font-medium truncate flex items-center gap-1.5">
                          {t.name}
                          {active && (
                            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                              <Check className="h-3 w-3" /> Active
                            </span>
                          )}
                        </span>
                      )}
                    </div>
                    <Button variant="outline" size="sm" onClick={() => applySavedTheme(t.id)}>
                      Apply
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Rename ${t.name}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setRenamingId(t.id);
                        setRenameDraft(t.name);
                        setConfirmDeleteId(null);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    {confirming ? (
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={() => {
                          deleteSavedTheme(t.id);
                          setConfirmDeleteId(null);
                        }}
                        onBlur={() => setConfirmDeleteId(null)}
                        autoFocus
                      >
                        Confirm delete
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Delete ${t.name}`}
                        onClick={() => setConfirmDeleteId(t.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Color pickers */}
        {theme === "custom" && (
          <div className="border rounded-lg bg-muted/20">
            <button
              type="button"
              onClick={toggleColors}
              aria-expanded={colorsOpen}
              aria-controls="custom-colors-panel"
              className="w-full flex items-center justify-between gap-3 p-4 text-left rounded-lg hover:bg-muted/40"
            >
              <span>
                <span className="block text-label">Custom colors</span>
                <span className="block text-caption text-muted-foreground mt-0.5">
                  The ratio next to text colors is contrast against the surface they sit on
                </span>
              </span>
              <ChevronDown
                className={cn("h-5 w-5 shrink-0 transition-transform", colorsOpen && "rotate-180")}
              />
            </button>
            {colorsOpen && (
            <div id="custom-colors-panel" className="px-4 pb-4 grid grid-cols-1 min-[560px]:grid-cols-2 md:grid-cols-3 gap-4">
              {CUSTOM_COLOR_KEYS.map((key) => {
                const base = key.endsWith("Foreground")
                  ? (key.slice(0, -"Foreground".length) as keyof CustomThemeColors)
                  : key === "foreground"
                  ? "background"
                  : undefined;
                return (
                  <ColorField
                    key={key}
                    name={key}
                    value={customColors[key]}
                    pairWith={base ? customColors[base as keyof CustomThemeColors] : undefined}
                    onChange={(hex) => setCustomColors({ [key]: hex } as Partial<CustomThemeColors>)}
                  />
                );
              })}
            </div>
            )}
          </div>
        )}
      </Card>

      {/* DFO fork: two independent columns so cards stack tight (no grid row gaps); one column when narrow */}
      <div className="flex flex-col xl:flex-row gap-6 items-start">
      <div className="flex flex-col gap-6 w-full xl:flex-1 min-w-0">
      {/* DFO fork: HUD mode, the retro pixel video game theme */}
      <Card className="p-6">
        <div className="flex items-center justify-between gap-4">
          <div>
            <Label htmlFor="hud-mode" className="text-heading-4">HUD mode</Label>
            <p className="text-caption text-muted-foreground mt-0.5">
              Retro pixel game look over the whole app: HP, EN and LOAD meters, menu cursors, dialogue boxes.
              Chat text keeps your fonts. Uses your current theme colors. Ctrl+Shift+H toggles it anywhere
            </p>
          </div>
          <Switch
            id="hud-mode"
            checked={appearance.hudMode}
            onCheckedChange={(on) => setAppearance({ hudMode: on })}
          />
        </div>
      </Card>

      {/* Typography */}
      <Card className="p-6 space-y-5">
        <h3 className="text-heading-4">Text</h3>
        <div className="space-y-2">
          <Label htmlFor="font-family">Chat font</Label>
          <p className="text-caption text-muted-foreground">
            Any font installed on this PC. Used across the app, and for the conversation unless you set fonts below. Code blocks stay monospace.
          </p>
          <div className="flex gap-2">
            <Input
              id="font-family"
              list="dfo-font-suggestions"
              value={fontDraft}
              placeholder={DEFAULT_FONT_FAMILY}
              onChange={(e) => setFontDraft(e.target.value)}
              onBlur={() => setAppearance({ fontFamily: fontDraft.trim() || DEFAULT_FONT_FAMILY })}
              onKeyDown={(e) => {
                if (e.key === "Enter") setAppearance({ fontFamily: fontDraft.trim() || DEFAULT_FONT_FAMILY });
              }}
              className="max-w-sm"
              style={{ fontFamily: fontDraft || undefined }}
            />
            <datalist id="dfo-font-suggestions">
              {FONT_SUGGESTIONS.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </div>
        </div>

        <SliderRow
          label="Chat text size"
          hint="Scales the chat messages only. Ctrl + and Ctrl - also change it, Ctrl 0 resets"
          value={appearance.fontSize}
          range={FONT_SIZE_RANGE}
          onChange={(v) => setAppearance({ fontSize: v })}
        />
      </Card>

      {/* Layout */}
      <Card className="p-6 space-y-5">
        <h3 className="text-heading-4">Chat layout</h3>
        <div className="flex items-center justify-between">
          <div>
            <Label htmlFor="full-width">Full width</Label>
            <p className="text-caption text-muted-foreground mt-0.5">Let the chat fill the window</p>
          </div>
          <Switch
            id="full-width"
            checked={fullWidth}
            onCheckedChange={(on) =>
              setAppearance({ chatMaxWidth: on ? "full" : CHAT_WIDTH_RANGE.default })
            }
          />
        </div>
        <SliderRow
          label="Chat width"
          hint="Max width of the message column (margins grow as it shrinks)"
          value={fullWidth ? CHAT_WIDTH_RANGE.max : (appearance.chatMaxWidth as number)}
          range={CHAT_WIDTH_RANGE}
          step={8}
          disabled={fullWidth}
          onChange={(v) => setAppearance({ chatMaxWidth: v })}
        />
        <div className="flex items-center justify-between">
          <div>
            <Label htmlFor="message-depth">Message box depth</Label>
            <p className="text-caption text-muted-foreground mt-0.5">
              A soft glow around messages on dark themes, a subtle shadow on light ones
            </p>
          </div>
          <Switch
            id="message-depth"
            checked={appearance.messageDepth}
            onCheckedChange={(on) => setAppearance({ messageDepth: on })}
          />
        </div>
        <SliderRow
          label="Message spacing"
          hint="Gap between messages"
          value={appearance.messageGap}
          range={MESSAGE_GAP_RANGE}
          onChange={(v) => setAppearance({ messageGap: v })}
        />
        <div className="flex items-center justify-between gap-4">
          <div>
            <Label htmlFor="show-reply-stats">Show reply stats (cost, time, turns)</Label>
            <p className="text-caption text-muted-foreground mt-0.5">
              The small line under Claude's replies
            </p>
          </div>
          <Switch
            id="show-reply-stats"
            checked={appearance.showReplyStats}
            onCheckedChange={(on) => setAppearance({ showReplyStats: on })}
          />
        </div>
      </Card>
      </div>
      <div className="flex flex-col gap-6 w-full xl:flex-1 min-w-0">
      {/* Conversation text: separate font and color for typing, sent, and replies */}
      <Card className="p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-heading-4">Conversation text</h3>
            <p className="text-caption text-muted-foreground mt-1">
              Give what you type, what you sent, and Claude's replies their own font and color.
              Empty boxes use the chat font and theme color.
            </p>
          </div>
          <div className="flex flex-col items-end gap-1 shrink-0">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const next = SUGGESTED_TEXT_SETS[suggestIndex % SUGGESTED_TEXT_SETS.length];
                const { name: _name, ...colors } = next;
                setAppearance(colors);
                setSuggestIndex((i) => i + 1);
                setSuggestName(next.name);
              }}
              title="Click again to cycle through 5 color sets made for dark themes"
            >
              Suggested colors
            </Button>
            {suggestName && (
              <span className="text-[11px] text-muted-foreground">{suggestName}, click for next</span>
            )}
          </div>
        </div>
        <ConversationRow
          id="prompt"
          label="Prompt box"
          hint="The text while you type"
          font={appearance.promptFontFamily}
          fontPlaceholder={DEFAULT_PROMPT_FONT_FAMILY}
          color={appearance.promptTextColor}
          sample="This is what your typing looks like."
          onFont={(v) => setAppearance({ promptFontFamily: v || DEFAULT_PROMPT_FONT_FAMILY })}
          onColor={(v) => setAppearance({ promptTextColor: v })}
        />
        <ConversationRow
          id="user"
          label="Your sent messages"
          hint="Your messages in the conversation"
          font={appearance.userFontFamily}
          fontPlaceholder={`Chat font (${appearance.fontFamily})`}
          color={appearance.userTextColor}
          sample="This is a message you already sent."
          onFont={(v) => setAppearance({ userFontFamily: v })}
          onColor={(v) => setAppearance({ userTextColor: v })}
        />
        <ConversationRow
          id="assistant"
          label="Claude's replies"
          hint="Everything Claude writes back (code blocks stay monospace)"
          font={appearance.assistantFontFamily}
          fontPlaceholder={`Chat font (${appearance.fontFamily})`}
          color={appearance.assistantTextColor}
          sample="This is what Claude's replies look like."
          onFont={(v) => setAppearance({ assistantFontFamily: v })}
          onColor={(v) => setAppearance({ assistantTextColor: v })}
        />
      </Card>

      {/* DFO fork (12.30.26): Codex chats get their own color profile */}
      <Card className="p-6 space-y-4">
        <div>
          <h3 className="text-heading-4">Codex chat colors</h3>
          <p className="text-caption text-muted-foreground mt-1">
            Colors for chats that Codex runs. Claude chats use the theme and Conversation text above.
            Auto turns the Claude accent and your message color green, and keeps the rest the same as Claude chats.
          </p>
        </div>
        <CodexColorRow
          id="accent"
          label="Accent and glow"
          hint="Reply box tint, the glow around messages, buttons"
          color={appearance.codexAccentColor}
          shown={codexShown?.accent}
          autoLabel="Auto: theme accent, green"
          onColor={(v) => setAppearance({ codexAccentColor: v })}
        />
        <CodexColorRow
          id="user"
          label="Your sent messages"
          hint="Your messages in a Codex chat"
          color={appearance.codexUserTextColor}
          shown={codexShown?.user}
          autoLabel={appearance.userTextColor ? "Auto: your color, green" : "Auto: theme default"}
          onColor={(v) => setAppearance({ codexUserTextColor: v })}
        />
        <CodexColorRow
          id="assistant"
          label="Codex's replies"
          hint="Everything Codex writes back"
          color={appearance.codexAssistantTextColor}
          shown={codexShown?.assistant}
          autoLabel="Auto: same as Claude's replies"
          onColor={(v) => setAppearance({ codexAssistantTextColor: v })}
        />
        <CodexColorRow
          id="prompt"
          label="Prompt box"
          hint="The text while you type in a Codex chat"
          color={appearance.codexPromptTextColor}
          shown={codexShown?.prompt}
          autoLabel="Auto: same as Claude chats"
          onColor={(v) => setAppearance({ codexPromptTextColor: v })}
        />
      </Card>

      <div className="flex justify-end">
        <Button variant="outline" size="sm" onClick={() => resetToDefaults()}>
          <RotateCcw className="h-3.5 w-3.5 mr-2" />
          Reset appearance to defaults
        </Button>
      </div>
      </div>
      </div>
    </div>
  );
};

export default AppearancePanel;
