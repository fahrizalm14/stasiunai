import { expect, test } from 'bun:test';
import { createStorageSettings } from '../../src/ui/settings-storage.js';
import { requireElement, waitFor, withDOM } from './dom-fixture.js';

test('storage page measures only when shown and cleans only after confirmation', () => withDOM(async root => {
  let measured = 0;
  let cleaned = 0;
  const page = createStorageSettings({
    measureStorage: async () => { measured++; return [{ kind: 'database', bytes: 2048 }, { kind: 'uploads', bytes: null }]; },
    previewCleanup: async () => cleaned ? { versions: 0, files: 0, bytes: 0 } : { versions: 3, files: 2, bytes: 4096 },
    runCleanup: async () => { cleaned++; },
  });
  root.append(page.el);
  expect(measured).toBe(0);
  await page.show();
  expect(page.el.textContent).toContain('3 versi lama');

  requireElement(page.el, '.settings-storage-clean').dispatchEvent(new Event('click'));
  expect(cleaned).toBe(0);
  expect(page.el.textContent).toContain('Tidak bisa dibatalkan');
  requireElement(page.el, '.settings-storage-confirm').dispatchEvent(new Event('click'));
  await waitFor(() => page.el.textContent?.includes('Tidak ada versi lama'), true);
  expect(cleaned).toBe(1);
}));
