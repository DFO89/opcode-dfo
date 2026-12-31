/**
 * DFO fork (12.30.26): Codex as a second chat engine.
 *
 * The prompt box's model picker chooses the engine for a new chat. Once a chat
 * has started it stays on its engine. The backend (`dfo_codex.rs`) translates
 * Codex output into the same Claude-shaped lines the chat already renders.
 */
import { api, type Session } from "@/lib/api";
import { engineInfo, isCustomEngine, type AnyEngine, type CustomEngineId } from "@/lib/dfoEngines";

/** What the prompt box's picker can choose */
//  DFO fork (12.31.26): plus `custom:<id>` for an engine from Settings > Engines
export type PromptModel = "fable" | "opus" | "sonnet" | "haiku" | "codex" | "quick" | CustomEngineId;

/**
 * The --model value Claude Code gets. "opus", "sonnet" and "haiku" are Claude
 * Code aliases for the newest of each family. Fable goes by its full id
 * (DFO fork 12.30.26), so it stays on Fable 5.2 until this line changes.
 */
export const cliModel = (model: PromptModel): string =>
  model === "fable" ? "claude-fable-5-2" : model;

/** Short label for a picked model (queued prompts) */
export const promptModelLabel = (model: PromptModel): string =>
  isCustomEngine(model)
    ? engineInfo(model).label
    : ({ fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", codex: "Codex", quick: "Quick" } as Record<string, string>)[model] ?? model;

/** Which program runs a chat */
export type ChatEngine = AnyEngine;

/**
 * Codex runs the chat: full Codex chats and Quick chats (DFO fork 12.30.26:
 * a cheap Codex chat, gpt-6-luna at low effort, without AGENTS.md).
 */
export const runsOnCodex = (engine?: ChatEngine | null): boolean => engine === "codex" || engine === "quick";

/** The picker entry that matches an engine */
export const modelOfEngine = (engine: ChatEngine): PromptModel =>
  isCustomEngine(engine) ? engine : engine === "codex" ? "codex" : engine === "quick" ? "quick" : "opus";

export const engineOfModel = (model: PromptModel): ChatEngine =>
  isCustomEngine(model) ? model : model === "codex" ? "codex" : model === "quick" ? "quick" : "claude";

export const engineOfSession = (session?: Pick<Session, "engine"> | null): ChatEngine =>
  isCustomEngine(session?.engine)
    ? session!.engine as CustomEngineId
    : session?.engine === "codex" ? "codex" : session?.engine === "quick" ? "quick" : "claude";

/** Name of an engine, from the engine list (DFO fork 12.31.26) */
export const engineLabel = (engine: ChatEngine): string => engineInfo(engine).label;

// Quick chats are Codex threads; Codex doesn't hand back which ones are Quick
// (thread/list drops the threadSource tag), so Opcode keeps their ids.
const QUICK_THREADS_KEY = "opcode.quickThreads";
function readQuickThreads(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(QUICK_THREADS_KEY) || "[]");
    return Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}
export function rememberQuickThread(threadId: string) {
  const list = readQuickThreads();
  if (list.includes(threadId)) return;
  try {
    localStorage.setItem(QUICK_THREADS_KEY, JSON.stringify([...list, threadId]));
  } catch {
    /* ignore */
  }
}
export const isQuickThread = (threadId: string): boolean => readQuickThreads().includes(threadId);
/** A deleted Quick chat's id comes off the saved list */
export function forgetQuickThread(threadId: string) {
  const list = readQuickThreads();
  if (!list.includes(threadId)) return;
  try {
    localStorage.setItem(QUICK_THREADS_KEY, JSON.stringify(list.filter((id) => id !== threadId)));
  } catch {
    /* ignore */
  }
}

/** A Codex model the picker can offer (from Codex's own `model/list`) */
export interface CodexModel {
  model: string;
  name: string;
  description: string;
  is_default: boolean;
}

// DFO fork (12.30.26): the Codex model list is fetched once per app run and
// shared by every prompt box. A failure (Codex missing, signed out) gives an
// empty list, and the picker then shows a single "Codex" entry.
let codexModelsPromise: Promise<CodexModel[]> | null = null;
export function loadCodexModels(): Promise<CodexModel[]> {
  if (!codexModelsPromise) {
    codexModelsPromise = api.codexListModels().catch((err) => {
      console.warn("Could not list Codex models:", err);
      codexModelsPromise = null; // try again next time
      return [] as CodexModel[];
    });
  }
  return codexModelsPromise;
}

/** The Codex model picked last, used by new Codex chats. null = Codex's default */
const CODEX_MODEL_KEY = "opcode.codexModel";
export function readLastCodexModel(): string | null {
  try {
    return localStorage.getItem(CODEX_MODEL_KEY) || null;
  } catch {
    return null;
  }
}
export function storeLastCodexModel(model: string | null) {
  try {
    if (model) localStorage.setItem(CODEX_MODEL_KEY, model);
    else localStorage.removeItem(CODEX_MODEL_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Every chat in a project folder: Claude chats plus Codex chats, newest
 * activity first. A Codex failure (not installed, not signed in) never hides
 * the Claude chats.
 */
export async function loadProjectChats(project: { id: string; path: string }): Promise<Session[]> {
  const [claude, codex, custom] = await Promise.all([
    api.getProjectSessions(project.id),
    api.codexListThreads(project.path).catch((err) => {
      console.warn("Could not list Codex chats:", err);
      return [] as Session[];
    }),
    // DFO fork (12.31.26): chats on engines from Settings > Engines
    api.engineChatsList(project.path).catch((err) => {
      console.warn("Could not list custom-engine chats:", err);
      return [] as Session[];
    }),
  ]);
  const quick = new Set(readQuickThreads());
  const all = [...claude, ...codex.map((s) => (quick.has(s.id) ? { ...s, engine: "quick" as const } : s)), ...custom];
  all.sort(
    (a, b) => (b.last_activity ?? b.created_at ?? 0) - (a.last_activity ?? a.created_at ?? 0)
  );
  return all;
}
