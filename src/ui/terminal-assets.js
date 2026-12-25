export const XTERM_ASSETS = {
  css: {
    href: 'https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/css/xterm.css',
    integrity: 'sha384-8Xk9wy/gzEDUKrXtrmCFa2bBuK3BpjpDuL/p0SeKQX19Khl/M+lHOgD/CyYf7efP',
  },
  js: {
    src: 'https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/lib/xterm.js',
    integrity: 'sha384-M169f14mRZOXm3hD/v2Ti0ThIT/RnAQagXA9nlE15yHAtrW19gdePJh/HaTzUOe/',
  },
  fit: {
    src: 'https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.10.0/lib/addon-fit.js',
    integrity: 'sha384-iF+jqbuti4XlB64clWgFWYEscb+UnSRv3VgVikGYZu+otNFnSHr7y7NcKfBnGizn',
  },
};

/** @type {Promise<{ Terminal: any, FitAddon: any }> | null} */
let xtermLoadPromise = null;

const loadedAssets = new Map();

function loadAsset(url, integrity, stylesheet = false) {
  if (loadedAssets.has(url)) return loadedAssets.get(url);
  const loading = /** @type {Promise<void>} */ (new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
    const node = /** @type {any} */ (document.createElement(stylesheet ? 'link' : 'script'));
    if (stylesheet) {
      node.rel = 'stylesheet';
      node.href = url;
    } else node.src = url;
    node.integrity = integrity;
    node.crossOrigin = 'anonymous';
    node.onload = () => resolve();
    node.onerror = () => {
      node.remove();
      reject(new Error('Gagal memuat pustaka terminal (xterm.js).'));
    };
    (document.head || document.documentElement).appendChild(node);
  }).catch(error => {
    loadedAssets.delete(url);
    throw error;
  }));
  loadedAssets.set(url, loading);
  return loading;
}

export function loadXterm() {
  if (xtermLoadPromise) return xtermLoadPromise;
  xtermLoadPromise = (async () => {
    await loadAsset(XTERM_ASSETS.css.href, XTERM_ASSETS.css.integrity, true);
    await loadAsset(XTERM_ASSETS.js.src, XTERM_ASSETS.js.integrity);
    await loadAsset(XTERM_ASSETS.fit.src, XTERM_ASSETS.fit.integrity);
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

