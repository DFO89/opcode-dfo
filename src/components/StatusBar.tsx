import React, { useEffect, useMemo, useRef, useState } from "react";
import { runsOnCodex, type ChatEngine, type PromptModel } from "@/lib/dfoCodex";
import { engineInfo, isCustomEngine, shortModelName } from "@/lib/dfoEngines";
import { api } from "@/lib/api";
import { listen } from "@/lib/tauriEvents";
import { Cpu, Gauge } from "lucide-react";
import { cn } from "@/lib/utils";
import { TooltipSimple } from "@/components/ui/tooltip-modern";
import type { ClaudeStreamMessage } from "./AgentExecution";
import { useHud } from "@/lib/hud";

/** Used only when the stream has never reported a context window. */
const FALLBACK_CONTEXT_WINDOW = 200_000;
/**
 * DFO fork (12.14.26): the bar measures distance to AUTO-COMPACTION, not to the full
 * window. Claude Code compacts long before a 1M window fills: DFO's sessions compacted
 * at 306k-384k, and Claude Code's own terminal percentage implies a ~400k line
 * (254.5k tokens read as 64%). The line is inferred, not published, hence the "~".
 * For smaller windows the line is estimated at 80% of the window.
 */
const COMPACT_LINE_1M = 400_000;
function compactLine(window: number): number {
  return window >= 1_000_000 ? COMPACT_LINE_1M : Math.round(window * 0.8);
}
/** Above this share of the compaction line the bar turns amber (75% of ~400k = 300k). */
const WARN_PERCENT = 75;
const WINDOW_CACHE_KEY = "opcode.contextWindows";
// DFO fork: the context bar is wider by default and can be resized with a drag handle.
const BAR_WIDTH_KEY = "opcode.contextBarWidth";
const BAR_WIDTH_DEFAULT = 160;
const BAR_WIDTH_MIN = 64;
const BAR_WIDTH_MAX = 480;

const clampBarWidth = (w: number) => Math.min(BAR_WIDTH_MAX, Math.max(BAR_WIDTH_MIN, Math.round(w)));

function readBarWidth(): number {
  try {
    const v = Number(localStorage.getItem(BAR_WIDTH_KEY));
    if (Number.isFinite(v) && v > 0) return clampBarWidth(v);
  } catch {
    /* storage unavailable */
  }
  return BAR_WIDTH_DEFAULT;
}

interface StatusBarProps {
  /** Messages of this session (live stream plus loaded history) */
  messages: ClaudeStreamMessage[];
  /** Model alias picked in the prompt bar for the next prompt */
  selectedModel: PromptModel;
  /** Total input + output tokens across the session, for the tooltip */
  totalTokens?: number;
  /** DFO fork: which program runs this chat; the plan meters follow it */
  engine?: ChatEngine;
  /** DFO fork: the Codex model picked for this chat's next prompt */
  codexModel?: string | null;
  /** Extra controls on the right side (e.g. the Conversation Mode toggle) */
  rightSlot?: React.ReactNode;
  className?: string;
}

/**
 * Turns a model id into a short display name.
 * claude-opus-5-5 -> "Opus 5.5", claude-3-5-sonnet-20241022 -> "Sonnet 3.5",
 * claude-sonnet-4-5@20250929 -> "Sonnet 4.5", opus -> "Opus".
 */
export function formatModelName(id?: string | null): string | null {
  if (!id) return null;
  // DFO fork: Codex models, gpt-6.3-astra -> "GPT-6.3 Astra"
  const gpt = id.trim().match(/^gpt-([\d.]+)(?:-(.+))?$/i);
  if (gpt) {
    const rest = (gpt[2] ?? "")
      .split("-")
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
    return [`GPT-${gpt[1]}`, ...rest].join(" ");
  }
  let s = id.toLowerCase().replace(/\[.*?\]/g, "").trim();
  const claudeAt = s.indexOf("claude-");
  if (claudeAt > 0) s = s.slice(claudeAt); // provider prefixes like "us.anthropic."
  s = s.replace(/^claude-/, "").replace(/-v\d+(:\d+)?$/, "");
  const parts = s
    .split(/[-_.@]/)
    .filter(Boolean)
    .filter((p) => !/^\d{8}$/.test(p)); // drop date stamps
  const family = parts.find((p) => /^[a-z]+$/.test(p));
  if (!family) return id;
  const version = parts.filter((p) => /^\d+$/.test(p)).join(".");
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  return version ? `${name} ${version}` : name;
}

/** Comparable key for a model id: lowercase, no [1m]-style suffix, no date. */
function modelKey(id: string): string {
  return id
    .toLowerCase()
    .replace(/\[.*?\]/g, "")
    .replace(/[-@]\d{8}$/, "")
    .trim();
}

/** Model family ("opus", "sonnet", ...) from an id or alias. */
function modelFamily(id: string): string | null {
  const name = formatModelName(id);
  return name ? name.split(" ")[0].toLowerCase() : null;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/** Subagent (Task) messages carry their own context, not the main thread's. */
function isSidechain(msg: ClaudeStreamMessage): boolean {
  return !!msg.isSidechain || !!msg.parent_tool_use_id;
}

/** Model id and context used, from the most recent main-thread assistant message. */
function latestAssistantUsage(messages: ClaudeStreamMessage[]): {
  model: string | null;
  used: number | null;
  /** DFO fork (12.31.26): chat-model replies carry the server's window (llama-server /props) */
  window?: number | null;
} {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type !== "assistant" || isSidechain(msg)) continue;
    const inner = msg.message as any;
    const model: string | undefined = inner?.model;
    if (model === "<synthetic>") continue; // local error notices, not real turns
    const usage: any = inner?.usage;
    if (!usage) continue;
    const used =
      (Number(usage.input_tokens) || 0) +
      (Number(usage.cache_read_input_tokens) || 0) +
      (Number(usage.cache_creation_input_tokens) || 0);
    return { model: model || null, used, window: Number(inner?.context_window) > 0 ? Number(inner.context_window) : null };
  }
  return { model: null, used: null };
}

/** Model id announced by the most recent system/init message. */
function latestInitModel(messages: ClaudeStreamMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type === "system" && msg.subtype === "init" && typeof msg.model === "string") {
      return msg.model;
    }
  }
  return null;
}

/**
 * Context window reported by the newest result message, read from
 * modelUsage[<model id>].contextWindow. Prefers the entry for the model in use;
 * otherwise the entry that consumed the most tokens (the main thread).
 */
function reportedContextWindow(
  messages: ClaudeStreamMessage[],
  modelId: string | null
): { model: string; size: number } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type !== "result") continue;
    const usageByModel = msg.modelUsage || msg.model_usage_since_last_result;
    if (!usageByModel || typeof usageByModel !== "object") continue;

    const entries = Object.entries(usageByModel as Record<string, any>).filter(
      ([, u]) => u && Number(u.contextWindow) > 0
    );
    if (entries.length === 0) continue;

    const wanted = modelId ? modelKey(modelId) : null;
    const exact = wanted ? entries.find(([k]) => modelKey(k) === wanted) : undefined;
    const tokens = (u: any) =>
      (Number(u.inputTokens) || 0) +
      (Number(u.cacheReadInputTokens) || 0) +
      (Number(u.cacheCreationInputTokens) || 0);
    const best =
      exact ?? entries.reduce((a, b) => (tokens(b[1]) > tokens(a[1]) ? b : a));
    return { model: best[0], size: Number(best[1].contextWindow) };
  }
  return null;
}

/**
 * Session cost from result messages. Each result's model_usage_since_last_result
 * is a per-turn delta, so summing it never double counts. Older CLIs without it
 * fall back to total_cost_usd, which covers one CLI run (one prompt here).
 */
function sessionCost(messages: ClaudeStreamMessage[]): number | null {
  let total = 0;
  let seen = false;
  for (const msg of messages) {
    if (msg.type !== "result") continue;
    const delta = msg.model_usage_since_last_result;
    if (delta && typeof delta === "object") {
      const costs = Object.values(delta as Record<string, any>)
        .map((u) => Number(u?.costUSD))
        .filter((c) => Number.isFinite(c));
      if (costs.length > 0) {
        total += costs.reduce((a, b) => a + b, 0);
        seen = true;
        continue;
      }
    }
    const runCost = Number(msg.total_cost_usd ?? msg.cost_usd);
    if (Number.isFinite(runCost)) {
      total += runCost;
      seen = true;
    }
  }
  return seen ? total : null;
}

// DFO fork: plan usage. Claude Code emits a rate_limit_event on every prompt
// with utilization (0..1) and reset time (unix seconds) for the 5-hour and
// 7-day windows. Plan limits are account-wide, so the newest reading is cached
// app-wide and broadcast to every open status bar.
// DFO fork (12.30.26): Codex has its own plan limits. Codex chats keep a
// separate cache and never show Claude's numbers. Codex readings come from
// the backend (`codex-rate-limits` event, `codex_read_rate_limits` call).
const PLAN_USAGE_KEY = "opcode.planUsage";
const PLAN_USAGE_EVENT = "opcode:plan-usage";
const planKey = (engine: ChatEngine) => (runsOnCodex(engine) ? `${PLAN_USAGE_KEY}.codex` : PLAN_USAGE_KEY);
const planEvent = (engine: ChatEngine) => (runsOnCodex(engine) ? `${PLAN_USAGE_EVENT}.codex` : PLAN_USAGE_EVENT);
const PLAN_WARN_PERCENT = 80;

interface PlanWindow {
  utilization: number; // 0..1
  resetsAt: number | null; // unix seconds
  status?: string;
}
interface PlanUsage {
  fiveHour: PlanWindow | null;
  sevenDay: PlanWindow | null;
  seenAt: number; // ms, when this reading arrived
}

function parseWindow(w: any): PlanWindow | null {
  if (!w || typeof w !== "object") return null;
  const u = Number(w.utilization);
  if (!Number.isFinite(u)) return null;
  const r = Number(w.resetsAt);
  return { utilization: u, resetsAt: Number.isFinite(r) && r > 0 ? r : null, status: w.status };
}

/** Newest rate_limit_event in this session's messages, if any. */
function latestPlanUsage(messages: ClaudeStreamMessage[]): Omit<PlanUsage, "seenAt"> | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as any;
    if (msg.type !== "rate_limit_event") continue;
    const windows = msg.rate_limit_info?.unifiedWindows;
    const fiveHour = parseWindow(windows?.five_hour);
    const sevenDay = parseWindow(windows?.seven_day);
    if (fiveHour || sevenDay) return { fiveHour, sevenDay };
  }
  return null;
}

function readPlanUsage(engine: ChatEngine = "claude"): PlanUsage | null {
  try {
    const raw = localStorage.getItem(planKey(engine));
    return raw ? (JSON.parse(raw) as PlanUsage) : null;
  } catch {
    return null;
  }
}

function storePlanUsage(usage: PlanUsage, engine: ChatEngine = "claude") {
  try {
    localStorage.setItem(planKey(engine), JSON.stringify(usage));
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent(planEvent(engine), { detail: usage }));
}

/**
 * A Codex reading from the backend. It is always fresh from Codex (never
 * replayed history), so it replaces the cache; a missing window keeps the
 * cached one.
 */
function storeCodexReading(reading: any) {
  if (!reading || typeof reading !== "object") return;
  const fiveHour = parseWindow(reading.five_hour);
  const sevenDay = parseWindow(reading.seven_day);
  if (!fiveHour && !sevenDay) return;
  const cached = readPlanUsage("codex");
  storePlanUsage(
    {
      fiveHour: fiveHour ?? cached?.fiveHour ?? null,
      sevenDay: sevenDay ?? cached?.sevenDay ?? null,
      seenAt: Date.now(),
    },
    "codex"
  );
}

/**
 * The newer of two readings of the SAME window. Within one window usage only
 * climbs, so newer = resets later, or same reset with equal or higher use.
 * A missing side never wins over a present one.
 */
function newerWindow(a: PlanWindow | null, b: PlanWindow | null): PlanWindow | null {
  if (!a) return b;
  if (!b) return a;
  const ra = a.resetsAt ?? 0;
  const rb = b.resetsAt ?? 0;
  if (ra !== rb) return ra > rb ? a : b;
  return a.utilization >= b.utilization ? a : b;
}

/**
 * DFO fork fix (11.21.26): merge window by window. A reading that leaves out a
 * window (seen right after the 5-hour window resets) keeps the cached one, and
 * the 5-hour and weekly windows are never compared against each other. The old
 * single comparison mixed them up and could hide the 5h meter for good.
 */
function mergePlan(
  incoming: Omit<PlanUsage, "seenAt">,
  cached: PlanUsage | null
): Omit<PlanUsage, "seenAt"> {
  return {
    fiveHour: newerWindow(incoming.fiveHour, cached?.fiveHour ?? null),
    sevenDay: newerWindow(incoming.sevenDay, cached?.sevenDay ?? null),
  };
}

/** "3:30 PM" today, "Tue 9:00 AM" within a week, else a date. */
function formatReset(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  const days = (d.getTime() - now.getTime()) / 86_400_000;
  if (days < 6.5) return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** "2h 14m", "45m", "3d 4h" until the reset. */
function formatUntil(unixSeconds: number): string {
  const mins = Math.max(0, Math.round((unixSeconds * 1000 - Date.now()) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** A window whose reset time has passed is back to 0%. */
function effectiveUtilization(w: PlanWindow): number {
  if (w.resetsAt && w.resetsAt * 1000 <= Date.now()) return 0;
  return w.utilization;
}

const PlanMeter: React.FC<{
  label: string;
  longLabel: string;
  window: PlanWindow;
  seenAt: number;
  /** DFO fork HUD: game label (HP, EN) and bar kind; the bar then shows what is left */
  hudLabel?: string;
  hudKind?: string;
}> = ({ label, longLabel, window: w, seenAt, hudLabel, hudKind }) => {
  const hud = useHud();
  const reset = w.resetsAt && w.resetsAt * 1000 > Date.now() ? w.resetsAt : null;
  const used = Math.min(100, Math.max(0, effectiveUtilization(w) * 100));
  const warn = used >= PLAN_WARN_PERCENT || (w.status && w.status !== "allowed");
  const tooltip = [
    `${longLabel}: ${Math.round(used)}% used, ${Math.round(100 - used)}% left`,
    reset ? `Resets ${formatReset(reset)} (in ${formatUntil(reset)})` : w.resetsAt ? "Window has reset" : null,
    `Last reading ${new Date(seenAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}, updates with each prompt`,
  ]
    .filter(Boolean)
    .join(". ");
  if (hud && hudLabel) {
    const left = 100 - used;
    return (
      <TooltipSimple content={tooltip} side="top">
        <div
          data-hud="meter"
          data-kind={hudKind}
          data-low={left < 100 - PLAN_WARN_PERCENT ? "true" : undefined}
          className="flex items-center gap-1.5 cursor-default whitespace-nowrap"
        >
          <span data-hud="meter-label">{hudLabel}</span>
          <div data-hud="bar" className="h-3 w-20 overflow-hidden shrink-0">
            <div data-hud="bar-fill" className="h-full transition-all duration-300" style={{ width: `${left}%` }} />
          </div>
          <span data-hud="meter-value">{Math.round(left)}</span>
          {reset && <span data-hud="meter-sub">{formatUntil(reset)}</span>}
        </div>
      </TooltipSimple>
    );
  }
  return (
    <TooltipSimple content={tooltip} side="top">
      <div className={cn("flex items-center gap-1.5 cursor-default whitespace-nowrap", warn && "text-amber-500")}>
        <span className="opacity-70">{label}</span>
        <div className="h-2 w-12 rounded-full bg-muted overflow-hidden shrink-0">
          <div
            className={cn("h-full rounded-full transition-all duration-300", warn ? "bg-amber-500" : "bg-primary/70")}
            style={{ width: `${used}%` }}
          />
        </div>
        <span className="font-mono text-xs">{Math.round(used)}%</span>
        {reset && <span className="opacity-70">· {formatUntil(reset)}</span>}
      </div>
    </TooltipSimple>
  );
};

// Context windows the stream has reported, keyed by model id and by family,
// remembered across sessions so a fresh chat can show the real size early.
const knownWindows = new Map<string, number>();
try {
  const raw = localStorage.getItem(WINDOW_CACHE_KEY);
  if (raw) {
    for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, number>)) {
      if (Number(v) > 0) knownWindows.set(k, Number(v));
    }
  }
} catch {
  /* storage unavailable: start empty */
}

function rememberWindow(model: string, size: number) {
  const keys = [modelKey(model), modelFamily(model)].filter(Boolean) as string[];
  let changed = false;
  for (const k of keys) {
    if (knownWindows.get(k) !== size) {
      knownWindows.set(k, size);
      changed = true;
    }
  }
  if (!changed) return;
  try {
    localStorage.setItem(WINDOW_CACHE_KEY, JSON.stringify(Object.fromEntries(knownWindows)));
  } catch {
    /* ignore */
  }
}

/**
 * Slim status bar for a chat session: model in use, context used, session cost.
 */
export const StatusBar: React.FC<StatusBarProps> = ({
  messages,
  selectedModel,
  totalTokens,
  engine = "claude",
  codexModel = null,
  rightSlot,
  className,
}) => {
  const hud = useHud();
  const [barWidth, setBarWidth] = useState(readBarWidth);
  const barWidthRef = useRef(barWidth);
  barWidthRef.current = barWidth;

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = barWidthRef.current;
    const onMove = (ev: PointerEvent) => setBarWidth(clampBarWidth(startW + ev.clientX - startX));
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      try {
        localStorage.setItem(BAR_WIDTH_KEY, String(barWidthRef.current));
      } catch {
        /* ignore */
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const { model: assistantModel, used, window: replyWindow } = useMemo(() => latestAssistantUsage(messages), [messages]);
  const initModel = useMemo(() => latestInitModel(messages), [messages]);
  const modelInUse = assistantModel || initModel;

  const reported = useMemo(
    () => reportedContextWindow(messages, modelInUse),
    [messages, modelInUse]
  );
  const cost = useMemo(() => sessionCost(messages), [messages]);

  // Plan usage: start from the app-wide cache, take this session's newest
  // reading, and follow readings from other tabs. A 1-minute tick keeps the
  // "time until reset" fresh.
  const [planUsage, setPlanUsage] = useState<PlanUsage | null>(() => readPlanUsage(engine));
  const [, setTick] = useState(0);
  // Quick chats are Codex too: same account, same Codex plan limits
  const isCodex = runsOnCodex(engine);
  // DFO fork (12.31.26): custom engines have no plan limits to show
  const isCustom = isCustomEngine(engine);
  const sessionPlan = useMemo(() => (isCodex || isCustom ? null : latestPlanUsage(messages)), [messages, isCodex, isCustom]);
  const sessionPlanJson = sessionPlan ? JSON.stringify(sessionPlan) : null;
  const lastStoredPlanRef = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionPlan || !sessionPlanJson || lastStoredPlanRef.current === sessionPlanJson) return;
    lastStoredPlanRef.current = sessionPlanJson;
    // Merge per window, so a replayed old reading or a partial one never
    // overwrites or hides newer data.
    const cached = readPlanUsage();
    const merged = mergePlan(sessionPlan, cached);
    if (cached && JSON.stringify(merged) === JSON.stringify({ fiveHour: cached.fiveHour, sevenDay: cached.sevenDay })) return;
    const usage: PlanUsage = { ...merged, seenAt: Date.now() };
    setPlanUsage(usage);
    storePlanUsage(usage);
  }, [sessionPlanJson]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // The engine can change before a chat's first prompt (picker): reload
    setPlanUsage(readPlanUsage(engine));
    const onUsage = (e: Event) => setPlanUsage((e as CustomEvent<PlanUsage>).detail);
    const eventName = planEvent(engine);
    window.addEventListener(eventName, onUsage);
    const id = window.setInterval(() => setTick((t) => t + 1), 60_000);
    return () => {
      window.removeEventListener(eventName, onUsage);
      window.clearInterval(id);
    };
  }, [engine]);
  // Codex: ask for the current numbers when the chat opens, then follow
  // Codex's own updates (it sends one during or after each turn).
  useEffect(() => {
    if (!isCodex) return;
    let alive = true;
    let unlisten: (() => void) | null = null;
    api
      .codexReadRateLimits()
      .then((r) => alive && storeCodexReading(r))
      .catch((err) => console.warn("Could not read Codex limits:", err));
    listen<any>("codex-rate-limits", (e) => storeCodexReading(e.payload))
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [isCodex]);

  // Per-session cache: result messages are not part of saved history, so keep
  // the last reported window even after the session reloads from disk.
  const sessionWindowRef = useRef<{ model: string; size: number } | null>(null);
  if (reported) sessionWindowRef.current = reported;

  useEffect(() => {
    if (reported) rememberWindow(reported.model, reported.size);
  }, [reported]);

  const lookupModel = modelInUse || selectedModel;
  const cachedWindow =
    sessionWindowRef.current &&
    (!modelInUse || modelKey(sessionWindowRef.current.model) === modelKey(modelInUse))
      ? sessionWindowRef.current.size
      : knownWindows.get(modelKey(lookupModel)) ??
        knownWindows.get(modelFamily(lookupModel) ?? "") ??
        null;
  const contextWindow = reported?.size ?? cachedWindow ?? FALLBACK_CONTEXT_WINDOW;
  const isEstimate = !reported && cachedWindow === null;

  // DFO fork (12.31.26): chat models (llama-server and the like) never compact,
  // so their bar runs to the full window the server reported. Unknown window
  // (Ollama, LM Studio): show the token count with an empty bar.
  const customWindow = isCustom ? replyWindow ?? null : null;
  const compactAt = isCustom ? customWindow ?? 0 : compactLine(contextWindow);
  const percent = used !== null && compactAt > 0 ? Math.min(100, (used / compactAt) * 100) : 0;
  const percentLabel = used === null ? "0%" : percent < 1 && used > 0 ? "<1%" : `${Math.round(percent)}%`;
  const warn = percent > WARN_PERCENT;

  // DFO fork: in a Codex chat the "model" is the picked Codex model, not "Codex"
  const nextModel: string = isCodex ? codexModel ?? selectedModel : isCustom ? (codexModel ? shortModelName(codexModel) : engineInfo(engine).label) : selectedModel;
  const displayModel =
    formatModelName(modelInUse) ?? formatModelName(nextModel) ?? nextModel;
  const inUseFamily = modelInUse ? modelFamily(modelInUse) : null;
  const nextDiffers = isCodex || isCustom
    ? !!modelInUse && !!codexModel && modelKey(modelInUse) !== modelKey(codexModel)
    : !!inUseFamily && inUseFamily !== selectedModel;

  const modelTooltip = [
    modelInUse ? `Model in use: ${modelInUse}` : "No response yet. Next prompt uses this model.",
    nextDiffers ? `Next prompt: ${formatModelName(nextModel)}` : null,
  ]
    .filter(Boolean)
    .join(". ");

  const contextTooltip = isCustom ? [
    used === null
      ? "No usage reported yet. It appears after the next reply."
      : customWindow
        ? `${used.toLocaleString()} of ${customWindow.toLocaleString()} tokens in context, as the server reported. 100% = the window is full and the server can't take more of this chat`
        : `${used.toLocaleString()} tokens in context, as the server reported. This server doesn't report its window`,
  ].join(". ") : [
    used === null
      ? "No usage reported yet"
      : `${used.toLocaleString()} tokens in context. 100% = auto-compaction, around ${compactAt.toLocaleString()} tokens (inferred). Full window: ${contextWindow.toLocaleString()}`,
    reported
      ? "Window reported by Claude Code"
      : isEstimate
        ? `Window not reported yet, assuming ${contextWindow.toLocaleString()}`
        : "Window from an earlier report",
    totalTokens ? `Session tokens in/out: ${totalTokens.toLocaleString()}` : null,
  ]
    .filter(Boolean)
    .join(". ");

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1.5 px-5 pt-1.5 text-[11px] leading-none text-muted-foreground select-none",
        className
      )}
    >
      <TooltipSimple content={modelTooltip} side="top">
        <div className="flex items-center gap-1 cursor-default" data-hud="class">
          {hud ? <span data-hud="meter-label">CLASS</span> : <Cpu className="h-3 w-3" />}
          <span className="font-medium text-foreground/80">{hud ? displayModel.toUpperCase() : displayModel}</span>
          {nextDiffers && (
            <span className="opacity-70">(next: {formatModelName(nextModel)})</span>
          )}
        </div>
      </TooltipSimple>

      <TooltipSimple content={contextTooltip} side="top">
        <div
          className={cn("flex items-center gap-1.5 cursor-default", warn && "text-amber-500")}
          data-hud="meter"
          data-kind="load"
          data-low={warn ? "true" : undefined}
        >
          {hud ? <span data-hud="meter-label">LOAD</span> : <Gauge className="h-3.5 w-3.5" />}
          <div
            data-hud="bar"
            className="h-3 rounded-full bg-muted overflow-hidden shrink-0 max-w-[40vw]"
            style={{ width: barWidth }}
          >
            <div
              data-hud="bar-fill"
              className={cn(
                "h-full rounded-full transition-all duration-300",
                warn ? "bg-amber-500" : "bg-primary/70"
              )}
              style={{ width: `${percent}%` }}
            />
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Drag to resize the context bar"
            title="Drag to resize the context bar"
            onPointerDown={startResize}
            className="h-4 w-2 -ml-1 cursor-ew-resize touch-none flex items-center justify-center rounded hover:bg-accent/60"
          >
            <span className="h-3 w-0.5 rounded bg-current opacity-50" />
          </div>
          <span className="font-mono text-xs">{percentLabel}</span>
          <span className="opacity-70 whitespace-nowrap">
            {isCustom
              ? `${used !== null ? formatTokens(used) : "0"} of ${customWindow ? formatTokens(customWindow) : "?"}`
              : <>to compact · {used !== null ? formatTokens(used) : "0"} of ~{formatTokens(compactAt)}
            {isEstimate ? " (est.)" : ""}</>}
          </span>
        </div>
      </TooltipSimple>

      {cost !== null && (
        <TooltipSimple content="Cost of the prompts sent in this window" side="top">
          <span className="font-mono cursor-default" data-hud="gold">
            {hud ? `G ${formatCost(cost).replace("$", "")}` : formatCost(cost)}
          </span>
        </TooltipSimple>
      )}

      {isCodex && !planUsage?.fiveHour && !planUsage?.sevenDay && (
        <TooltipSimple content="No Codex usage reading yet. It appears when Codex reports its limits, at the latest after its next reply." side="top">
          <span className="opacity-70 cursor-default whitespace-nowrap">Codex limits: no reading yet</span>
        </TooltipSimple>
      )}
      {!isCustom && planUsage?.fiveHour && (
        <PlanMeter label="5h" longLabel={isCodex ? "Codex 5-hour limit" : "5-hour session limit"} window={planUsage.fiveHour} seenAt={planUsage.seenAt} hudLabel="HP" hudKind="hp" />
      )}
      {!isCustom && planUsage?.sevenDay && (
        <PlanMeter label="Week" longLabel={isCodex ? "Codex weekly limit" : "Weekly limit"} window={planUsage.sevenDay} seenAt={planUsage.seenAt} hudLabel="EN" hudKind="en" />
      )}

      {rightSlot && <div className="ml-auto flex items-center gap-1">{rightSlot}</div>}
    </div>
  );
};
