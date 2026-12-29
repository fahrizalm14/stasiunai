import { expect, test } from 'bun:test';
import { formatBytes } from '../../src/core/format-bytes.js';
import { createStorageSettings } from '../../src/ui/settings-storage.js';
import { requireAll, requireElement, waitFor, withDOM } from './dom-fixture.js';

const usage = [{ kind: 'database', bytes: 2048 }, { kind: 'uploads', bytes: null }] as const;

test('storage page measures only when shown and cleans only after confirmation', () => withDOM(async root => {
  let measured = 0;
  let cleaned = 0;
  const page = createStorageSettings({
    measureStorage: async () => { measured++; return [...usage]; },
    previewCleanup: async () => cleaned ? { versions: 0, files: 0, bytes: 0 } : { versions: 3, files: 2, bytes: 4096 },
    runCleanup: async () => { cleaned++; },
  });
  root.append(page.el);
  expect(measured).toBe(0);
  await page.show();
  expect(measured).toBe(1);
  expect(page.el.textContent).toContain('3 versi lama');

  requireElement(page.el, '.settings-storage-clean').dispatchEvent(new Event('click'));
  expect(cleaned).toBe(0);
  expect(page.el.textContent).toContain('Tidak bisa dibatalkan');
  requireElement(page.el, '.settings-storage-confirm').dispatchEvent(new Event('click'));
  await waitFor(() => page.el.textContent?.includes('Tidak ada versi lama'), true);
  expect(cleaned).toBe(1);
}));

test('storage page lists each usage row inside the shared section layout', () => withDOM(async root => {
  const page = createStorageSettings({
    measureStorage: async () => [...usage],
    previewCleanup: async () => ({ versions: 0, files: 0, bytes: 0 }),
    runCleanup: async () => {},
  });
  root.append(page.el);
  await page.show();

  const headings = requireAll(page.el, '.settings-section-title').map(h => h.textContent);
  expect(headings).toEqual(['Pemakaian penyimpanan', 'Versi lama']);
  const rows = requireAll(page.el, '.settings-storage-row');
  expect(rows.length).toBe(2);
  expect(rows[0].textContent).toContain('Database');
  expect(requireElement(rows[0], '.settings-storage-size').textContent).toBe(formatBytes(2048));
  expect(rows[1].textContent).toContain('Tidak diketahui');
  for (const row of rows) expect(row.className).toContain('settings-row');
  expect(page.el.querySelector('.settings-storage-clean')).toBeNull();
}));

test('storage page cancel returns to the approval-first state without cleaning', () => withDOM(async root => {
  let cleaned = 0;
  const page = createStorageSettings({
    measureStorage: async () => [...usage],
    previewCleanup: async () => ({ versions: 2, files: 1, bytes: 1024 }),
    runCleanup: async () => { cleaned++; },
  });
  root.append(page.el);
  await page.show();

  requireElement(page.el, '.settings-storage-clean').dispatchEvent(new Event('click'));
  requireElement(page.el, '.settings-storage-cancel').dispatchEvent(new Event('click'));
  expect(page.el.querySelector('.settings-storage-confirm')).toBeNull();
  expect(page.el.textContent).toContain('2 versi lama');
  expect(cleaned).toBe(0);
}));

test('storage page shows a failed measurement and a failed cleanup as errors', () => withDOM(async root => {
  let fail = true;
  const page = createStorageSettings({
    measureStorage: async () => { if (fail) throw new Error('disk'); return [...usage]; },
    previewCleanup: async () => ({ versions: 1, files: 1, bytes: 10 }),
    runCleanup: async () => { throw new Error('locked'); },
  });
  root.append(page.el);
  await page.show();
  expect(page.el.textContent).toContain('Pemakaian penyimpanan gagal dihitung.');
  expect(requireAll(page.el, '.is-error').length).toBe(1);

  fail = false;
  await page.show();
  requireElement(page.el, '.settings-storage-clean').dispatchEvent(new Event('click'));
  requireElement(page.el, '.settings-storage-confirm').dispatchEvent(new Event('click'));
  await waitFor(() => page.el.textContent?.includes('Pembersihan gagal'), true);
  expect(requireAll(page.el, '.is-error').length).toBe(1);
}));

test('storage page clears browser data only after confirmation and reports failures', () => withDOM(async root => {
  let cleared = 0;
  let fail = true;
  const page = createStorageSettings({
    measureStorage: async () => [...usage],
    previewCleanup: async () => ({ versions: 0, files: 0, bytes: 0 }),
    runCleanup: async () => {},
    clearBrowserData: async () => { if (fail) throw new Error('busy'); cleared++; },
  });
  root.append(page.el);
  await page.show();
  expect(requireAll(page.el, '.settings-section-title').map(h => h.textContent)).toContain('Data browser');

  requireElement(page.el, '.settings-browser-clear').dispatchEvent(new Event('click'));
  expect(page.el.textContent).toContain('Jendela popup browser akan ditutup.');
  requireElement(page.el, '.settings-browser-cancel').dispatchEvent(new Event('click'));
  expect(page.el.querySelector('.settings-browser-confirm')).toBeNull();
  expect(cleared).toBe(0);

  requireElement(page.el, '.settings-browser-clear').dispatchEvent(new Event('click'));
  requireElement(page.el, '.settings-browser-confirm').dispatchEvent(new Event('click'));
  await waitFor(() => page.el.textContent?.includes('Gagal menghapus data browser. Coba lagi.'), true);
  expect(requireAll(page.el, '.is-error').length).toBe(1);

  fail = false;
  // A failed attempt keeps the confirm state so the user can retry directly.
  requireElement(page.el, '.settings-browser-confirm').dispatchEvent(new Event('click'));
  await waitFor(() => page.el.textContent?.includes('Data browser sudah dihapus.'), true);
  expect(cleared).toBe(1);
  expect(requireAll(page.el, '.is-error').length).toBe(0);
}));

test('storage page omits the browser section when no clear handler is given', () => withDOM(async root => {
  const page = createStorageSettings({
    measureStorage: async () => [...usage],
    previewCleanup: async () => ({ versions: 0, files: 0, bytes: 0 }),
    runCleanup: async () => {},
  });
  root.append(page.el);
  await page.show();
  expect(page.el.querySelector('.settings-browser-clear')).toBeNull();
}));

test('storage page shows the last backup and makes one on request', () => withDOM(async root => {
  let status: { lastAt: number | null; count: number; bytes: number } = { lastAt: null, count: 0, bytes: 0 };
  let fail = true;
  const page = createStorageSettings({
    measureStorage: async () => [...usage],
    previewCleanup: async () => ({ versions: 0, files: 0, bytes: 0 }),
    runCleanup: async () => {},
    backups: {
      status: async () => status,
      create: async () => {
        if (fail) throw new Error('disk full');
        status = { lastAt: Date.now(), count: 1, bytes: 4096 };
      },
    },
  });
  root.append(page.el);
  await page.show();
  expect(page.el.textContent).toContain('Belum ada cadangan');

  requireElement(page.el, '.settings-backup-now').dispatchEvent(new Event('click'));
  await waitFor(() => page.el.textContent?.includes('Cadangan gagal dibuat'), true);

  fail = false;
  requireElement(page.el, '.settings-backup-now').dispatchEvent(new Event('click'));
  await waitFor(() => page.el.textContent?.includes(formatBytes(4096)), true);
  expect(page.el.textContent).not.toContain('Belum ada cadangan');
  expect(page.el.textContent).not.toContain('Cadangan gagal dibuat');
}));
