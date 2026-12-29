// Sidebar button with a ring meter: remaining 5-hour quota of the selected agent.
import { createUiButton } from './primitives.js';

export interface QuotaLevelView {
  remaining: number | null;
  tone?: string;
  title?: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const RING_R = 7;
const RING_LEN = 2 * Math.PI * RING_R;

export function createQuotaButton(onOpen: (anchor: HTMLElement) => void) {
  const el = createUiButton({ variant: 'custom', className: 'sidebar-footer-icon-btn btn-quota has-text' });
  el.title = 'Kuota';
  el.setAttribute('aria-label', 'Kuota');
  el.setAttribute('aria-haspopup', 'dialog');
  el.setAttribute('aria-expanded', 'false');
  const meter = document.createElementNS(SVG_NS, 'svg');
  meter.setAttribute('class', 'quota-ring');
  meter.setAttribute('viewBox', '0 0 20 20');
  meter.setAttribute('width', '20');
  meter.setAttribute('height', '20');
  meter.setAttribute('aria-hidden', 'true');
  const track = document.createElementNS(SVG_NS, 'circle');
  track.setAttribute('class', 'quota-ring-track');
  const fill = document.createElementNS(SVG_NS, 'circle');
  fill.setAttribute('class', 'quota-ring-fill');
  for (const circle of [track, fill]) {
    circle.setAttribute('cx', '10');
    circle.setAttribute('cy', '10');
    circle.setAttribute('r', String(RING_R));
  }
  fill.setAttribute('stroke-dasharray', String(RING_LEN));
  fill.setAttribute('transform', 'rotate(-90 10 10)');
  meter.append(track, fill);
  // Always show a number or a dash next to the ring, never an empty circle on its own.
  const text = document.createElement('span');
  text.className = 'quota-text';
  text.setAttribute('aria-hidden', 'true');
  text.textContent = '–';
  el.append(meter, text);
  el.addEventListener('click', () => onOpen(el));

  return {
    el,
    render(level: QuotaLevelView | null): void {
      const remaining = level && typeof level.remaining === 'number' ? level.remaining : null;
      const shown = remaining === null ? 0 : level?.tone === 'danger' ? 1 : remaining;
      fill.setAttribute('stroke-dashoffset', String(RING_LEN * (1 - shown)));
      meter.dataset.tone = remaining === null ? 'unknown' : level?.tone || 'normal';
      text.textContent = remaining === null ? '–' : `${Math.round(Math.max(0, Math.min(1, remaining)) * 100)}%`;
      const title = level?.title || 'Kuota belum diketahui';
      el.title = title;
      el.setAttribute('aria-label', `Kuota: ${title}`);
    },
  };
}
