import { loadAssetOnce } from './lazy-script.js';

export const XTERM_ASSETS = {
  css: { href: './assets/@xterm/xterm/css/xterm.css' },
  js: { src: './assets/@xterm/xterm/lib/xterm.js' },
  fit: { src: './assets/@xterm/addon-fit/lib/addon-fit.js' },
};

/** @type {Promise<{ Terminal: any, FitAddon: any }> | null} */
let xtermLoadPromise = null;

export function loadXterm() {
  if (xtermLoadPromise) return xtermLoadPromise;
  xtermLoadPromise = (async () => {
    await loadAssetOnce(XTERM_ASSETS.css.href);
    await loadAssetOnce(XTERM_ASSETS.js.src);
    await loadAssetOnce(XTERM_ASSETS.fit.src);
    const Terminal = /** @type {any} */ (window).Terminal;
    const FitAddon = /** @type {any} */ (window).FitAddon?.FitAddon || /** @type {any} */ (window).FitAddon;
    if (!Terminal || !FitAddon) throw new Error('Komponen xterm.js tidak tersedia setelah dimuat.');
    return { Terminal, FitAddon };
  })().catch(error => {
    xtermLoadPromise = null;
    throw error;
  });
  return xtermLoadPromise;
}

/**
 * Resolved mono font stack. xterm measures glyphs on a canvas, which cannot read CSS
 * variables: passing `var(--font-mono)` yields a wrong cell width and spread-out text.
 */
export function readTerminalFont() {
  const token = typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement).getPropertyValue?.('--font-mono')?.trim()
    : '';
  return token || '"SF Mono", Menlo, Monaco, Consolas, monospace';
}

/**
 * Derive an xterm theme from CSS design tokens.
 */
export function readTerminalTheme() {
  const styles = typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement)
    : null;
  const get = (name, fallback) => styles?.getPropertyValue?.(name)?.trim() || fallback;
  const bg = get('--bg-surface', '#131317');
  const fg = get('--text-primary', '#ffffff');
  const accent = get('--accent', '#8ab4f8');
  const muted = get('--text-muted', '#8e8f93');
  const sel = get('--accent-soft', 'rgba(138, 180, 248, 0.24)');
  return {
    background: bg,
    foreground: fg,
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: sel,
    black: bg,
    brightBlack: muted,
  };
}

