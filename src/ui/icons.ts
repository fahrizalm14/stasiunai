// Crisp line-style SVG icons built safely via document.createElementNS (no innerHTML).

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Shape definitions in a 24x24 viewBox (lucide-like stroke style).
 * Each entry is [tag, attrs].
 */
const ICON_SHAPES: Record<string, Array<[string, Record<string, string>]>> = {
  plug: [
    ['path', { d: 'M14 4l-3 3m9 3-3 3M9 5l10 10M10 6l-4 4a5.66 5.66 0 0 0 8 8l4-4M6 18l-4 4' }],
  ],
  plus: [
    ['path', { d: 'M12 5v14' }],
    ['path', { d: 'M5 12h14' }],
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['path', { d: 'm20 20-3.5-3.5' }],
  ],
  folder: [
    ['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }],
  ],
  'chevron-down': [
    ['path', { d: 'm6 9 6 6 6-6' }],
  ],
  'chevron-left': [
    ['path', { d: 'm15 6-6 6 6 6' }],
  ],
  undo: [
    ['path', { d: 'M9 14 4 9l5-5' }],
    ['path', { d: 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11' }],
  ],
  redo: [
    ['path', { d: 'm15 14 5-5-5-5' }],
    ['path', { d: 'M20 9H9.5a5.5 5.5 0 0 0 0 11H13' }],
  ],
  play: [
    ['path', { d: 'M7 4v16l13-8Z' }],
  ],
  image: [
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
    ['circle', { cx: '9', cy: '9', r: '2' }],
    ['path', { d: 'm21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21' }],
  ],
  'zoom-in': [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['path', { d: 'm20 20-3.5-3.5M11 8v6M8 11h6' }],
  ],
  'zoom-out': [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['path', { d: 'm20 20-3.5-3.5M8 11h6' }],
  ],
  'chevron-right': [
    ['path', { d: 'm9 6 6 6-6 6' }],
  ],
  'arrow-up': [
    ['path', { d: 'M12 19V5' }],
    ['path', { d: 'm6 11 6-6 6 6' }],
  ],
  'arrow-down': [
    ['path', { d: 'M12 5v14' }],
    ['path', { d: 'm6 13 6 6 6-6' }],
  ],
  square: [
    ['rect', { x: '6', y: '6', width: '12', height: '12', rx: '2', fill: 'currentColor', stroke: 'none' }],
  ],
  lock: [
    ['rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }],
  ],
  'lock-open': [
    ['rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' }],
    ['path', { d: 'M8 11V7a4 4 0 0 1 7.6-1.6' }],
  ],
  shield: [
    ['path', { d: 'M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z' }],
  ],
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['path', { d: 'M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41' }],
  ],
  moon: [
    ['path', { d: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z' }],
  ],
  monitor: [
    ['rect', { x: '3', y: '4', width: '18', height: '12', rx: '2' }],
    ['path', { d: 'M8 20h8M12 16v4' }],
  ],
  smartphone: [
    ['rect', { x: '5', y: '2', width: '14', height: '20', rx: '2' }],
    ['path', { d: 'M12 18h.01' }],
  ],
  maximize: [
    ['path', { d: 'M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6' }],
  ],
  minimize: [
    ['path', { d: 'M3 9h6V3m12 6h-6V3M3 15h6v6m12-6h-6v6' }],
  ],
  'more-horizontal': [
    ['circle', { cx: '6', cy: '12', r: '1.25', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '12', cy: '12', r: '1.25', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '18', cy: '12', r: '1.25', fill: 'currentColor', stroke: 'none' }],
  ],
  pin: [
    ['path', { d: 'M12 17v5' }],
    ['path', { d: 'M9 11V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v6l2 2v2H7v-2l2-2Z' }],
  ],
  archive: [
    ['rect', { x: '3', y: '4', width: '18', height: '4', rx: '1' }],
    ['path', { d: 'M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8' }],
    ['path', { d: 'M10 12h4' }],
  ],
  trash: [
    ['path', { d: 'M3 6h18' }],
    ['path', { d: 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2' }],
    ['path', { d: 'M5 6l1 14a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-14' }],
    ['path', { d: 'M10 11v6' }],
    ['path', { d: 'M14 11v6' }],
  ],
  pencil: [
    ['path', { d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4 11.5-11.5Z' }],
  ],
  message: [
    ['path', { d: 'M21 12a8 8 0 0 1-8 8H5l-2 2V12a9 9 0 1 1 18 0Z' }],
  ],
  copy: [
    ['rect', { x: '8', y: '8', width: '12', height: '12', rx: '2' }],
    ['path', { d: 'M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2' }],
  ],
  check: [
    ['path', { d: 'm5 12.5 4.5 4.5L19 7.5' }],
  ],
  sparkle: [
    ['path', { d: 'M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2L12 3Z' }],
  ],
  'cpu': [
    ['rect', { x: '4', y: '4', width: '16', height: '16', rx: '2' }],
    ['path', { d: 'M9 4v2M15 4v2M9 20v2M15 20v2M4 9h2M4 15h2M20 9h2M20 15h2' }],
  ],
  bot: [
    ['rect', { x: '4', y: '7', width: '16', height: '12', rx: '3' }],
    ['path', { d: 'M12 3v4M9 13h.01M15 13h.01' }],
  ],
  terminal: [
    ['rect', { x: '3', y: '5', width: '18', height: '14', rx: '2' }],
    ['path', { d: 'm8 10 3 2.5L8 15M13 15h3' }],
  ],
  gauge: [
    ['path', { d: 'M4.5 16.5a8.5 8.5 0 1 1 15 0' }],
    ['path', { d: 'M12 13l3.5-3.5' }],
    ['circle', { cx: '12', cy: '13', r: '1.2', fill: 'currentColor', stroke: 'none' }],
  ],
  'panel-left': [
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
    ['path', { d: 'M9 4v16' }],
  ],
  paperclip: [
    ['path', { d: 'm21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48' }],
  ],
  file: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z' }],
    ['path', { d: 'M14 2v6h6' }],
  ],
  x: [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }],
  ],
  info: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 11v5' }],
    ['path', { d: 'M12 8h.01' }],
  ],
  'circle-dot': [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['circle', { cx: '12', cy: '12', r: '1.5' }],
  ],
  crosshair: [
    ['circle', { cx: '12', cy: '12', r: '8' }],
    ['path', { d: 'M12 2v4M12 18v4M2 12h4M18 12h4' }],
  ],
  'circle-help': [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M9.5 9a2.5 2.5 0 1 1 3.8 2.1c-.9.6-1.3 1.1-1.3 2.4M12 17h.01' }],
  ],
  clock: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 7v5l3 2' }],
  ],
  pause: [
    ['path', { d: 'M9 5v14M15 5v14' }],
  ],
  'alert-triangle': [
    ['path', { d: 'M10.3 4.3 2.6 17.6A2 2 0 0 0 4.3 20.6h15.4a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0Z' }],
    ['path', { d: 'M12 9.5v4' }],
    ['path', { d: 'M12 17h.01' }],
  ],
  'alert-circle': [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 7.5v5' }],
    ['path', { d: 'M12 16h.01' }],
  ],
  home: [
    ['path', { d: 'M3 10.5 12 3l9 7.5' }],
    ['path', { d: 'M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5' }],
  ],
  'corner-down-right': [
    ['path', { d: 'M5 4v7a4 4 0 0 0 4 4h11' }],
    ['path', { d: 'm15 10 5 5-5 5' }],
  ],
  'arrow-up-left': [
    ['path', { d: 'M7 17V7h10' }],
    ['path', { d: 'M7 7l10 10' }],
  ],
  'folder-open': [
    ['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H3V7Z' }],
    ['path', { d: 'M3 10h18l-1.6 8.2a2 2 0 0 1-2 1.8H6.6a2 2 0 0 1-2-1.8L3 10Z' }],
  ],
  code: [
    ['path', { d: 'm16 18 6-6-6-6' }],
    ['path', { d: 'm8 6-6 6 6 6' }],
  ],
  list: [
    ['path', { d: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' }],
  ],
  'panel-right': [
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
    ['path', { d: 'M15 4v16' }],
  ],
  'git-diff': [
    ['path', { d: 'M12 5v6M9 8h6' }],
    ['path', { d: 'M9 16h6' }],
    ['rect', { x: '4', y: '3', width: '16', height: '18', rx: '2' }],
  ],
  'list-checks': [
    ['path', { d: 'm3 7 2 2 4-4' }],
    ['path', { d: 'm3 17 2 2 4-4' }],
    ['path', { d: 'M13 6h8M13 12h8M13 18h8' }],
  ],
  'git-branch': [
    ['circle', { cx: '6', cy: '5', r: '2' }],
    ['circle', { cx: '6', cy: '19', r: '2' }],
    ['circle', { cx: '18', cy: '7', r: '2' }],
    ['path', { d: 'M6 7v10' }],
    ['path', { d: 'M18 9c0 5-6 4-11.2 8.4' }],
  ],
  'git-pull-request': [
    ['circle', { cx: '6', cy: '6', r: '2.5' }],
    ['circle', { cx: '6', cy: '18', r: '2.5' }],
    ['circle', { cx: '18', cy: '18', r: '2.5' }],
    ['path', { d: 'M6 8.5v7' }],
    ['path', { d: 'M18 15.5V9a3 3 0 0 0-3-3h-3' }],
    ['path', { d: 'm14 3-2.5 3L14 9' }],
  ],
  layers: [
    ['path', { d: 'm12 3 9 4.5-9 4.5-9-4.5L12 3Z' }],
    ['path', { d: 'm3 12 9 4.5 9-4.5' }],
    ['path', { d: 'm3 16.5 9 4.5 9-4.5' }],
  ],
  refresh: [
    ['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }],
    ['path', { d: 'M21 3v6h-6' }],
  ],
  'rotate-ccw': [
    ['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }],
    ['path', { d: 'M3 3v5h5' }],
  ],
  'external-link': [
    ['path', { d: 'M15 3h6v6' }],
    ['path', { d: 'M10 14 21 3' }],
    ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }],
  ],
  globe: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M3 12h18' }],
    ['path', { d: 'M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18' }],
  ],
  circle: [
    ['circle', { cx: '12', cy: '12', r: '8' }],
  ],
  'check-circle': [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'm9 12 2 2 4-4' }],
  ],
  'file-plus': [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z' }],
    ['path', { d: 'M14 2v6h6' }],
    ['path', { d: 'M12 18v-6M9 15h6' }],
  ],
  'folder-plus': [
    ['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }],
    ['path', { d: 'M12 10v6M9 13h6' }],
  ],
  save: [
    ['path', { d: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z' }],
    ['path', { d: 'M17 21v-8H7v8M7 3v5h8' }],
  ],
  eye: [
    ['path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z' }],
    ['circle', { cx: '12', cy: '12', r: '3' }],
  ],
  'eye-off': [
    ['path', { d: 'M10.7 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a13 13 0 0 1-2.2 3.1' }],
    ['path', { d: 'M6.6 6.6A13.5 13.5 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6' }],
    ['path', { d: 'M14.1 14.1a3 3 0 0 1-4.2-4.2' }],
    ['path', { d: 'm2 2 20 20' }],
  ],
  'chevrons-up': [
    ['path', { d: 'm17 11-5-5-5 5' }],
    ['path', { d: 'm17 18-5-5-5 5' }],
  ],
  'wrap-text': [
    ['path', { d: 'M3 6h18' }],
    ['path', { d: 'M3 12h15a3 3 0 1 1 0 6h-4' }],
    ['path', { d: 'm16 16-2 2 2 2' }],
    ['path', { d: 'M3 18h7' }],
  ],
  clipboard: [
    ['rect', { x: '8', y: '2', width: '8', height: '4', rx: '1' }],
    ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2' }],
  ],
  bell: [
    ['path', { d: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9' }],
    ['path', { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
  ],
  'bell-off': [
    ['path', { d: 'M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5' }],
    ['path', { d: 'M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7' }],
    ['path', { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
    ['path', { d: 'M2 2l20 20' }],
  ],
};

/** Create a line-style SVG icon element. */
export function createIcon(name: keyof typeof ICON_SHAPES, opts: { size?: number, strokeWidth?: number, className?: string } = {}): SVGSVGElement {
  const size = opts.size ?? 16;
  const strokeWidth = opts.strokeWidth ?? 1.65;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', opts.className ? `ui-icon ${opts.className}` : 'ui-icon');

  const shapes = ICON_SHAPES[name] ?? ICON_SHAPES.sparkle;
  for (const [tag, attrs] of shapes) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

/**
 * Create a generic agent indicator icon (sparkle / terminal / bot) with a colored dot.
 * Avoids copying third-party brand logos while keeping agents visually distinct.
 */
export function createAgentIcon(agentId: string, size: number = 16): HTMLSpanElement {
  const wrap = document.createElement('span');
  wrap.className = `agent-icon agent-icon-${agentId || 'claude'}`;
  wrap.setAttribute('aria-hidden', 'true');

  const iconName = agentId === 'codex' ? 'terminal'
    : agentId === 'agy' ? 'sparkle'
    : 'bot';
  wrap.appendChild(createIcon(iconName, { size, strokeWidth: 1.6 }));

  const dot = document.createElement('span');
  dot.className = 'agent-icon-dot';
  wrap.appendChild(dot);

  return wrap;
}

/** Resume icon: a circular arrow with circuit nodes in the toolbar foreground color. */
export function createResumeIcon(size: number = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'ui-icon resume-icon');
  const stroke = 'currentColor';
  const shapes: [string, Record<string, string>][] = [
    ['path', { d: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3', stroke, 'stroke-width': '1.8', 'stroke-linecap': 'round' }],
    ['path', { d: 'M19.5 4.5v4h-4', stroke, 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }],
    ['path', { d: 'M9 12h2.5l1.5-2', stroke, 'stroke-width': '1.4', 'stroke-linecap': 'round' }],
    ['circle', { cx: '9', cy: '12', r: '1.2', fill: stroke, stroke: 'none' }],
    ['circle', { cx: '13', cy: '10', r: '1', fill: stroke, stroke: 'none' }],
    ['circle', { cx: '12', cy: '15', r: '1', fill: stroke, stroke: 'none' }],
  ];
  for (const [tag, attrs] of shapes) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
    svg.appendChild(el);
  }
  return svg;
}
