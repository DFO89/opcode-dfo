/**
 * DFO fork: chat titles that follow Claude Code renames, and chat deletion.
 *
 * Titles come from the backend (`Session.title`): the latest renamed title
 * (`custom-title` lines), else the AI title (`ai-title` lines), else the legacy
 * `summary` line. When a chat has none, the first user message is used.
 */

import { apiCall } from './apiAdapter';
import { getFirstLine, truncateText } from './date-utils';
import type { Session } from './api';

/** Placeholder first_message used for tabs restored from localStorage. */
const RESTORED_PLACEHOLDER = 'Restored session';

/** Window event fired after a chat was deleted: detail = { sessionId, projectId } */
export const SESSION_DELETED_EVENT = 'dfo-session-deleted';

/** Backend event after a chat got its automatic name: payload = { sessionId, title } */
export const SESSION_TITLE_CHANGED_EVENT = 'dfo-session-title-changed';

/** Window event telling open chat lists to reload (names changed) */
export const SESSION_LIST_REFRESH_EVENT = 'dfo-session-list-refresh';

export interface SessionTitleChangedDetail {
  sessionId: string;
  title: string;
}

export interface SessionDeletedDetail {
  sessionId: string;
  projectId: string;
}

export interface DeleteSessionResult {
  session_id: string;
  removed_companion_dir: boolean;
  removed_checkpoints: boolean;
}

/**
 * Name to show for a chat: its renamed or AI title, else the first line of the
 * first message. Returns null when neither is available.
 */
export function getSessionDisplayName(
  session: Partial<Session> | null | undefined,
  maxLength = 80
): string | null {
  const title = session?.title?.trim();
  if (title) return title;

  const first = session?.first_message;
  if (first && first !== RESTORED_PLACEHOLDER) {
    const line = getFirstLine(first).trim();
    if (line) return truncateText(line, maxLength);
  }
  return null;
}

/** Last path segment of a project path, for either slash style. */
export function getProjectFolderName(projectPath: string | undefined | null): string {
  if (!projectPath) return '';
  const parts = projectPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || projectPath;
}

/**
 * Title for a chat tab: the chat name when known, else the project folder.
 */
export function getChatTabTitle(session: Partial<Session> | null | undefined, fallback = 'Session'): string {
  return (
    getSessionDisplayName(session, 60) ||
    getProjectFolderName(session?.project_path) ||
    fallback
  );
}

/** Fetches the current title of one chat from its session file. */
export async function fetchSessionTitle(projectId: string, sessionId: string): Promise<string | null> {
  try {
    const title = await apiCall<string | null>('get_session_title', { projectId, sessionId });
    return title?.trim() || null;
  } catch (error) {
    console.warn('Could not refresh chat title:', error);
    return null;
  }
}

/**
 * Permanently deletes a chat's .jsonl file (and its companion folder).
 * The backend refuses while the chat is running in Opcode.
 */
export function deleteSessionPermanently(projectId: string, sessionId: string): Promise<DeleteSessionResult> {
  return apiCall<DeleteSessionResult>('delete_session', { projectId, sessionId });
}

/** Ids of the Claude sessions Opcode is currently running. */
export async function getRunningSessionIds(): Promise<Set<string>> {
  try {
    const running = await apiCall<any[]>('list_running_claude_sessions');
    const ids = new Set<string>();
    for (const proc of running || []) {
      const sid = proc?.process_type?.ClaudeSession?.session_id;
      if (typeof sid === 'string') ids.add(sid);
    }
    return ids;
  } catch (error) {
    console.warn('Could not list running sessions:', error);
    return new Set();
  }
}
