import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Send,
  Maximize2,
  Minimize2,
  ChevronUp,
  Sparkles,
  Zap,
  Square,
  Brain,
  Lightbulb,
  Cpu,
  Rocket,
  X,
  Paperclip,
  MessageSquareShare,
  Settings as SettingsIcon,
} from "lucide-react";
import { CHATGPT_NEW_CHAT, readChatGptProjects, sendToChatGpt, type ChatGptProject } from "@/lib/dfoChatGpt";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Popover } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { TooltipProvider, TooltipSimple, Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip-modern";
import { FilePicker } from "./FilePicker";
import { SlashCommandPicker } from "./SlashCommandPicker";
import { ImagePreview } from "./ImagePreview";
import { api, type FileEntry, type SlashCommand } from "@/lib/api";
import { isTauriRuntime } from "@/lib/apiAdapter";
import { isAnyElementVisible } from "@/lib/domVisibility";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  engineOfModel,
  loadCodexModels,
  readLastCodexModel,
  storeLastCodexModel,
  type ChatEngine,
  type CodexModel,
  type PromptModel,
} from "@/lib/dfoCodex";
import {
  cachedCustomEngines,
  customEngineId,
  customIdOf,
  isCustomEngine,
  onEnginesChanged,
  shortModelName,
  type CustomEngine,
} from "@/lib/dfoEngines";
import { apiCall } from "@/lib/apiAdapter";

// DFO fork (12.31.26): the model last picked for each custom engine
const engineModelKey = (id: string) => `opcode.engineModel.${id}`;
const readEngineModel = (id: string): string | null => {
  try {
    return localStorage.getItem(engineModelKey(id)) || null;
  } catch {
    return null;
  }
};
const storeEngineModel = (id: string, model: string) => {
  try {
    localStorage.setItem(engineModelKey(id), model);
  } catch {
    /* ignore */
  }
};

interface FloatingPromptInputProps {
  /**
   * Callback when prompt is sent
   */
  /** codexModel: the Codex model slug for a Codex prompt, null = Codex's default */
  onSend: (prompt: string, model: PromptModel, codexModel?: string | null) => void;
  /**
   * Whether the input is loading
   */
  isLoading?: boolean;
  /**
   * Whether the input is disabled
   */
  disabled?: boolean;
  /**
   * Default model to select
   */
  defaultModel?: PromptModel;
  /**
   * Project path for file picker
   */
  projectPath?: string;
  /**
   * Optional className for styling
   */
  className?: string;
  /**
   * Callback when cancel is clicked (only during loading)
   */
  onCancel?: () => void;
  /**
   * Extra menu items to display in the prompt bar
   */
  extraMenuItems?: React.ReactNode;
  /**
   * Called with the selected model on mount and whenever it changes
   */
  onModelChange?: (model: PromptModel) => void;
  /** DFO fork: the Codex model a Codex prompt would use (null = unknown / Codex's default) */
  onCodexModelChange?: (model: string | null) => void;
  /**
   * DFO fork: the engine this chat already runs on. Picking a model of the
   * other engine calls onSwitchEngine instead of changing the selection.
   */
  lockedEngine?: ChatEngine | null;
  /** DFO fork: the user picked a model of the other engine in a started chat */
  onSwitchEngine?: (model: PromptModel) => void;
  /**
   * Optional slim status bar rendered at the top of the prompt bar
   */
  statusBar?: React.ReactNode;
  /** DFO fork: the chat text highlighted right now, if any (Send to ChatGPT) */
  getChatSelection?: () => string | null;
}

export interface FloatingPromptInputRef {
  addImage: (imagePath: string) => void;
  /** DFO fork: add a "> quote" block plus an optional reply to the prompt (not sent) */
  addQuote: (quote: string, reply: string) => void;
  /** DFO fork: put a cancelled prompt back in the box for editing (kept above anything already typed) */
  restorePrompt: (text: string) => void;
}

/**
 * Thinking mode type definition
 */
type ThinkingMode = "auto" | "think" | "think_hard" | "think_harder" | "ultrathink";

/**
 * Thinking mode configuration
 */
type ThinkingModeConfig = {
  id: ThinkingMode;
  name: string;
  description: string;
  level: number; // 0-4 for visual indicator
  phrase?: string; // The phrase to append
  icon: React.ReactNode;
  color: string;
  shortName: string;
};

const THINKING_MODES: ThinkingModeConfig[] = [
  {
    id: "auto",
    name: "Auto",
    description: "Let Claude decide",
    level: 0,
    icon: <Sparkles className="h-3.5 w-3.5" />,
    color: "text-muted-foreground",
    shortName: "A"
  },
  {
    id: "think",
    name: "Think",
    description: "Basic reasoning",
    level: 1,
    phrase: "think",
    icon: <Lightbulb className="h-3.5 w-3.5" />,
    color: "text-primary",
    shortName: "T"
  },
  {
    id: "think_hard",
    name: "Think Hard",
    description: "Deeper analysis",
    level: 2,
    phrase: "think hard",
    icon: <Brain className="h-3.5 w-3.5" />,
    color: "text-primary",
    shortName: "T+"
  },
  {
    id: "think_harder",
    name: "Think Harder",
    description: "Extensive reasoning",
    level: 3,
    phrase: "think harder",
    icon: <Cpu className="h-3.5 w-3.5" />,
    color: "text-primary",
    shortName: "T++"
  },
  {
    id: "ultrathink",
    name: "Ultrathink",
    description: "Maximum computation",
    level: 4,
    phrase: "ultrathink",
    icon: <Rocket className="h-3.5 w-3.5" />,
    color: "text-primary",
    shortName: "Ultra"
  }
];

/**
 * ThinkingModeIndicator component - Shows visual indicator bars for thinking level
 */
const ThinkingModeIndicator: React.FC<{ level: number; color?: string }> = ({ level, color: _color }) => {
  const getBarColor = (barIndex: number) => {
    if (barIndex > level) return "bg-muted";
    return "bg-primary";
  };
  
  return (
    <div className="flex items-center gap-0.5">
      {[1, 2, 3, 4].map((i) => (
        <div
          key={i}
          className={cn(
            "w-1 h-3 rounded-full transition-all duration-200",
            getBarColor(i),
            i <= level && "shadow-sm"
          )}
        />
      ))}
    </div>
  );
};

type Model = {
  id: PromptModel;
  /** DFO fork: unique picker key, and the Codex model slug for Codex entries */
  key?: string;
  codexModel?: string | null;
  name: string;
  description: string;
  icon: React.ReactNode;
  shortName: string;
  color: string;
};

// The "opus" and "sonnet" aliases resolve to the latest model of each family.
// Opus is listed first because it is the default for new chats.
const MODELS: Model[] = [
  // DFO fork (12.30.26): Fable and Haiku added
  {
    id: "fable",
    name: "Claude Fable",
    description: "Anthropic's most capable model (Fable 5.2)",
    icon: <Zap className="h-3.5 w-3.5" />,
    shortName: "F",
    color: "text-primary"
  },
  {
    id: "opus",
    name: "Claude Opus",
    description: "Most capable, the default for new chats",
    icon: <Zap className="h-3.5 w-3.5" />,
    shortName: "O",
    color: "text-primary"
  },
  {
    id: "sonnet",
    name: "Claude Sonnet",
    description: "Faster, efficient for most tasks",
    icon: <Zap className="h-3.5 w-3.5" />,
    shortName: "S",
    color: "text-primary"
  },
  {
    id: "haiku",
    name: "Claude Haiku",
    description: "Fastest and lightest",
    icon: <Zap className="h-3.5 w-3.5" />,
    shortName: "H",
    color: "text-primary"
  },
  // DFO fork (12.30.26): Codex runs the chat instead of Claude (new chats only)
  {
    id: "codex",
    name: "Codex",
    description: "OpenAI Codex runs this chat. Set per new chat",
    icon: <Zap className="h-3.5 w-3.5" />,
    shortName: "X",
    color: "text-emerald-500"
  },
  // DFO fork (12.30.26): a cheap Codex chat for small asks (GPT-6-Luna, low effort, no AGENTS.md)
  {
    id: "quick",
    name: "Quick chat",
    description: "Cheap Codex chat for small asks: GPT-6-Luna, low effort, short rules instead of AGENTS.md",
    icon: <Zap className="h-3.5 w-3.5" />,
    shortName: "Quick",
    color: "text-sky-500"
  }
];

/**
 * FloatingPromptInput component - Fixed position prompt input with model picker
 * 
 * @example
 * const promptRef = useRef<FloatingPromptInputRef>(null);
 * <FloatingPromptInput
 *   ref={promptRef}
 *   onSend={(prompt, model) => console.log('Send:', prompt, model)}
 *   isLoading={false}
 * />
 */
const FloatingPromptInputInner = (
  {
    onSend,
    isLoading = false,
    disabled = false,
    defaultModel = "opus",
    projectPath,
    className,
    onCancel,
    extraMenuItems,
    onModelChange,
    onCodexModelChange,
    statusBar,
    getChatSelection,
    lockedEngine,
    onSwitchEngine,
  }: FloatingPromptInputProps,
  ref: React.Ref<FloatingPromptInputRef>,
) => {
  const [prompt, setPrompt] = useState("");
  const [selectedModel, setSelectedModel] = useState<PromptModel>(defaultModel);
  // DFO fork (12.30.26): every Codex model the account offers, from Codex itself.
  // Until the list loads (or if Codex can't be reached) there is one "Codex" entry.
  const [codexModels, setCodexModels] = useState<CodexModel[]>([]);
  const [codexModel, setCodexModel] = useState<string | null>(readLastCodexModel);
  useEffect(() => {
    let alive = true;
    loadCodexModels().then((list) => alive && setCodexModels(list));
    return () => {
      alive = false;
    };
  }, []);
  // The Codex model a prompt uses: the pick if Codex still offers it, else its default
  const codexDefault = codexModels.find((m) => m.is_default)?.model ?? codexModels[0]?.model ?? null;
  const effectiveCodexModel =
    codexModels.length === 0
      ? null
      : codexModels.some((m) => m.model === codexModel)
        ? codexModel
        : codexDefault;
  // DFO fork (12.31.26): custom engines from Settings > Engines. A chat
  // model server lists its models; each becomes a picker entry.
  const [customEngines, setCustomEngines] = useState<CustomEngine[]>(cachedCustomEngines);
  const [customModelLists, setCustomModelLists] = useState<Record<string, string[]>>({});
  const [customPicks, setCustomPicks] = useState<Record<string, string>>({});
  useEffect(() => onEnginesChanged(() => setCustomEngines(cachedCustomEngines())), []);
  const refreshCustomModels = useCallback(() => {
    for (const e of cachedCustomEngines()) {
      if (e.kind !== "openai") continue;
      apiCall<string[]>("engine_list_models", { engineId: e.id })
        .then((list) => setCustomModelLists((m) => ({ ...m, [e.id]: list })))
        .catch(() => setCustomModelLists((m) => ({ ...m, [e.id]: [] })));
    }
  }, []);
  useEffect(() => {
    refreshCustomModels();
  }, [customEngines, refreshCustomModels]);
  /** The model a custom engine's prompt uses: the pick if offered, else the last one, else the first listed */
  const customModelFor = (id: string): string | null => {
    const list = customModelLists[id] ?? [];
    const pick = customPicks[id] ?? readEngineModel(id);
    if (pick && (list.length === 0 || list.includes(pick))) return pick;
    return list[0] ?? null;
  };
  const customEntries: Model[] = customEngines.flatMap((e): Model[] => {
    const id = customEngineId(e.id);
    const base = {
      id,
      icon: <Zap className="h-3.5 w-3.5" />,
      color: e.kind === "acp" ? "text-violet-500" : "text-blue-500",
    };
    const models = e.kind === "openai" ? customModelLists[e.id] ?? [] : [];
    if (models.length === 0) {
      return [{
        ...base,
        key: id,
        name: e.name,
        description: e.kind === "acp" ? "Agent (ACP): works on files, writes go through Opcode's check" : "Chat model: no file or shell access",
        shortName: e.name.slice(0, 10),
      }];
    }
    return models.map((m) => ({
      ...base,
      key: `${id}:${m}`,
      codexModel: m,
      name: `${e.name} · ${shortModelName(m)}`,
      description: "Chat model: no file or shell access",
      shortName: shortModelName(m).slice(0, 12),
    }));
  });
  const pickerEntries: Model[] = (codexModels.length === 0
    ? MODELS.map((m): Model => ({ ...m, key: m.id }))
    : [
        ...MODELS.filter((m) => m.id !== "codex" && m.id !== "quick").map((m) => ({ ...m, key: m.id })),
        ...codexModels.map((m) => ({
          id: "codex" as PromptModel,
          key: `codex:${m.model}`,
          codexModel: m.model,
          name: `Codex · ${m.name}`,
          description: [m.is_default ? "Codex's default." : null, m.description || null]
            .filter(Boolean)
            .join(" "),
          icon: <Zap className="h-3.5 w-3.5" />,
          // The compact button shows the model itself: "6-Luna", "6.3-Astra"
          shortName: m.name.replace(/^GPT-/i, ""),
          color: "text-emerald-500",
        })),
        ...MODELS.filter((m) => m.id === "quick").map((m) => ({ ...m, key: m.id })),
      ] as Model[]).concat(customEntries);
  const isSelectedEntry = (entry: Model) =>
    entry.id === selectedModel &&
    (isCustomEngine(entry.id)
      ? !entry.codexModel || entry.codexModel === customModelFor(customIdOf(entry.id))
      : entry.id !== "codex" || !entry.codexModel || entry.codexModel === effectiveCodexModel);
  // The engine's own model for the next prompt: a Codex slug, a custom engine's model, or null
  const engineSubModel: string | null =
    selectedModel === "codex" ? effectiveCodexModel : isCustomEngine(selectedModel) ? customModelFor(customIdOf(selectedModel)) : null;
  // DFO fork: a started chat keeps its engine; the other engine means a fresh chat.
  // Switching between Codex models stays in the chat (Codex allows it per turn).
  const pickModel = (entry: Model) => {
    setModelPickerOpen(false);
    if (entry.id === "codex" && entry.codexModel) {
      setCodexModel(entry.codexModel);
      storeLastCodexModel(entry.codexModel); // a fresh chat from the switch box uses it too
    }
    if (isCustomEngine(entry.id) && entry.codexModel) {
      const cid = customIdOf(entry.id);
      const m = entry.codexModel;
      setCustomPicks((p) => ({ ...p, [cid]: m }));
      storeEngineModel(cid, m);
    }
    if (lockedEngine && engineOfModel(entry.id) !== lockedEngine) {
      onSwitchEngine?.(entry.id);
      return;
    }
    setSelectedModel(entry.id);
  };
  // A resumed Codex chat shows Codex in the picker
  useEffect(() => {
    if (lockedEngine === "codex" && selectedModel !== "codex") setSelectedModel("codex");
    if (lockedEngine === "quick" && selectedModel !== "quick") setSelectedModel("quick");
    if (lockedEngine === "claude" && (selectedModel === "codex" || selectedModel === "quick" || isCustomEngine(selectedModel))) setSelectedModel("opus");
    if (isCustomEngine(lockedEngine) && selectedModel !== lockedEngine) setSelectedModel(lockedEngine);
  }, [lockedEngine]); // eslint-disable-line react-hooks/exhaustive-deps
  const [selectedThinkingMode, setSelectedThinkingMode] = useState<ThinkingMode>("auto");
  const [isExpanded, setIsExpanded] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  // A local server may have loaded a new model since: re-list when the picker opens
  useEffect(() => {
    if (modelPickerOpen) refreshCustomModels();
  }, [modelPickerOpen, refreshCustomModels]);
  // DFO fork (12.30.26): Send to ChatGPT. The text is fixed when the button is
  // pressed: the chat highlight if there is one, else the prompt box.
  const [chatGptOpen, setChatGptOpen] = useState(false);
  const [chatGptSend, setChatGptSend] = useState<{ text: string; fromSelection: boolean }>({ text: "", fromSelection: false });
  const [chatGptProjects, setChatGptProjects] = useState<ChatGptProject[]>([]);
  const captureChatGptText = () => {
    const selected = getChatSelection?.()?.trim() || "";
    const boxText = (commandChip ? `${commandChip} ${prompt.trim()}` : prompt).trim();
    setChatGptSend(selected ? { text: selected, fromSelection: true } : { text: boxText, fromSelection: false });
    setChatGptProjects(readChatGptProjects());
  };
  const sendChatGpt = (url: string) => {
    setChatGptOpen(false);
    void sendToChatGpt(url, chatGptSend.text);
  };
  const [thinkingModePickerOpen, setThinkingModePickerOpen] = useState(false);
  const [showFilePicker, setShowFilePicker] = useState(false);
  const [filePickerQuery, setFilePickerQuery] = useState("");
  const [showSlashCommandPicker, setShowSlashCommandPicker] = useState(false);
  const [slashCommandQuery, setSlashCommandQuery] = useState("");
  const [cursorPosition, setCursorPosition] = useState(0);
  const [embeddedImages, setEmbeddedImages] = useState<string[]>([]);
  const [dragActive, setDragActive] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const expandedTextareaRef = useRef<HTMLTextAreaElement>(null);
  const unlistenDragDropRef = useRef<(() => void) | null>(null);
  const [textareaHeight, setTextareaHeight] = useState<number>(48);
  const isIMEComposingRef = useRef(false);

  // DFO fork: the leading slash command or skill shows as a chip instead of raw
  // text. `prompt` holds only the rest; on send it becomes `${commandChip} ${prompt}`.
  const [commandChip, setCommandChip] = useState<string | null>(null);
  const [knownCommands, setKnownCommands] = useState<Set<string>>(new Set());
  const chipMeasureRef = useRef<HTMLSpanElement>(null);
  const [chipWidth, setChipWidth] = useState(0);

  // DFO fork: know which `/name` tokens are real commands or skills so a typed
  // or pasted `/name ` at the start of the prompt can turn into a chip.
  useEffect(() => {
    let cancelled = false;
    api.slashCommandsList(projectPath)
      .then((cmds) => {
        if (!cancelled) setKnownCommands(new Set(cmds.map((c) => c.full_command)));
      })
      .catch(() => {
        if (!cancelled) setKnownCommands(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  // DFO fork: indent the first line of the textarea by the chip's width
  useLayoutEffect(() => {
    const el = chipMeasureRef.current;
    if (!commandChip || !el) {
      setChipWidth(0);
      return;
    }
    setChipWidth(el.offsetWidth);
    // Re-measure if the prompt font loads or changes after the chip appears
    const observer = new ResizeObserver(() => setChipWidth(el.offsetWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, [commandChip]);

  const getActiveTextarea = () => (isExpanded ? expandedTextareaRef.current : textareaRef.current);

  const focusActiveTextarea = (pos: number) => {
    setTimeout(() => {
      const target = getActiveTextarea();
      target?.focus();
      target?.setSelectionRange(pos, pos);
    }, 0);
  };

  const removeCommandChip = () => {
    setCommandChip(null);
    focusActiveTextarea(0);
  };

  // Let the parent (status bar) know which model is selected
  useEffect(() => {
    onModelChange?.(selectedModel);
  }, [selectedModel, onModelChange]);
  useEffect(() => {
    onCodexModelChange?.(engineSubModel);
  }, [engineSubModel, onCodexModelChange]);

  // Expose a method to add images programmatically
  React.useImperativeHandle(
    ref,
    () => ({
      addImage: (imagePath: string) => {
        setPrompt(currentPrompt => {
          const existingPaths = extractImagePaths(currentPrompt);
          if (existingPaths.includes(imagePath)) {
            return currentPrompt; // Image already added
          }

          // Wrap path in quotes if it contains spaces
          const mention = imagePath.includes(' ') ? `@"${imagePath}"` : `@${imagePath}`;
          const newPrompt = currentPrompt + (currentPrompt.endsWith(' ') || currentPrompt === '' ? '' : ' ') + mention + ' ';

          // Focus the textarea
          setTimeout(() => {
            const target = isExpanded ? expandedTextareaRef.current : textareaRef.current;
            target?.focus();
            target?.setSelectionRange(newPrompt.length, newPrompt.length);
          }, 0);

          return newPrompt;
        });
      },
      restorePrompt: (text: string) => {
        if (!text.trim()) return;
        setPrompt(currentPrompt => {
          const newPrompt = currentPrompt.trim() ? `${text}\n\n${currentPrompt}` : text;
          setTimeout(() => {
            const target = isExpanded ? expandedTextareaRef.current : textareaRef.current;
            target?.focus();
            target?.setSelectionRange(text.length, text.length);
          }, 0);
          return newPrompt;
        });
      },
      addQuote: (quote: string, reply: string) => {
        const block =
          quote
            .split(/\r?\n/)
            .map(line => (line.trim() ? `> ${line}` : '>'))
            .join('\n') +
          '\n\n' +
          (reply ? `${reply}\n\n` : '');
        setPrompt(currentPrompt => {
          const sep = !currentPrompt.trim()
            ? ''
            : currentPrompt.endsWith('\n\n')
              ? ''
              : currentPrompt.endsWith('\n')
                ? '\n'
                : '\n\n';
          const base = currentPrompt.trim() ? currentPrompt : '';
          const newPrompt = base + sep + block;
          setTimeout(() => {
            const target = isExpanded ? expandedTextareaRef.current : textareaRef.current;
            target?.focus();
            target?.setSelectionRange(newPrompt.length, newPrompt.length);
          }, 0);
          return newPrompt;
        });
      }
    }),
    [isExpanded]
  );

  // Helper function to check if a file is an image
  const isImageFile = (path: string): boolean => {
    // Check if it's a data URL
    if (path.startsWith('data:image/')) {
      return true;
    }
    // Otherwise check file extension
    const ext = path.split('.').pop()?.toLowerCase();
    return ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp'].includes(ext || '');
  };

  // DFO fork: Windows paths (C:\..., \\server\...) are absolute too, not only /...
  const isAbsolutePath = (path: string): boolean =>
    path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');

  // Extract image paths from prompt text
  const extractImagePaths = (text: string): string[] => {
    console.log('[extractImagePaths] Input text length:', text.length);
    
    // Updated regex to handle both quoted and unquoted paths
    // Pattern 1: @"path with spaces or data URLs" - quoted paths
    // Pattern 2: @path - unquoted paths (continues until @ or end)
    const quotedRegex = /@"([^"]+)"/g;
    const unquotedRegex = /@([^@\n\s]+)/g;
    
    const pathsSet = new Set<string>(); // Use Set to ensure uniqueness
    
    // First, extract quoted paths (including data URLs)
    let matches = Array.from(text.matchAll(quotedRegex));
    console.log('[extractImagePaths] Quoted matches:', matches.length);
    
    for (const match of matches) {
      const path = match[1]; // No need to trim, quotes preserve exact path
      console.log('[extractImagePaths] Processing quoted path:', path.startsWith('data:') ? 'data URL' : path);
      
      // For data URLs, use as-is; for file paths, convert to absolute
      const fullPath = path.startsWith('data:') 
        ? path 
        : (isAbsolutePath(path) ? path : (projectPath ? `${projectPath}/${path}` : path));
      
      if (isImageFile(fullPath)) {
        pathsSet.add(fullPath);
      }
    }
    
    // Remove quoted mentions from text to avoid double-matching
    let textWithoutQuoted = text.replace(quotedRegex, '');
    
    // Then extract unquoted paths (typically file paths)
    matches = Array.from(textWithoutQuoted.matchAll(unquotedRegex));
    console.log('[extractImagePaths] Unquoted matches:', matches.length);
    
    for (const match of matches) {
      const path = match[1].trim();
      // Skip if it looks like a data URL fragment (shouldn't happen with proper quoting)
      if (path.includes('data:')) continue;
      
      console.log('[extractImagePaths] Processing unquoted path:', path);
      
      // Convert relative path to absolute if needed
      const fullPath = isAbsolutePath(path) ? path : (projectPath ? `${projectPath}/${path}` : path);
      
      if (isImageFile(fullPath)) {
        pathsSet.add(fullPath);
      }
    }

    const uniquePaths = Array.from(pathsSet);
    console.log('[extractImagePaths] Final extracted paths (unique):', uniquePaths.length);
    return uniquePaths;
  };

  // Update embedded images when prompt changes
  useEffect(() => {
    console.log('[useEffect] Prompt changed:', prompt);
    const imagePaths = extractImagePaths(prompt);
    console.log('[useEffect] Setting embeddedImages to:', imagePaths);
    setEmbeddedImages(imagePaths);
    
    // Auto-resize on prompt change (handles paste, programmatic changes, etc.)
    if (textareaRef.current && !isExpanded) {
      textareaRef.current.style.height = 'auto';
      const scrollHeight = textareaRef.current.scrollHeight;
      const newHeight = Math.min(Math.max(scrollHeight, 48), 240);
      setTextareaHeight(newHeight);
      textareaRef.current.style.height = `${newHeight}px`;
    }
  }, [prompt, projectPath, isExpanded]);

  // DFO fork (12.31.26): re-measure when the box's width changes. The height was
  // only worked out on mount and on typing, so a chat that loaded before its
  // layout settled (narrow, placeholder wrapped) stuck at full height.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || isExpanded || typeof ResizeObserver === "undefined") return;
    let lastWidth = el.clientWidth;
    const remeasure = () => {
      el.style.height = "auto";
      const h = Math.min(Math.max(el.scrollHeight, 48), 240);
      el.style.height = `${h}px`;
      setTextareaHeight(h);
    };
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === lastWidth || el.clientWidth === 0) return;
      lastWidth = el.clientWidth;
      remeasure();
    });
    ro.observe(el);
    remeasure();
    document.fonts?.ready.then(() => remeasure()).catch(() => {});
    return () => ro.disconnect();
  }, [isExpanded]);

  // Set up Tauri drag-drop event listener
  useEffect(() => {
    // This effect runs only once on component mount to set up the listener.
    let lastDropTime = 0;

    const setupListener = async () => {
      // Native file drag-drop is only available in the desktop app.
      if (!isTauriRuntime()) return;

      try {
        // If a listener from a previous mount/render is still around, clean it up.
        if (unlistenDragDropRef.current) {
          unlistenDragDropRef.current();
        }

        const webview = getCurrentWebviewWindow();
        unlistenDragDropRef.current = await webview.onDragDropEvent((event: any) => {
          // Drag-drop events are window-wide and every chat tab stays mounted
          // (inactive tabs are only hidden), so only the visible prompt reacts.
          if (!isAnyElementVisible([textareaRef.current, expandedTextareaRef.current])) return;

          if (event.payload.type === 'enter' || event.payload.type === 'over') {
            setDragActive(true);
          } else if (event.payload.type === 'leave') {
            setDragActive(false);
          } else if (event.payload.type === 'drop' && event.payload.paths) {
            setDragActive(false);

            const currentTime = Date.now();
            if (currentTime - lastDropTime < 200) {
              // This debounce is crucial to handle the storm of drop events
              // that Tauri/OS can fire for a single user action.
              return;
            }
            lastDropTime = currentTime;

            const droppedPaths = event.payload.paths as string[];
            const imagePaths = droppedPaths.filter(isImageFile);

            if (imagePaths.length > 0) {
              setPrompt(currentPrompt => {
                const existingPaths = extractImagePaths(currentPrompt);
                const newPaths = imagePaths.filter(p => !existingPaths.includes(p));

                if (newPaths.length === 0) {
                  return currentPrompt; // All dropped images are already in the prompt
                }

                // Wrap paths with spaces in quotes for clarity
                const mentionsToAdd = newPaths.map(p => {
                  // If path contains spaces, wrap in quotes
                  if (p.includes(' ')) {
                    return `@"${p}"`;
                  }
                  return `@${p}`;
                }).join(' ');
                const newPrompt = currentPrompt + (currentPrompt.endsWith(' ') || currentPrompt === '' ? '' : ' ') + mentionsToAdd + ' ';

                setTimeout(() => {
                  const target = isExpanded ? expandedTextareaRef.current : textareaRef.current;
                  target?.focus();
                  target?.setSelectionRange(newPrompt.length, newPrompt.length);
                }, 0);

                return newPrompt;
              });
            }
          }
        });
      } catch (error) {
        console.error('Failed to set up Tauri drag-drop listener:', error);
      }
    };

    setupListener();

    return () => {
      // On unmount, ensure we clean up the listener.
      if (unlistenDragDropRef.current) {
        unlistenDragDropRef.current();
        unlistenDragDropRef.current = null;
      }
    };
  }, []); // Empty dependency array ensures this runs only on mount/unmount.

  useEffect(() => {
    // Focus the appropriate textarea when expanded state changes
    if (isExpanded && expandedTextareaRef.current) {
      expandedTextareaRef.current.focus();
    } else if (!isExpanded && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [isExpanded]);

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const newValue = e.target.value;
    const newCursorPosition = e.target.selectionStart || 0;

    // DFO fork: a recognized `/name ` typed or pasted at the very start becomes the chip.
    // Only fires when the text just gained that prefix, so unwrapped text stays plain.
    if (!commandChip && newValue.length > prompt.length) {
      const match = newValue.match(/^(\/\S+)\s/);
      if (match && knownCommands.has(match[1]) && !/^\/\S+\s/.test(prompt)) {
        const rest = newValue.slice(match[0].length);
        setCommandChip(match[1]);
        setPrompt(rest);
        setShowSlashCommandPicker(false);
        setSlashCommandQuery("");
        const pos = Math.max(0, newCursorPosition - match[0].length);
        setCursorPosition(pos);
        focusActiveTextarea(pos);
        return;
      }
    }

    // Auto-resize textarea based on content
    if (textareaRef.current && !isExpanded) {
      // Reset height to auto to get the actual scrollHeight
      textareaRef.current.style.height = 'auto';
      const scrollHeight = textareaRef.current.scrollHeight;
      // Set min height to 48px and max to 240px (about 10 lines)
      const newHeight = Math.min(Math.max(scrollHeight, 48), 240);
      setTextareaHeight(newHeight);
      textareaRef.current.style.height = `${newHeight}px`;
    }

    // Check if / was just typed at the beginning of input or after whitespace
    if (newValue.length > prompt.length && newValue[newCursorPosition - 1] === '/') {
      // Check if it's at the start or after whitespace
      const isStartOfCommand = newCursorPosition === 1 || 
        (newCursorPosition > 1 && /\s/.test(newValue[newCursorPosition - 2]));
      
      if (isStartOfCommand) {
        console.log('[FloatingPromptInput] / detected for slash command');
        setShowSlashCommandPicker(true);
        setSlashCommandQuery("");
        setCursorPosition(newCursorPosition);
      }
    }

    // Check if @ was just typed
    if (projectPath?.trim() && newValue.length > prompt.length && newValue[newCursorPosition - 1] === '@') {
      console.log('[FloatingPromptInput] @ detected, projectPath:', projectPath);
      setShowFilePicker(true);
      setFilePickerQuery("");
      setCursorPosition(newCursorPosition);
    }

    // Check if we're typing after / (for slash command search)
    if (showSlashCommandPicker && newCursorPosition >= cursorPosition) {
      // Find the / position before cursor
      let slashPosition = -1;
      for (let i = newCursorPosition - 1; i >= 0; i--) {
        if (newValue[i] === '/') {
          slashPosition = i;
          break;
        }
        // Stop if we hit whitespace (new word)
        if (newValue[i] === ' ' || newValue[i] === '\n') {
          break;
        }
      }

      if (slashPosition !== -1) {
        const query = newValue.substring(slashPosition + 1, newCursorPosition);
        setSlashCommandQuery(query);
      } else {
        // / was removed or cursor moved away
        setShowSlashCommandPicker(false);
        setSlashCommandQuery("");
      }
    }

    // Check if we're typing after @ (for search query)
    if (showFilePicker && newCursorPosition >= cursorPosition) {
      // Find the @ position before cursor
      let atPosition = -1;
      for (let i = newCursorPosition - 1; i >= 0; i--) {
        if (newValue[i] === '@') {
          atPosition = i;
          break;
        }
        // Stop if we hit whitespace (new word)
        if (newValue[i] === ' ' || newValue[i] === '\n') {
          break;
        }
      }

      if (atPosition !== -1) {
        const query = newValue.substring(atPosition + 1, newCursorPosition);
        setFilePickerQuery(query);
      } else {
        // @ was removed or cursor moved away
        setShowFilePicker(false);
        setFilePickerQuery("");
      }
    }

    setPrompt(newValue);
    setCursorPosition(newCursorPosition);
  };

  const handleFileSelect = (entry: FileEntry) => {
    if (textareaRef.current) {
      // Find the @ position before cursor
      let atPosition = -1;
      for (let i = cursorPosition - 1; i >= 0; i--) {
        if (prompt[i] === '@') {
          atPosition = i;
          break;
        }
        // Stop if we hit whitespace (new word)
        if (prompt[i] === ' ' || prompt[i] === '\n') {
          break;
        }
      }

      if (atPosition === -1) {
        // @ not found, this shouldn't happen but handle gracefully
        console.error('[FloatingPromptInput] @ position not found');
        return;
      }

      // Replace the @ and partial query with the selected path (file or directory)
      const textarea = textareaRef.current;
      const beforeAt = prompt.substring(0, atPosition);
      const afterCursor = prompt.substring(cursorPosition);
      const relativePath = entry.path.startsWith(projectPath || '')
        ? entry.path.slice((projectPath || '').length + 1)
        : entry.path;

      const newPrompt = `${beforeAt}@${relativePath} ${afterCursor}`;
      setPrompt(newPrompt);
      setShowFilePicker(false);
      setFilePickerQuery("");

      // Focus back on textarea and set cursor position after the inserted path
      setTimeout(() => {
        textarea.focus();
        const newCursorPos = beforeAt.length + relativePath.length + 2; // +2 for @ and space
        textarea.setSelectionRange(newCursorPos, newCursorPos);
      }, 0);
    }
  };

  const handleFilePickerClose = () => {
    setShowFilePicker(false);
    setFilePickerQuery("");
    // Return focus to textarea
    setTimeout(() => {
      textareaRef.current?.focus();
    }, 0);
  };

  const handleSlashCommandSelect = (command: SlashCommand) => {
    const textarea = isExpanded ? expandedTextareaRef.current : textareaRef.current;
    if (!textarea) return;

    // Find the / position before cursor
    let slashPosition = -1;
    for (let i = cursorPosition - 1; i >= 0; i--) {
      if (prompt[i] === '/') {
        slashPosition = i;
        break;
      }
      // Stop if we hit whitespace (new word)
      if (prompt[i] === ' ' || prompt[i] === '\n') {
        break;
      }
    }

    if (slashPosition === -1) {
      console.error('[FloatingPromptInput] / position not found');
      return;
    }

    // Simply insert the command syntax
    const beforeSlash = prompt.substring(0, slashPosition);
    const afterCursor = prompt.substring(cursorPosition);

    // DFO fork: a command picked at the very start of the prompt becomes the chip
    if (!commandChip && beforeSlash.trim() === '') {
      const rest = afterCursor.replace(/^\s+/, '');
      setCommandChip(command.full_command);
      setPrompt(rest);
      setShowSlashCommandPicker(false);
      setSlashCommandQuery("");
      setCursorPosition(0);
      focusActiveTextarea(0);
      return;
    }

    if (command.accepts_arguments) {
      // Insert command with placeholder for arguments
      const newPrompt = `${beforeSlash}${command.full_command} `;
      setPrompt(newPrompt);
      setShowSlashCommandPicker(false);
      setSlashCommandQuery("");

      // Focus and position cursor after the command
      setTimeout(() => {
        textarea.focus();
        const newCursorPos = beforeSlash.length + command.full_command.length + 1;
        textarea.setSelectionRange(newCursorPos, newCursorPos);
      }, 0);
    } else {
      // Insert command and close picker
      const newPrompt = `${beforeSlash}${command.full_command} ${afterCursor}`;
      setPrompt(newPrompt);
      setShowSlashCommandPicker(false);
      setSlashCommandQuery("");

      // Focus and position cursor after the command
      setTimeout(() => {
        textarea.focus();
        const newCursorPos = beforeSlash.length + command.full_command.length + 1;
        textarea.setSelectionRange(newCursorPos, newCursorPos);
      }, 0);
    }
  };

  const handleSlashCommandPickerClose = () => {
    setShowSlashCommandPicker(false);
    setSlashCommandQuery("");
    // Return focus to textarea
    setTimeout(() => {
      const textarea = isExpanded ? expandedTextareaRef.current : textareaRef.current;
      textarea?.focus();
    }, 0);
  };

  const handleCompositionStart = () => {
    isIMEComposingRef.current = true;
  };

  const handleCompositionEnd = () => {
    setTimeout(() => {
      isIMEComposingRef.current = false;
    }, 0);
  };

  const isIMEInteraction = (event?: React.KeyboardEvent) => {
    if (isIMEComposingRef.current) {
      return true;
    }

    if (!event) {
      return false;
    }

    const nativeEvent = event.nativeEvent;

    if (nativeEvent.isComposing) {
      return true;
    }

    const key = nativeEvent.key;
    if (key === 'Process' || key === 'Unidentified') {
      return true;
    }

    const keyboardEvent = nativeEvent as unknown as KeyboardEvent;
    const keyCode = keyboardEvent.keyCode ?? (keyboardEvent as unknown as { which?: number }).which;
    if (keyCode === 229) {
      return true;
    }

    return false;
  };

  const handleChipBackspace = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!commandChip || e.key !== 'Backspace' || isIMEInteraction(e)) return false;
    const el = e.currentTarget;
    if (el.selectionStart !== 0 || el.selectionEnd !== 0) return false;
    e.preventDefault();
    // DFO fork: Backspace at the start deletes the whole chip (no longer turns it into text)
    removeCommandChip();
    return true;
  };

  const handleSend = () => {
    if (isIMEInteraction()) {
      return;
    }

    if ((prompt.trim() || commandChip) && !disabled) {
      // DFO fork: the chip goes back in front, so the message is exactly `/name <rest>`
      let finalPrompt = commandChip
        ? `${commandChip} ${prompt.trim()}`.trim()
        : prompt.trim();

      // Append thinking phrase if not auto mode
      const thinkingMode = THINKING_MODES.find(m => m.id === selectedThinkingMode);
      if (thinkingMode && thinkingMode.phrase) {
        finalPrompt = `${finalPrompt}.\n\n${thinkingMode.phrase}.`;
      }

      onSend(finalPrompt, selectedModel, engineSubModel);
      setPrompt("");
      setCommandChip(null);
      setEmbeddedImages([]);
      setTextareaHeight(48); // Reset height after sending
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (handleChipBackspace(e)) return;

    if (showFilePicker && e.key === 'Escape') {
      e.preventDefault();
      setShowFilePicker(false);
      setFilePickerQuery("");
      return;
    }

    if (showSlashCommandPicker && e.key === 'Escape') {
      e.preventDefault();
      setShowSlashCommandPicker(false);
      setSlashCommandQuery("");
      return;
    }

    // Add keyboard shortcut for expanding
    if (e.key === 'e' && (e.ctrlKey || e.metaKey) && e.shiftKey) {
      e.preventDefault();
      setIsExpanded(true);
      return;
    }

    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !isExpanded &&
      !showFilePicker &&
      !showSlashCommandPicker
    ) {
      if (isIMEInteraction(e)) {
        return;
      }
      e.preventDefault();
      handleSend();
    }
  };

  // DFO fork: add @path mentions for files (paperclip, pasted screenshots), skipping ones already in the prompt
  const attachPaths = (paths: string[]) => {
    if (paths.length === 0) return;
    setPrompt(currentPrompt => {
      const existing = currentPrompt;
      let next = currentPrompt;
      for (const p of paths) {
        const mention = p.includes(' ') ? `@"${p}"` : `@${p}`;
        if (existing.includes(mention)) continue;
        next = next + (next.endsWith(' ') || next === '' ? '' : ' ') + mention + ' ';
      }
      setTimeout(() => {
        const target = isExpanded ? expandedTextareaRef.current : textareaRef.current;
        target?.focus();
        target?.setSelectionRange(next.length, next.length);
      }, 0);
      return next;
    });
  };

  // DFO fork: paperclip opens the file picker. Images by default, any file allowed.
  const handleAttachClick = async () => {
    if (!isTauriRuntime()) return;
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({
        multiple: true,
        title: 'Attach files',
        filters: [
          { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] },
          { name: 'All files', extensions: ['*'] },
        ],
      });
      if (!picked) return;
      attachPaths(Array.isArray(picked) ? picked : [picked]);
    } catch (error) {
      console.error('Failed to attach files:', error);
    }
  };

  // DFO fork: a pasted screenshot is saved to a temp file and attached by path.
  // Upstream pasted the image as a multi-megabyte data URL into the prompt text,
  // which Claude Code cannot open as an image.
  const handlePaste = async (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    const images = Array.from(items).filter(item => item.type.startsWith('image/'));
    if (images.length === 0) return; // plain text paste: let the textarea handle it
    e.preventDefault();

    for (const item of images) {
      const blob = item.getAsFile();
      if (!blob) continue;
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        const path = await api.savePastedImage(dataUrl, item.type);
        attachPaths([path]);
      } catch (error) {
        console.error('Failed to paste image:', error);
      }
    }
  };

  // Browser drag and drop handlers - just prevent default behavior
  // Actual file handling is done via Tauri's window-level drag-drop events
  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Visual feedback is handled by Tauri events
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // File processing is handled by Tauri's onDragDropEvent
  };

  const handleRemoveImage = (index: number) => {
    // Remove the corresponding @mention from the prompt
    const imagePath = embeddedImages[index];
    
    // For data URLs, we need to handle them specially since they're always quoted
    if (imagePath.startsWith('data:')) {
      // Simply remove the exact quoted data URL
      const quotedPath = `@"${imagePath}"`;
      const newPrompt = prompt.replace(quotedPath, '').trim();
      setPrompt(newPrompt);
      return;
    }
    
    // For file paths, use the original logic
    const escapedPath = imagePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedRelativePath = imagePath.replace(projectPath + '/', '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    
    // Create patterns for both quoted and unquoted mentions
    const patterns = [
      // Quoted full path
      new RegExp(`@"${escapedPath}"\\s?`, 'g'),
      // Unquoted full path
      new RegExp(`@${escapedPath}\\s?`, 'g'),
      // Quoted relative path
      new RegExp(`@"${escapedRelativePath}"\\s?`, 'g'),
      // Unquoted relative path
      new RegExp(`@${escapedRelativePath}\\s?`, 'g')
    ];

    let newPrompt = prompt;
    for (const pattern of patterns) {
      newPrompt = newPrompt.replace(pattern, '');
    }

    setPrompt(newPrompt.trim());
  };

  const selectedModelData = pickerEntries.find(isSelectedEntry) || MODELS[0];

  // DFO fork: chip helpers
  const hasContent = Boolean(prompt.trim() || commandChip);
  const chipIndent = commandChip && chipWidth ? `${chipWidth + 6}px` : undefined;
  const chipColor = "var(--dfo-prompt-text, var(--color-foreground))";

  const renderCommandChip = (position: string, measureRef?: React.Ref<HTMLSpanElement>) => (
    <span
      ref={measureRef}
      className={cn(
        "absolute z-10 inline-flex items-center gap-1 rounded-md pl-1.5 pr-0.5 text-sm font-semibold leading-5 select-none",
        position
      )}
      style={{
        color: chipColor,
        border: `1px solid ${chipColor}`,
        backgroundColor: `color-mix(in srgb, ${chipColor} 18%, transparent)`,
        fontFamily: "var(--dfo-prompt-font, inherit)"
      }}
      title="Loaded command. Backspace at the start, or the x, removes it."
      onMouseDown={(e) => {
        // Keep focus in the textarea when clicking the chip body
        e.preventDefault();
        getActiveTextarea()?.focus();
      }}
    >
      {commandChip}
      {!disabled && (
        <button
          type="button"
          aria-label={`Remove ${commandChip}`}
          className="inline-flex h-4 w-4 items-center justify-center rounded-sm opacity-70 hover:opacity-100"
          onMouseDown={(e) => e.preventDefault()}
          onClick={removeCommandChip}
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </span>
  );

  return (
    <TooltipProvider>
    <>
      {/* Expanded Modal */}
      <AnimatePresence>
        {isExpanded && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-sm"
            onClick={() => setIsExpanded(false)}
          >
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.15 }}
              className="bg-background border border-border rounded-lg shadow-lg w-full max-w-2xl p-4 space-y-4"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-medium">Compose your prompt</h3>
                <TooltipSimple content="Minimize" side="bottom">
                  <motion.div
                    whileTap={{ scale: 0.97 }}
                    transition={{ duration: 0.15 }}
                  >
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setIsExpanded(false)}
                      className="h-8 w-8"
                    >
                      <Minimize2 className="h-4 w-4" />
                    </Button>
                  </motion.div>
                </TooltipSimple>
              </div>

              {/* Image previews in expanded mode */}
              {embeddedImages.length > 0 && (
                <ImagePreview
                  images={embeddedImages}
                  onRemove={handleRemoveImage}
                  className="border-t border-border pt-2"
                />
              )}

              <div className="relative">
              {commandChip && renderCommandChip("left-3 top-[7px]")}
              <Textarea
                ref={expandedTextareaRef}
                value={prompt}
                onChange={handleTextChange}
                onKeyDown={handleChipBackspace}
                onCompositionStart={handleCompositionStart}
                onCompositionEnd={handleCompositionEnd}
                onPaste={handlePaste}
                placeholder="Type your message..."
                className="min-h-[200px] resize-none"
                style={{
                  fontFamily: "var(--dfo-prompt-font, inherit)",
                  color: "var(--dfo-prompt-text, inherit)",
                  textIndent: chipIndent
                }}
                disabled={disabled}
                onDragEnter={handleDrag}
                onDragLeave={handleDrag}
                onDragOver={handleDrag}
                onDrop={handleDrop}
              />
              </div>

              <div className="flex items-center justify-between">
                <div className="flex items-center gap-4">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">Model:</span>
                    <Popover
                      trigger={
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setModelPickerOpen(!modelPickerOpen)}
                          className="gap-2"
                        >
                          <span className={selectedModelData.color}>
                            {selectedModelData.icon}
                          </span>
                          {selectedModelData.name}
                        </Button>
                      }
                      content={
                        <div className="w-[300px] p-1 max-h-[60vh] overflow-y-auto">
                          {pickerEntries.map((model) => (
                            <button
                              key={model.key ?? model.id}
                              onClick={() => pickModel(model)}
                              className={cn(
                                "w-full flex items-start gap-3 p-3 rounded-md transition-colors text-left",
                                "hover:bg-accent",
                                isSelectedEntry(model) && "bg-accent"
                              )}
                            >
                              <div className="mt-0.5">
                                <span className={model.color}>
                                  {model.icon}
                                </span>
                              </div>
                              <div className="flex-1 space-y-1">
                                <div className="font-medium text-sm">{model.name}</div>
                                <div className="text-xs text-muted-foreground">
                                  {model.description}
                                </div>
                              </div>
                            </button>
                          ))}
                        </div>
                      }
                      open={modelPickerOpen}
                      onOpenChange={setModelPickerOpen}
                      align="start"
                      side="top"
                    />
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">Thinking:</span>
                    <Popover
                      trigger={
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="outline"
                                size="sm"
                                onClick={() => setThinkingModePickerOpen(!thinkingModePickerOpen)}
                                className="gap-2"
                              >
                                <span className={THINKING_MODES.find(m => m.id === selectedThinkingMode)?.color}>
                                  {THINKING_MODES.find(m => m.id === selectedThinkingMode)?.icon}
                                </span>
                                <ThinkingModeIndicator 
                                  level={THINKING_MODES.find(m => m.id === selectedThinkingMode)?.level || 0} 
                                />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>
                              <p className="font-medium">{THINKING_MODES.find(m => m.id === selectedThinkingMode)?.name || "Auto"}</p>
                              <p className="text-xs text-muted-foreground">{THINKING_MODES.find(m => m.id === selectedThinkingMode)?.description}</p>
                            </TooltipContent>
                          </Tooltip>
                      }
                      content={
                        <div className="w-[280px] p-1">
                          {THINKING_MODES.map((mode) => (
                            <button
                              key={mode.id}
                              onClick={() => {
                                setSelectedThinkingMode(mode.id);
                                setThinkingModePickerOpen(false);
                              }}
                              className={cn(
                                "w-full flex items-start gap-3 p-3 rounded-md transition-colors text-left",
                                "hover:bg-accent",
                                selectedThinkingMode === mode.id && "bg-accent"
                              )}
                            >
                              <span className={cn("mt-0.5", mode.color)}>
                                {mode.icon}
                              </span>
                              <div className="flex-1 space-y-1">
                                <div className="font-medium text-sm">
                                  {mode.name}
                                </div>
                                <div className="text-xs text-muted-foreground">
                                  {mode.description}
                                </div>
                              </div>
                              <ThinkingModeIndicator level={mode.level} />
                            </button>
                          ))}
                        </div>
                      }
                      open={thinkingModePickerOpen}
                      onOpenChange={setThinkingModePickerOpen}
                      align="start"
                      side="top"
                    />
                  </div>
                </div>

                <TooltipSimple content="Send message" side="top">
                  <motion.div
                    whileTap={{ scale: 0.97 }}
                    transition={{ duration: 0.15 }}
                  >
                    <Button
                      onClick={handleSend}
                      disabled={!hasContent || disabled}
                      size="default"
                      className="min-w-[60px]"
                    >
                      {isLoading ? (
                        <div className="rotating-symbol text-primary-foreground" />
                      ) : (
                        <Send className="h-4 w-4" />
                      )}
                    </Button>
                  </motion.div>
                </TooltipSimple>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Fixed Position Input Bar */}
      <div
        className={cn(
          "fixed bottom-0 left-0 right-0 z-40 bg-background/95 backdrop-blur-sm border-t border-border shadow-lg",
          dragActive && "ring-2 ring-primary ring-offset-2",
          className
        )}
        onDragEnter={handleDrag}
        onDragLeave={handleDrag}
        onDragOver={handleDrag}
        onDrop={handleDrop}
      >
        <div className="container mx-auto">
          {/* Image previews */}
          {embeddedImages.length > 0 && (
            <ImagePreview
              images={embeddedImages}
              onRemove={handleRemoveImage}
              className="border-b border-border"
            />
          )}

          {statusBar}

          <div className={statusBar ? "px-3 pt-1.5 pb-3" : "p-3"}>
            <div className="flex items-end gap-2">
              {/* Model & Thinking Mode Selectors - Left side, fixed at bottom */}
              <div className="flex items-center gap-1 shrink-0 mb-1">
                {/* DFO fork: attach files / images */}
                <TooltipSimple content="Attach images or files (or paste a screenshot with Ctrl+V)" side="top">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={handleAttachClick}
                    aria-label="Attach files"
                    className="h-9 w-9 p-0 hover:bg-accent/50"
                  >
                    <Paperclip className="h-4 w-4" />
                  </Button>
                </TooltipSimple>
                {/* DFO fork (12.30.26): open ChatGPT with this text prefilled; DFO sends it there */}
                <Popover
                  trigger={
                    <TooltipSimple content="Send to ChatGPT (highlighted chat text, or the prompt box)" side="top">
                      <Button
                        variant="ghost"
                        size="sm"
                        // Keep the chat highlight: a normal mousedown would clear it
                        onMouseDown={(e) => {
                          e.preventDefault();
                          if (!chatGptOpen) captureChatGptText();
                        }}
                        onClick={() => setChatGptOpen(!chatGptOpen)}
                        aria-label="Send to ChatGPT"
                        className="h-9 w-9 p-0 hover:bg-accent/50"
                      >
                        <MessageSquareShare className="h-4 w-4" />
                      </Button>
                    </TooltipSimple>
                  }
                  content={
                    <div className="w-[280px] p-1 max-h-[60vh] overflow-y-auto">
                      <div className="px-3 pt-2 pb-1.5 text-xs text-muted-foreground">
                        {chatGptSend.text
                          ? `Sends the ${chatGptSend.fromSelection ? "highlighted chat text" : "prompt box text"} (${chatGptSend.text.length.toLocaleString()} characters). You send it in ChatGPT.`
                          : "Nothing to send yet: type in the prompt box or highlight chat text. ChatGPT opens empty."}
                      </div>
                      <button
                        onClick={() => sendChatGpt(CHATGPT_NEW_CHAT)}
                        className="w-full text-left px-3 py-2 rounded-md text-sm hover:bg-accent"
                      >
                        New chat
                      </button>
                      {chatGptProjects.map((p, i) => (
                        <button
                          key={`${i}-${p.url}`}
                          onClick={() => sendChatGpt(p.url)}
                          className="w-full text-left px-3 py-2 rounded-md text-sm hover:bg-accent truncate"
                          title={p.url}
                        >
                          {p.name || "Untitled Project"}
                        </button>
                      ))}
                      <div className="flex items-center gap-1.5 px-3 pt-1.5 pb-2 text-[11px] text-muted-foreground border-t mt-1">
                        <SettingsIcon className="h-3 w-3" />
                        Projects are edited in Settings, ChatGPT
                      </div>
                    </div>
                  }
                  open={chatGptOpen}
                  onOpenChange={setChatGptOpen}
                  align="start"
                  side="top"
                />
                <Popover
                  trigger={
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <motion.div
                          whileTap={{ scale: 0.97 }}
                            transition={{ duration: 0.15 }}
                          >
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={disabled}
                              className="h-9 px-2 hover:bg-accent/50 gap-1"
                            >
                              <span className={selectedModelData.color}>
                                {selectedModelData.icon}
                              </span>
                              <span className="text-[10px] font-bold opacity-70">
                                {selectedModelData.shortName}
                              </span>
                              <ChevronUp className="h-3 w-3 ml-0.5 opacity-50" />
                            </Button>
                          </motion.div>
                        </TooltipTrigger>
                        <TooltipContent side="top">
                          <p className="text-xs font-medium">{selectedModelData.name}</p>
                          <p className="text-xs text-muted-foreground">{selectedModelData.description}</p>
                        </TooltipContent>
                      </Tooltip>
                  }
                content={
                  <div className="w-[300px] p-1 max-h-[60vh] overflow-y-auto">
                    {pickerEntries.map((model) => (
                      <button
                        key={model.key ?? model.id}
                        onClick={() => pickModel(model)}
                        className={cn(
                          "w-full flex items-start gap-3 p-3 rounded-md transition-colors text-left",
                          "hover:bg-accent",
                          isSelectedEntry(model) && "bg-accent"
                        )}
                      >
                        <div className="mt-0.5">
                          <span className={model.color}>
                            {model.icon}
                          </span>
                        </div>
                        <div className="flex-1 space-y-1">
                          <div className="font-medium text-sm">{model.name}</div>
                          <div className="text-xs text-muted-foreground">
                            {model.description}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                }
                open={modelPickerOpen}
                onOpenChange={setModelPickerOpen}
                align="start"
                side="top"
              />

                <Popover
                  trigger={
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <motion.div
                          whileTap={{ scale: 0.97 }}
                            transition={{ duration: 0.15 }}
                          >
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={disabled}
                              className="h-9 px-2 hover:bg-accent/50 gap-1"
                            >
                              <span className={THINKING_MODES.find(m => m.id === selectedThinkingMode)?.color}>
                                {THINKING_MODES.find(m => m.id === selectedThinkingMode)?.icon}
                              </span>
                              <span className="text-[10px] font-semibold opacity-70">
                                {THINKING_MODES.find(m => m.id === selectedThinkingMode)?.shortName}
                              </span>
                              <ChevronUp className="h-3 w-3 ml-0.5 opacity-50" />
                            </Button>
                          </motion.div>
                        </TooltipTrigger>
                        <TooltipContent side="top">
                          <p className="text-xs font-medium">Thinking: {THINKING_MODES.find(m => m.id === selectedThinkingMode)?.name || "Auto"}</p>
                          <p className="text-xs text-muted-foreground">{THINKING_MODES.find(m => m.id === selectedThinkingMode)?.description}</p>
                        </TooltipContent>
                      </Tooltip>
                  }
                content={
                  <div className="w-[280px] p-1">
                    {THINKING_MODES.map((mode) => (
                      <button
                        key={mode.id}
                        onClick={() => {
                          setSelectedThinkingMode(mode.id);
                          setThinkingModePickerOpen(false);
                        }}
                        className={cn(
                          "w-full flex items-start gap-3 p-3 rounded-md transition-colors text-left",
                          "hover:bg-accent",
                          selectedThinkingMode === mode.id && "bg-accent"
                        )}
                      >
                        <span className={cn("mt-0.5", mode.color)}>
                          {mode.icon}
                        </span>
                        <div className="flex-1 space-y-1">
                          <div className="font-medium text-sm">
                            {mode.name}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {mode.description}
                          </div>
                        </div>
                        <ThinkingModeIndicator level={mode.level} />
                      </button>
                    ))}
                  </div>
                }
                open={thinkingModePickerOpen}
                onOpenChange={setThinkingModePickerOpen}
                align="start"
                side="top"
              />

              </div>

              {/* Prompt Input - Center */}
              <div className="flex-1 relative">
                {commandChip && renderCommandChip("left-3 top-[9px]", chipMeasureRef)}
                <Textarea
                  ref={textareaRef}
                  value={prompt}
                  onChange={handleTextChange}
                  onKeyDown={handleKeyDown}
                  onCompositionStart={handleCompositionStart}
                  onCompositionEnd={handleCompositionEnd}
                  onPaste={handlePaste}
                  placeholder={
                    dragActive
                      ? "Drop images here..."
                      : "Message Claude (@ for files, / for commands)..."
                  }
                  disabled={disabled}
                  className={cn(
                    "resize-none pr-20 pl-3 py-2.5 transition-all duration-150",
                    dragActive && "border-primary",
                    textareaHeight >= 240 && "overflow-y-auto scrollbar-thin"
                  )}
                  style={{
                    height: `${textareaHeight}px`,
                    overflowY: textareaHeight >= 240 ? 'auto' : 'hidden',
                    fontFamily: "var(--dfo-prompt-font, inherit)",
                    color: "var(--dfo-prompt-text, inherit)",
                    textIndent: chipIndent
                  }}
                />

                {/* Action buttons inside input - fixed at bottom right */}
                <div className="absolute right-1.5 bottom-1.5 flex items-center gap-0.5">
                  <TooltipSimple content="Expand (Ctrl+Shift+E)" side="top">
                    <motion.div
                      whileTap={{ scale: 0.97 }}
                      transition={{ duration: 0.15 }}
                    >
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setIsExpanded(true)}
                        disabled={disabled}
                        className="h-8 w-8 hover:bg-accent/50 transition-colors"
                      >
                        <Maximize2 className="h-3.5 w-3.5" />
                      </Button>
                    </motion.div>
                  </TooltipSimple>

                  <TooltipSimple content={isLoading ? "Stop generation" : "Send message (Enter)"} side="top">
                    <motion.div
                      whileTap={{ scale: 0.97 }}
                      transition={{ duration: 0.15 }}
                    >
                      <Button
                        onClick={isLoading ? onCancel : handleSend}
                        disabled={isLoading ? false : (!hasContent || disabled)}
                        variant={isLoading ? "destructive" : hasContent ? "default" : "ghost"}
                        size="icon"
                        className={cn(
                          "h-8 w-8 transition-all",
                          hasContent && !isLoading && "shadow-sm"
                        )}
                      >
                        {isLoading ? (
                          <Square className="h-4 w-4" />
                        ) : (
                          <Send className="h-4 w-4" />
                        )}
                      </Button>
                    </motion.div>
                  </TooltipSimple>
                </div>

                {/* File Picker */}
                <AnimatePresence>
                  {showFilePicker && projectPath && projectPath.trim() && (
                    <FilePicker
                      basePath={projectPath.trim()}
                      onSelect={handleFileSelect}
                      onClose={handleFilePickerClose}
                      initialQuery={filePickerQuery}
                    />
                  )}
                </AnimatePresence>

                {/* Slash Command Picker */}
                <AnimatePresence>
                  {showSlashCommandPicker && (
                    <SlashCommandPicker
                      projectPath={projectPath}
                      onSelect={handleSlashCommandSelect}
                      onClose={handleSlashCommandPickerClose}
                      initialQuery={slashCommandQuery}
                    />
                  )}
                </AnimatePresence>
              </div>

              {/* Extra menu items - Right side, fixed at bottom */}
              {extraMenuItems && (
                <div className="flex items-center gap-0.5 shrink-0 mb-1">
                  {extraMenuItems}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
    </TooltipProvider>
  );
};

export const FloatingPromptInput = React.forwardRef<
  FloatingPromptInputRef,
  FloatingPromptInputProps
>(FloatingPromptInputInner);

FloatingPromptInput.displayName = 'FloatingPromptInput';
