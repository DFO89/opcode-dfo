import React, { useState } from "react";
import { Check, CheckCheck, FilePen, ShieldQuestion, SquareTerminal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";
import { apiCall } from "@/lib/apiAdapter";
import type { ClaudeStreamMessage } from "../AgentExecution";

/**
 * DFO fork (12.30.26): a Codex approval request as a yes/no card. Names the
 * exact file (or command) and shows the change. Yes = accept, No = decline.
 * The backend line looks like:
 *   { type: "codex_approval", request_id, thread_id, kind: "fileChange",
 *     changes: [{ path, kind: "add"|"update"|"delete", diff }], reason }
 *   { type: "codex_approval", request_id, thread_id, kind: "commandExecution",
 *     command, cwd, reason }
 * A later { type: "codex_approval_resolved", request_id, decision } closes it.
 *
 * DFO fork (12.31.26): the same card serves ACP agents (`acp: true`,
 * `agent_name`, `chat_id`), answered through `engine_answer`. A `guard_note`
 * is Opcode's warning for a notes-vault functionality file.
 */

const KIND_LABEL: Record<string, string> = {
  add: "Create",
  update: "Edit",
  delete: "Delete",
};

/** Colors + and - lines of a diff; an added file's diff is just its content */
const DiffView: React.FC<{ diff: string; kind: string }> = ({ diff, kind }) => {
  const lines = diff.replace(/\n$/, "").split("\n");
  return (
    <pre className="text-xs font-mono max-h-72 overflow-auto rounded-md border bg-background p-2 whitespace-pre-wrap break-all">
      {lines.map((line, i) => {
        const added = kind === "add" || (line.startsWith("+") && !line.startsWith("+++"));
        const removed = kind === "delete" || (line.startsWith("-") && !line.startsWith("---"));
        return (
          <div
            key={i}
            className={cn(
              added && "text-emerald-600 dark:text-emerald-400",
              removed && "text-red-600 dark:text-red-400",
              line.startsWith("@@") && "text-muted-foreground"
            )}
          >
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
};

export const CodexApprovalCard: React.FC<{
  message: ClaudeStreamMessage;
  streamMessages: ClaudeStreamMessage[];
  className?: string;
}> = ({ message, streamMessages, className }) => {
  const m = message as any;
  const [sending, setSending] = useState<"accept" | "always" | "decline" | null>(null);
  // DFO fork (12.31.26): Codex's proposed "allow commands like this" rule.
  // Opcode only sends it when the rule is narrow and nothing was flagged.
  const alwaysPrefix: string[] | null =
    !m.acp && Array.isArray(m.always_prefix) && m.always_prefix.length > 0 ? m.always_prefix : null;
  const [error, setError] = useState<string | null>(null);

  const resolved = streamMessages.find(
    (x: any) =>
      x.type === "codex_approval_resolved" &&
      JSON.stringify(x.request_id) === JSON.stringify(m.request_id)
  ) as any;
  const decision: string | null | undefined = resolved ? resolved.decision : undefined;
  const isOpen = resolved === undefined;

  const answer = async (d: "accept" | "always" | "decline") => {
    setSending(d);
    setError(null);
    try {
      if (m.acp) {
        if (d === "always") throw new Error("Always isn't available for this agent");
        await apiCall("engine_answer", { chatId: m.chat_id, requestId: m.request_id, decision: d });
      } else {
        await api.codexAnswerApproval(m.thread_id, m.request_id, d);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(null);
    }
  };

  const isFile = m.kind === "fileChange";
  const who: string = typeof m.agent_name === "string" && m.agent_name ? m.agent_name : "Codex";
  const changes: Array<{ path: string; kind: string; diff: string }> = Array.isArray(m.changes)
    ? m.changes
    : [];
  const title = isFile
    ? changes.length === 1
      ? `${who} wants to ${(KIND_LABEL[changes[0].kind] || "Edit").toLowerCase()} a file`
      : `${who} wants to change ${changes.length} files`
    : m.kind === "toolCall"
      ? `${who} wants to use a tool`
      : `${who} wants to run a command`;

  return (
    <div
      className={cn(
        "rounded-lg border p-3 space-y-3",
        isOpen ? "border-amber-500/60 bg-amber-500/5" : "border-border bg-muted/20 opacity-80",
        className
      )}
    >
      <div className="flex items-center gap-2 text-sm font-medium">
        {isFile ? (
          <FilePen className="h-4 w-4 text-amber-500" />
        ) : (
          <SquareTerminal className="h-4 w-4 text-amber-500" />
        )}
        <span>{title}</span>
      </div>

      {isFile && changes.length === 0 && (
        <div className="text-xs text-muted-foreground flex items-center gap-1.5">
          <ShieldQuestion className="h-3.5 w-3.5" />
          {who} didn't say which file. Saying no is the safe answer.
        </div>
      )}

      {changes.map((c, i) => (
        <div key={i} className="space-y-1.5">
          <div className="text-xs">
            <span className="font-semibold">{KIND_LABEL[c.kind] || "Edit"}:</span>{" "}
            <code className="font-mono break-all select-all">{c.path}</code>
          </div>
          {c.diff && <DiffView diff={c.diff} kind={c.kind} />}
        </div>
      ))}

      {!isFile && (
        <div className="space-y-1.5">
          <pre className="text-xs font-mono rounded-md border bg-background p-2 whitespace-pre-wrap break-all select-all">
            {m.command || "(no command given)"}
          </pre>
          {m.cwd && (
            <div className="text-xs text-muted-foreground">
              In <code className="font-mono break-all">{m.cwd}</code>
            </div>
          )}
        </div>
      )}

      {typeof m.guard_note === "string" && m.guard_note && (
        <div className="text-xs rounded-md border border-red-500/50 bg-red-500/10 p-2 text-red-700 dark:text-red-300">
          {m.guard_note}
        </div>
      )}

      {typeof m.reason === "string" && m.reason.trim() && (
        <div className="text-xs text-muted-foreground">Reason: {m.reason}</div>
      )}

      {isOpen && alwaysPrefix && (
        <div className="text-xs text-muted-foreground">
          Always = yes, and never ask again for commands starting with{" "}
          <code className="font-mono break-all">{alwaysPrefix.join(" ")}</code>
        </div>
      )}

      {isOpen ? (
        <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => answer("accept")} disabled={sending !== null} className="gap-1">
            <Check className="h-3.5 w-3.5" />
            {sending === "accept" ? "Sending..." : "Yes"}
          </Button>
          {alwaysPrefix && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => answer("always")}
              disabled={sending !== null}
              className="gap-1"
            >
              <CheckCheck className="h-3.5 w-3.5" />
              {sending === "always" ? "Sending..." : "Always"}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => answer("decline")}
            disabled={sending !== null}
            className="gap-1"
          >
            <X className="h-3.5 w-3.5" />
            {sending === "decline" ? "Sending..." : "No"}
          </Button>
          {error && <span className="text-xs text-destructive">{error}</span>}
        </div>
        {alwaysPrefix && (
          <div className="text-xs text-muted-foreground">
            You can undo this anytime in Settings &gt; Always allowed.
          </div>
        )}
        </div>
      ) : (
        <div className="text-xs font-medium">
          {decision === "accept" ? (
            <span className="text-emerald-600 dark:text-emerald-400">You said yes.</span>
          ) : decision === "always" ? (
            <span className="text-emerald-600 dark:text-emerald-400">
              You said always. Commands like this won't ask again.
            </span>
          ) : decision === "decline" ? (
            <span className="text-red-600 dark:text-red-400">You said no.</span>
          ) : (
            <span className="text-muted-foreground">Closed without an answer (the turn ended).</span>
          )}
        </div>
      )}
    </div>
  );
};

/** Collapsed-step view of a Codex file change (tool name "codex_patch") */
export const CodexPatchWidget: React.FC<{ file_path?: string; kind?: string; diff?: string; result?: any }> = ({
  file_path,
  kind = "update",
  diff = "",
  result,
}) => {
  const resultText =
    typeof result?.content === "string" ? result.content : result ? JSON.stringify(result.content) : "";
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 text-sm">
        <FilePen className="h-4 w-4 text-muted-foreground" />
        <span className="font-medium">{KIND_LABEL[kind] || "Edit"}</span>
        <code className="font-mono text-xs break-all">{file_path}</code>
      </div>
      {diff && <DiffView diff={diff} kind={kind} />}
      {resultText && <div className="text-xs text-muted-foreground">{resultText}</div>}
    </div>
  );
};
