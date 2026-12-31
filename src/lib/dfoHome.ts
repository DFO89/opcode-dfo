/**
 * DFO fork: the default "home" project.
 *
 * Opcode opens on the work vault and new chats start there unless another
 * folder is picked. DFO fork (12.31.26): the path comes from Settings >
 * Engines > Work vault (default `<home>\ClaudeVault`, worked out by the
 * backend), so the CairnVault rename is one setting, and no username is
 * hardcoded.
 */

import { api, type Project } from './api';
import { getVaultPath } from './dfoEngines';

/** Folder name of the default project when no setting is saved (the backend's default). */
export const DEFAULT_PROJECT_FOLDER = 'ClaudeVault';

let defaultPathPromise: Promise<string | null> | null = null;

/** Full path of the default project, or null when unknown. Cached until the setting changes. */
export function getDefaultProjectPath(): Promise<string | null> {
  if (!defaultPathPromise) {
    defaultPathPromise = getVaultPath()
      .then((p) => p || null)
      .catch(() =>
        // Older backend or a failed call: fall back to <home>\ClaudeVault
        api.getHomeDirectory().then((home) => {
          if (!home || home === '/') return null;
          const sep = home.includes('\\') ? '\\' : '/';
          const base = home.endsWith(sep) ? home.slice(0, -1) : home;
          return `${base}${sep}${DEFAULT_PROJECT_FOLDER}`;
        })
      )
      .catch(() => null);
    // A failed lookup is retried next time instead of being cached forever
    defaultPathPromise.then((path) => {
      if (!path) defaultPathPromise = null;
    });
  }
  return defaultPathPromise;
}

/** Forget the cached path (the Work vault setting changed) */
export function resetDefaultProjectPath() {
  defaultPathPromise = null;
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
