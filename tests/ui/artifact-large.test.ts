import { describe, expect, test } from 'bun:test';
import { createLargeTextPreview, createOpenInAppBox } from '../../src/ui/artifact-large.js';
import { formatBytes } from '../../src/core/format-bytes.js';
import { requireElement, waitFor, withDOM } from './dom-fixture.js';

describe('large artifact preview', () => {
  test('shows the plain beginning and renders fully only on request', async () => {
    await withDOM(async root => {
      let renders = 0;
      let opens = 0;
      const preview = createLargeTextPreview({
        note: 'besar',
        head: '<b>awal</b>',
        onOpen: () => { opens += 1; },
        renderFull: async () => {
          renders += 1;
          const full = document.createElement('div');
          full.className = 'full-render';
          return full;
        },
      });
      root.append(preview);
      expect(requireElement(preview, '.artifact-large-head').textContent).toBe('<b>awal</b>');
      expect(renders).toBe(0);
      requireElement(preview, '.artifact-open-app').dispatchEvent(new Event('click'));
      expect(opens).toBe(1);
      requireElement(preview, '.artifact-render-full').dispatchEvent(new Event('click'));
      await waitFor(() => preview.querySelector('.full-render') !== null, true);
      expect(renders).toBe(1);
      expect(preview.querySelector('.artifact-large-head')).toBeNull();
    });
  });

  test('offers only the external app above the read limit', async () => {
    await withDOM(async root => {
      let opens = 0;
      const box = createOpenInAppBox('terlalu besar', () => { opens += 1; });
      root.append(box);
      expect(box.querySelector('.artifact-render-full')).toBeNull();
      requireElement(box, '.artifact-open-app').dispatchEvent(new Event('click'));
      expect(opens).toBe(1);
    });
  });

  test('formats sizes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3,0 MB');
  });
});
