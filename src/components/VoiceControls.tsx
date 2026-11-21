import React, { useCallback, useEffect, useRef, useState } from "react";
import { Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { getErrorMessage, isTauriRuntime } from "@/lib/apiAdapter";

// DFO fork: shared voice controls, used by the chat popover and the Voice settings tab.

/** Voice speed is shown as a multiplier. 1x is the original Piper length_scale of 0.4. */
export const BASE_LENGTH_SCALE = 0.4;
export const VOICE_SPEED_RANGE = { min: 0.75, max: 2 };

/** Window events that keep every mounted voice control in sync. */
export const VOICE_MODE_EVENT = "conversation-mode-changed";
export const VOICE_SETTINGS_EVENT = "voice-settings-changed";
const SHOW_INLINE_KEY = "voice_show_inline_speed";

interface VoiceSettingsDetail {
  speed?: number;
  showInline?: boolean;
}

const clampSpeed = (mult: number) =>
  Math.min(VOICE_SPEED_RANGE.max, Math.max(VOICE_SPEED_RANGE.min, Math.round(mult * 20) / 20));

export const formatSpeed = (mult: number) => `${Number(mult.toFixed(2))}x`;

/** Speed multiplier and the "show speed next to Voice" flag, synced across components. */
export function useVoiceSettings() {
  const [speed, setSpeedState] = useState(1);
  const [showInline, setShowInlineState] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    api
      .getVoiceLengthScale()
      .then((scale) => {
        if (!cancelled && scale > 0) setSpeedState(clampSpeed(BASE_LENGTH_SCALE / scale));
      })
      .catch(() => {});
    api
      .getSetting(SHOW_INLINE_KEY)
      .then((v) => {
        if (!cancelled) setShowInlineState(v === "true");
      })
      .catch(() => {});
    const onChanged = (e: Event) => {
      const d = (e as CustomEvent<VoiceSettingsDetail>).detail;
      if (!d) return;
      if (typeof d.speed === "number") setSpeedState(d.speed);
      if (typeof d.showInline === "boolean") setShowInlineState(d.showInline);
    };
    window.addEventListener(VOICE_SETTINGS_EVENT, onChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(VOICE_SETTINGS_EVENT, onChanged);
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const broadcast = (detail: VoiceSettingsDetail) =>
    window.dispatchEvent(new CustomEvent(VOICE_SETTINGS_EVENT, { detail }));

  const setSpeed = useCallback((mult: number) => {
    setSpeedState(mult);
    setStatus(null);
    broadcast({ speed: mult });
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      api
        .setVoiceLengthScale(BASE_LENGTH_SCALE / mult)
        .then(() => setStatus("Saved. Applies to the next reply."))
        .catch((e) => setStatus(`Could not save: ${getErrorMessage(e)}`));
    }, 300);
  }, []);

  const setShowInline = useCallback((value: boolean) => {
    setShowInlineState(value);
    broadcast({ showInline: value });
    api.saveSetting(SHOW_INLINE_KEY, value ? "true" : "false").catch((e) => {
      console.error("Failed to save voice_show_inline_speed:", e);
    });
  }, []);

  return { speed, showInline, status, setSpeed, setShowInline };
}

/** Voice on/off state mirrored from the flag file, synced via the existing event. */
function useVoiceOn() {
  const [isOn, setIsOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    api.getConversationMode().then(setIsOn).catch(() => {});
    const onChanged = (e: Event) => {
      const d = (e as CustomEvent<boolean>).detail;
      if (typeof d === "boolean") setIsOn(d);
    };
    window.addEventListener(VOICE_MODE_EVENT, onChanged);
    return () => window.removeEventListener(VOICE_MODE_EVENT, onChanged);
  }, []);

  const toggle = async () => {
    if (busy || isOn === null) return;
    setBusy(true);
    try {
      const next = await api.setConversationMode(!isOn);
      setIsOn(next);
      window.dispatchEvent(new CustomEvent(VOICE_MODE_EVENT, { detail: next }));
    } catch (e) {
      console.error("Failed to set conversation mode:", e);
    } finally {
      setBusy(false);
    }
  };

  return { isOn, busy, toggle };
}

/** The voice controls themselves. Rendered in the chat popover and the Voice settings tab. */
export const VoiceControls: React.FC = () => {
  const { speed, showInline, status, setSpeed, setShowInline } = useVoiceSettings();
  const { isOn, busy, toggle } = useVoiceOn();

  return (
    <div className="space-y-4 w-full">
      <div className="flex items-center justify-between gap-4">
        <Label htmlFor="voice-on-switch">Voice</Label>
        <Switch
          id="voice-on-switch"
          checked={!!isOn}
          disabled={busy || isOn === null}
          onCheckedChange={toggle}
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="voice-speed-range">Speed</Label>
          <span className="text-sm font-mono tabular-nums">{formatSpeed(speed)}</span>
        </div>
        <input
          id="voice-speed-range"
          type="range"
          min={VOICE_SPEED_RANGE.min}
          max={VOICE_SPEED_RANGE.max}
          step={0.05}
          value={speed}
          aria-label="Voice speed"
          onChange={(e) => setSpeed(Number(e.target.value))}
          className="w-full accent-primary cursor-pointer"
        />
        <p className="text-caption text-muted-foreground">
          {status ?? "Applies to the next reply"}
        </p>
      </div>

      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => api.stopVoicePlayback().catch((e) => console.error("Stop failed:", e))}
        className="w-full gap-1.5"
      >
        <Square className="h-3 w-3 fill-current" />
        Stop current reply
      </Button>

      <label className="flex items-center gap-2 text-sm cursor-pointer">
        <input
          type="checkbox"
          checked={showInline}
          onChange={(e) => setShowInline(e.target.checked)}
          className="accent-primary"
        />
        Show speed next to Voice
      </label>
    </div>
  );
};
