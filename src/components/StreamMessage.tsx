import React, { useState, useEffect, useRef } from "react";
import { CodexApprovalCard, CodexPatchWidget } from "./claude-code-session/CodexApprovalCard";
import {
  Terminal,
  User,
  Bot,
  AlertCircle,
  CheckCircle2,
  Copy,
  Check,
  Info,
  Volume2,
  Square
} from "lucide-react";
import { api } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import ReactMarkdown from "react-markdown";
import { keepLocalLinks } from "@/lib/dfoLinks";
import remarkGfm from "remark-gfm";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { CodeBlock } from "./CodeBlock";
import { getClaudeSyntaxTheme } from "@/lib/claudeSyntaxTheme";
import { useTheme } from "@/hooks";
import type { ClaudeStreamMessage } from "./AgentExecution";
import {
  TodoWidget,
  TodoReadWidget,
  LSWidget,
  ReadWidget,
  ReadResultWidget,
  GlobWidget,
  BashWidget,
  WriteWidget,
  GrepWidget,
  EditWidget,
  EditResultWidget,
  MCPWidget,
  CommandWidget,
  CommandOutputWidget,
  SummaryWidget,
  MultiEditWidget,
  MultiEditResultWidget,
  SystemReminderWidget,
  TaskWidget,
  LSResultWidget,
  ThinkingWidget,
  WebSearchWidget,
  WebFetchWidget
} from "./ToolWidgets";

interface StreamMessageProps {
  message: ClaudeStreamMessage;
  className?: string;
  streamMessages: ClaudeStreamMessage[];
  onLinkDetected?: (url: string) => void;
  /** Render without the outer card/avatar (used inside a collapsed tool steps group) */
  bare?: boolean;
}

/** Text of a text content block, whatever shape it arrived in */
const getBlockText = (content: any): string =>
  typeof content?.text === 'string'
    ? content.text
    : (content?.text?.text || JSON.stringify(content?.text || content));

/** "$0.18 · 32.8s · 19 turns" for a result message; empty string if nothing to show */
const formatResultStats = (message: ClaudeStreamMessage): string => {
  const parts: string[] = [];
  const cost = typeof message.total_cost_usd === 'number' ? message.total_cost_usd : message.cost_usd;
  if (typeof cost === 'number') {
    parts.push(`$${cost > 0 && cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`);
  }
  if (typeof message.duration_ms === 'number') {
    const seconds = message.duration_ms / 1000;
    if (seconds < 60) {
      parts.push(`${seconds.toFixed(1)}s`);
    } else {
      const minutes = Math.floor(seconds / 60);
      parts.push(`${minutes}m ${Math.round(seconds - minutes * 60)}s`);
    }
  }
  if (typeof message.num_turns === 'number') {
    parts.push(`${message.num_turns} ${message.num_turns === 1 ? 'turn' : 'turns'}`);
  }
  return parts.join(' · ');
};

/**
 * The result event repeats the final reply. Only show its text when no
 * assistant text was rendered since the last user prompt (e.g. local commands).
 */
const replyAlreadyShown = (result: ClaudeStreamMessage, all: ClaudeStreamMessage[]): boolean => {
  const idx = all.indexOf(result);
  if (idx === -1) return true;
  for (let i = idx - 1; i >= 0; i--) {
    const m = all[i];
    if (m.type === 'result') return false;
    if (m.parent_tool_use_id || m.isSidechain) continue;
    // History entries can carry user content as a plain string
    const content: any = m.message?.content;
    if (m.type === 'assistant' && Array.isArray(content)) {
      if (content.some((c: any) => c?.type === 'text' && getBlockText(c).trim() !== '')) return true;
    }
    if (m.type === 'user' && !m.isMeta) {
      if (typeof content === 'string' && content.trim() !== '') return false;
      if (Array.isArray(content) && content.some((c: any) => c?.type === 'text')) return false;
    }
  }
  return false;
};

/** Plain-language reason for an error result that carries no text */
const describeErrorSubtype = (subtype?: string): string => {
  if (subtype === 'error_max_turns') return 'Stopped after reaching the maximum number of turns.';
  if (subtype === 'error_during_execution') return 'An error occurred during execution.';
  return subtype ? subtype.replace(/_/g, ' ') : 'Unknown error.';
};

/**
 * Small copy button for an assistant reply. Copies the markdown source.
 */
const CopyReplyButton: React.FC<{ text: string; label?: string }> = ({ text, label = "Copy reply" }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      // Fallback for webviews without async clipboard access
      try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        ok = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch (err) {
        console.error('Failed to copy reply:', err);
      }
    }
    if (!ok) return;
    setCopied(true);
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={copied ? "Copied" : label}
      aria-label={copied ? "Copied" : label}
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        copied ? "opacity-100" : "opacity-0 group-hover/reply:opacity-100"
      )}
    >
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 text-green-500" />
          <span>Copied</span>
        </>
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </button>
  );
};

/** Window event when a speaker button starts reading: detail = button id */
const SPEAK_START_EVENT = 'dfo-speak-start';
let speakButtonSeq = 0;

/**
 * DFO fork: speaker button on a reply. Reads it aloud in the saved voice and
 * speed, voice mode on or off. Click again while it plays to stop. Starting
 * another reply stops this one (the backend never stacks voices).
 */
const SpeakReplyButton: React.FC<{ text: string }> = ({ text }) => {
  const idRef = useRef(++speakButtonSeq);
  const [playing, setPlaying] = useState(false);
  const pollRef = useRef<number | undefined>(undefined);

  const stopPolling = () => {
    window.clearInterval(pollRef.current);
    pollRef.current = undefined;
  };

  useEffect(() => {
    const onOtherStart = (e: Event) => {
      if ((e as CustomEvent<number>).detail !== idRef.current) {
        stopPolling();
        setPlaying(false);
      }
    };
    window.addEventListener(SPEAK_START_EVENT, onOtherStart);
    return () => {
      window.removeEventListener(SPEAK_START_EVENT, onOtherStart);
      stopPolling();
    };
  }, []);

  const handleClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (playing) {
      stopPolling();
      setPlaying(false);
      api.stopVoicePlayback().catch(err => console.error('Stop failed:', err));
      return;
    }
    window.dispatchEvent(new CustomEvent(SPEAK_START_EVENT, { detail: idRef.current }));
    try {
      await api.speakReply(text);
    } catch (err) {
      console.error('Could not read the reply aloud:', err);
      return;
    }
    setPlaying(true);
    // Flip back to the speaker icon when the reading ends
    stopPolling();
    pollRef.current = window.setInterval(async () => {
      const still = await api.isVoicePlaying().catch(() => false);
      if (!still) {
        stopPolling();
        setPlaying(false);
      }
    }, 1000);
  };

  const label = playing ? "Stop reading" : "Read aloud";
  return (
    <button
      type="button"
      onClick={handleClick}
      title={label}
      aria-label={label}
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        playing ? "opacity-100 text-primary" : "opacity-0 group-hover/reply:opacity-100"
      )}
    >
      {playing ? <Square className="h-3.5 w-3.5 fill-current" /> : <Volume2 className="h-3.5 w-3.5" />}
    </button>
  );
};

/**
 * Component to render a single Claude Code stream message
 */
const StreamMessageComponent: React.FC<StreamMessageProps> = ({ message, className, streamMessages, onLinkDetected, bare = false }) => {
  // State to track tool results mapped by tool call ID
  const [toolResults, setToolResults] = useState<Map<string, any>>(new Map());
  
  // Get current theme
  const { theme, appearance } = useTheme();
  const syntaxTheme = getClaudeSyntaxTheme(theme);
  
  // Extract all tool results from stream messages
  useEffect(() => {
    const results = new Map<string, any>();
    
    // Iterate through all messages to find tool results
    streamMessages.forEach(msg => {
      if (msg.type === "user" && msg.message?.content && Array.isArray(msg.message.content)) {
        msg.message.content.forEach((content: any) => {
          if (content.type === "tool_result" && content.tool_use_id) {
            results.set(content.tool_use_id, content);
          }
        });
      }
    });
    
    setToolResults(results);
  }, [streamMessages]);
  
  // Helper to get tool result for a specific tool call ID
  const getToolResult = (toolId: string | undefined): any => {
    if (!toolId) return null;
    return toolResults.get(toolId) || null;
  };

  // Markdown with syntax-highlighted code blocks
  const renderMarkdown = (text: string, key?: React.Key) => (
    <div key={key} className="prose prose-sm dark:prose-invert max-w-none dfo-assistant-text">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={keepLocalLinks}
        components={{
          // DFO fork: every fenced block gets a Copy button
          pre({ node, ...props }: any) {
            return <CodeBlock {...props} />;
          },
          code({ node, inline, className, children, ...props }: any) {
            const match = /language-(\w+)/.exec(className || '');
            return !inline && match ? (
              <SyntaxHighlighter
                style={syntaxTheme}
                language={match[1]}
                PreTag="div"
                {...props}
              >
                {String(children).replace(/\n$/, '')}
              </SyntaxHighlighter>
            ) : (
              <code className={className} {...props}>
                {children}
              </code>
            );
          }
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );

  // Assistant reply card with a hover copy button at the bottom-right
  const renderReplyCard = (body: React.ReactNode, copyText: string, cardClassName?: string) => (
    <Card className={cn("group/reply border-primary/20 bg-primary/5 dfo-bubble", cardClassName)}>
      <CardContent className="p-4">
        <div className="flex items-start gap-3">
          <Bot className="h-5 w-5 text-primary mt-0.5" />
          <div className="flex-1 space-y-2 min-w-0">
            {body}
            {copyText && (
              <div className="flex justify-end gap-0.5 -mb-2 -mr-2">
                <SpeakReplyButton text={copyText} />
                <CopyReplyButton text={copyText} />
              </div>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );

  try {
    // Skip rendering for meta messages that don't have meaningful content
    if (message.isMeta && !message.leafUuid && !message.summary) {
      return null;
    }

    // Handle summary messages
    if (message.leafUuid && message.summary && (message as any).type === "summary") {
      return <SummaryWidget summary={message.summary} leafUuid={message.leafUuid} />;
    }

    // DFO fork (12.30.26): Codex approval request -> yes/no card
    if ((message as any).type === "codex_approval") {
      return <CodexApprovalCard message={message} streamMessages={streamMessages} className={className} />;
    }

    // System events: the init card (session ID, model, tools, MCP list) is
    // hidden. Only short notices Opcode adds itself (e.g. cancel) show, as one line.
    if (message.type === "system") {
      const notice = message.subtype !== "init" && typeof message.result === "string" ? message.result.trim() : "";
      if (!notice) return null;
      const isErrorNotice = message.subtype === "error";
      return (
        <div className={cn(
          "flex items-start gap-1.5 px-1 text-xs",
          isErrorNotice ? "text-destructive" : "text-muted-foreground",
          className
        )}>
          {isErrorNotice ? (
            <AlertCircle className="h-3.5 w-3.5 mt-px shrink-0" />
          ) : (
            <Info className="h-3.5 w-3.5 mt-px shrink-0" />
          )}
          <span className="whitespace-pre-wrap">{notice}</span>
        </div>
      );
    }

    // Assistant message
    if (message.type === "assistant" && message.message) {
      const msg = message.message;
      const blocks: any[] = Array.isArray(msg.content) ? msg.content : [];

      // Full markdown source of this reply (all text blocks), for the copy button
      const replyText = blocks
        .filter((c: any) => c?.type === "text")
        .map(getBlockText)
        .filter((t: string) => t.trim() !== '')
        .join('\n\n');
      const hasToolUse = blocks.some((c: any) => c?.type === "tool_use");
      // Thinking-only messages render as one compact row, no card
      const thinkingOnly = !replyText && !hasToolUse && blocks.some((c: any) => c?.type === "thinking");

      let renderedSomething = false;

      const renderedBlocks = (
        <>
                {blocks.map((content: any, idx: number) => {
                  // Text content - render as markdown
                  if (content.type === "text") {
                    renderedSomething = true;
                    return renderMarkdown(getBlockText(content), idx);
                  }
                  
                  // Thinking content - render with ThinkingWidget
                  if (content.type === "thinking") {
                    renderedSomething = true;
                    return (
                      <div key={idx}>
                        <ThinkingWidget 
                          thinking={content.thinking || ''} 
                          signature={content.signature}
                        />
                      </div>
                    );
                  }
                  
                  // Tool use - render custom widgets based on tool name
                  if (content.type === "tool_use") {
                    const toolName = content.name?.toLowerCase();
                    const input = content.input;
                    const toolId = content.id;
                    
                    // Get the tool result if available
                    const toolResult = getToolResult(toolId);
                    
                    // Function to render the appropriate tool widget
                    const renderToolWidget = () => {
                      // Task tool - for sub-agent tasks
                      if (toolName === "task" && input) {
                        renderedSomething = true;
                        return <TaskWidget description={input.description} prompt={input.prompt} result={toolResult} />;
                      }
                      
                      // DFO fork: Codex file change
                      if (toolName === "codex_patch" && input?.file_path) {
                        renderedSomething = true;
                        return <CodexPatchWidget {...input} result={toolResult} />;
                      }

                      // Edit tool
                      if (toolName === "edit" && input?.file_path) {
                        renderedSomething = true;
                        return <EditWidget {...input} result={toolResult} />;
                      }
                      
                      // MultiEdit tool
                      if (toolName === "multiedit" && input?.file_path && input?.edits) {
                        renderedSomething = true;
                        return <MultiEditWidget {...input} result={toolResult} />;
                      }
                      
                      // MCP tools (starting with mcp__)
                      if (content.name?.startsWith("mcp__")) {
                        renderedSomething = true;
                        return <MCPWidget toolName={content.name} input={input} result={toolResult} />;
                      }
                      
                      // TodoWrite tool
                      if (toolName === "todowrite" && input?.todos) {
                        renderedSomething = true;
                        return <TodoWidget todos={input.todos} result={toolResult} />;
                      }
                      
                      // TodoRead tool
                      if (toolName === "todoread") {
                        renderedSomething = true;
                        return <TodoReadWidget todos={input?.todos} result={toolResult} />;
                      }
                      
                      // LS tool
                      if (toolName === "ls" && input?.path) {
                        renderedSomething = true;
                        return <LSWidget path={input.path} result={toolResult} />;
                      }
                      
                      // Read tool
                      if (toolName === "read" && input?.file_path) {
                        renderedSomething = true;
                        return <ReadWidget filePath={input.file_path} result={toolResult} />;
                      }
                      
                      // Glob tool
                      if (toolName === "glob" && input?.pattern) {
                        renderedSomething = true;
                        return <GlobWidget pattern={input.pattern} result={toolResult} />;
                      }
                      
                      // Bash tool
                      if (toolName === "bash" && input?.command) {
                        renderedSomething = true;
                        return <BashWidget command={input.command} description={input.description} result={toolResult} />;
                      }
                      
                      // Write tool
                      if (toolName === "write" && input?.file_path && input?.content) {
                        renderedSomething = true;
                        return <WriteWidget filePath={input.file_path} content={input.content} result={toolResult} />;
                      }
                      
                      // Grep tool
                      if (toolName === "grep" && input?.pattern) {
                        renderedSomething = true;
                        return <GrepWidget pattern={input.pattern} include={input.include} path={input.path} exclude={input.exclude} result={toolResult} />;
                      }
                      
                      // WebSearch tool
                      if (toolName === "websearch" && input?.query) {
                        renderedSomething = true;
                        return <WebSearchWidget query={input.query} result={toolResult} />;
                      }
                      
                      // WebFetch tool
                      if (toolName === "webfetch" && input?.url) {
                        renderedSomething = true;
                        return <WebFetchWidget url={input.url} prompt={input.prompt} result={toolResult} />;
                      }
                      
                      // Default - return null
                      return null;
                    };
                    
                    // Render the tool widget
                    const widget = renderToolWidget();
                    if (widget) {
                      renderedSomething = true;
                      return <div key={idx}>{widget}</div>;
                    }
                    
                    // Fallback to basic tool display
                    renderedSomething = true;
                    return (
                      <div key={idx} className="space-y-2">
                        <div className="flex items-center gap-2">
                          <Terminal className="h-4 w-4 text-muted-foreground" />
                          <span className="text-sm font-medium">
                            Using tool: <code className="font-mono">{content.name}</code>
                          </span>
                        </div>
                        {content.input && (
                          <div className="ml-6 p-2 bg-background rounded-md border">
                            <pre className="text-xs font-mono overflow-x-auto">
                              {JSON.stringify(content.input, null, 2)}
                            </pre>
                          </div>
                        )}
                      </div>
                    );
                  }
                  
                  return null;
                })}
        </>
      );

      if (!renderedSomething) return null;

      // Inside a tool steps group, or a thinking-only message: no card or avatar
      if (bare || thinkingOnly) {
        return (
          <div className={cn("group/reply space-y-2 min-w-0", className)}>
            {renderedBlocks}
            {replyText && (
              <div className="flex justify-end">
                <CopyReplyButton text={replyText} />
              </div>
            )}
          </div>
        );
      }

      return renderReplyCard(renderedBlocks, replyText, className);
    }

    // User message - handle both nested and direct content structures
    if (message.type === "user") {
      // Don't render meta messages, which are for system use
      if (message.isMeta) return null;

      // Handle different message structures
      const msg = message.message || message;
      
      let renderedSomething = false;

      // DFO fork: the text DFO typed, for the hover Copy button. Slash
      // commands copy back as "/name args"; tool results copy nothing.
      const userCopyText = (() => {
        const asText = (c: any) =>
          typeof c === 'string' ? c : c && typeof c === 'object' && 'text' in c ? (typeof c.text === 'string' ? c.text : c.text?.text || '') : '';
        if (Array.isArray(msg.content)) {
          return msg.content
            .filter((c: any) => c?.type === 'text')
            .map(asText)
            .join('\n\n')
            .trim();
        }
        const str = typeof msg.content === 'string' ? msg.content : msg.content ? String(msg.content) : '';
        const cmd = str.match(/<command-name>(.+?)<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/);
        if (cmd) {
          const name = cmd[1].trim();
          const args = cmd[2].trim();
          return `${name.startsWith('/') ? name : '/' + name}${args ? ' ' + args : ''}`;
        }
        if (/<local-command-stdout>/.test(str)) return '';
        return str.trim();
      })();

      const userBody = (
              <div className="flex-1 space-y-2 min-w-0">
                {/* Handle content that is a simple string (e.g. from user commands) */}
                {(typeof msg.content === 'string' || (msg.content && !Array.isArray(msg.content))) && (
                  (() => {
                    const contentStr = typeof msg.content === 'string' ? msg.content : String(msg.content);
                    if (contentStr.trim() === '') return null;
                    renderedSomething = true;
                    
                    // Check if it's a command message
                    const commandMatch = contentStr.match(/<command-name>(.+?)<\/command-name>[\s\S]*?<command-message>(.+?)<\/command-message>[\s\S]*?<command-args>(.*?)<\/command-args>/);
                    if (commandMatch) {
                      const [, commandName, commandMessage, commandArgs] = commandMatch;
                      return (
                        <CommandWidget 
                          commandName={commandName.trim()} 
                          commandMessage={commandMessage.trim()}
                          commandArgs={commandArgs?.trim()}
                        />
                      );
                    }
                    
                    // Check if it's command output
                    const stdoutMatch = contentStr.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
                    if (stdoutMatch) {
                      const [, output] = stdoutMatch;
                      return <CommandOutputWidget output={output} onLinkDetected={onLinkDetected} />;
                    }
                    
                    // Otherwise render as plain text (pre-wrap keeps the user's line breaks)
                    return (
                      <div className="text-sm whitespace-pre-wrap dfo-user-text">
                        {contentStr}
                      </div>
                    );
                  })()
                )}

                {/* Handle content that is an array of parts */}
                {Array.isArray(msg.content) && msg.content.map((content: any, idx: number) => {
                  // Tool result
                  if (content.type === "tool_result") {
                    // Skip duplicate tool_result if a dedicated widget is present
                    let hasCorrespondingWidget = false;
                    if (content.tool_use_id && streamMessages) {
                      for (let i = streamMessages.length - 1; i >= 0; i--) {
                        const prevMsg = streamMessages[i];
                        if (prevMsg.type === 'assistant' && prevMsg.message?.content && Array.isArray(prevMsg.message.content)) {
                          const toolUse = prevMsg.message.content.find((c: any) => c.type === 'tool_use' && c.id === content.tool_use_id);
                          if (toolUse) {
                            const toolName = toolUse.name?.toLowerCase();
                            const toolsWithWidgets = ['task','edit','multiedit','todowrite','todoread','ls','read','glob','bash','write','grep','websearch','webfetch'];
                            if (toolsWithWidgets.includes(toolName) || toolUse.name?.startsWith('mcp__')) {
                              hasCorrespondingWidget = true;
                            }
                            break;
                          }
                        }
                      }
                    }

                    if (hasCorrespondingWidget) {
                      return null;
                    }
                    // Extract the actual content string
                    let contentText = '';
                    if (typeof content.content === 'string') {
                      contentText = content.content;
                    } else if (content.content && typeof content.content === 'object') {
                      // Handle object with text property
                      if (content.content.text) {
                        contentText = content.content.text;
                      } else if (Array.isArray(content.content)) {
                        // Handle array of content blocks
                        contentText = content.content
                          .map((c: any) => (typeof c === 'string' ? c : c.text || JSON.stringify(c)))
                          .join('\n');
                      } else {
                        // Fallback to JSON stringify
                        contentText = JSON.stringify(content.content, null, 2);
                      }
                    }
                    
                    // Always show system reminders regardless of widget status
                    const reminderMatch = contentText.match(/<system-reminder>(.*?)<\/system-reminder>/s);
                    if (reminderMatch) {
                      const reminderMessage = reminderMatch[1].trim();
                      const beforeReminder = contentText.substring(0, reminderMatch.index || 0).trim();
                      const afterReminder = contentText.substring((reminderMatch.index || 0) + reminderMatch[0].length).trim();
                      
                      renderedSomething = true;
                      return (
                        <div key={idx} className="space-y-2">
                          <div className="flex items-center gap-2">
                            <CheckCircle2 className="h-4 w-4 text-green-500" />
                            <span className="text-sm font-medium">Tool Result</span>
                          </div>
                          
                          {beforeReminder && (
                            <div className="ml-6 p-2 bg-background rounded-md border">
                              <pre className="text-xs font-mono overflow-x-auto whitespace-pre-wrap">
                                {beforeReminder}
                              </pre>
                            </div>
                          )}
                          
                          <div className="ml-6">
                            <SystemReminderWidget message={reminderMessage} />
                          </div>
                          
                          {afterReminder && (
                            <div className="ml-6 p-2 bg-background rounded-md border">
                              <pre className="text-xs font-mono overflow-x-auto whitespace-pre-wrap">
                                {afterReminder}
                              </pre>
                            </div>
                          )}
                        </div>
                      );
                    }
                    
                    // Check if this is an Edit tool result
                    const isEditResult = contentText.includes("has been updated. Here's the result of running `cat -n`");
                    
                    if (isEditResult) {
                      renderedSomething = true;
                      return (
                        <div key={idx} className="space-y-2">
                          <div className="flex items-center gap-2">
                            <CheckCircle2 className="h-4 w-4 text-green-500" />
                            <span className="text-sm font-medium">Edit Result</span>
                          </div>
                          <EditResultWidget content={contentText} />
                        </div>
                      );
                    }
                    
                    // Check if this is a MultiEdit tool result
                    const isMultiEditResult = contentText.includes("has been updated with multiple edits") || 
                                             contentText.includes("MultiEdit completed successfully") ||
                                             contentText.includes("Applied multiple edits to");
                    
                    if (isMultiEditResult) {
                      renderedSomething = true;
                      return (
                        <div key={idx} className="space-y-2">
                          <div className="flex items-center gap-2">
                            <CheckCircle2 className="h-4 w-4 text-green-500" />
                            <span className="text-sm font-medium">MultiEdit Result</span>
                          </div>
                          <MultiEditResultWidget content={contentText} />
                        </div>
                      );
                    }
                    
                    // Check if this is an LS tool result (directory tree structure)
                    const isLSResult = (() => {
                      if (!content.tool_use_id || typeof contentText !== 'string') return false;
                      
                      // Check if this result came from an LS tool by looking for the tool call
                      let isFromLSTool = false;
                      
                      // Search in previous assistant messages for the matching tool_use
                      if (streamMessages) {
                        for (let i = streamMessages.length - 1; i >= 0; i--) {
                          const prevMsg = streamMessages[i];
                          // Only check assistant messages
                          if (prevMsg.type === 'assistant' && prevMsg.message?.content && Array.isArray(prevMsg.message.content)) {
                            const toolUse = prevMsg.message.content.find((c: any) => 
                              c.type === 'tool_use' && 
                              c.id === content.tool_use_id &&
                              c.name?.toLowerCase() === 'ls'
                            );
                            if (toolUse) {
                              isFromLSTool = true;
                              break;
                            }
                          }
                        }
                      }
                      
                      // Only proceed if this is from an LS tool
                      if (!isFromLSTool) return false;
                      
                      // Additional validation: check for tree structure pattern
                      const lines = contentText.split('\n');
                      const hasTreeStructure = lines.some(line => /^\s*-\s+/.test(line));
                      const hasNoteAtEnd = lines.some(line => line.trim().startsWith('NOTE: do any of the files'));
                      
                      return hasTreeStructure || hasNoteAtEnd;
                    })();
                    
                    if (isLSResult) {
                      renderedSomething = true;
                      return (
                        <div key={idx} className="space-y-2">
                          <div className="flex items-center gap-2">
                            <CheckCircle2 className="h-4 w-4 text-green-500" />
                            <span className="text-sm font-medium">Directory Contents</span>
                          </div>
                          <LSResultWidget content={contentText} />
                        </div>
                      );
                    }
                    
                    // Check if this is a Read tool result (contains line numbers with arrow separator)
                    const isReadResult = content.tool_use_id && typeof contentText === 'string' && 
                      /^\s*\d+→/.test(contentText);
                    
                    if (isReadResult) {
                      // Try to find the corresponding Read tool call to get the file path
                      let filePath: string | undefined;
                      
                      // Search in previous assistant messages for the matching tool_use
                      if (streamMessages) {
                        for (let i = streamMessages.length - 1; i >= 0; i--) {
                          const prevMsg = streamMessages[i];
                          // Only check assistant messages
                          if (prevMsg.type === 'assistant' && prevMsg.message?.content && Array.isArray(prevMsg.message.content)) {
                            const toolUse = prevMsg.message.content.find((c: any) => 
                              c.type === 'tool_use' && 
                              c.id === content.tool_use_id &&
                              c.name?.toLowerCase() === 'read'
                            );
                            if (toolUse?.input?.file_path) {
                              filePath = toolUse.input.file_path;
                              break;
                            }
                          }
                        }
                      }
                      
                      renderedSomething = true;
                      return (
                        <div key={idx} className="space-y-2">
                          <div className="flex items-center gap-2">
                            <CheckCircle2 className="h-4 w-4 text-green-500" />
                            <span className="text-sm font-medium">Read Result</span>
                          </div>
                          <ReadResultWidget content={contentText} filePath={filePath} />
                        </div>
                      );
                    }
                    
                    // Handle empty tool results
                    if (!contentText || contentText.trim() === '') {
                      renderedSomething = true;
                      return (
                        <div key={idx} className="space-y-2">
                          <div className="flex items-center gap-2">
                            <CheckCircle2 className="h-4 w-4 text-green-500" />
                            <span className="text-sm font-medium">Tool Result</span>
                          </div>
                          <div className="ml-6 p-3 bg-muted/50 rounded-md border text-sm text-muted-foreground italic">
                            Tool did not return any output
                          </div>
                        </div>
                      );
                    }
                    
                    renderedSomething = true;
                    return (
                      <div key={idx} className="space-y-2">
                        <div className="flex items-center gap-2">
                          {content.is_error ? (
                            <AlertCircle className="h-4 w-4 text-destructive" />
                          ) : (
                            <CheckCircle2 className="h-4 w-4 text-green-500" />
                          )}
                          <span className="text-sm font-medium">Tool Result</span>
                        </div>
                        <div className="ml-6 p-2 bg-background rounded-md border">
                          <pre className="text-xs font-mono overflow-x-auto whitespace-pre-wrap">
                            {contentText}
                          </pre>
                        </div>
                      </div>
                    );
                  }
                  
                  // Text content
                  if (content.type === "text") {
                    // Handle both string and object formats
                    const textContent = typeof content.text === 'string' 
                      ? content.text 
                      : (content.text?.text || JSON.stringify(content.text));
                    
                    renderedSomething = true;
                    return (
                      <div key={idx} className="text-sm whitespace-pre-wrap dfo-user-text">
                        {textContent}
                      </div>
                    );
                  }
                  
                  return null;
                })}
              </div>
      );
      if (!renderedSomething) return null;

      // Inside a tool steps group: show the tool result without the user card
      if (bare) {
        return <div className={cn("min-w-0", className)}>{userBody}</div>;
      }

      return (
        <Card className={cn("group/reply border-muted-foreground/20 bg-muted/20 dfo-bubble", className)}>
          <CardContent className="p-4">
            <div className="flex items-start gap-3">
              <User className="h-5 w-5 text-muted-foreground mt-0.5" />
              {userBody}
            </div>
            {userCopyText && (
              <div className="flex justify-end -mb-2 -mr-2">
                <CopyReplyButton text={userCopyText} label="Copy message" />
              </div>
            )}
          </CardContent>
        </Card>
      );
    }

    // Result message: the reply text was already shown by the assistant
    // message, so this is just one muted stats line (or a clear error card)
    if (message.type === "result") {
      const isError = message.is_error || message.subtype?.includes("error");
      // DFO fork: stats line is hidden unless Appearance > Show reply stats is on
      const stats = appearance.showReplyStats ? formatResultStats(message) : '';
      const resultText = typeof message.result === 'string' ? message.result.trim() : '';

      if (isError) {
        const errorList: string[] = Array.isArray(message.errors)
          ? message.errors.map((e: any) => (typeof e === 'string' ? e : JSON.stringify(e)))
          : [];
        const errorText = message.error
          ? (typeof message.error === 'string' ? message.error : JSON.stringify(message.error))
          : '';
        return (
          <Card className={cn("border-destructive/20 bg-destructive/5", className)}>
            <CardContent className="p-4">
              <div className="flex items-start gap-3">
                <AlertCircle className="h-5 w-5 text-destructive mt-0.5" />
                <div className="flex-1 space-y-2 min-w-0">
                  <h4 className="font-semibold text-sm text-destructive">Execution Failed</h4>
                  {resultText && renderMarkdown(resultText)}
                  {errorText && (
                    <div className="text-sm text-destructive whitespace-pre-wrap">{errorText}</div>
                  )}
                  {errorList.map((err, i) => (
                    <div key={i} className="text-sm text-destructive whitespace-pre-wrap">{err}</div>
                  ))}
                  {!resultText && !errorText && errorList.length === 0 && (
                    <div className="text-sm text-destructive">{describeErrorSubtype(message.subtype)}</div>
                  )}
                  {stats && <div className="text-xs text-muted-foreground">{stats}</div>}
                </div>
              </div>
            </CardContent>
          </Card>
        );
      }

      // Fallback: if no assistant text was shown for this turn, show the result text once
      const showResultText = resultText !== '' && !replyAlreadyShown(message, streamMessages);
      if (!showResultText && !stats) return null;

      return (
        <div className={cn("space-y-2", className)}>
          {showResultText && renderReplyCard(renderMarkdown(resultText), resultText)}
          {stats && (
            <div className="px-1 pb-2 text-xs leading-relaxed text-muted-foreground">{stats}</div>
          )}
        </div>
      );
    }

    // Skip rendering if no meaningful content
    return null;
  } catch (error) {
    // If any error occurs during rendering, show a safe error message
    console.error("Error rendering stream message:", error, message);
    return (
      <Card className={cn("border-destructive/20 bg-destructive/5", className)}>
        <CardContent className="p-4">
          <div className="flex items-start gap-3">
            <AlertCircle className="h-5 w-5 text-destructive mt-0.5" />
            <div className="flex-1">
              <p className="text-sm font-medium">Error rendering message</p>
              <p className="text-xs text-muted-foreground mt-1">
                {error instanceof Error ? error.message : 'Unknown error'}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }
};

export const StreamMessage = React.memo(StreamMessageComponent);
