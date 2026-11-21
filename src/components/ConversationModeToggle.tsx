import React, { useCallback, useEffect, useState } from "react";
import { Settings2, Volume2, VolumeX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover } from "@/components/ui/popover";
import { TooltipSimple } from "@/components/ui/tooltip-modern";
import { api } from "@/lib/api";
import { getErrorMessage, isTauriRuntime } from "@/lib/apiAdapter";
import { cn } from "@/lib/utils";
import { VoiceControls, formatSpeed, useVoiceSettings } from "./VoiceControls";

/** Window event that keeps every mounted toggle (one per chat tab) in sync. */
const CHANGED_EVENT = "conversation-mode-changed";

interface ConversationModeToggleProps {
  /**
   * Change this value to re-read the flag file. The session bumps it when a
   * response starts and finishes, because a new chat's SessionStart hook
   * deletes the flag.
   */
  refreshKey?: string | number;
  className?: string;
}

/**
 * Conversation Mode (TTS voice) toggle. The state always mirrors the real
 * %USERPROFILE%\conversation_mode.flag file, which the Stop hook checks.
 */
export const ConversationModeToggle: React.FC<ConversationModeToggleProps> = ({
  refreshKey,
  className,
}) => {
  const available = isTauriRuntime();
  const [isOn, setIsOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const { speed, showInline } = useVoiceSettings();

  const refresh = useCallback(async () => {
    if (!available) return;
    try {
      setIsOn(await api.getConversationMode());
      setError(null);
    } catch (err) {
      console.error("Failed to read conversation mode:", err);
      setError(getErrorMessage(err));
    }
  }, [available]);

  // Read on mount and whenever the session asks for a re-read
  useEffect(() => {
    refresh();
  }, [refresh, refreshKey]);

  // Stay in sync with other tabs, and re-check when the window regains focus
  // (a hook may have changed the file while the app was in the background).
  useEffect(() => {
    if (!available) return;
    const onChanged = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      if (typeof detail === "boolean") setIsOn(detail);
    };
    const onFocus = () => {
      refresh();
    };
    window.addEventListener(CHANGED_EVENT, onChanged);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener(CHANGED_EVENT, onChanged);
      window.removeEventListener("focus", onFocus);
    };
  }, [available, refresh]);

  if (!available) return null;

  const handleToggle = async () => {
    if (busy || isOn === null) return;
    setBusy(true);
    try {
      const next = await api.setConversationMode(!isOn);
      setIsOn(next);
      setError(null);
      window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: next }));
    } catch (err) {
      console.error("Failed to set conversation mode:", err);
      setError(getErrorMessage(err));
      refresh();
    } finally {
      setBusy(false);
    }
  };

  const tooltip = error
    ? `Conversation Mode error: ${error}`
    : isOn
      ? "Conversation Mode on: replies are read aloud. Click to turn off."
      : "Conversation Mode off. Click to have replies read aloud.";

  return (
    <span className="inline-flex items-center gap-0.5">
    <TooltipSimple content={tooltip} side="top">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={handleToggle}
        disabled={busy || isOn === null}
        aria-pressed={!!isOn}
        aria-label="Toggle Conversation Mode"
        className={cn(
          "h-5 px-1.5 gap-1 text-[11px] font-normal hover:bg-accent/50",
          isOn ? "text-primary" : "text-muted-foreground",
          error && "text-destructive",
          className
        )}
      >
        {isOn ? <Volume2 className="h-3 w-3" /> : <VolumeX className="h-3 w-3" />}
        <span>Voice {isOn ? "on" : "off"}</span>
      </Button>
    </TooltipSimple>
    {/* DFO fork: speed label and gear open the shared voice popover */}
    <Popover
      open={panelOpen}
      onOpenChange={setPanelOpen}
      side="top"
      align="end"
      className="w-64 max-w-[calc(100vw-1.5rem)]"
      trigger={
        <span className="inline-flex items-center gap-0.5">
          {showInline && (
            <span
              role="button"
              tabIndex={0}
              aria-label="Voice speed settings"
              className="text-[11px] px-1 font-mono tabular-nums text-muted-foreground hover:text-foreground cursor-pointer"
            >
              {formatSpeed(speed)}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Voice settings"
            title="Voice settings"
            className="h-5 w-5 p-0 text-muted-foreground hover:bg-accent/50"
          >
            <Settings2 className="h-3 w-3" />
          </Button>
        </span>
      }
      content={<VoiceControls />}
    />
    </span>
  );
};
