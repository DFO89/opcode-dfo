import React, { useEffect, useRef } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";

/**
 * DFO fork (12.10.26): the find bar inside a chat (Ctrl+F).
 * Enter = next match, Shift+Enter = previous, Escape = close.
 */
interface ChatFindBarProps {
  query: string;
  onQueryChange: (q: string) => void;
  matchCount: number;
  currentIndex: number;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  /** Bumped to focus and select the input again (Ctrl+F while open). */
  focusKey: number;
}

export const ChatFindBar: React.FC<ChatFindBarProps> = ({
  query,
  onQueryChange,
  matchCount,
  currentIndex,
  onNext,
  onPrev,
  onClose,
  focusKey,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusKey]);

  const counter = !query.trim()
    ? ""
    : matchCount === 0
      ? "No matches"
      : `${currentIndex + 1} of ${matchCount}`;

  const iconButton =
    "h-7 w-7 flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 disabled:pointer-events-none";

  return (
    <div
      className="absolute top-2 right-4 z-30 flex items-center gap-1 rounded-lg border bg-background/95 backdrop-blur px-2 py-1 shadow-lg"
      role="search"
    >
      <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
      <input
        ref={inputRef}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) onPrev();
            else onNext();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
        placeholder="Find in chat"
        aria-label="Find in chat"
        className="w-56 bg-transparent text-sm outline-none placeholder:text-muted-foreground px-1 py-1"
      />
      <span className="text-xs text-muted-foreground tabular-nums min-w-[4.5rem] text-right">
        {counter}
      </span>
      <button type="button" className={iconButton} onClick={onPrev} disabled={matchCount === 0} title="Previous match (Shift+Enter)" aria-label="Previous match">
        <ChevronUp className="h-4 w-4" />
      </button>
      <button type="button" className={iconButton} onClick={onNext} disabled={matchCount === 0} title="Next match (Enter)" aria-label="Next match">
        <ChevronDown className="h-4 w-4" />
      </button>
      <button type="button" className={iconButton} onClick={onClose} title="Close (Escape)" aria-label="Close find">
        <X className="h-4 w-4" />
      </button>
    </div>
  );
};
