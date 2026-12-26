// Wrap agent-made HTML/SVG in minimal, theme-aware documents so unstyled output stays readable.
// Pure string transforms: content already runs in a sandboxed iframe; nothing here adds script.

const STYLED = /<style[\s>]|<link[^>]+rel\s*=\s*["']?stylesheet/i;

/** Read colors from the app's CSS tokens (falls back to a light palette outside the browser). */
export function readTheme() {
  const fallback = { scheme: 'light', bg: '#ffffff', fg: '#111214', border: '#e6e8eb', accent: '#1a73e8' };
  if (typeof document === 'undefined' || !globalThis.getComputedStyle) return fallback;
  const css = getComputedStyle(document.documentElement);
  const read = (name, value) => css.getPropertyValue(name).trim() || value;
  const bg = read('--bg-surface', fallback.bg);
  const channels = /^#([0-9a-f]{6})$/i.exec(bg)?.[1];
  const luminance = channels
    ? (parseInt(channels.slice(0, 2), 16) * 299 + parseInt(channels.slice(2, 4), 16) * 587 + parseInt(channels.slice(4, 6), 16) * 114) / 1000
    : 255;
  return {
    scheme: luminance < 128 ? 'dark' : 'light', bg, fg: read('--text-primary', fallback.fg),
    border: read('--border-divider', fallback.border), accent: read('--accent', fallback.accent),
  };
}

/**
 * Pages that bring their own CSS are left untouched. Unstyled pages get readable defaults.
 * @param {string} content
 * @param {ReturnType<typeof readTheme>} [theme]
 */
export function wrapHtmlDocument(content, theme = readTheme()) {
  if (STYLED.test(content)) return content;
  const base = `<style>:root{color-scheme:${theme.scheme}}body{margin:0 auto;padding:24px;max-width:80ch;`
    + `font:15px/1.65 system-ui,-apple-system,"Segoe UI",sans-serif;background:${theme.bg};color:${theme.fg}}`
    + `h1,h2,h3{line-height:1.3}img,svg,video{max-width:100%;height:auto}pre{overflow:auto}`
    + `table{border-collapse:collapse}td,th{border:1px solid ${theme.border};padding:6px 10px}a{color:${theme.accent}}</style>`;
  const head = /<head[^>]*>/i.exec(content);
  if (head) return `${content.slice(0, head.index + head[0].length)}${base}${content.slice(head.index + head[0].length)}`;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(content);
  if (doctype) return `${doctype[0]}<meta charset="utf-8">${base}${content.slice(doctype[0].length)}`;
  return `<!doctype html><meta charset="utf-8">${base}${content}`;
}

/** Center the SVG on a white sheet, scale it to the pane, and give text a system font. */
export function wrapSvgDocument(content) {
  const svg = content.replace(/^\s*<\?xml[^>]*\?>\s*/i, '').replace(/^\s*<!doctype[^>]*>\s*/i, '');
  return '<!doctype html><meta charset="utf-8"><style>html,body{margin:0;min-height:100vh;background:#fff}'
    + 'body{display:grid;place-items:center;padding:16px;box-sizing:border-box;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}'
    + 'svg{max-width:100%;max-height:calc(100vh - 32px);height:auto}</style>' + svg;
}
