import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageCircle, X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * DFO fork: select text in the chat (yours or Claude's) and a comic-style speech
 * bubble pops up next to it. Type a reply and press Enter: the selection goes
 * into the prompt as a "> quote" with the reply under it. Nothing is sent, so
 * several quotes can be stacked before sending. Esc or the X discards it.
 * Accidental closes (click away, scroll, resize, a new selection) never lose a
 * draft: if the reply box has text, quote + draft go into the prompt box.
 */

interface QuoteReplyBubbleProps {
  /** The scrolling chat column; only selections inside it trigger the bubble */
  containerRef: React.RefObject<HTMLElement | null>;
  onSubmit: (quote: string, reply: string) => void;
}

interface BubbleState {
  quote: string;
  /** Viewport position of the selection */
  top: number;
  bottom: number;
  centerX: number;
}

/**
 * The chat text currently highlighted inside `container`, with its range, or
 * null. Selections inside text boxes (inline editors, the prompt box) don't
 * count. Shared by the quote bubble and Send to ChatGPT (DFO fork 12.30.26).
 */
export function readChatSelection(container: HTMLElement | null): { text: string; range: Range } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !container) return null;
  const text = sel.toString().replace(/\u00a0/g, " ").trim();
  if (!text) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;
  // Ignore selections inside text boxes (e.g. an inline editor)
  const host = range.commonAncestorContainer instanceof Element
    ? range.commonAncestorContainer
    : range.commonAncestorContainer.parentElement;
  if (host?.closest("input, textarea, [contenteditable='true']")) return null;
  return { text, range };
}

const BUBBLE_WIDTH = 320;
const GAP = 12;
const PREVIEW_CHARS = 140;

export const QuoteReplyBubble: React.FC<QuoteReplyBubbleProps> = ({ containerRef, onSubmit }) => {
  const [bubble, setBubble] = useState<BubbleState | null>(null);
  const [reply, setReply] = useState("");
  const bubbleRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Mirrors for the document listeners, which outlive a single render
  const bubbleNow = useRef<BubbleState | null>(null);
  const replyNow = useRef("");
  bubbleNow.current = bubble;
  replyNow.current = reply;
  const submitNow = useRef(onSubmit);
  submitNow.current = onSubmit;

  /** Deliberate close (X, Esc, after Enter): drop the draft */
  const close = useCallback(() => {
    setBubble(null);
    setReply("");
  }, []);

  /** Accidental close: keep a typed draft by moving it into the prompt box */
  const dismiss = useCallback(() => {
    const b = bubbleNow.current;
    const draft = replyNow.current.trim();
    if (b && draft) submitNow.current(b.quote, draft);
    replyNow.current = "";
    close();
  }, [close]);

  // Show the bubble when a mouse selection ends inside the chat
  useEffect(() => {
    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 0) return; // right-click keeps the native Copy menu
      if (bubbleRef.current?.contains(e.target as Node)) return;
      // Let the browser finish updating the selection first
      setTimeout(() => {
        const picked = readChatSelection(containerRef.current);
        if (!picked) return;
        const { text, range } = picked;
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        // A new selection replaces the bubble; save the old draft first
        if (bubbleNow.current && replyNow.current.trim()) {
          submitNow.current(bubbleNow.current.quote, replyNow.current.trim());
        }
        replyNow.current = "";
        setBubble({ quote: text, top: rect.top, bottom: rect.bottom, centerX: rect.left + rect.width / 2 });
        setReply("");
      }, 0);
    };
    document.addEventListener("mouseup", onMouseUp);
    return () => document.removeEventListener("mouseup", onMouseUp);
  }, [containerRef]);

  // Close on click outside, on scroll of the chat, or on window resize
  useEffect(() => {
    if (!bubble) return;
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      if (!bubbleRef.current?.contains(e.target as Node)) dismiss();
    };
    // Don't steal focus (that broke Ctrl+C). Ctrl+C copies the selection as
    // normal; typing any plain character jumps into the reply box; Esc closes.
    const onKey = (e: KeyboardEvent) => {
      if (document.activeElement === inputRef.current) return;
      if (e.key === "Escape") { close(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.length === 1) inputRef.current?.focus();
    };
    document.addEventListener("keydown", onKey, true);
    const container = containerRef.current;
    document.addEventListener("mousedown", onDown);
    container?.addEventListener("scroll", dismiss, { passive: true });
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      container?.removeEventListener("scroll", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, [bubble, close, dismiss, containerRef]);

  if (!bubble) return null;

  // Above the selection when there is room, otherwise below; tail points at it
  const estHeight = 110;
  const above = bubble.top - estHeight - GAP > 8;
  const left = Math.min(
    window.innerWidth - BUBBLE_WIDTH - 8,
    Math.max(8, bubble.centerX - BUBBLE_WIDTH / 2)
  );
  const tailLeft = Math.min(BUBBLE_WIDTH - 24, Math.max(16, bubble.centerX - left));
  const style: React.CSSProperties = above
    ? { left, top: bubble.top - GAP, transform: "translateY(-100%)", width: BUBBLE_WIDTH }
    : { left, top: bubble.bottom + GAP, width: BUBBLE_WIDTH };

  const preview =
    bubble.quote.length > PREVIEW_CHARS ? bubble.quote.slice(0, PREVIEW_CHARS).trimEnd() + "..." : bubble.quote;

  const submit = () => {
    onSubmit(bubble.quote, reply.trim());
    window.getSelection()?.removeAllRanges();
    close();
  };

  return createPortal(
    <div
      ref={bubbleRef}
      role="dialog"
      aria-label="Reply to selected text"
      data-hud="quote-bubble"
      className="fixed z-[100] rounded-2xl border-2 border-foreground/80 bg-card text-card-foreground p-3 shadow-[3px_3px_0_0_rgba(0,0,0,0.45)]"
      style={style}
      onMouseDown={(e) => {
        // Keep focus in the bubble; don't let the click clear things underneath
        if (e.target !== inputRef.current) e.preventDefault();
      }}
    >
      {/* Comic tail: outer border triangle + inner fill triangle */}
      <span
        aria-hidden
        className={cn(
          "absolute h-0 w-0 border-x-[10px] border-x-transparent",
          above ? "top-full border-t-[12px] border-t-foreground/80" : "bottom-full border-b-[12px] border-b-foreground/80"
        )}
        style={{ left: tailLeft - 10 }}
      />
      <span
        aria-hidden
        className={cn(
          "absolute h-0 w-0 border-x-[7px] border-x-transparent",
          above ? "top-full border-t-[9px] border-t-card" : "bottom-full border-b-[9px] border-b-card"
        )}
        style={{ left: tailLeft - 7, ...(above ? { marginTop: -1 } : { marginBottom: -1 }) }}
      />

      <div className="flex items-start gap-2">
        <MessageCircle className="h-4 w-4 mt-0.5 shrink-0 text-primary" />
        <p className="flex-1 text-xs text-muted-foreground italic line-clamp-3 border-l-2 border-primary/60 pl-2">
          {preview}
        </p>
        <button
          type="button"
          onClick={close}
          aria-label="Close"
          className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <input
        ref={inputRef}
        value={reply}
        onChange={(e) => setReply(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            close();
          }
        }}
        placeholder="Type to reply... (Ctrl+C still copies)"
        className="mt-2 w-full h-8 rounded-md border border-input bg-background px-2 text-sm outline-none focus:border-primary"
        style={{ fontFamily: "var(--dfo-prompt-font, inherit)", color: "var(--dfo-prompt-text, inherit)" }}
      />
    </div>,
    document.body
  );
};
