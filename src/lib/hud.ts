import { useThemeContext } from "@/contexts/ThemeContext";

/** DFO fork: true while the retro pixel HUD theme is on (Settings > Appearance). */
export function useHud(): boolean {
  return useThemeContext().appearance.hudMode;
}
