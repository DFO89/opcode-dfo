import React from "react";
import { ChevronRight, Loader2, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";
import { usePersistentToggle } from "@/lib/expandedState";
import { StreamMessage } from "../StreamMessage";
import type { ClaudeStreamMessage } from "../AgentExecution";

interface ToolStepsGroupProps {
  /** Stable key (first tool_use id) so the open state survives virtualization */
  groupKey: string;
  /** The tool_use / tool_result / thinking messages in this run */
  messages: ClaudeStreamMessage[];
  stepCount: number;
  toolNames: string[];
  /** Full message list, used by the widgets to look up tool results */
  streamMessages: ClaudeStreamMessage[];
  /** True while this is the newest row and Claude is still working */
  isActive?: boolean;
  onLinkDetected?: (url: string) => void;
  className?: string;
}

const MAX_NAMES = 4;

/**
 * One compact row standing in for a run of tool calls. Click to expand and see
 * the regular tool widgets for every step.
 */
export const ToolStepsGroup: React.FC<ToolStepsGroupProps> = ({
  groupKey,
  messages,
  stepCount,
  toolNames,
  streamMessages,
  isActive = false,
  onLinkDetected,
  className,
}) => {
  const [isExpanded, toggle] = usePersistentToggle(groupKey);

  const stepWord = stepCount === 1 ? "step" : "steps";
  const label =
    stepCount === 0
      ? isActive
        ? "Thinking"
        : "Thought"
      : isActive
        ? `Working through ${stepCount} ${stepWord}`
        : `Worked through ${stepCount} ${stepWord}`;

  const shownNames = toolNames.slice(0, MAX_NAMES).join(", ");
  const extraNames = toolNames.length - MAX_NAMES;
  const namesSummary = extraNames > 0 ? `${shownNames} +${extraNames}` : shownNames;

  return (
    <div className={cn("min-w-0", className)}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={isExpanded}
        className="inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
      >
        {isActive ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
        ) : (
          <Wrench className="h-3.5 w-3.5 shrink-0" />
        )}
        <span className="shrink-0 font-medium">{label}</span>
        {namesSummary && <span className="truncate opacity-70">{namesSummary}</span>}
        <ChevronRight
          className={cn("h-3.5 w-3.5 shrink-0 transition-transform", isExpanded && "rotate-90")}
        />
      </button>

      {isExpanded && (
        <div className="mt-2 ml-3 space-y-3 border-l border-border pl-4">
          {messages.map((message, idx) => (
            <StreamMessage
              key={idx}
              message={message}
              streamMessages={streamMessages}
              onLinkDetected={onLinkDetected}
              bare
            />
          ))}
        </div>
      )}
    </div>
  );
};
