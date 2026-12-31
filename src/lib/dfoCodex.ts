/**
 * DFO fork (12.30.26): Codex as a second chat engine.
 *
 * The prompt box's model picker chooses the engine for a new chat. Once a chat
 * has started it stays on its engine. The backend (`dfo_codex.rs`) translates
 * Codex output into the same Claude-shaped lines the chat already renders.
 */
import { api, type Session } from "@/lib/api";

/** What the prompt box's picker can choose */
export type PromptModel = "sonnet" | "opus" | "codex";

/** Which program runs a chat */
export type ChatEngine = "claude" | "codex";

export const engineOfModel = (model: PromptModel): ChatEngine =>
  model === "codex" ? "codex" : "claude";

export const engineOfSession = (session?: Pick<Session, "engine"> | null): ChatEngine =>
  session?.engine === "codex" ? "codex" : "claude";

export const engineLabel = (engine: ChatEngine): string =>
  engine === "codex" ? "Codex" : "Claude";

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
