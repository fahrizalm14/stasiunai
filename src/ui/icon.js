// StasiunAI app icon (canvas PNG for the dock) and inline SVG brand mark.
// Design: two rails in perspective, painted in a four-color gradient, with two
// cross-ties, on a light or dark tile that follows the theme.

/** Gradient stops shared by the dock icon and the SVG brand mark. */
const RAIL_STOPS = [
  [0, '#4285F4'],
  [0.38, '#34A853'],
  [0.68, '#FBBC04'],
  [1, '#EA4335'],
];

/** Dock icon colors per mode; the SVG mark reads the matching tokens from tokens.css. */
const MODES = {
  light: { tile: '#FFFFFF', edge: '#E3E5EA', tie: '#1F2330' },
  dark: { tile: '#17191F', edge: '#2A2E38', tie: '#E8EAF0' },
};

/** Geometry in a 100x100 box, shared by the canvas and the SVG. */
const RAILS = [[40, 22, 28, 80], [60, 22, 72, 80]];
const TIES = [[35, 40, 65, 40], [31, 60, 69, 60]];
const RAIL_WIDTH = 10;
const TIE_WIDTH = 7;

/**
 * Mode the page is drawn in: the explicit theme, else the system preference.
 * @returns {'light'|'dark'}
 */
export function currentIconMode() {
  if (typeof document === 'undefined') return 'light';
  const theme = document.documentElement.getAttribute('data-theme');
  if (theme === 'light' || theme === 'dark') return theme;
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/**
 * Call onChange with the new mode whenever the theme or system appearance changes.
 * @param {(mode: 'light'|'dark') => void} onChange
 * @returns {() => void} stop watching
 */
export function watchIconMode(onChange) {
  if (typeof document === 'undefined') return () => {};
  let last = currentIconMode();
  const check = () => {
    const next = currentIconMode();
    if (next !== last) { last = next; onChange(next); }
  };
  const observer = typeof MutationObserver === 'function' ? new MutationObserver(check) : null;
  observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', check);
  return () => {
    observer?.disconnect();
    media?.removeEventListener?.('change', check);
  };
}

/**
 * Draw the StasiunAI icon onto a square canvas and return a PNG data URL.
 * @param {number} [size=256]
 * @param {'light'|'dark'} [mode]
 * @returns {string}
 */
export function renderAppIconDataUrl(size = 256, mode = currentIconMode()) {
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const colors = MODES[mode] || MODES.light;

  ctx.save();
  ctx.scale(size / 100, size / 100);

  // Rounded macOS-style tile with a hairline edge.
  ctx.beginPath();
  ctx.roundRect(2, 2, 96, 96, 22);
  ctx.fillStyle = colors.tile;
  ctx.fill();
  ctx.strokeStyle = colors.edge;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.lineCap = 'round';

  const rails = ctx.createLinearGradient(28, 0, 72, 0);
  for (const [at, color] of /** @type {[number, string][]} */ (RAIL_STOPS)) rails.addColorStop(at, color);
  ctx.strokeStyle = rails;
  ctx.lineWidth = RAIL_WIDTH;
  ctx.beginPath();
  for (const [x1, y1, x2, y2] of RAILS) { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); }
  ctx.stroke();

  ctx.strokeStyle = colors.tie;
  ctx.lineWidth = TIE_WIDTH;
  ctx.beginPath();
  for (const [x1, y1, x2, y2] of TIES) { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); }
  ctx.stroke();

  ctx.restore();
  return canvas.toDataURL('image/png');
}

let markId = 0;

/**
 * Create the small SVG brand mark using safe DOM APIs (no innerHTML).
 * Tile and tie colors come from --brand-mark-* tokens, so the mark follows the theme.
 * Each instance gets its own gradient id so several marks can share a page.
 * @param {number} [size=24]
 * @returns {SVGSVGElement}
 */
export function createBrandMarkSvg(size = 24) {
  const ns = 'http://www.w3.org/2000/svg';
  const id = `stasiun-mark-${++markId}`;
  const el = (name, attrs) => {
    const node = document.createElementNS(ns, name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  };
  const path = lines => lines.map(([x1, y1, x2, y2]) => `M${x1} ${y1} L${x2} ${y2}`).join(' ');

  const svg = el('svg', { width: size, height: size, viewBox: '0 0 100 100', 'aria-hidden': 'true' });

  const defs = el('defs', {});
  const gradient = el('linearGradient', { id: `${id}-rails`, gradientUnits: 'userSpaceOnUse', x1: 28, y1: 0, x2: 72, y2: 0 });
  for (const [at, color] of RAIL_STOPS) gradient.appendChild(el('stop', { offset: at, 'stop-color': color }));
  defs.appendChild(gradient);
  svg.appendChild(defs);

  svg.appendChild(el('rect', {
    x: 2, y: 2, width: 96, height: 96, rx: 22,
    fill: 'var(--brand-mark-tile)', stroke: 'var(--brand-mark-edge)', 'stroke-width': 1,
  }));
  svg.appendChild(el('path', {
    d: path(RAILS), fill: 'none', stroke: `url(#${id}-rails)`,
    'stroke-width': RAIL_WIDTH, 'stroke-linecap': 'round',
  }));
  svg.appendChild(el('path', {
    d: path(TIES), fill: 'none', stroke: 'var(--brand-mark-tie)',
    'stroke-width': TIE_WIDTH, 'stroke-linecap': 'round',
  }));

  return svg;
}
