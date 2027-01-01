import React, { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { AlertTriangle, Clock, Loader2, MessageSquare, Search, Trash2, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Pagination } from "@/components/ui/pagination";
import { ClaudeMemoriesDropdown } from "@/components/ClaudeMemoriesDropdown";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useTabContext } from "@/contexts/TabContext";
import { cn } from "@/lib/utils";
import { truncateText, getFirstLine } from "@/lib/date-utils";
import {
  deleteSessionPermanently,
  getRunningSessionIds,
  getSessionDisplayName,
  SESSION_DELETED_EVENT,
  type SessionDeletedDetail,
} from "@/lib/dfoSessions";
import {
  requestChatFind,
  searchChatText,
  searchWords,
  wordStartIndexes,
  type ChatSearchHit,
} from "@/lib/dfoChatSearch";
import type { Session, ClaudeMdFile } from "@/lib/api";
import { engineInfo, isCustomEngine } from "@/lib/dfoEngines";
import { api } from "@/lib/api";
import { forgetQuickThread } from "@/lib/dfoCodex";

/** DFO fork (12.31.26): Codex and Quick chats delete through Codex */
const onCodex = (s: Pick<Session, "engine">): boolean => {
  const e = engineInfo(s.engine).engine;
  return e === "codex" || e === "quick";
};

interface SessionListProps {
  /**
   * Array of sessions to display
   */
  sessions: Session[];
  /**
   * The current project path being viewed
   */
  projectPath: string;
  /**
   * Optional callback to go back to project list (deprecated - use tabs instead)
   */
  onBack?: () => void;
  /**
   * Callback when a session is clicked
   */
  onSessionClick?: (session: Session) => void;
  /**
   * Callback when a CLAUDE.md file should be edited
   */
  onEditClaudeFile?: (file: ClaudeMdFile) => void;
  /**
   * Callback after a chat was permanently deleted (remove it from the list)
   */
  onSessionDeleted?: (session: Session) => void;
  /**
   * Optional className for styling
   */
  className?: string;
}

const ITEMS_PER_PAGE = 12;

/** Snippet with the search words in bold. */
const HighlightedSnippet: React.FC<{ text: string; words: string[] }> = ({ text, words }) => {
  const lower = text.toLowerCase();
  const marks: Array<[number, number]> = [];
  for (const w of words) {
    for (const i of wordStartIndexes(lower, w)) marks.push([i, i + w.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  const parts: React.ReactNode[] = [];
  let pos = 0;
  marks.forEach(([start, end], k) => {
    if (start < pos) return; // overlapping word: already bold
    if (start > pos) parts.push(text.slice(pos, start));
    parts.push(
      <mark key={k} className="bg-primary/25 text-foreground rounded-sm px-0.5">
        {text.slice(start, end)}
      </mark>
    );
    pos = end;
  });
  parts.push(text.slice(pos));
  return <>{parts}</>;
};

const formatSessionDate = (session: Session) =>
  (session.message_timestamp
    ? new Date(session.message_timestamp)
    : new Date(session.created_at * 1000)
  ).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });

// Chat ID chip (DFO fork): shows the last 8 characters, click copies the
// full session ID without opening the chat
const CopySessionIdButton: React.FC<{ id: string }> = ({ id }) => {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async (e) => {
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(id);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard unavailable */
        }
      }}
      className="-ml-1 px-1 rounded text-caption font-mono text-muted-foreground hover:bg-primary/10 hover:text-primary transition-colors"
      title={`Copy chat ID: ${id}`}
      aria-label="Copy chat ID"
    >
      {copied ? "Copied" : id.slice(-8)}
    </button>
  );
};

// Date of the latest message or reply (DFO fork); the list is sorted by it
const formatLastActive = (session: Session) =>
  session.last_activity
    ? new Date(session.last_activity * 1000).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
      })
    : formatSessionDate(session);

/**
 * SessionList component - Displays paginated sessions for a specific project
 * 
 * @example
 * <SessionList
 *   sessions={sessions}
 *   projectPath="/Users/example/project"
 *   onBack={() => setSelectedProject(null)}
 *   onSessionClick={(session) => console.log('Selected session:', session)}
 * />
 */
export const SessionList: React.FC<SessionListProps> = ({
  sessions,
  projectPath,
  onSessionClick,
  onEditClaudeFile,
  onSessionDeleted,
  className,
}) => {
  const [currentPage, setCurrentPage] = useState(1);
  const [query, setQuery] = useState("");
  const { tabs } = useTabContext();

  // Full-text search inside the chats (backend), run after a short pause in typing
  const [textHits, setTextHits] = useState<Map<string, ChatSearchHit> | null>(null);
  const [searchingText, setSearchingText] = useState(false);
  const [textSearchError, setTextSearchError] = useState<string | null>(null);
  const searchSeqRef = React.useRef(0);
  const projectId = sessions[0]?.project_id;
  const words = React.useMemo(() => searchWords(query), [query]);

  React.useEffect(() => {
    const seq = ++searchSeqRef.current;
    setTextSearchError(null);
    if (!projectId || query.trim().length < 2) {
      setTextHits(null);
      setSearchingText(false);
      return;
    }
    setSearchingText(true);
    const timer = window.setTimeout(async () => {
      try {
        const hits = await searchChatText(projectId, query);
        if (seq !== searchSeqRef.current) return; // a newer search started
        setTextHits(new Map(hits.map(h => [h.session_id, h])));
      } catch (err) {
        if (seq !== searchSeqRef.current) return;
        setTextHits(null);
        setTextSearchError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === searchSeqRef.current) setSearchingText(false);
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [projectId, query]);

  // Search: a chat shows if every word is in its name, first message, date
  // or id, or if the full-text search found a message with every word
  const filteredSessions = React.useMemo(() => {
    if (words.length === 0) return sessions;
    return sessions.filter(session => {
      if (textHits?.has(session.id)) return true;
      const haystack = [
        session.title,
        session.first_message,
        formatSessionDate(session),
        formatLastActive(session),
        session.id,
      ].filter(Boolean).join(" ").toLowerCase();
      return words.every(w => haystack.includes(w));
    });
  }, [sessions, words, textHits]);

  // Delete confirmation state
  const [pendingDelete, setPendingDelete] = useState<Session | null>(null);
  const [pendingIsRunning, setPendingIsRunning] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const isRunningInTabs = (sessionId: string) =>
    tabs.some(t => t.type === 'chat' && t.sessionId === sessionId && t.status === 'running');

  const openDeleteDialog = async (session: Session) => {
    setDeleteError(null);
    setIsDeleting(false);
    setPendingIsRunning(isRunningInTabs(session.id));
    setPendingDelete(session);
    // Also ask the backend, which knows about every Claude process Opcode started
    const running = await getRunningSessionIds();
    if (running.has(session.id)) setPendingIsRunning(true);
  };

  const closeDeleteDialog = () => {
    if (isDeleting) return;
    setPendingDelete(null);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    const session = pendingDelete;
    if (!session || isDeleting) return;
    if (pendingIsRunning || isRunningInTabs(session.id)) {
      setPendingIsRunning(true);
      return;
    }
    setIsDeleting(true);
    setDeleteError(null);
    try {
      // DFO fork (12.31.26): Codex and Quick chats are deleted through Codex
      if (onCodex(session)) {
        await api.codexDeleteThread(session.id);
        forgetQuickThread(session.id);
      } else if (isCustomEngine(session.engine)) {
        await api.engineChatDelete(session.id);
      } else {
        await deleteSessionPermanently(session.project_id, session.id);
      }
      const detail: SessionDeletedDetail = { sessionId: session.id, projectId: session.project_id };
      window.dispatchEvent(new CustomEvent(SESSION_DELETED_EVENT, { detail }));
      onSessionDeleted?.(session);
      setPendingDelete(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsDeleting(false);
    }
  };

  const pendingName = pendingDelete
    ? getSessionDisplayName(pendingDelete, 120) || `Chat ${pendingDelete.id.slice(-8)}`
    : '';

  // Calculate pagination
  const totalPages = Math.ceil(filteredSessions.length / ITEMS_PER_PAGE);
  const startIndex = (currentPage - 1) * ITEMS_PER_PAGE;
  const endIndex = startIndex + ITEMS_PER_PAGE;
  const currentSessions = filteredSessions.slice(startIndex, endIndex);
  
  // Reset to page 1 if sessions or the search change
  React.useEffect(() => {
    setCurrentPage(1);
  }, [sessions.length, query]);
  
  return (
    <TooltipProvider>
      <div className={cn("space-y-4", className)}>
      {/* CLAUDE.md Memories Dropdown */}
      {onEditClaudeFile && (
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, delay: 0.1 }}
        >
          <ClaudeMemoriesDropdown
            projectPath={projectPath}
            onEditFile={onEditClaudeFile}
          />
        </motion.div>
      )}

      {/* Search chats */}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape") setQuery(""); }}
          placeholder="Search chats (names and everything said in them)"
          aria-label="Search chats"
          className="pl-9 pr-16"
        />
        {searchingText && (
          <Loader2 className="absolute right-9 top-1/2 -translate-y-1/2 h-3.5 w-3.5 animate-spin text-muted-foreground" />
        )}
        {query && (
          <button
            type="button"
            onClick={() => setQuery("")}
            className="absolute right-2 top-1/2 -translate-y-1/2 h-6 w-6 flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            title="Clear search"
            aria-label="Clear search"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {textSearchError && (
        <p className="text-xs text-destructive">Searching inside chats failed: {textSearchError}</p>
      )}

      {query && filteredSessions.length === 0 && !searchingText && (
        <p className="text-sm text-muted-foreground text-center py-8">
          No chats match "{query}"
        </p>
      )}

      <AnimatePresence mode="popLayout">
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {currentSessions.map((session, index) => (
            <motion.div
              key={session.id}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -20 }}
              transition={{
                duration: 0.3,
                delay: index * 0.05,
                ease: [0.4, 0, 0.2, 1],
              }}
            >
              <Card
                className={cn(
                  "p-3 hover:bg-accent/50 transition-all duration-200 cursor-pointer group h-full",
                  session.todo_data && "bg-primary/5"
                )}
                onClick={() => {
                  // Opened from a text match: the chat opens its find bar on the search
                  if (textHits?.has(session.id)) requestChatFind(session.id, query);
                  // Emit a special event for Claude Code session navigation
                  const event = new CustomEvent('claude-session-selected', { 
                    detail: { session, projectPath } 
                  });
                  window.dispatchEvent(event);
                  onSessionClick?.(session);
                }}
              >
                <div className="flex flex-col h-full">
                  <div className="flex-1">
                    {/* Session header: chat name (renamed or AI title) or date */}
                    <div className="flex items-start justify-between mb-2 gap-2">
                      <div className="flex items-start gap-1.5 flex-1 min-w-0">
                        {session.title ? (
                          <MessageSquare className="h-4 w-4 text-primary shrink-0 mt-0.5" />
                        ) : (
                          <Clock className="h-4 w-4 text-primary shrink-0 mt-0.5" />
                        )}
                        <div className="flex-1 min-w-0">
                          <p
                            className="text-body-small font-medium truncate"
                            title={session.title || undefined}
                          >
                            {session.title || `Session on ${formatSessionDate(session)}`}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {/* DFO fork (12.30.26): which engine runs this chat */}
                        <span
                          className={cn(
                            "inline-flex items-center px-1.5 py-0.5 rounded text-caption font-medium",
                            engineInfo(session.engine).cardClass
                          )}
                        >
                          {engineInfo(session.engine).cardLabel}
                        </span>
                        {session.todo_data && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-caption font-medium bg-primary/10 text-primary">
                            Todo
                          </span>
                        )}
                        {(engineInfo(session.engine).engine === "claude" || onCodex(session) || isCustomEngine(session.engine)) && <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openDeleteDialog(session);
                          }}
                          className="h-6 w-6 -mr-1 -mt-0.5 flex items-center justify-center rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-destructive/15 hover:text-destructive transition-all duration-150"
                          title="Delete chat"
                          aria-label="Delete chat"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>}
                      </div>
                    </div>
                    
                    {/* Search match in the chat's text, else the first message */}
                    {textHits?.get(session.id) ? (
                      <p className="text-caption text-muted-foreground line-clamp-3 mb-2">
                        <span className="font-medium text-foreground/80">
                          {textHits.get(session.id)!.role === "user" ? "You: " : "Claude: "}
                        </span>
                        <HighlightedSnippet text={textHits.get(session.id)!.snippet} words={words} />
                      </p>
                    ) : session.first_message ? (
                      <p className="text-caption text-muted-foreground line-clamp-2 mb-2">
                        {truncateText(getFirstLine(session.first_message), 120)}
                      </p>
                    ) : (
                      <p className="text-caption text-muted-foreground/60 italic mb-2">
                        No messages yet
                      </p>
                    )}
                  </div>
                  
                  {/* Metadata footer */}
                  <div className="flex items-center justify-between pt-2 border-t">
                    {textHits?.get(session.id) ? (
                      <p className="text-caption text-primary">
                        {textHits.get(session.id)!.match_count} matching{" "}
                        {textHits.get(session.id)!.match_count === 1 ? "message" : "messages"}
                      </p>
                    ) : (
                      <CopySessionIdButton id={session.id} />
                    )}
                    {session.title ? (
                      <p
                        className="text-caption text-muted-foreground"
                        title={`Started ${formatSessionDate(session)}`}
                      >
                        {formatLastActive(session)}
                      </p>
                    ) : session.todo_data ? (
                      <MessageSquare className="h-3 w-3 text-primary" />
                    ) : null}
                  </div>
                </div>
              </Card>
            </motion.div>
          ))}
        </div>
      </AnimatePresence>
      
        <Pagination
          currentPage={currentPage}
          totalPages={totalPages}
          onPageChange={setCurrentPage}
        />
      </div>

      {/* Delete confirmation: nothing is deleted until DFO clicks the button */}
      <Dialog open={pendingDelete !== null} onOpenChange={(open) => { if (!open) closeDeleteDialog(); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete this chat?</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3 pt-1">
                <p className="text-sm font-medium text-foreground break-words">
                  "{pendingName}"
                </p>
                <p>
                  This permanently deletes the chat from your computer. It can't be undone
                  {pendingDelete && isCustomEngine(pendingDelete.engine) ? "." : (
                    <>
                      , and the chat will also disappear from{" "}
                      <span className="font-mono">
                        {pendingDelete && onCodex(pendingDelete) ? "codex resume" : "claude --resume"}
                      </span>{" "}
                      in the terminal.
                    </>
                  )}
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>

          {pendingIsRunning && (
            <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>This chat is running right now. Stop it before deleting it.</span>
            </div>
          )}

          {deleteError && (
            <div className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-xs text-destructive break-words">
              {deleteError}
            </div>
          )}

          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={closeDeleteDialog} disabled={isDeleting}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={confirmDelete}
              disabled={isDeleting || pendingIsRunning}
            >
              {isDeleting ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Trash2 className="mr-2 h-4 w-4" />
              )}
              Delete permanently
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  );
}; 