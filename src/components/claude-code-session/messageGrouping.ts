import type { ClaudeStreamMessage } from "../AgentExecution";

/**
 * One row in the chat list. Plain messages render as a StreamMessage; a
 * "steps" item collapses a run of tool calls / tool results (and any thinking
 * between them) into a single expandable row.
 */
export type ChatRenderItem =
  | { kind: "message"; key: string; message: ClaudeStreamMessage }
  | {
      kind: "steps";
      key: string;
      messages: ClaudeStreamMessage[];
      stepCount: number;
      toolNames: string[];
    };

type Role = "hidden" | "step" | "soft" | "visible";

const blocksOf = (message: ClaudeStreamMessage): any[] =>
  Array.isArray(message.message?.content) ? (message.message!.content as any[]) : [];

const isTextBlock = (block: any): boolean =>
  block?.type === "text" && (typeof block.text !== "string" || block.text.trim() !== "");

/** Messages produced inside a sub-agent (Task tool) belong to that tool step. */
const isSubagentMessage = (message: ClaudeStreamMessage): boolean =>
  !!message.parent_tool_use_id || message.isSidechain === true;

/** mcp__server__tool -> tool; Bash -> Bash */
const prettyToolName = (name: string): string => {
  if (name.startsWith("mcp__")) {
    const parts = name.split("__").filter(Boolean);
    return parts[parts.length - 1] || name;
  }
  return name;
};

/**
 * Older history entries can hold text and tool calls in one assistant message.
 * Split those into ordered segments so the text stays visible and the tool
 * calls join the surrounding step group.
 */
function splitAssistantMessage(message: ClaudeStreamMessage): ClaudeStreamMessage[] {
  const blocks = blocksOf(message);
  const hasTool = blocks.some((b) => b?.type === "tool_use");
  const hasText = blocks.some(isTextBlock);
  if (!hasTool || !hasText) return [message];

  const segments: any[][] = [];
  let current: any[] = [];
  let currentIsTool: boolean | null = null;
  for (const block of blocks) {
    const blockIsTool = block?.type === "tool_use";
    if (currentIsTool !== null && blockIsTool !== currentIsTool) {
      segments.push(current);
      current = [];
    }
    current.push(block);
    currentIsTool = blockIsTool;
  }
  if (current.length > 0) segments.push(current);

  return segments.map((content) => ({
    ...message,
    message: { ...message.message, content },
  }));
}

function roleOf(message: ClaudeStreamMessage): Role {
  // System events (init, hooks, compact boundaries) are not shown, except the
  // short notices Opcode adds itself (e.g. "Session cancelled by user").
  if (message.type === "system") {
    const hasNotice =
      message.subtype !== "init" && typeof message.result === "string" && message.result.trim() !== "";
    return hasNotice ? "visible" : "hidden";
  }

  if ((message.type === "assistant" || message.type === "user") && isSubagentMessage(message)) {
    return "step";
  }

  if (message.type === "assistant") {
    const blocks = blocksOf(message);
    if (blocks.some(isTextBlock)) return "visible";
    if (blocks.some((b) => b?.type === "tool_use")) return "step";
    if (blocks.some((b) => b?.type === "thinking")) return "soft";
    return "hidden";
  }

  if (message.type === "user") {
    const blocks = blocksOf(message);
    if (blocks.length > 0 && blocks.every((b) => b?.type === "tool_result")) return "step";
    return "visible";
  }

  // DFO fork: Codex approval cards always show; their "resolved" lines never do
  if ((message.type as string) === "codex_approval") return "visible";

  // Result lines and conversation summaries render; other history entry types
  // (file snapshots and similar bookkeeping) have nothing to show.
  const type = message.type as string;
  return type === "result" || type === "summary" ? "visible" : "hidden";
}

/**
 * Turn the displayable message list into chat rows: consecutive tool steps
 * between two text replies become one "steps" row. A thinking-only run is
 * one collapsed "Thought" row.
 */
export function buildChatRenderItems(messages: ClaudeStreamMessage[]): ChatRenderItem[] {
  const items: ChatRenderItem[] = [];
  let run: ClaudeStreamMessage[] = [];
  let runKeys: string[] = [];

  const flush = () => {
    if (run.length === 0) return;

    let toolUses = 0;
    let toolResults = 0;
    const toolNames: string[] = [];

    for (const m of run) {
      for (const block of blocksOf(m)) {
        if (block?.type === "tool_use") {
          toolUses += 1;
          if (!isSubagentMessage(m) && typeof block.name === "string") {
            const name = prettyToolName(block.name);
            if (!toolNames.includes(name)) toolNames.push(name);
          }
        } else if (block?.type === "tool_result") {
          toolResults += 1;
        }
      }
    }

    // DFO 11.21.26: every run is one row, thinking-only runs included, and the
    // key comes from the run's first message. So while a reply streams in, the
    // row only changes its label ("Thinking" -> "Working through N steps")
    // instead of a thinking box appearing and then being swapped out.
    const stepCount = toolUses > 0 ? toolUses : toolResults;
    items.push({
      kind: "steps",
      key: `steps-${runKeys[0]}`,
      messages: run,
      stepCount,
      toolNames,
    });

    run = [];
    runKeys = [];
  };

  messages.forEach((original, index) => {
    const parts =
      original.type === "assistant" && !isSubagentMessage(original)
        ? splitAssistantMessage(original)
        : [original];

    parts.forEach((m, partIndex) => {
      const key = `msg-${index}-${partIndex}`;
      const role = roleOf(m);
      if (role === "hidden") return;
      if (role === "step" || role === "soft") {
        run.push(m);
        runKeys.push(key);
        return;
      }
      flush();
      items.push({ kind: "message", key, message: m });
    });
  });
  flush();

  return items;
}
