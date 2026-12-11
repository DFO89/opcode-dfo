/**
 * DFO fork (12.10.26): chat search.
 *
 * - Chats list: full-text search through every chat in a project
 *   (backend `search_chat_text`, see `dfo_search.rs`).
 * - Open chat: the find bar (Ctrl+F) uses the same matching rules, so a chat
 *   found from the list always has its matches inside it.
 *
 * Rules shared with the backend: only DFO's messages and Claude's reply text
 * count (no tool output, thinking or meta lines); every search word must be
 * in the same message; a word matches at the start of a word, case ignored
 * ("rage" finds "Rage meter", not "garage"; "python" finds "python3").
 */
import { apiCall } from './apiAdapter';

export interface ChatSearchHit {
  session_id: string;
  match_count: number;
  snippet: string;
  role: 'user' | 'assistant' | string;
}

/** Full-text search over one project's chats. */
export function searchChatText(projectId: string, query: string): Promise<ChatSearchHit[]> {
  return apiCall<ChatSearchHit[]>('search_chat_text', { projectId, query });
}

/** Lower-cased search words. */
export function searchWords(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

const isWordChar = (ch: string | undefined) => !!ch && /[\p{L}\p{N}]/u.test(ch);

/** Start indexes in `hayLower` where `word` begins a word. */
export function wordStartIndexes(hayLower: string, word: string): number[] {
  const out: number[] = [];
  if (!word) return out;
  let i = hayLower.indexOf(word);
  while (i !== -1) {
    if (!isWordChar(hayLower[i - 1])) out.push(i);
    i = hayLower.indexOf(word, i + 1);
  }
  return out;
}

/** True when every word starts a word somewhere in `text`. */
export function matchesAllWords(text: string, words: string[]): boolean {
  if (words.length === 0) return false;
  const lower = text.toLowerCase();
  return words.every(w => wordStartIndexes(lower, w).length > 0);
}

/** The searchable text of one chat message: DFO's words or Claude's reply text. */
export function messageSearchText(message: any): string {
  if (!message || (message.type !== 'user' && message.type !== 'assistant')) return '';
  if (message.isMeta || message.isSidechain) return '';
  const content = message.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

// A find query waiting for a chat that is opening (or already open in
// another tab). The chat takes it once its messages are loaded.
const pendingFind = new Map<string, string>();
export const CHAT_FIND_EVENT = 'dfo-chat-find';

/** Asks the chat with this session id to open its find bar on `query`. */
export function requestChatFind(sessionId: string, query: string) {
  pendingFind.set(sessionId, query);
  window.dispatchEvent(new CustomEvent(CHAT_FIND_EVENT, { detail: { sessionId } }));
}

/** Takes (and clears) the find query waiting for this chat, if any. */
export function takePendingFind(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  const q = pendingFind.get(sessionId) ?? null;
  pendingFind.delete(sessionId);
  return q;
}
