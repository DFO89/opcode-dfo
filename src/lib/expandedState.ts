import { useCallback, useState } from "react";

/**
 * Remembers which collapsible chat rows (thinking blocks, tool step groups)
 * the user has opened. The chat list is virtualized, so rows unmount when they
 * scroll out of view; keeping the open keys at module level means a row the
 * user expanded is still expanded when it scrolls back in.
 */
const expandedKeys = new Set<string>();

/**
 * Collapsed-by-default toggle. Pass a stable, globally unique key (a tool_use
 * id, a thinking signature) to persist the open state across remounts; without
 * a key it behaves like plain local state.
 */
export function usePersistentToggle(key?: string): [boolean, () => void] {
  const [open, setOpen] = useState<boolean>(() => (key ? expandedKeys.has(key) : false));

  const toggle = useCallback(() => {
    const next = !open;
    if (key) {
      if (next) expandedKeys.add(key);
      else expandedKeys.delete(key);
    }
    setOpen(next);
  }, [key, open]);

  return [open, toggle];
}
