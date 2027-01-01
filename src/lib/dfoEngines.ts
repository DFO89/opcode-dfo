/**
 * DFO fork (12.31.26): the engine list, so adding an AI is a settings entry.
 *
 * Built-in engines (Claude, Codex, Quick chat) are wired in code. Custom
 * engines come from Settings > Engines (saved by the backend in its own
 * engines.json): OpenAI-compatible chat servers and ACP agents. A custom
 * engine's chat engine id is `custom:<id>`.
 *
 * Every badge, label and color goes through `engineInfo`, so a new engine
 * needs no new UI code.
 */
import { apiCall } from "@/lib/apiAdapter";

export type CustomEngineId = `custom:${string}`;
export type BuiltinEngine = "claude" | "codex" | "quick";
export type AnyEngine = BuiltinEngine | CustomEngineId;

export type PlugKind = "builtin" | "openai" | "acp";

export interface CustomEngine {
  id: string;
  kind: "openai" | "acp";
  name: string;
  base_url: string;
  has_api_key: boolean;
  command: string;
  default_model: string;
}

export interface EngineSettings {
  vault_path: string;
  notes_vault_path: string;
  effective_vault_path: string | null;
  effective_notes_vault_path: string | null;
  engines: CustomEngine[];
}

export interface EngineInfo {
  engine: AnyEngine;
  kind: PlugKind;
  /** Full name: "Claude", "Codex", "Quick chat", "Qwen 4" */
  label: string;
  /** Short label for the Chats card */
  cardLabel: string;
  /** Tiny tab badge text */
  badge: string;
  /** Tab badge colors */
  badgeClass: string;
  /** Chats card label colors */
  cardClass: string;
  /** Tooltip */
  title: string;
}

const BUILTIN: Record<BuiltinEngine, Omit<EngineInfo, "engine">> = {
  claude: {
    kind: "builtin",
    label: "Claude",
    cardLabel: "Claude",
    badge: "C",
    badgeClass: "bg-orange-500 text-white",
    cardClass: "bg-orange-500/15 text-orange-600 dark:text-orange-400",
    title: "Claude chat",
  },
  codex: {
    kind: "builtin",
    label: "Codex",
    cardLabel: "Codex",
    badge: "X",
    badgeClass: "bg-emerald-500 text-white",
    cardClass: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
    title: "Codex chat",
  },
  quick: {
    kind: "builtin",
    label: "Quick chat",
    cardLabel: "Quick",
    badge: "Quick",
    badgeClass: "bg-sky-500 text-white",
    cardClass: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
    title: "Quick chat (Codex, light)",
  },
};

export const BUILTIN_ENGINES: BuiltinEngine[] = ["claude", "codex", "quick"];

export const isCustomEngine = (e?: string | null): e is CustomEngineId =>
  typeof e === "string" && e.startsWith("custom:") && e.length > 7;

export const customIdOf = (e: CustomEngineId): string => e.slice(7);

export const customEngineId = (id: string): CustomEngineId => `custom:${id}`;

// The engine list, cached for synchronous lookups (badges, labels). A copy is
// kept in local storage so names show at once after a restart.
const CACHE_KEY = "opcode.engines";
const CHANGED_EVENT = "opcode-engines-changed";
let cache: CustomEngine[] = (() => {
  try {
    const list = JSON.parse(localStorage.getItem(CACHE_KEY) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
})();

function setCache(list: CustomEngine[]) {
  cache = list;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
}

export const cachedCustomEngines = (): CustomEngine[] => cache;

export function onEnginesChanged(fn: () => void): () => void {
  window.addEventListener(CHANGED_EVENT, fn);
  return () => window.removeEventListener(CHANGED_EVENT, fn);
}

export function findCustomEngine(engine: CustomEngineId): CustomEngine | undefined {
  const id = customIdOf(engine);
  return cache.find((e) => e.id === id);
}

/** DFO fork (12.31.26): a model id that is a file path (llama-server) shows as its file name, minus .gguf and the split-part suffix */
export function shortModelName(id: string): string {
  const file = id.split(/[\\/]/).pop() || id;
  return file.replace(/\.gguf$/i, "").replace(/-\d{5}-of-\d{5}$/i, "") || id;
}

export function engineInfo(engine?: string | null): EngineInfo {
  if (isCustomEngine(engine)) {
    const e = findCustomEngine(engine);
    const name = e?.name ?? "Removed engine";
    const kind: PlugKind = e?.kind ?? "openai";
    return {
      engine,
      kind,
      label: name,
      cardLabel: name,
      badge: name.slice(0, 1).toUpperCase() || "?",
      badgeClass: kind === "acp" ? "bg-violet-500 text-white" : "bg-slate-500 text-white",
      cardClass:
        kind === "acp"
          ? "bg-violet-500/15 text-violet-600 dark:text-violet-400"
          : "bg-slate-500/15 text-slate-600 dark:text-slate-300",
      title: `${name} chat (${kind === "acp" ? "ACP agent" : "chat model, no file access"})`,
    };
  }
  const b: BuiltinEngine = engine === "codex" || engine === "quick" ? engine : "claude";
  return { engine: b, ...BUILTIN[b] };
}

// ---------------------------------------------------------------------------
// Backend calls
// ---------------------------------------------------------------------------

export async function loadEngineSettings(): Promise<EngineSettings> {
  const s = await apiCall<EngineSettings>("engines_get");
  setCache(s.engines);
  return s;
}

export async function saveEngine(
  entry: Partial<CustomEngine> & { kind: "openai" | "acp"; name: string },
  apiKey?: string | null
): Promise<CustomEngine> {
  const saved = await apiCall<CustomEngine>("engines_save", {
    entry: {
      id: entry.id ?? "",
      kind: entry.kind,
      name: entry.name,
      base_url: entry.base_url ?? "",
      command: entry.command ?? "",
      default_model: entry.default_model ?? "",
    },
    // undefined/null = keep the saved key, "" = remove it
    apiKey: apiKey ?? null,
  });
  await loadEngineSettings();
  return saved;
}

export async function removeEngine(id: string): Promise<void> {
  await apiCall("engines_remove", { id });
  await loadEngineSettings();
}

export async function setVaultPaths(vaultPath: string, notesVaultPath: string): Promise<void> {
  await apiCall("engines_set_vault_paths", { vaultPath, notesVaultPath });
}

export interface EngineTestResult {
  ok: boolean;
  message: string;
  models?: string[];
}

/** Built-ins: "claude", "codex", "quick". Custom: the entry's id. */
export function testEngine(id: string): Promise<EngineTestResult> {
  return apiCall<EngineTestResult>("engines_test", { id });
}

/** The work vault (default project) path from the Engines settings */
export function getVaultPath(): Promise<string | null> {
  return apiCall<string | null>("engines_vault_path");
}

// Load once at startup so badges know custom names
if (typeof window !== "undefined") {
  setTimeout(() => {
    loadEngineSettings().catch(() => {});
  }, 0);
}
