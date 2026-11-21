/**
 * DFO fork: the default "home" project.
 *
 * Opcode opens on `<home>\ClaudeVault` and new chats start there unless
 * another folder is picked. The home directory comes from the backend, so no
 * username is hardcoded.
 */

import { api, type Project } from './api';

/** Folder name of the default project, inside the user's home directory. */
export const DEFAULT_PROJECT_FOLDER = 'ClaudeVault';

let defaultPathPromise: Promise<string | null> | null = null;

/** Full path of the default project, or null when the home dir is unknown. Cached. */
export function getDefaultProjectPath(): Promise<string | null> {
  if (!defaultPathPromise) {
    defaultPathPromise = api
      .getHomeDirectory()
      .then((home) => {
        // getHomeDirectory falls back to "/" on failure: treat that as unknown
        if (!home || home === '/') return null;
        const sep = home.includes('\\') ? '\\' : '/';
        const base = home.endsWith(sep) ? home.slice(0, -1) : home;
        return `${base}${sep}${DEFAULT_PROJECT_FOLDER}`;
      })
      .catch(() => null);
    // A failed lookup is retried next time instead of being cached forever
    defaultPathPromise.then((path) => {
      if (!path) defaultPathPromise = null;
    });
  }
  return defaultPathPromise;
}

/** Compares two project paths, ignoring slash style, case and a trailing slash. */
export function isSameProjectPath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * The project for a folder: found in the given list (or the backend's list),
 * else registered with the backend like "Open project" does.
 */
export async function resolveProject(path: string, projects?: Project[]): Promise<Project | null> {
  try {
    const list = projects ?? (await api.listProjects());
    const found = list.find((p) => isSameProjectPath(p.path, path));
    if (found) return found;
    return await api.createProject(path);
  } catch (error) {
    console.warn('Could not open project', path, error);
    return null;
  }
}
