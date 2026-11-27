/**
 * DFO fork: every web or mail link opens in the default browser, never inside
 * Opcode. A plain link click used to navigate Opcode's own window to the site,
 * with no close button; Alt+Left was the only way out and it reloaded the app.
 *
 * One capture-phase listener covers links anywhere in the app (replies,
 * markdown, settings), plus window.open calls.
 */
import { apiCall, isTauriRuntime } from './apiAdapter';

const EXTERNAL = /^(https?:|mailto:)/i;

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
  const href = anchor.getAttribute('href') || '';
  if (!EXTERNAL.test(href)) return;
  event.preventDefault();
  event.stopPropagation();
  openExternal(anchor.href);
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
