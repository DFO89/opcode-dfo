import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { 
  Copy,
  ChevronDown,
  GitBranch,
  ChevronUp,
  X,
  Wrench
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover } from "@/components/ui/popover";
import { api, type Session } from "@/lib/api";
import { getErrorMessage, isTauriRuntime } from "@/lib/apiAdapter";
import { cn } from "@/lib/utils";
import { listen, type UnlistenFn } from "@/lib/tauriEvents";
import { StreamMessage } from "./StreamMessage";
import { ToolStepsGroup } from "./claude-code-session/ToolStepsGroup";
import { buildChatRenderItems } from "./claude-code-session/messageGrouping";
import { FloatingPromptInput, type FloatingPromptInputRef } from "./FloatingPromptInput";
import { StatusBar } from "./StatusBar";
import { QuoteReplyBubble, readChatSelection } from "./QuoteReplyBubble";
import { useHud } from "@/lib/hud";
import { ConversationModeToggle } from "./ConversationModeToggle";
import { ErrorBoundary } from "./ErrorBoundary";
import { TimelineNavigator } from "./TimelineNavigator";
import { CheckpointSettings } from "./CheckpointSettings";
import { SlashCommandsManager } from "./SlashCommandsManager";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { TooltipProvider, TooltipSimple } from "@/components/ui/tooltip-modern";
import { SplitPane } from "@/components/ui/split-pane";
import { WebviewPreview } from "./WebviewPreview";
import type { ClaudeStreamMessage } from "./AgentExecution";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useTrackEvent, useComponentMetrics, useWorkflowTracking } from "@/hooks";
import { SessionPersistenceService } from "@/services/sessionPersistence";
import { customIdOf, isCustomEngine } from "@/lib/dfoEngines";
import { cliModel, engineLabel, engineOfModel, engineOfSession, modelOfEngine, promptModelLabel, rememberQuickThread, runsOnCodex, type ChatEngine, type PromptModel } from "@/lib/dfoCodex";
import { ChatFindBar } from "./claude-code-session/ChatFindBar";
import {
  CHAT_FIND_EVENT,
  matchesAllWords,
  messageSearchText,
  searchWords,
  takePendingFind,
  wordStartIndexes,
} from "@/lib/dfoChatSearch";

interface ClaudeCodeSessionProps {
  /**
   * Optional session to resume (when clicking from SessionList)
   */
  session?: Session;
  /**
   * Initial project path (for new sessions)
   */
  initialProjectPath?: string;
  /**
   * Callback to go back
   */
  onBack: () => void;
  /**
   * Callback to open hooks configuration
   */
  onProjectSettings?: (projectPath: string) => void;
  /**
   * Optional className for styling
   */
  className?: string;
  /**
   * Callback when streaming state changes
   */
  onStreamingChange?: (isStreaming: boolean, sessionId: string | null) => void;
  /**
   * Callback when project path changes
   */
  onProjectPathChange?: (path: string) => void;
  /**
   * DFO fork: whether this chat's tab is the one showing. Hidden tabs lose
   * their scroll position, so the chat restores it when shown again.
   */
  isActive?: boolean;
  /** DFO fork: model (and so engine) the picker starts on in a new chat */
  initialModel?: PromptModel;
  /** DFO fork: the engine this chat runs on (or will, before the first prompt) */
  onEngineChange?: (engine: ChatEngine) => void;
  /** DFO fork: open a fresh chat on the other engine, in a new tab */
  onStartFreshChat?: (model: PromptModel) => void;
}

/**
 * ClaudeCodeSession component for interactive Claude Code sessions
 * 
 * @example
 * <ClaudeCodeSession onBack={() => setView('projects')} />
 */
export const ClaudeCodeSession: React.FC<ClaudeCodeSessionProps> = ({
  session,
  initialProjectPath = "",
  className,
  onStreamingChange,
  onProjectPathChange,
  isActive = true,
  initialModel,
  onEngineChange,
  onStartFreshChat,
}) => {
  const [projectPath] = useState(initialProjectPath || session?.project_path || "");
  const [messages, setMessages] = useState<ClaudeStreamMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  // DFO fork: stall notice. Time of the last stream message, and seconds of silence once past 30s.
  const lastStreamAtRef = useRef<number>(Date.now());
  const [stallSeconds, setStallSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [rawJsonlOutput, setRawJsonlOutput] = useState<string[]>([]);
  const [copyPopoverOpen, setCopyPopoverOpen] = useState(false);
  const [isFirstPrompt, setIsFirstPrompt] = useState(!session);
  const [totalTokens, setTotalTokens] = useState(0);
  const [extractedSessionInfo, setExtractedSessionInfo] = useState<{ sessionId: string; projectId: string } | null>(null);
  const [claudeSessionId, setClaudeSessionId] = useState<string | null>(null);
  const [showTimeline, setShowTimeline] = useState(false);
  const [timelineVersion, setTimelineVersion] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [showForkDialog, setShowForkDialog] = useState(false);
  const [showSlashCommandsSettings, setShowSlashCommandsSettings] = useState(false);
  const [forkCheckpointId, setForkCheckpointId] = useState<string | null>(null);
  const [forkSessionName, setForkSessionName] = useState("");
  
  // Queued prompts state
  const [queuedPrompts, setQueuedPrompts] = useState<Array<{ id: string; prompt: string; model: PromptModel; codexModel?: string | null }>>([]);

  // Status bar: model picked in the prompt bar (Opus by default)
  // DFO fork (12.30.26): a resumed chat keeps its engine; a new chat takes the picker's
  const startModel: PromptModel = session
    ? modelOfEngine(engineOfSession(session))
    : (initialModel ?? "opus");
  const [selectedModel, setSelectedModel] = useState<PromptModel>(startModel);
  const [selectedCodexModel, setSelectedCodexModel] = useState<string | null>(null);
  // Engine of a started chat (null until a new chat's first prompt)
  const [chatEngine, setChatEngine] = useState<ChatEngine | null>(session ? engineOfSession(session) : null);
  const chatEngineRef = useRef<ChatEngine | null>(chatEngine);
  chatEngineRef.current = chatEngine;
  const [pendingSwitchModel, setPendingSwitchModel] = useState<PromptModel | null>(null);
  // Bumped when a response finishes so the Conversation Mode toggle re-reads
  // the flag file (a new chat's SessionStart hook deletes it)
  const [responsesFinished, setResponsesFinished] = useState(0);

  // New state for preview feature
  const [showPreview, setShowPreview] = useState(false);
  const [previewUrl, setPreviewUrl] = useState("");
  const [showPreviewPrompt, setShowPreviewPrompt] = useState(false);
  const [splitPosition, setSplitPosition] = useState(50);
  const [isPreviewMaximized, setIsPreviewMaximized] = useState(false);
  
  // Add collapsed state for queued prompts
  const [queuedPromptsCollapsed, setQueuedPromptsCollapsed] = useState(false);

  const parentRef = useRef<HTMLDivElement>(null);
  const unlistenRefs = useRef<UnlistenFn[]>([]);
  const hasActiveSessionRef = useRef(false);
  const floatingPromptRef = useRef<FloatingPromptInputRef>(null);
  const lastSentPromptRef = useRef<string>('');
  // DFO fork: tag of the run this chat started, so it only hears its own run
  const runTagRef = useRef<string | null>(null);
  const queuedPromptsRef = useRef<Array<{ id: string; prompt: string; model: PromptModel; codexModel?: string | null }>>([]);
  const isMountedRef = useRef(true);
  const hud = useHud(); // DFO fork: HUD theme labels
  const isListeningRef = useRef(false);
  const sessionStartTime = useRef<number>(Date.now());
  const isIMEComposingRef = useRef(false);
  
  // Session metrics state for enhanced analytics
  const sessionMetrics = useRef({
    firstMessageTime: null as number | null,
    promptsSent: 0,
    toolsExecuted: 0,
    toolsFailed: 0,
    filesCreated: 0,
    filesModified: 0,
    filesDeleted: 0,
    codeBlocksGenerated: 0,
    errorsEncountered: 0,
    lastActivityTime: Date.now(),
    toolExecutionTimes: [] as number[],
    checkpointCount: 0,
    wasResumed: !!session,
    modelChanges: [] as Array<{ from: string; to: string; timestamp: number }>,
  });

  // Analytics tracking
  const trackEvent = useTrackEvent();
  useComponentMetrics('ClaudeCodeSession');
  // const aiTracking = useAIInteractionTracking('sonnet'); // Default model
  const workflowTracking = useWorkflowTracking('claude_session');
  
  // Call onProjectPathChange when component mounts with initial path
  useEffect(() => {
    if (onProjectPathChange && projectPath) {
      onProjectPathChange(projectPath);
    }
  }, []); // Only run on mount
  
  // Keep ref in sync with state
  useEffect(() => {
    queuedPromptsRef.current = queuedPrompts;
  }, [queuedPrompts]);

  // DFO fork: the tab badge shows the chat's engine (a new chat: the picker's)
  const shownEngine: ChatEngine = chatEngine ?? engineOfModel(selectedModel);
  useEffect(() => {
    onEngineChange?.(shownEngine);
  }, [shownEngine, onEngineChange]);

  // Get effective session info (from prop or extracted) - use useMemo to ensure it updates
  const effectiveSession = useMemo(() => {
    if (session) return session;
    if (extractedSessionInfo) {
      return {
        id: extractedSessionInfo.sessionId,
        project_id: extractedSessionInfo.projectId,
        project_path: projectPath,
        created_at: Date.now(),
        engine: chatEngine ?? undefined,
      } as Session;
    }
    return null;
  }, [session, extractedSessionInfo, projectPath, chatEngine]);

  // Filter out messages that shouldn't be displayed
  const displayableMessages = useMemo(() => {
    return messages.filter((message, index) => {
      // Skip meta messages that don't have meaningful content
      if (message.isMeta && !message.leafUuid && !message.summary) {
        return false;
      }

      // Skip user messages that only contain tool results that are already displayed
      if (message.type === "user" && message.message) {
        if (message.isMeta) return false;

        const msg = message.message;
        if (!msg.content || (Array.isArray(msg.content) && msg.content.length === 0)) {
          return false;
        }

        if (Array.isArray(msg.content)) {
          let hasVisibleContent = false;
          for (const content of msg.content) {
            if (content.type === "text") {
              hasVisibleContent = true;
              break;
            }
            if (content.type === "tool_result") {
              let willBeSkipped = false;
              if (content.tool_use_id) {
                // Look for the matching tool_use in previous assistant messages
                for (let i = index - 1; i >= 0; i--) {
                  const prevMsg = messages[i];
                  if (prevMsg.type === 'assistant' && prevMsg.message?.content && Array.isArray(prevMsg.message.content)) {
                    const toolUse = prevMsg.message.content.find((c: any) => 
                      c.type === 'tool_use' && c.id === content.tool_use_id
                    );
                    if (toolUse) {
                      const toolName = toolUse.name?.toLowerCase();
                      const toolsWithWidgets = [
                        'task', 'edit', 'multiedit', 'todowrite', 'ls', 'read', 
                        'glob', 'bash', 'write', 'grep', 'codex_patch'
                      ];
                      if (toolsWithWidgets.includes(toolName) || toolUse.name?.startsWith('mcp__')) {
                        willBeSkipped = true;
                      }
                      break;
                    }
                  }
                }
              }
              if (!willBeSkipped) {
                hasVisibleContent = true;
                break;
              }
            }
          }
          if (!hasVisibleContent) {
            return false;
          }
        }
      }
      return true;
    });
  }, [messages]);

  // Chat rows: hides system events and collapses runs of tool steps into one row
  const renderItems = useMemo(() => buildChatRenderItems(displayableMessages), [displayableMessages]);

  const rowVirtualizer = useVirtualizer({
    count: renderItems.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 150, // Estimate, will be dynamically measured
    overscan: 5,
    // Measured heights follow the row, not its position, so regrouping never reuses a wrong height
    getItemKey: (index) => renderItems[index]?.key ?? index,
  });

  // Debug logging
  useEffect(() => {
    console.log('[ClaudeCodeSession] State update:', {
      projectPath,
      session,
      extractedSessionInfo,
      effectiveSession,
      messagesCount: messages.length,
      isLoading
    });
  }, [projectPath, session, extractedSessionInfo, effectiveSession, messages.length, isLoading]);

  // Load session history if resuming
  useEffect(() => {
    if (session) {
      // Set the claudeSessionId immediately when we have a session
      setClaudeSessionId(session.id);
      
      // Load session history first, then check for active session
      const initializeSession = async () => {
        await loadSessionHistory();
        // After loading history, check if the session is still active
        if (isMountedRef.current) {
          await checkForActiveSession();
        }
      };
      
      initializeSession();
    }
  }, [session]); // Remove hasLoadedSession dependency to ensure it runs on mount

  // Report streaming state changes
  useEffect(() => {
    onStreamingChange?.(isLoading, claudeSessionId);
  }, [isLoading, claudeSessionId, onStreamingChange]);

  // Auto-scroll to bottom when new rows arrive (DFO: instant, and keyed to
  // the grouped row count, so it doesn't slide around while a reply streams)
  // DFO fork: only follow new output if you're already at the bottom.
  // Scrolled up to read? New replies leave you where you are.
  //
  // DFO fork (11.23.26): two fixes on top.
  // 1. Switching tabs: a hidden tab is display:none, which wipes its scroll
  //    position, so coming back showed the top of the chat. The chat now
  //    remembers where you were (or that you were at the bottom) and puts
  //    you back there when its tab shows again.
  // 2. Bottom not quite reached: rows are virtualized and only measured once
  //    drawn, so the page kept growing after the jump and the last reply sat
  //    below the fold. scrollToBottom re-pins for a few frames until the
  //    height settles, and any growth while you're at the bottom re-pins.
  const stickToBottomRef = useRef(true);
  const savedScrollTopRef = useRef(0);
  const pinFrameRef = useRef<number | null>(null);
  const renderCountRef = useRef(0);
  renderCountRef.current = renderItems.length;

  const stopPinning = () => {
    if (pinFrameRef.current !== null) {
      cancelAnimationFrame(pinFrameRef.current);
      pinFrameRef.current = null;
    }
  };

  const scrollToBottom = useCallback(() => {
    const el = parentRef.current;
    if (!el || renderCountRef.current === 0) return;
    stopPinning();
    stickToBottomRef.current = true;
    rowVirtualizer.scrollToIndex(renderCountRef.current - 1, { align: 'end', behavior: 'auto' });
    let frames = 0;
    let lastHeight = -1;
    let stableFrames = 0;
    const step = () => {
      const node = parentRef.current;
      if (!node || !stickToBottomRef.current) {
        pinFrameRef.current = null;
        return;
      }
      node.scrollTop = node.scrollHeight;
      stableFrames = node.scrollHeight === lastHeight ? stableFrames + 1 : 0;
      lastHeight = node.scrollHeight;
      frames += 1;
      // Keep going until the height holds still for a few frames (max ~1 s)
      pinFrameRef.current = stableFrames < 4 && frames < 60 ? requestAnimationFrame(step) : null;
    };
    pinFrameRef.current = requestAnimationFrame(step);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowVirtualizer]);

  useEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const onScroll = () => {
      // Hidden (display:none) tabs report zero sizes: ignore, keep the saved spot
      if (el.clientHeight === 0) return;
      savedScrollTopRef.current = el.scrollTop;
      stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    // Safety net (12.1.26): scrolling down while already at the bottom means
    // the chat height may be stale. Re-measure the drawn rows so the rest of
    // the reply becomes reachable without the down-arrow button.
    const remeasureIfStuck = () => {
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 2) return;
      el.querySelectorAll<HTMLElement>(":scope > div > [data-index]").forEach((row) =>
        rowVirtualizer.measureElement(row)
      );
    };
    // You scrolling up wins over any re-pin still in progress
    const onUserScroll = (e: Event) => {
      if (e instanceof WheelEvent && e.deltaY > 0) {
        remeasureIfStuck();
        return;
      }
      stopPinning();
      if (e instanceof WheelEvent) stickToBottomRef.current = false;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onUserScroll, { passive: true });
    el.addEventListener("pointerdown", onUserScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onUserScroll);
      el.removeEventListener("pointerdown", onUserScroll);
    };
  });

  useEffect(() => () => stopPinning(), []);

  // New rows: follow them if you're at the bottom
  useEffect(() => {
    if (isActive && renderItems.length > 0 && stickToBottomRef.current) {
      scrollToBottom();
    }
  }, [renderItems.length, isActive, scrollToBottom]);

  // Rows growing (measured, or a reply streaming in): stay pinned
  const totalSize = rowVirtualizer.getTotalSize();
  useEffect(() => {
    const el = parentRef.current;
    if (!isActive || !el || el.clientHeight === 0 || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [totalSize, isActive]);

  // Tab shown again: back to the bottom, or to where you were reading
  useEffect(() => {
    if (!isActive) {
      stopPinning();
      return;
    }
    const id = requestAnimationFrame(() => {
      const el = parentRef.current;
      if (!el) return;
      if (stickToBottomRef.current) scrollToBottom();
      else el.scrollTop = savedScrollTopRef.current;
    });
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);

  // ---------------------------------------------------------------------
  // DFO fork (12.10.26): find in chat (Ctrl+F). Same matching rules as the
  // Chats list search (dfoChatSearch.ts): DFO's messages and Claude's reply
  // text, every word in one message, words matched at word starts.
  // Matches are highlighted with the CSS Custom Highlight API, so the
  // rendered markdown is never touched.
  // ---------------------------------------------------------------------
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [findFocusKey, setFindFocusKey] = useState(0);
  const findJumpedRef = useRef(false);
  const findOpenRef = useRef(false);
  findOpenRef.current = findOpen;
  // Row to bring on screen (and how many tries are left to draw it)
  const pendingJumpRef = useRef<{ row: number; tries: number } | null>(null);
  const findWords = useMemo(() => searchWords(findQuery), [findQuery]);

  const findMatches = useMemo(() => {
    if (!findOpen || findWords.length === 0) return [] as number[];
    const out: number[] = [];
    renderItems.forEach((item, i) => {
      if (item.kind === "message" && matchesAllWords(messageSearchText(item.message), findWords)) out.push(i);
    });
    return out;
  }, [findOpen, findWords, renderItems]);
  const findMatchSet = useMemo(() => new Set(findMatches), [findMatches]);
  const currentMatchRow = findMatches.length > 0 ? findMatches[Math.min(findIndex, findMatches.length - 1)] : -1;

  const jumpToRow = useCallback((row: number) => {
    stopPinning();
    stickToBottomRef.current = false;
    findJumpedRef.current = true;
    pendingJumpRef.current = { row, tries: 6 };
    rowVirtualizer.scrollToIndex(row, { align: "center", behavior: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowVirtualizer]);

  const goToMatch = useCallback((k: number) => {
    if (findMatches.length === 0) return;
    const n = findMatches.length;
    const idx = ((k % n) + n) % n; // wraps around both ways
    setFindIndex(idx);
    jumpToRow(findMatches[idx]);
  }, [findMatches, jumpToRow]);

  // New search words: start at the match nearest the part of the chat on
  // screen (or the first match when the chat was opened from a search)
  const startFromFirstRef = useRef(false);
  useEffect(() => {
    if (!findOpen || findMatches.length === 0) return;
    let k = 0;
    if (startFromFirstRef.current) {
      startFromFirstRef.current = false;
    } else {
      const firstVisible = rowVirtualizer.getVirtualItems()[0]?.index ?? 0;
      const ahead = findMatches.findIndex(r => r >= firstVisible);
      k = ahead === -1 ? findMatches.length - 1 : ahead;
    }
    setFindIndex(k);
    jumpToRow(findMatches[k]);
    // Only when the words change, not when new rows stream in
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen, findWords.join(" ")]);

  const openFind = useCallback((query?: string, fromSearch = false) => {
    if (query !== undefined) setFindQuery(query);
    startFromFirstRef.current = fromSearch;
    setFindOpen(true);
    setFindFocusKey(k => k + 1);
  }, []);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    pendingJumpRef.current = null;
  }, []);

  // Ctrl+F opens the find bar in the chat that's showing
  useEffect(() => {
    if (!isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openFind();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isActive, openFind]);

  // A search from the Chats list asked this chat to find something
  const findSessionId = session?.id ?? claudeSessionId;
  const applyPendingFind = useCallback(() => {
    if (renderItems.length === 0) return;
    const q = takePendingFind(findSessionId);
    if (q) openFind(q, true);
  }, [renderItems.length, findSessionId, openFind]);
  useEffect(() => {
    if (isActive) applyPendingFind();
  }, [isActive, applyPendingFind]);
  useEffect(() => {
    const onFind = (e: Event) => {
      const id = (e as CustomEvent<{ sessionId: string }>).detail?.sessionId;
      if (id && id === findSessionId) applyPendingFind();
    };
    window.addEventListener(CHAT_FIND_EVENT, onFind);
    return () => window.removeEventListener(CHAT_FIND_EVENT, onFind);
  }, [findSessionId, applyPendingFind]);

  // Paint highlights on the rows that are drawn, after every render (the
  // virtualizer re-renders as you scroll, so new rows get painted too)
  useEffect(() => {
    const registry = (globalThis as any).CSS?.highlights as Map<string, unknown> | undefined;
    const HighlightCtor = (globalThis as any).Highlight;
    const clear = () => {
      registry?.delete("dfo-find");
      registry?.delete("dfo-find-current");
    };
    if (!isActive || !findOpen || findWords.length === 0) {
      if (isActive) clear();
      return;
    }
    const frame = requestAnimationFrame(() => {
      const container = parentRef.current;
      if (!container) return;
      const others: Range[] = [];
      const current: Range[] = [];
      const rows = container.querySelectorAll<HTMLElement>(":scope > div > [data-index]");
      let currentRowEl: HTMLElement | null = null;
      rows.forEach(row => {
        const idx = Number(row.dataset.index);
        if (!findMatchSet.has(idx)) return;
        if (idx === currentMatchRow) currentRowEl = row;
        const bucket = idx === currentMatchRow ? current : others;
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.nodeValue ?? "";
          if (!text.trim()) continue;
          const lower = text.toLowerCase();
          for (const w of findWords) {
            for (const i of wordStartIndexes(lower, w)) {
              const r = document.createRange();
              r.setStart(node, i);
              r.setEnd(node, i + w.length);
              bucket.push(r);
            }
          }
        }
      });
      if (registry && HighlightCtor) {
        registry.set("dfo-find", new HighlightCtor(...others));
        registry.set("dfo-find-current", new HighlightCtor(...current));
      }

      // Bring the current match's text on screen once its row is drawn
      const pending = pendingJumpRef.current;
      if (pending && pending.row === currentMatchRow) {
        const rowEl = currentRowEl as HTMLElement | null;
        if (rowEl) {
          const target = current[0]?.getBoundingClientRect() ?? rowEl.getBoundingClientRect();
          const box = container.getBoundingClientRect();
          container.scrollTop += target.top - box.top - container.clientHeight / 3;
          pendingJumpRef.current = null;
        } else if (pending.tries > 0) {
          pending.tries -= 1;
          rowVirtualizer.scrollToIndex(pending.row, { align: "center", behavior: "auto" });
        } else {
          pendingJumpRef.current = null;
        }
      }
    });
    return () => cancelAnimationFrame(frame);
  });

  // Clear highlights when this chat goes away
  useEffect(() => () => {
    const registry = (globalThis as any).CSS?.highlights as Map<string, unknown> | undefined;
    registry?.delete("dfo-find");
    registry?.delete("dfo-find-current");
  }, []);

  // Calculate total tokens from messages
  useEffect(() => {
    const tokens = messages.reduce((total, msg) => {
      if (msg.message?.usage) {
        return total + msg.message.usage.input_tokens + msg.message.usage.output_tokens;
      }
      if (msg.usage) {
        return total + msg.usage.input_tokens + msg.usage.output_tokens;
      }
      return total;
    }, 0);
    setTotalTokens(tokens);
  }, [messages]);

  // Conversation Mode toggle re-reads the flag when a run starts (system/init
  // arrives after SessionStart hooks ran) and when a response finishes.
  const initMessageCount = useMemo(
    () => messages.filter(m => m.type === "system" && m.subtype === "init").length,
    [messages]
  );
  const conversationModeRefreshKey = `${initMessageCount}:${responsesFinished}`;

  const loadSessionHistory = async () => {
    if (!session) return;
    
    try {
      setIsLoading(true);
      setError(null);
      
      const sessionEngine = engineOfSession(session);
      const isCodex = runsOnCodex(sessionEngine);
      const history = isCustomEngine(sessionEngine)
        ? await api.engineChatHistory(session.id)
        : isCodex
          ? await api.codexLoadHistory(session.id)
          : await api.loadSessionHistory(session.id, session.project_id);
      
      // Save session data for restoration
      if (history && history.length > 0) {
        SessionPersistenceService.saveSession(
          session.id,
          session.project_id,
          session.project_path,
          history.length,
          undefined,
          sessionEngine !== "claude" ? sessionEngine : undefined
        );
      }
      
      // Convert history to messages format
      const loadedMessages: ClaudeStreamMessage[] = history.map(entry => ({
        ...entry,
        type: entry.type || "assistant"
      }));
      
      setMessages(loadedMessages);
      setRawJsonlOutput(history.map(h => JSON.stringify(h)));
      
      // After loading history, we're continuing a conversation
      setIsFirstPrompt(false);
      
      // Scroll to bottom after loading history (re-pins until rows settle)
      setTimeout(() => {
        // A find opened from the Chats list already jumped to its match
        if (loadedMessages.length > 0 && !findJumpedRef.current) scrollToBottom();
      }, 100);
    } catch (err) {
      console.error("Failed to load session history:", err);
      setError(`Failed to load session history: ${getErrorMessage(err)}`);
    } finally {
      setIsLoading(false);
    }
  };

  const checkForActiveSession = async () => {
    // If we have a session prop, check if it's still active (Claude only)
    if (session && engineOfSession(session) === "claude") {
      try {
        const activeSessions = await api.listRunningClaudeSessions();
        const activeSession = activeSessions.find((s: any) => {
          if ('process_type' in s && s.process_type && 'ClaudeSession' in s.process_type) {
            return (s.process_type as any).ClaudeSession.session_id === session.id;
          }
          return false;
        });
        
        if (activeSession) {
          // Session is still active, reconnect to its stream
          console.log('[ClaudeCodeSession] Found active session, reconnecting:', session.id);
          // IMPORTANT: Set claudeSessionId before reconnecting
          setClaudeSessionId(session.id);
          
          // Don't add buffered messages here - they've already been loaded by loadSessionHistory
          // Just set up listeners for new messages
          
          // Set up listeners for the active session
          reconnectToSession(session.id);
        }
      } catch (err) {
        console.error('Failed to check for active sessions:', err);
      }
    }
  };

  const reconnectToSession = async (sessionId: string) => {
    console.log('[ClaudeCodeSession] Reconnecting to session:', sessionId);
    
    // Prevent duplicate listeners
    if (isListeningRef.current) {
      console.log('[ClaudeCodeSession] Already listening to session, skipping reconnect');
      return;
    }
    
    // Clean up previous listeners
    unlistenRefs.current.forEach(unlisten => unlisten());
    unlistenRefs.current = [];
    
    // IMPORTANT: Set the session ID before setting up listeners
    setClaudeSessionId(sessionId);
    
    // Mark as listening
    isListeningRef.current = true;
    
    // Set up session-specific listeners
    const outputUnlisten = await listen(`claude-output:${sessionId}`, async (event: any) => {
      try {
        console.log('[ClaudeCodeSession] Received claude-output on reconnect:', event.payload);
        
        if (!isMountedRef.current) return;
        
        // Store raw JSONL
        setRawJsonlOutput(prev => [...prev, event.payload]);
        
        // Parse and display
        const message = JSON.parse(event.payload) as ClaudeStreamMessage;
        setMessages(prev => [...prev, message]);
      } catch (err) {
        console.error("Failed to parse message:", err, event.payload);
      }
    });

    const errorUnlisten = await listen(`claude-error:${sessionId}`, (event: any) => {
      console.error("Claude error:", event.payload);
      if (isMountedRef.current) {
        setError(event.payload);
      }
    });

    const completeUnlisten = await listen(`claude-complete:${sessionId}`, async (event: any) => {
      console.log('[ClaudeCodeSession] Received claude-complete on reconnect:', event.payload);
      if (isMountedRef.current) {
        setIsLoading(false);
        hasActiveSessionRef.current = false;
        setResponsesFinished(n => n + 1);
      }
    });

    unlistenRefs.current = [outputUnlisten, errorUnlisten, completeUnlisten];
    
    // Mark as loading to show the session is active
    if (isMountedRef.current) {
      setIsLoading(true);
      hasActiveSessionRef.current = true;
    }
  };

  // Project path selection handled by parent tab controls

  const handleSendPrompt = async (prompt: string, model: PromptModel, codexModel?: string | null) => {
    console.log('[ClaudeCodeSession] handleSendPrompt called with:', { prompt, model, projectPath, claudeSessionId, effectiveSession });
    
    if (!projectPath) {
      setError("Please select a project directory first");
      return;
    }

    // If already loading, queue the prompt
    if (!isLoading) lastSentPromptRef.current = prompt; // DFO fork: for restore on cancel
    if (isLoading) {
      const newPrompt = {
        id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        prompt,
        model,
        codexModel
      };
      setQueuedPrompts(prev => [...prev, newPrompt]);
      return;
    }

    // DFO fork (12.30.26): the first prompt fixes the chat's engine
    const engine: ChatEngine = chatEngineRef.current ?? engineOfModel(model);
    if (!chatEngineRef.current) {
      chatEngineRef.current = engine;
      setChatEngine(engine);
    }
    if (engine === "claude" && (model === "codex" || model === "quick" || isCustomEngine(model))) model = "opus"; // never reaches Claude as a model

    try {
      setIsLoading(true);
      setError(null);
      hasActiveSessionRef.current = true;
      
      // For resuming sessions, ensure we have the session ID
      if (effectiveSession && !claudeSessionId) {
        setClaudeSessionId(effectiveSession.id);
      }
      
      // Only clean up and set up new listeners if not already listening
      if (!isListeningRef.current) {
        // Clean up previous listeners
        unlistenRefs.current.forEach(unlisten => unlisten());
        unlistenRefs.current = [];
        
        // Mark as setting up listeners
        isListeningRef.current = true;
        
        // --------------------------------------------------------------------
        // 1️⃣  Event Listener Setup (DFO fork)
        // --------------------------------------------------------------------
        // Every prompt gets its own run tag. The desktop backend sends this
        // run's output, errors and completion on `claude-*:run:<tag>` from the
        // very first line, so this chat only ever hears its own run.
        // Upstream listened on the generic channels, which carry EVERY chat's
        // output: with two chats running at once, one chat could show the
        // other's messages, take its completion event and stop listening,
        // and lose its own reply until the history was reloaded.
        // Web mode has no tagged channels, so it keeps the generic ones.
        // --------------------------------------------------------------------

        const runTag = `run-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        runTagRef.current = runTag;
        const tagged = isTauriRuntime();
        const channel = (base: string) => (tagged ? `${base}:run:${runTag}` : base);
        // Generic channels (web mode only) are shared, so only use them while
        // this chat has a run in flight
        const accept = () => tagged || hasActiveSessionRef.current;

        console.log('[ClaudeCodeSession] Listening on run channels for', runTag);

        let currentSessionId: string | null = claudeSessionId || effectiveSession?.id || null;

        const runOutputUnlisten = await listen(channel('claude-output'), async (event: any) => {
          if (!accept()) return;
          handleStreamMessage(event.payload);

          // Pick up the session id from this run's init message
          try {
            const msg = (typeof event.payload === 'string'
              ? JSON.parse(event.payload)
              : event.payload) as ClaudeStreamMessage;
            if (msg.type === 'system' && msg.subtype === 'init' && msg.session_id
                && msg.session_id !== currentSessionId) {
              console.log('[ClaudeCodeSession] Session id from init:', msg.session_id);
              currentSessionId = msg.session_id;
              setClaudeSessionId(msg.session_id);

              // If we haven't extracted session info before, do it now
              if (!extractedSessionInfo) {
                const projectId = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
                setExtractedSessionInfo({ sessionId: msg.session_id, projectId });

                // Save session data for restoration
                SessionPersistenceService.saveSession(
                  msg.session_id,
                  projectId,
                  projectPath,
                  messages.length,
                  undefined,
                  engine !== "claude" ? engine : undefined
                );
              }
            }
          } catch {
            /* ignore parse errors */
          }
        });

        // Helper to process any JSONL stream message string or object
        function handleStreamMessage(payload: string | ClaudeStreamMessage) {
          try {
            // Don't process if component unmounted
            if (!isMountedRef.current) return;
            
            let message: ClaudeStreamMessage;
            let rawPayload: string;
            
            if (typeof payload === 'string') {
              // Tauri mode: payload is a JSON string
              rawPayload = payload;
              message = JSON.parse(payload) as ClaudeStreamMessage;
            } else {
              // Web mode: payload is already parsed object
              message = payload;
              rawPayload = JSON.stringify(payload);
            }
            
            console.log('[ClaudeCodeSession] handleStreamMessage - message type:', message.type);
            lastStreamAtRef.current = Date.now(); // DFO fork: reset stall timer

            // Store raw JSONL
            setRawJsonlOutput((prev) => [...prev, rawPayload]);

            // Track enhanced tool execution
            if (message.type === 'assistant' && message.message?.content) {
              const toolUses = message.message.content.filter((c: any) => c.type === 'tool_use');
              toolUses.forEach((toolUse: any) => {
                // Increment tools executed counter
                sessionMetrics.current.toolsExecuted += 1;
                sessionMetrics.current.lastActivityTime = Date.now();

                // Track file operations
                const toolName = toolUse.name?.toLowerCase() || '';
                if (toolName.includes('create') || toolName.includes('write')) {
                  sessionMetrics.current.filesCreated += 1;
                } else if (toolName.includes('edit') || toolName.includes('multiedit') || toolName.includes('search_replace')) {
                  sessionMetrics.current.filesModified += 1;
                } else if (toolName.includes('delete')) {
                  sessionMetrics.current.filesDeleted += 1;
                }

                // Track tool start - we'll track completion when we get the result
                workflowTracking.trackStep(toolUse.name);
              });
            }

            // Track tool results
            if (message.type === 'user' && message.message?.content) {
              const toolResults = message.message.content.filter((c: any) => c.type === 'tool_result');
              toolResults.forEach((result: any) => {
                const isError = result.is_error || false;
                // Note: We don't have execution time here, but we can track success/failure
                if (isError) {
                  sessionMetrics.current.toolsFailed += 1;
                  sessionMetrics.current.errorsEncountered += 1;

                  trackEvent.enhancedError({
                    error_type: 'tool_execution',
                    error_code: 'tool_failed',
                    error_message: result.content,
                    context: `Tool execution failed`,
                    user_action_before_error: 'executing_tool',
                    recovery_attempted: false,
                    recovery_successful: false,
                    error_frequency: 1,
                    stack_trace_hash: undefined
                  });
                }
              });
            }

            // Track code blocks generated
            if (message.type === 'assistant' && message.message?.content) {
              const codeBlocks = message.message.content.filter((c: any) =>
                c.type === 'text' && c.text?.includes('```')
              );
              if (codeBlocks.length > 0) {
                // Count code blocks in text content
                codeBlocks.forEach((block: any) => {
                  const matches = (block.text.match(/```/g) || []).length;
                  sessionMetrics.current.codeBlocksGenerated += Math.floor(matches / 2);
                });
              }
            }

            // Track errors in system messages
            if (message.type === 'system' && (message.subtype === 'error' || message.error)) {
              sessionMetrics.current.errorsEncountered += 1;
            }

            setMessages((prev) => [...prev, message]);
          } catch (err) {
            console.error('Failed to parse message:', err, payload);
          }
        }

        // Helper to handle completion events (both generic and scoped)
        const processComplete = async (success: boolean) => {
          setIsLoading(false);
          hasActiveSessionRef.current = false;
          isListeningRef.current = false; // Reset listening state
          // DFO fork: stop listening once the run is over. Lingering generic
          // listeners made an idle chat swallow the next new chat's stream and
          // adopt its session id. The next prompt sets up fresh listeners.
          unlistenRefs.current.forEach(unlisten => unlisten());
          unlistenRefs.current = [];
          setResponsesFinished(n => n + 1); // re-read the Conversation Mode flag

          // Track enhanced session stopped metrics when session completes
          if (effectiveSession && claudeSessionId) {
            const sessionStartTimeValue = messages.length > 0 ? messages[0].timestamp || Date.now() : Date.now();
            const duration = Date.now() - sessionStartTimeValue;
            const metrics = sessionMetrics.current;
            const timeToFirstMessage = metrics.firstMessageTime 
              ? metrics.firstMessageTime - sessionStartTime.current 
              : undefined;
            const idleTime = Date.now() - metrics.lastActivityTime;
            const avgResponseTime = metrics.toolExecutionTimes.length > 0
              ? metrics.toolExecutionTimes.reduce((a, b) => a + b, 0) / metrics.toolExecutionTimes.length
              : undefined;
            
            trackEvent.enhancedSessionStopped({
              // Basic metrics
              duration_ms: duration,
              messages_count: messages.length,
              reason: success ? 'completed' : 'error',
              
              // Timing metrics
              time_to_first_message_ms: timeToFirstMessage,
              average_response_time_ms: avgResponseTime,
              idle_time_ms: idleTime,
              
              // Interaction metrics
              prompts_sent: metrics.promptsSent,
              tools_executed: metrics.toolsExecuted,
              tools_failed: metrics.toolsFailed,
              files_created: metrics.filesCreated,
              files_modified: metrics.filesModified,
              files_deleted: metrics.filesDeleted,
              
              // Content metrics
              total_tokens_used: totalTokens,
              code_blocks_generated: metrics.codeBlocksGenerated,
              errors_encountered: metrics.errorsEncountered,
              
              // Session context
              model: metrics.modelChanges.length > 0
                ? metrics.modelChanges[metrics.modelChanges.length - 1].to
                : 'opus',
              has_checkpoints: metrics.checkpointCount > 0,
              checkpoint_count: metrics.checkpointCount,
              was_resumed: metrics.wasResumed,
              
              // Agent context (if applicable)
              agent_type: undefined, // TODO: Pass from agent execution
              agent_name: undefined, // TODO: Pass from agent execution
              agent_success: success,
              
              // Stop context
              stop_source: 'completed',
              final_state: success ? 'success' : 'failed',
              has_pending_prompts: queuedPrompts.length > 0,
              pending_prompts_count: queuedPrompts.length,
            });
          }

          if (effectiveSession && success && engine === "claude") {
            try {
              const settings = await api.getCheckpointSettings(
                effectiveSession.id,
                effectiveSession.project_id,
                projectPath
              );

              if (settings.auto_checkpoint_enabled) {
                await api.checkAutoCheckpoint(
                  effectiveSession.id,
                  effectiveSession.project_id,
                  projectPath,
                  prompt
                );
                // Reload timeline to show new checkpoint
                setTimelineVersion((v) => v + 1);
              }
            } catch (err) {
              console.error('Failed to check auto checkpoint:', err);
            }
          }

          // Process queued prompts after completion
          if (queuedPromptsRef.current.length > 0) {
            const [nextPrompt, ...remainingPrompts] = queuedPromptsRef.current;
            setQueuedPrompts(remainingPrompts);
            
            // Small delay to ensure UI updates
            setTimeout(() => {
              handleSendPrompt(nextPrompt.prompt, nextPrompt.model, nextPrompt.codexModel);
            }, 100);
          }
        };

        const runErrorUnlisten = await listen(channel('claude-error'), (evt: any) => {
          if (!accept()) return;
          console.error('Claude error:', evt.payload);
          setError(evt.payload);
        });

        const runCompleteUnlisten = await listen(channel('claude-complete'), (evt: any) => {
          if (!accept()) return;
          console.log('[ClaudeCodeSession] Received claude-complete for', runTag, evt.payload);
          processComplete(evt.payload);
        });

        unlistenRefs.current = [runOutputUnlisten, runErrorUnlisten, runCompleteUnlisten];

        // --------------------------------------------------------------------
        // 2️⃣  Auto-checkpoint logic moved after listener setup (unchanged)
        // --------------------------------------------------------------------

        // Add the user message immediately to the UI (after setting up listeners)
        const userMessage: ClaudeStreamMessage = {
          type: "user",
          message: {
            content: [
              {
                type: "text",
                text: prompt
              }
            ]
          }
        };
        setMessages(prev => [...prev, userMessage]);
        
        // Update session metrics
        sessionMetrics.current.promptsSent += 1;
        sessionMetrics.current.lastActivityTime = Date.now();
        if (!sessionMetrics.current.firstMessageTime) {
          sessionMetrics.current.firstMessageTime = Date.now();
        }
        
        // Track model changes
        const lastModel = sessionMetrics.current.modelChanges.length > 0 
          ? sessionMetrics.current.modelChanges[sessionMetrics.current.modelChanges.length - 1].to
          : (sessionMetrics.current.wasResumed ? 'opus' : model); // Default to opus if resumed
        
        if (lastModel !== model) {
          sessionMetrics.current.modelChanges.push({
            from: lastModel,
            to: model,
            timestamp: Date.now()
          });
        }
        
        // Track enhanced prompt submission
        const codeBlockMatches = prompt.match(/```[\s\S]*?```/g) || [];
        const hasCode = codeBlockMatches.length > 0;
        const conversationDepth = messages.filter(m => m.user_message).length;
        const sessionAge = sessionStartTime.current ? Date.now() - sessionStartTime.current : 0;
        const wordCount = prompt.split(/\s+/).filter(word => word.length > 0).length;
        
        trackEvent.enhancedPromptSubmitted({
          prompt_length: prompt.length,
          model: model,
          has_attachments: false, // TODO: Add attachment support when implemented
          source: 'keyboard', // TODO: Track actual source (keyboard vs button)
          word_count: wordCount,
          conversation_depth: conversationDepth,
          prompt_complexity: wordCount < 20 ? 'simple' : wordCount < 100 ? 'moderate' : 'complex',
          contains_code: hasCode,
          language_detected: hasCode ? codeBlockMatches?.[0]?.match(/```(\w+)/)?.[1] : undefined,
          session_age_ms: sessionAge
        });

        // Execute the appropriate command
        if (isCustomEngine(engine)) {
          // DFO fork (12.31.26): an engine from Settings > Engines. Same run
          // channels; the chat id comes back in the init line and here.
          setIsFirstPrompt(false);
          const chatId = currentSessionId || effectiveSession?.id || null;
          await api.engineSend(customIdOf(engine), projectPath, chatId, prompt, runTagRef.current ?? runTag, codexModel);
        } else if (runsOnCodex(engine)) {
          // DFO fork: Codex chat (full or Quick). Same run channels; the thread
          // id comes back in the init line and as the return value.
          setIsFirstPrompt(false);
          const threadId = currentSessionId || effectiveSession?.id || null;
          const quick = engine === "quick";
          const tid = await api.codexSend(projectPath, threadId, prompt, runTagRef.current ?? runTag, quick ? null : codexModel, quick);
          if (quick && tid) rememberQuickThread(tid);
        } else if (effectiveSession && !isFirstPrompt) {
          console.log('[ClaudeCodeSession] Resuming session:', effectiveSession.id);
          trackEvent.sessionResumed(effectiveSession.id);
          trackEvent.modelSelected(model);
          await api.resumeClaudeCode(projectPath, effectiveSession.id, prompt, cliModel(model), runTagRef.current ?? undefined);
        } else {
          console.log('[ClaudeCodeSession] Starting new session');
          setIsFirstPrompt(false);
          trackEvent.sessionCreated(model, 'prompt_input');
          trackEvent.modelSelected(model);
          await api.executeClaudeCode(projectPath, prompt, cliModel(model), runTagRef.current ?? undefined);
        }
      }
    } catch (err) {
      console.error("Failed to send prompt:", err);
      // Surface the backend's real reason (e.g. "Project directory not found: ...")
      // instead of hiding it behind a generic message.
      setError(`Failed to start Claude: ${getErrorMessage(err)}`);
      setIsLoading(false);
      hasActiveSessionRef.current = false;

      // The run never started, so no completion event will reset the listeners.
      // Without this reset the next prompt would skip straight past the
      // execute call and silently do nothing.
      unlistenRefs.current.forEach(unlisten => unlisten());
      unlistenRefs.current = [];
      isListeningRef.current = false;

      // Bring the error box into view
      setTimeout(() => {
        const scrollElement = parentRef.current;
        scrollElement?.scrollTo({ top: scrollElement.scrollHeight, behavior: 'smooth' });
      }, 50);
    }
  };

  const handleCopyAsJsonl = async () => {
    const jsonl = rawJsonlOutput.join('\n');
    await navigator.clipboard.writeText(jsonl);
    setCopyPopoverOpen(false);
  };

  const handleCopyAsMarkdown = async () => {
    let markdown = `# Claude Code Session\n\n`;
    markdown += `**Project:** ${projectPath}\n`;
    markdown += `**Date:** ${new Date().toISOString()}\n\n`;
    markdown += `---\n\n`;

    for (const msg of messages) {
      if (msg.type === "system" && msg.subtype === "init") {
        markdown += `## System Initialization\n\n`;
        markdown += `- Session ID: \`${msg.session_id || 'N/A'}\`\n`;
        markdown += `- Model: \`${msg.model || 'default'}\`\n`;
        if (msg.cwd) markdown += `- Working Directory: \`${msg.cwd}\`\n`;
        if (msg.tools?.length) markdown += `- Tools: ${msg.tools.join(', ')}\n`;
        markdown += `\n`;
      } else if (msg.type === "assistant" && msg.message) {
        markdown += `## Assistant\n\n`;
        for (const content of msg.message.content || []) {
          if (content.type === "text") {
            const textContent = typeof content.text === 'string' 
              ? content.text 
              : (content.text?.text || JSON.stringify(content.text || content));
            markdown += `${textContent}\n\n`;
          } else if (content.type === "tool_use") {
            markdown += `### Tool: ${content.name}\n\n`;
            markdown += `\`\`\`json\n${JSON.stringify(content.input, null, 2)}\n\`\`\`\n\n`;
          }
        }
        if (msg.message.usage) {
          markdown += `*Tokens: ${msg.message.usage.input_tokens} in, ${msg.message.usage.output_tokens} out*\n\n`;
        }
      } else if (msg.type === "user" && msg.message) {
        markdown += `## User\n\n`;
        for (const content of msg.message.content || []) {
          if (content.type === "text") {
            const textContent = typeof content.text === 'string' 
              ? content.text 
              : (content.text?.text || JSON.stringify(content.text));
            markdown += `${textContent}\n\n`;
          } else if (content.type === "tool_result") {
            markdown += `### Tool Result\n\n`;
            let contentText = '';
            if (typeof content.content === 'string') {
              contentText = content.content;
            } else if (content.content && typeof content.content === 'object') {
              if (content.content.text) {
                contentText = content.content.text;
              } else if (Array.isArray(content.content)) {
                contentText = content.content
                  .map((c: any) => (typeof c === 'string' ? c : c.text || JSON.stringify(c)))
                  .join('\n');
              } else {
                contentText = JSON.stringify(content.content, null, 2);
              }
            }
            markdown += `\`\`\`\n${contentText}\n\`\`\`\n\n`;
          }
        }
      } else if (msg.type === "result") {
        markdown += `## Execution Result\n\n`;
        if (msg.result) {
          markdown += `${msg.result}\n\n`;
        }
        if (msg.error) {
          markdown += `**Error:** ${msg.error}\n\n`;
        }
      }
    }

    await navigator.clipboard.writeText(markdown);
    setCopyPopoverOpen(false);
  };

  const handleCheckpointSelect = async () => {
    // Reload messages from the checkpoint
    await loadSessionHistory();
    // Ensure timeline reloads to highlight current checkpoint
    setTimelineVersion((v) => v + 1);
  };
  
  const handleCheckpointCreated = () => {
    // Update checkpoint count in session metrics
    sessionMetrics.current.checkpointCount += 1;
  };

  // DFO fork: while a prompt runs, watch for 30s+ of silence on the stream
  useEffect(() => {
    if (!isLoading) {
      setStallSeconds(0);
      return;
    }
    lastStreamAtRef.current = Date.now();
    const timer = setInterval(() => {
      const idle = Math.floor((Date.now() - lastStreamAtRef.current) / 1000);
      setStallSeconds(idle >= 30 ? idle : 0);
    }, 1000);
    return () => clearInterval(timer);
  }, [isLoading]);

  const handleCancelExecution = async () => {
    if (!claudeSessionId || !isLoading) return;

    // DFO fork: cancelled prompt (plus anything queued behind it) goes back in
    // the prompt box so it can be edited and resent
    const restoreText = [lastSentPromptRef.current, ...queuedPromptsRef.current.map(q => q.prompt)]
      .filter(t => t && t.trim())
      .join('\n\n');
    lastSentPromptRef.current = '';
    if (restoreText) floatingPromptRef.current?.restorePrompt(restoreText);
    
    try {
      const sessionStartTime = messages.length > 0 ? messages[0].timestamp || Date.now() : Date.now();
      const duration = Date.now() - sessionStartTime;
      
      if (isCustomEngine(chatEngineRef.current)) {
        if (runTagRef.current) await api.engineInterrupt(runTagRef.current);
      } else if (runsOnCodex(chatEngineRef.current)) {
        await api.codexInterrupt(claudeSessionId, runTagRef.current ?? undefined);
      } else {
        await api.cancelClaudeExecution(claudeSessionId, runTagRef.current ?? undefined);
      }
      
      // Calculate metrics for enhanced analytics
      const metrics = sessionMetrics.current;
      const timeToFirstMessage = metrics.firstMessageTime 
        ? metrics.firstMessageTime - sessionStartTime.current 
        : undefined;
      const idleTime = Date.now() - metrics.lastActivityTime;
      const avgResponseTime = metrics.toolExecutionTimes.length > 0
        ? metrics.toolExecutionTimes.reduce((a, b) => a + b, 0) / metrics.toolExecutionTimes.length
        : undefined;
      
      // Track enhanced session stopped
      trackEvent.enhancedSessionStopped({
        // Basic metrics
        duration_ms: duration,
        messages_count: messages.length,
        reason: 'user_stopped',
        
        // Timing metrics
        time_to_first_message_ms: timeToFirstMessage,
        average_response_time_ms: avgResponseTime,
        idle_time_ms: idleTime,
        
        // Interaction metrics
        prompts_sent: metrics.promptsSent,
        tools_executed: metrics.toolsExecuted,
        tools_failed: metrics.toolsFailed,
        files_created: metrics.filesCreated,
        files_modified: metrics.filesModified,
        files_deleted: metrics.filesDeleted,
        
        // Content metrics
        total_tokens_used: totalTokens,
        code_blocks_generated: metrics.codeBlocksGenerated,
        errors_encountered: metrics.errorsEncountered,
        
        // Session context
        model: metrics.modelChanges.length > 0 
          ? metrics.modelChanges[metrics.modelChanges.length - 1].to 
          : 'opus', // Default to opus
        has_checkpoints: metrics.checkpointCount > 0,
        checkpoint_count: metrics.checkpointCount,
        was_resumed: metrics.wasResumed,
        
        // Agent context (if applicable)
        agent_type: undefined, // TODO: Pass from agent execution
        agent_name: undefined, // TODO: Pass from agent execution
        agent_success: undefined, // TODO: Pass from agent execution
        
        // Stop context
        stop_source: 'user_button',
        final_state: 'cancelled',
        has_pending_prompts: queuedPrompts.length > 0,
        pending_prompts_count: queuedPrompts.length,
      });
      
      // Clean up listeners
      unlistenRefs.current.forEach(unlisten => unlisten());
      unlistenRefs.current = [];
      
      // Reset states
      setIsLoading(false);
      hasActiveSessionRef.current = false;
      isListeningRef.current = false;
      setError(null);
      
      // Clear queued prompts
      setQueuedPrompts([]);
      
      // Add a message indicating the session was cancelled
      const cancelMessage: ClaudeStreamMessage = {
        type: "system",
        subtype: "info",
        result: "Session cancelled by user",
        timestamp: new Date().toISOString()
      };
      setMessages(prev => [...prev, cancelMessage]);
    } catch (err) {
      console.error("Failed to cancel execution:", err);
      
      // Even if backend fails, we should update UI to reflect stopped state
      // Add error message but still stop the UI loading state
      const errorMessage: ClaudeStreamMessage = {
        type: "system",
        subtype: "error",
        result: `Failed to cancel execution: ${getErrorMessage(err)}. The process may still be running in the background.`,
        timestamp: new Date().toISOString()
      };
      setMessages(prev => [...prev, errorMessage]);
      
      // Clean up listeners anyway
      unlistenRefs.current.forEach(unlisten => unlisten());
      unlistenRefs.current = [];
      
      // Reset states to allow user to continue
      setIsLoading(false);
      hasActiveSessionRef.current = false;
      isListeningRef.current = false;
      setError(null);
    }
  };

  const handleFork = (checkpointId: string) => {
    setForkCheckpointId(checkpointId);
    setForkSessionName(`Fork-${new Date().toISOString().slice(0, 10)}`);
    setShowForkDialog(true);
  };

  const handleCompositionStart = () => {
    isIMEComposingRef.current = true;
  };

  const handleCompositionEnd = () => {
    setTimeout(() => {
      isIMEComposingRef.current = false;
    }, 0);
  };

  const handleConfirmFork = async () => {
    if (!forkCheckpointId || !forkSessionName.trim() || !effectiveSession) return;
    
    try {
      setIsLoading(true);
      setError(null);
      
      const newSessionId = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      await api.forkFromCheckpoint(
        forkCheckpointId,
        effectiveSession.id,
        effectiveSession.project_id,
        projectPath,
        newSessionId,
        forkSessionName
      );
      
      // Open the new forked session
      // You would need to implement navigation to the new session
      console.log("Forked to new session:", newSessionId);
      
      setShowForkDialog(false);
      setForkCheckpointId(null);
      setForkSessionName("");
    } catch (err) {
      console.error("Failed to fork checkpoint:", err);
      setError(`Failed to fork checkpoint: ${getErrorMessage(err)}`);
    } finally {
      setIsLoading(false);
    }
  };

  // Handle URL detection from terminal output
  const handleLinkDetected = (url: string) => {
    if (!showPreview && !showPreviewPrompt) {
      setPreviewUrl(url);
      setShowPreviewPrompt(true);
    }
  };

  const handleClosePreview = () => {
    setShowPreview(false);
    setIsPreviewMaximized(false);
    // Keep the previewUrl so it can be restored when reopening
  };

  const handlePreviewUrlChange = (url: string) => {
    console.log('[ClaudeCodeSession] Preview URL changed to:', url);
    setPreviewUrl(url);
  };

  const handleTogglePreviewMaximize = () => {
    setIsPreviewMaximized(!isPreviewMaximized);
    // Reset split position when toggling maximize
    if (isPreviewMaximized) {
      setSplitPosition(50);
    }
  };

  // Latest values for the unmount cleanup below
  const effectiveSessionRef = useRef(effectiveSession);
  effectiveSessionRef.current = effectiveSession;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  // Cleanup event listeners and track mount state.
  // DFO fork: unmount only. This used to re-run whenever effectiveSession
  // changed, which happens the moment a new chat learns its session id: the
  // cleanup then tore down the live stream listeners mid-response.
  useEffect(() => {
    isMountedRef.current = true;
    
    return () => {
      const effectiveSession = effectiveSessionRef.current;
      const messages = messagesRef.current;
      console.log('[ClaudeCodeSession] Component unmounting, cleaning up listeners');
      isMountedRef.current = false;
      // DFO fork: end this chat's Codex process (after its turn, if one runs)
      if (runsOnCodex(chatEngineRef.current) && effectiveSession?.id) {
        api.codexClose(effectiveSession.id).catch(() => {});
      }
      if (isCustomEngine(chatEngineRef.current) && effectiveSession?.id) {
        api.engineClose(effectiveSession.id).catch(() => {});
      }
      isListeningRef.current = false;
      
      // Track session completion with engagement metrics
      if (effectiveSession) {
        trackEvent.sessionCompleted();
        
        // Track session engagement
        const sessionDuration = sessionStartTime.current ? Date.now() - sessionStartTime.current : 0;
        const messageCount = messages.filter(m => m.user_message).length;
        const toolsUsed = new Set<string>();
        messages.forEach(msg => {
          if (msg.type === 'assistant' && msg.message?.content) {
            const tools = msg.message.content.filter((c: any) => c.type === 'tool_use');
            tools.forEach((tool: any) => toolsUsed.add(tool.name));
          }
        });
        
        // Calculate engagement score (0-100)
        const engagementScore = Math.min(100, 
          (messageCount * 10) + 
          (toolsUsed.size * 5) + 
          (sessionDuration > 300000 ? 20 : sessionDuration / 15000) // 5+ min session gets 20 points
        );
        
        trackEvent.sessionEngagement({
          session_duration_ms: sessionDuration,
          messages_sent: messageCount,
          tools_used: Array.from(toolsUsed),
          files_modified: 0, // TODO: Track file modifications
          engagement_score: Math.round(engagementScore)
        });
      }
      
      // Clean up listeners
      unlistenRefs.current.forEach(unlisten => unlisten());
      unlistenRefs.current = [];
      
      // Clear checkpoint manager when session ends
      if (effectiveSession) {
        api.clearCheckpointManager(effectiveSession.id).catch(err => {
          console.error("Failed to clear checkpoint manager:", err);
        });
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const messagesList = (
    <div className="relative flex-1 min-h-0 flex flex-col">
    {findOpen && (
      <ChatFindBar
        query={findQuery}
        onQueryChange={setFindQuery}
        matchCount={findMatches.length}
        currentIndex={Math.min(findIndex, Math.max(findMatches.length - 1, 0))}
        onNext={() => goToMatch(findIndex + 1)}
        onPrev={() => goToMatch(findIndex - 1)}
        onClose={closeFind}
        focusKey={findFocusKey}
      />
    )}
    <div
      ref={parentRef}
      data-dfo-chat-scroll
      className="flex-1 overflow-y-auto relative pb-20"
      style={{
        contain: 'strict',
      }}
    >
      <div
        className="relative w-full max-w-[var(--dfo-chat-max-width)] mx-auto px-4 pt-8 pb-4"
        style={{
          height: `${Math.max(rowVirtualizer.getTotalSize(), 100)}px`,
          minHeight: '100px',
        }}
      >
        {/* DFO fork (12.1.26): plain rows, no AnimatePresence. Its exiting
            "ghost" rows kept the same data-index, so the virtualizer could
            measure the ghost and stop watching the real row, freezing the
            chat height short of the newest reply. */}
        {rowVirtualizer.getVirtualItems().map((virtualItem) => {
            const item = renderItems[virtualItem.index];
            if (!item) return null;
            return (
              <div
                key={virtualItem.key}
                data-index={virtualItem.index}
                ref={(el) => el && rowVirtualizer.measureElement(el)}
                className="dfo-row-fade absolute inset-x-4 pb-[var(--dfo-message-gap)]"
                style={{
                  top: virtualItem.start,
                }}
              >
                <div style={{ zoom: "var(--dfo-chat-zoom)" }}>
                {item.kind === "steps" ? (
                  <ToolStepsGroup
                    groupKey={item.key}
                    messages={item.messages}
                    stepCount={item.stepCount}
                    toolNames={item.toolNames}
                    streamMessages={messages}
                    isActive={isLoading && virtualItem.index === renderItems.length - 1}
                    onLinkDetected={handleLinkDetected}
                  />
                ) : (
                  <StreamMessage 
                    message={item.message} 
                    streamMessages={messages}
                    onLinkDetected={handleLinkDetected}
                  />
                )}
                </div>
              </div>
            );
          })}
      </div>

      {/* Loading indicator under the latest message */}
      {isLoading && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.15 }}
          className="flex items-center justify-center py-4 mb-20"
        >
          <div className="flex flex-col items-center gap-2">
            <div className="rotating-symbol text-primary" />
            {stallSeconds >= 30 && (
              <div data-hud="stall" className="flex items-center gap-3 text-xs text-muted-foreground">
                <span>
                  {hud
                    ? `CONNECTION LOST... RETRYING (${stallSeconds}s)`
                    : `No response for ${stallSeconds}s. Claude may be retrying the connection.`}
                </span>
                <Button variant="outline" size="sm" onClick={handleCancelExecution}>
                  Stop
                </Button>
              </div>
            )}
          </div>
        </motion.div>
      )}

      {/* Error indicator */}
      {error && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.15 }}
          className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive mb-20 w-full max-w-[var(--dfo-chat-max-width)] mx-auto"
        >
          {error}
        </motion.div>
      )}
    </div>
    </div>
  );

  const projectPathInput = null; // Removed project path display

  // If preview is maximized, render only the WebviewPreview in full screen
  if (showPreview && isPreviewMaximized) {
    return (
      <AnimatePresence>
        <motion.div 
          className="fixed inset-0 z-50 bg-background"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
        >
          <WebviewPreview
            initialUrl={previewUrl}
            onClose={handleClosePreview}
            isMaximized={isPreviewMaximized}
            onToggleMaximize={handleTogglePreviewMaximize}
            onUrlChange={handlePreviewUrlChange}
            className="h-full"
          />
        </motion.div>
      </AnimatePresence>
    );
  }

  return (
    <TooltipProvider>
      <div className={cn("flex flex-col h-full bg-background", runsOnCodex(shownEngine) && "dfo-engine-codex", className)}>
        <div className="w-full h-full flex flex-col">

        {/* Main Content Area */}
        <div className={cn(
          "flex-1 overflow-hidden transition-all duration-300",
          showTimeline && "sm:mr-96"
        )}>
          {showPreview ? (
            // Split pane layout when preview is active
            <SplitPane
              left={
                <div className="h-full flex flex-col">
                  {projectPathInput}
                  {messagesList}
                </div>
              }
              right={
                <WebviewPreview
                  initialUrl={previewUrl}
                  onClose={handleClosePreview}
                  isMaximized={isPreviewMaximized}
                  onToggleMaximize={handleTogglePreviewMaximize}
                  onUrlChange={handlePreviewUrlChange}
                />
              }
              initialSplit={splitPosition}
              onSplitChange={setSplitPosition}
              minLeftWidth={400}
              minRightWidth={400}
              className="h-full"
            />
          ) : (
            // Original layout when no preview
            <div className="h-full flex flex-col max-w-[var(--dfo-chat-max-width)] w-full mx-auto px-6">
              {projectPathInput}
              {messagesList}
              
              {isLoading && messages.length === 0 && (
                <div className="flex items-center justify-center h-full">
                  <div className="flex items-center gap-3">
                    <div className="rotating-symbol text-primary" />
                    <span className="text-sm text-muted-foreground">
                      {session ? "Loading session history..." : "Initializing Claude Code..."}
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Floating Prompt Input - Always visible */}
        <ErrorBoundary>
          {/* Queued Prompts Display */}
          <AnimatePresence>
            {queuedPrompts.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 20 }}
                className="fixed bottom-24 left-1/2 -translate-x-1/2 z-30 w-full max-w-3xl px-4"
              >
                <div className="bg-background/95 backdrop-blur-md border rounded-lg shadow-lg p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="text-xs font-medium text-muted-foreground mb-1">
                      Queued Prompts ({queuedPrompts.length})
                    </div>
                    <TooltipSimple content={queuedPromptsCollapsed ? "Expand queue" : "Collapse queue"} side="top">
                      <motion.div
                        whileTap={{ scale: 0.97 }}
                        transition={{ duration: 0.15 }}
                      >
                        <Button variant="ghost" size="icon" onClick={() => setQueuedPromptsCollapsed(prev => !prev)}>
                          {queuedPromptsCollapsed ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                        </Button>
                      </motion.div>
                    </TooltipSimple>
                  </div>
                  {!queuedPromptsCollapsed && queuedPrompts.map((queuedPrompt, index) => (
                    <motion.div
                      key={queuedPrompt.id}
                      initial={{ opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -4 }}
                      transition={{ duration: 0.15, delay: index * 0.02 }}
                      className="flex items-start gap-2 bg-muted/50 rounded-md p-2"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          <span className="text-xs font-medium text-muted-foreground">#{index + 1}</span>
                          <span className="text-xs px-1.5 py-0.5 bg-primary/10 text-primary rounded">
                            {promptModelLabel(queuedPrompt.model)}
                          </span>
                        </div>
                        <p className="text-sm line-clamp-2 break-words">{queuedPrompt.prompt}</p>
                      </div>
                      <motion.div
                        whileTap={{ scale: 0.97 }}
                        transition={{ duration: 0.15 }}
                      >
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6 flex-shrink-0"
                          onClick={() => setQueuedPrompts(prev => prev.filter(p => p.id !== queuedPrompt.id))}
                        >
                          <X className="h-3 w-3" />
                        </Button>
                      </motion.div>
                    </motion.div>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Navigation Arrows - positioned above prompt bar with spacing */}
          {displayableMessages.length > 5 && (
            <motion.div
              initial={{ opacity: 0, scale: 0.8 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.8 }}
              transition={{ delay: 0.5 }}
              className="fixed bottom-32 right-6 z-50"
            >
              <div className="flex items-center bg-background/95 backdrop-blur-md border rounded-full shadow-lg overflow-hidden">
                <TooltipSimple content="Scroll to top" side="top">
                  <motion.div
                    whileTap={{ scale: 0.97 }}
                    transition={{ duration: 0.15 }}
                  >
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                      // Use virtualizer to scroll to the first item
                      if (displayableMessages.length > 0) {
                        // Scroll to top of the container
                        parentRef.current?.scrollTo({
                          top: 0,
                          behavior: 'smooth'
                        });
                        
                        // After smooth scroll completes, trigger a small scroll to ensure rendering
                        setTimeout(() => {
                          if (parentRef.current) {
                            // Scroll down 1px then back to 0 to trigger virtualizer update
                            parentRef.current.scrollTop = 1;
                            requestAnimationFrame(() => {
                              if (parentRef.current) {
                                parentRef.current.scrollTop = 0;
                              }
                            });
                          }
                        }, 500); // Wait for smooth scroll to complete
                      }
                    }}
                      className="px-3 py-2 hover:bg-accent rounded-none"
                    >
                      <ChevronUp className="h-4 w-4" />
                    </Button>
                  </motion.div>
                </TooltipSimple>
                <div className="w-px h-4 bg-border" />
                <TooltipSimple content="Scroll to bottom" side="top">
                  <motion.div
                    whileTap={{ scale: 0.97 }}
                    transition={{ duration: 0.15 }}
                  >
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        // Jump to the very bottom, re-pinning until rows settle
                        if (displayableMessages.length > 0) scrollToBottom();
                      }}
                      className="px-3 py-2 hover:bg-accent rounded-none"
                    >
                      <ChevronDown className="h-4 w-4" />
                    </Button>
                  </motion.div>
                </TooltipSimple>
              </div>
            </motion.div>
          )}

          <div className={cn(
            "fixed bottom-0 left-0 right-0 transition-all duration-300 z-50",
            showTimeline && "sm:right-96"
          )}>
            {/* DFO fork: select chat text -> speech bubble -> quote + reply into the prompt */}
            <QuoteReplyBubble
              containerRef={parentRef}
              onSubmit={(quote, reply) => floatingPromptRef.current?.addQuote(quote, reply)}
            />
            <FloatingPromptInput
              ref={floatingPromptRef}
              getChatSelection={() => readChatSelection(parentRef.current)?.text ?? null}
              onSend={handleSendPrompt}
              onCancel={handleCancelExecution}
              isLoading={isLoading}
              disabled={!projectPath}
              projectPath={projectPath}
              defaultModel={startModel}
              onModelChange={setSelectedModel}
              onCodexModelChange={setSelectedCodexModel}
              lockedEngine={chatEngine}
              onSwitchEngine={(m) => setPendingSwitchModel(m)}
              statusBar={
                <StatusBar
                  messages={messages}
                  selectedModel={selectedModel}
                  totalTokens={totalTokens}
                  engine={shownEngine}
                  codexModel={shownEngine === "quick" ? "gpt-6-luna" : selectedCodexModel}
                  rightSlot={<ConversationModeToggle refreshKey={conversationModeRefreshKey} />}
                />
              }
              extraMenuItems={
                <>
                  {effectiveSession && chatEngine === "claude" && (
                    <TooltipSimple content="Session Timeline" side="top">
                      <motion.div
                        whileTap={{ scale: 0.97 }}
                        transition={{ duration: 0.15 }}
                      >
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => setShowTimeline(!showTimeline)}
                          className="h-9 w-9 text-muted-foreground hover:text-foreground"
                        >
                          <GitBranch className={cn("h-3.5 w-3.5", showTimeline && "text-primary")} />
                        </Button>
                      </motion.div>
                    </TooltipSimple>
                  )}
                  {messages.length > 0 && (
                    <Popover
                      trigger={
                        <TooltipSimple content="Copy conversation" side="top">
                          <motion.div
                            whileTap={{ scale: 0.97 }}
                            transition={{ duration: 0.15 }}
                          >
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-9 w-9 text-muted-foreground hover:text-foreground"
                            >
                              <Copy className="h-3.5 w-3.5" />
                            </Button>
                          </motion.div>
                        </TooltipSimple>
                      }
                      content={
                        <div className="w-44 p-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={handleCopyAsMarkdown}
                            className="w-full justify-start text-xs"
                          >
                            Copy as Markdown
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={handleCopyAsJsonl}
                            className="w-full justify-start text-xs"
                          >
                            Copy as JSONL
                          </Button>
                        </div>
                      }
                      open={copyPopoverOpen}
                      onOpenChange={setCopyPopoverOpen}
                      side="top"
                      align="end"
                    />
                  )}
                  <TooltipSimple content="Checkpoint Settings" side="top">
                    <motion.div
                      whileTap={{ scale: 0.97 }}
                      transition={{ duration: 0.15 }}
                    >
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setShowSettings(!showSettings)}
                        className="h-8 w-8 text-muted-foreground hover:text-foreground"
                      >
                        <Wrench className={cn("h-3.5 w-3.5", showSettings && "text-primary")} />
                      </Button>
                    </motion.div>
                  </TooltipSimple>
                </>
              }
            />
          </div>

          {/* Token count now lives in the status bar tooltip (the old floating
              counter sat behind the prompt bar and was never visible) */}
        </ErrorBoundary>

        {/* Timeline */}
        <AnimatePresence>
          {showTimeline && effectiveSession && (
            <motion.div
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={{ duration: 0.2, ease: "easeOut" }}
              className="fixed right-0 top-0 h-full w-full sm:w-96 bg-background border-l border-border shadow-xl z-30 overflow-hidden"
            >
              <div className="h-full flex flex-col">
                {/* Timeline Header */}
                <div className="flex items-center justify-between p-4 border-b border-border">
                  <h3 className="text-lg font-semibold">Session Timeline</h3>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setShowTimeline(false)}
                    className="h-8 w-8"
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
                
                {/* Timeline Content */}
                <div className="flex-1 overflow-y-auto p-4">
                  <TimelineNavigator
                    sessionId={effectiveSession.id}
                    projectId={effectiveSession.project_id}
                    projectPath={projectPath}
                    currentMessageIndex={messages.length - 1}
                    onCheckpointSelect={handleCheckpointSelect}
                    onFork={handleFork}
                    onCheckpointCreated={handleCheckpointCreated}
                    refreshVersion={timelineVersion}
                  />
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Fork Dialog */}
      {/* DFO fork (12.30.26): no mid-chat engine switch, offer a fresh chat */}
      <Dialog open={pendingSwitchModel !== null} onOpenChange={(open) => { if (!open) setPendingSwitchModel(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Start a new {pendingSwitchModel ? engineLabel(engineOfModel(pendingSwitchModel)) : ""} chat?
            </DialogTitle>
            <DialogDescription>
              This chat runs on {chatEngine ? engineLabel(chatEngine) : "its engine"} and stays on it.
              Your pick opens a fresh chat in a new tab. To carry context across, save it to a ClaudeVault note first.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingSwitchModel(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                const m = pendingSwitchModel;
                setPendingSwitchModel(null);
                if (m) onStartFreshChat?.(m);
              }}
              disabled={!onStartFreshChat}
            >
              Start new chat
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showForkDialog} onOpenChange={setShowForkDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Fork Session</DialogTitle>
            <DialogDescription>
              Create a new session branch from the selected checkpoint.
            </DialogDescription>
          </DialogHeader>
          
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="fork-name">New Session Name</Label>
              <Input
                id="fork-name"
                placeholder="e.g., Alternative approach"
                value={forkSessionName}
                onChange={(e) => setForkSessionName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isLoading) {
                    if (e.nativeEvent.isComposing || isIMEComposingRef.current) {
                      return;
                    }
                    handleConfirmFork();
                  }
                }}
                onCompositionStart={handleCompositionStart}
                onCompositionEnd={handleCompositionEnd}
              />
            </div>
          </div>
          
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowForkDialog(false)}
              disabled={isLoading}
            >
              Cancel
            </Button>
            <Button
              onClick={handleConfirmFork}
              disabled={isLoading || !forkSessionName.trim()}
            >
              Create Fork
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Settings Dialog */}
      {showSettings && effectiveSession && (
        <Dialog open={showSettings} onOpenChange={setShowSettings}>
          <DialogContent className="max-w-2xl">
            <CheckpointSettings
              sessionId={effectiveSession.id}
              projectId={effectiveSession.project_id}
              projectPath={projectPath}
              onClose={() => setShowSettings(false)}
            />
          </DialogContent>
        </Dialog>
      )}

      {/* Slash Commands Settings Dialog */}
      {showSlashCommandsSettings && (
        <Dialog open={showSlashCommandsSettings} onOpenChange={setShowSlashCommandsSettings}>
          <DialogContent className="max-w-4xl max-h-[80vh] overflow-hidden">
            <DialogHeader>
              <DialogTitle>Slash Commands</DialogTitle>
              <DialogDescription>
                Manage project-specific slash commands for {projectPath}
              </DialogDescription>
            </DialogHeader>
            <div className="flex-1 overflow-y-auto">
              <SlashCommandsManager projectPath={projectPath} />
            </div>
          </DialogContent>
        </Dialog>
      )}
      </div>
    </TooltipProvider>
  );
};
