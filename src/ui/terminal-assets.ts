import type { Terminal as XtermTerminal } from '@xterm/xterm';
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit';
import { loadAssetOnce } from './lazy-script.js';

export const XTERM_ASSETS = {
  css: { href: './assets/@xterm/xterm/css/xterm.css' },
  js: { src: './assets/@xterm/xterm/lib/xterm.js' },
  fit: { src: './assets/@xterm/addon-fit/lib/addon-fit.js' },
};

export interface XtermModule {
  Terminal: new (options?: ConstructorParameters<typeof XtermTerminal>[0]) => XtermTerminal;
  FitAddon: new () => XtermFitAddon;
}

type XtermWindow = Window & {
  Terminal?: XtermModule['Terminal'];
  FitAddon?: XtermModule['FitAddon'] | { FitAddon?: XtermModule['FitAddon'] };
};

let xtermLoadPromise: Promise<XtermModule> | null = null;

export function loadXterm(): Promise<XtermModule> {
  if (xtermLoadPromise) return xtermLoadPromise;
  xtermLoadPromise = (async () => {
    await loadAssetOnce(XTERM_ASSETS.css.href);
    await loadAssetOnce(XTERM_ASSETS.js.src);
    await loadAssetOnce(XTERM_ASSETS.fit.src);
    const win = window as XtermWindow;
    const Terminal = win.Terminal;
    const FitAddon = typeof win.FitAddon === 'function' ? win.FitAddon : win.FitAddon?.FitAddon;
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
export function readTerminalFont(): string {
  const token = typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement).getPropertyValue?.('--font-mono')?.trim()
    : '';
  return token || '"SF Mono", Menlo, Monaco, Consolas, monospace';
}

/** Derive an xterm theme from CSS design tokens. */
export function readTerminalTheme() {
  const styles = typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement)
    : null;
  const get = (name: string, fallback: string) => styles?.getPropertyValue?.(name)?.trim() || fallback;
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

