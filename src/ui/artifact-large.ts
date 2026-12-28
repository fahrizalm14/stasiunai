// Stand-ins for artifacts that are too large to render at once: a note with "open in app", and for
// text the plain beginning of the file plus an explicit full render.

import { t } from '../core/i18n/index.js';
import { createUiButton } from './primitives.js';
import { setButtonBusy } from './spinner.js';

function openButton(onOpen: () => void, variant: 'primary' | 'secondary', label = t('artifact.open_app')): HTMLButtonElement {
  return createUiButton({ label, size: 'sm', variant, className: 'artifact-open-app', onClick: onOpen });
}

export function createOpenInAppBox(text: string, onOpen: () => void, label?: string): HTMLElement {
  const box = document.createElement('div');
  box.className = 'panel-empty artifact-pdf-box';
  const note = document.createElement('p');
  note.textContent = text;
  box.append(note, openButton(onOpen, 'primary', label));
  return box;
}

export function createLargeTextPreview(options: {
  note: string;
  head: string;
  onOpen: () => void;
  /** Absent when the file is above the read limit. */
  renderFull?: () => Promise<HTMLElement>;
  /** Releases a full render that finished after the preview was replaced. */
  discard?: (rendered: HTMLElement) => void;
}): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'artifact-large';
  const bar = document.createElement('div');
  bar.className = 'artifact-large-bar';
  const note = document.createElement('p');
  note.className = 'artifact-large-note';
  note.textContent = options.note;
  bar.append(note);

  const { renderFull } = options;
  if (renderFull) {
    const full = createUiButton({ label: t('artifact.render_full'), size: 'sm', variant: 'primary', className: 'artifact-render-full' });
    full.addEventListener('click', async () => {
      setButtonBusy(full, true, t('artifact.rendering'));
      // Let the busy state paint before the render blocks the main thread.
      await new Promise(resolve => setTimeout(resolve, 0));
      try {
        const rendered = await renderFull();
        // The preview may have been replaced while rendering.
        if (wrap.isConnected === false) options.discard?.(rendered);
        else wrap.replaceChildren(rendered);
      } catch (err) {
        note.textContent = err instanceof Error && err.message ? err.message : t('panel.remaining.1');
        setButtonBusy(full, false);
      }
    });
    bar.append(full);
  }
  bar.append(openButton(options.onOpen, renderFull ? 'secondary' : 'primary'));

  const head = document.createElement('pre');
  head.className = 'artifact-plain-text artifact-large-head';
  head.textContent = options.head;
  wrap.append(bar, head);
  return wrap;
}
