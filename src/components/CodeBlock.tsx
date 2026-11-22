import React, { useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

/**
 * DFO fork: wraps every fenced code block in a reply with a Copy button
 * (top right, always visible). Copies the block's plain text.
 */
export const CodeBlock: React.FC<React.HTMLAttributes<HTMLPreElement>> = ({ children, ...props }) => {
  const preRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    const text = (preRef.current?.innerText ?? "").replace(/\n$/, "");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable; nothing else to do
    }
  };

  return (
    <div className="relative dfo-code-block">
      <button
        type="button"
        onClick={copy}
        onMouseDown={(e) => e.preventDefault()}
        aria-label="Copy code"
        title="Copy"
        className="absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-1 rounded-md border border-border bg-background/90 px-2 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-accent"
      >
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        {copied ? "Copied" : "Copy"}
      </button>
      <pre ref={preRef} {...props}>
        {children}
      </pre>
    </div>
  );
};
