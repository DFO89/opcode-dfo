/**
 * DFO fork (12.30.26): "Send to ChatGPT".
 *
 * Opens ChatGPT in the browser with a prompt prefilled (`?q=`), either as a new
 * chat or inside one of DFO's ChatGPT Projects (so the Project's instructions
 * apply). DFO reads and sends it himself. Opcode never drives, scrapes or
 * reads back chatgpt.com: it only opens a link.
 */
import { apiCall, isTauriRuntime } from "./apiAdapter";

export interface ChatGptProject {
  name: string;
  /** A Project URL, e.g. https://chatgpt.com/g/g-p-<id>/project */
  url: string;
}

export const CHATGPT_NEW_CHAT = "https://chatgpt.com/";
/** Proposed: past this many URL characters the prompt goes by clipboard instead */
export const MAX_PREFILL_URL = 6000;

const PROJECTS_KEY = "opcode.chatgptProjects";
const SEED: ChatGptProject[] = [
  {
    name: "Halfling's Tower Haul",
    url: "https://chatgpt.com/g/g-p-6b35f3482060819190b7acab7a04f4b2-halfling-s-tower-haul/project",
  },
];

/** Only chatgpt.com https links count as destinations */
export function isChatGptUrl(url: string): boolean {
  try {
    const u = new URL(url.trim());
    return u.protocol === "https:" && (u.hostname === "chatgpt.com" || u.hostname.endsWith(".chatgpt.com"));
  } catch {
    return false;
  }
}

export function readChatGptProjects(): ChatGptProject[] {
  try {
    const raw = localStorage.getItem(PROJECTS_KEY);
    if (raw === null) return SEED;
    const list = JSON.parse(raw);
    return Array.isArray(list)
      ? list.filter((p) => p && typeof p.name === "string" && typeof p.url === "string")
      : SEED;
  } catch {
    return SEED;
  }
}

export function storeChatGptProjects(list: ChatGptProject[]) {
  try {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

/** The destination without any query or hash, so ?q= can be added cleanly */
function baseOf(url: string): string {
  const u = new URL(url.trim());
  u.search = "";
  u.hash = "";
  return u.toString();
}

/**
 * The link to open for a prompt. Too long for a link: `prefilled` is false and
 * the caller copies the text instead.
 */
export function chatGptLink(destination: string, prompt: string): { url: string; prefilled: boolean } {
  const base = baseOf(destination);
  const text = prompt.trim();
  if (!text) return { url: base, prefilled: false };
  const url = `${base}?q=${encodeURIComponent(text)}`;
  return url.length <= MAX_PREFILL_URL ? { url, prefilled: true } : { url: base, prefilled: false };
}

/** App-wide toast (App.tsx shows it) */
export function showToast(message: string, type: "success" | "error" | "info" = "info") {
  window.dispatchEvent(new CustomEvent("opcode:toast", { detail: { message, type } }));
}

async function openExternal(url: string) {
  if (!isTauriRuntime()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  await apiCall<void>("open_external_url", { url });
}

/** Opens ChatGPT with the prompt; long prompts go by clipboard with a toast. */
export async function sendToChatGpt(destination: string, prompt: string): Promise<void> {
  if (!isChatGptUrl(destination)) {
    showToast("That ChatGPT link isn't a chatgpt.com address. Check it in Settings, ChatGPT.", "error");
    return;
  }
  const text = prompt.trim();
  const { url, prefilled } = chatGptLink(destination, text);
  if (text && !prefilled) {
    try {
      await navigator.clipboard.writeText(text);
      showToast("Prompt copied, paste it into ChatGPT", "info");
    } catch {
      showToast("Prompt too long for a link and the clipboard failed. Copy it by hand.", "error");
    }
  }
  try {
    await openExternal(url);
  } catch (err) {
    console.error("Could not open ChatGPT:", err);
    showToast("Could not open ChatGPT in the browser.", "error");
  }
}
