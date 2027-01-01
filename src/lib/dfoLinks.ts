/**
 * DFO fork: every web or mail link opens in the default browser, never inside
 * Opcode. A plain link click used to navigate Opcode's own window to the site,
 * with no close button; Alt+Left was the only way out and it reloaded the app.
 *
 * One capture-phase listener covers links anywhere in the app (replies,
 * markdown, settings), plus window.open calls.
 */
import { apiCall, isTauriRuntime } from './apiAdapter';
import { defaultUrlTransform } from 'react-markdown';

const EXTERNAL = /^(https?:|mailto:|obsidian:)/i;
/**
 * DFO fork (12.31.26): links to files on this computer (Codex writes note links
 * as "C:\\...\\X.md"). They open in Obsidian (notes in a vault), Explorer
 * (folders) or the file's default app; programs are only shown, never run.
 */
// The Markdown reader hands backslashes over as %5C ("C:%5CUsers%5C..."), so
// those count too (12.31.26 fix missed it: backslash links stayed blank)
export const LOCAL_LINK = /^(file:|[a-zA-Z]:([\\/]|%5c)|\\\\|%5c%5c)/i;

/**
 * For ReactMarkdown's urlTransform: its default blanks any link whose "scheme"
 * it doesn't know, and "C:" reads as one, so local links became blank links.
 */
export function keepLocalLinks(url: string): string {
  return LOCAL_LINK.test(url) || /^obsidian:/i.test(url) ? url : defaultUrlTransform(url);
}

function openLocal(link: string): void {
  apiCall<void>('open_local_path', { link }).catch((err) => {
    console.error('Could not open local link:', err);
    window.alert(String(err));
  });
}

function openExternal(url: string): void {
  if (!isTauriRuntime()) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  apiCall<void>('open_external_url', { url }).catch((err) =>
    console.error('Could not open link in browser:', err)
  );
}

function handleLinkClick(event: MouseEvent): void {
  // Left click, or middle click (auxclick)
  if (event.defaultPrevented || (event.type === 'click' && event.button !== 0)) return;
  if (event.type === 'auxclick' && event.button !== 1) return;
  const target = event.target as Element | null;
  const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!anchor) return;
  const href = (anchor.getAttribute('href') || '').trim();
  if (href.startsWith('#')) return; // in-page anchors
  // Nothing below may navigate Opcode's own window: a blank or relative link
  // used to reload the whole app (DFO: "it just reboots opcode")
  event.preventDefault();
  event.stopPropagation();
  if (EXTERNAL.test(href)) openExternal(anchor.href);
  else if (LOCAL_LINK.test(href)) openLocal(href);
}

let installed = false;

/** Installs the link handler once, at app start. */
export function installExternalLinkHandler(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  document.addEventListener('click', handleLinkClick, true);
  document.addEventListener('auxclick', handleLinkClick, true);

  if (isTauriRuntime()) {
    const originalOpen = window.open.bind(window);
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      const href = url ? String(url) : '';
      if (EXTERNAL.test(href)) {
        openExternal(href);
        return null;
      }
      return originalOpen(url as any, target, features);
    }) as typeof window.open;
  }
}
