/*
 * Theme boot (DFO fork).
 *
 * Replays the last applied theme before the app bundle loads, so the window
 * never paints the default theme first. src/contexts/ThemeContext.tsx writes
 * the snapshot to localStorage ("opcode_theme_boot") every time the theme,
 * colors, font, size, or chat layout change. This file only replays it.
 *
 * It is a classic script loaded from <head> in index.html so it runs
 * synchronously before first paint (the Tauri CSP blocks inline scripts).
 */
(function () {
  try {
    var raw = window.localStorage.getItem('opcode_theme_boot');
    if (!raw) return;
    var snap = JSON.parse(raw);
    if (!snap || typeof snap !== 'object') return;

    var root = document.documentElement;
    if (typeof snap.themeClass === 'string' && /^theme-[a-z]+$/.test(snap.themeClass)) {
      root.classList.add(snap.themeClass);
    }

    var vars = snap.vars || {};
    for (var name in vars) {
      if (
        Object.prototype.hasOwnProperty.call(vars, name) &&
        /^--[a-z0-9-]+$/.test(name) &&
        typeof vars[name] === 'string'
      ) {
        root.style.setProperty(name, vars[name]);
      }
    }

    if (snap.tone === 'light' || snap.tone === 'dark') {
      root.style.colorScheme = snap.tone;
      root.setAttribute('data-theme-tone', snap.tone);
    }
    if (snap.hud === true) root.setAttribute('data-hud', 'on');
  } catch (e) {
    /* fall back to the stylesheet defaults */
  }
})();
