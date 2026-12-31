/**
 * DFO fork (12.30.26): Codex as a second chat engine.
 *
 * The prompt box's model picker chooses the engine for a new chat. Once a chat
 * has started it stays on its engine. The backend (`dfo_codex.rs`) translates
 * Codex output into the same Claude-shaped lines the chat already renders.
 */
import { api, type Session } from "@/lib/api";

/** What the prompt box's picker can choose */
export type PromptModel = "fable" | "opus" | "sonnet" | "haiku" | "codex";

/**
 * The --model value Claude Code gets. "opus", "sonnet" and "haiku" are Claude
 * Code aliases for the newest of each family. Fable goes by its full id
 * (DFO fork 12.30.26), so it stays on Fable 5.2 until this line changes.
 */
export const cliModel = (model: PromptModel): string =>
  model === "fable" ? "claude-fable-5-2" : model;

/** Short label for a picked model (queued prompts) */
export const promptModelLabel = (model: PromptModel): string =>
  ({ fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", codex: "Codex" })[model] ?? model;

/** Which program runs a chat */
export type ChatEngine = "claude" | "codex";

export const engineOfModel = (model: PromptModel): ChatEngine =>
  model === "codex" ? "codex" : "claude";

export const engineOfSession = (session?: Pick<Session, "engine"> | null): ChatEngine =>
  session?.engine === "codex" ? "codex" : "claude";

export const engineLabel = (engine: ChatEngine): string =>
  engine === "codex" ? "Codex" : "Claude";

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
  const [claude, codex] = await Promise.all([
    api.getProjectSessions(project.id),
    api.codexListThreads(project.path).catch((err) => {
      console.warn("Could not list Codex chats:", err);
      return [] as Session[];
    }),
  ]);
  const all = [...claude, ...codex];
  all.sort(
    (a, b) => (b.last_activity ?? b.created_at ?? 0) - (a.last_activity ?? a.created_at ?? 0)
  );
  return all;
}
