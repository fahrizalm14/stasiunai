import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAttachment } from '../../src/ui/attachments.js';
import { createFilePicker } from '../../src/ui/file-picker.js';
import { pickedFiles } from '../../src/ui/picked-files.js';
import type { ComposerAddMenuHandlers, ComposerAddMenuPopover } from '../../src/ui/composer-add-menu.js';
import type { PopoverMenuItem } from '../../src/ui/popover.js';
import type { AppState } from '../../src/ui/state.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { requireAll, requireElement, requireItem, withDOM, waitFor } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { conversationFixture, partial } from './partial-fixtures.js';

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC'), c => c.charCodeAt(0));

test('picked paths read text and image files through the platform, and report unreadable ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stasiun-pick-'));
  try {
    await writeFile(join(dir, 'catatan.md'), '# Halo');
    await writeFile(join(dir, 'foto.png'), PNG);
    const platform = createNodePlatform();
    const { files, errors } = await pickedFiles(platform, [join(dir, 'catatan.md'), join(dir, 'foto.png'), join(dir, 'hilang.txt')]);
    expect(files.map(f => f.name)).toEqual(['catatan.md', 'foto.png']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('hilang.txt');

    const text = await readAttachment(files[0]);
    expect(text.ok && text.attachment.content).toBe('# Halo');
    const image = await readAttachment(files[1]);
    expect(image.ok && image.attachment.kind).toBe('image');
    expect(image.ok && image.attachment.size).toBe(PNG.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the file picker lists folders before files, toggles picks and hands back their paths', () => withDOM(async root => {
  const listing: Record<string, { name: string; isFile: boolean; isDirectory: boolean; isSymbolicLink: boolean }[]> = {
    '/home/u': [
      { name: 'b.txt', isFile: true, isDirectory: false, isSymbolicLink: false },
      { name: 'proyek', isFile: false, isDirectory: true, isSymbolicLink: false },
      { name: '.rahasia', isFile: true, isDirectory: false, isSymbolicLink: false },
      { name: 'a.md', isFile: true, isDirectory: false, isSymbolicLink: false },
    ],
    '/home/u/proyek': [{ name: 'c.js', isFile: true, isDirectory: false, isSymbolicLink: false }],
  };
  const platform = makePartialPlatform({
    fs: { ...makePartialPlatform().fs, home: async () => '/home/u', list: async (path: string) => listing[path] ?? [] },
  });
  const picker = createFilePicker(root, { getPlatform: () => platform });
  let picked: string[] | null = null;
  await picker.open({ onPick: paths => { picked = paths; } });

  const names = () => requireAll(root, '.folder-entry').map(btn => btn.dataset.name);
  await waitFor(() => names().join(','), 'proyek,a.md,b.txt');
  const select = requireElement<HTMLButtonElement>(root, '.btn-primary');
  expect(select.disabled).toBe(true);

  const entry = (name: string) => requireItem(requireAll(root, '.folder-entry'), btn => btn.dataset.name === name, name);
  entry('a.md').dispatchEvent(new Event('click'));
  expect(select.textContent).toBe('Lampirkan (1)');
  entry('proyek').dispatchEvent(new Event('click'));
  await waitFor(() => names().join(','), 'c.js');
  entry('c.js').dispatchEvent(new Event('click'));
  expect(select.textContent).toBe('Lampirkan (2)');

  select.dispatchEvent(new Event('click'));
  await waitFor(() => picker.isOpen(), false);
  expect<string[] | null>(picked).toEqual(['/home/u/a.md', '/home/u/proyek/c.js']);
}));

test('attach menu uses the in-app picker when it handles the pick, else the system file input', async () => {
  const { openComposerAddMenu } = await import('../../src/ui/composer-add-menu.js');
  const run = (handlers: ComposerAddMenuHandlers) => {
    let items: PopoverMenuItem[] = [];
    let clicks = 0;
    const popover: ComposerAddMenuPopover = { openMenu: opts => { items = opts.items; } };
    openComposerAddMenu(popover, partial<HTMLElement>({}), partial<HTMLInputElement>({ click: () => { clicks++; } }), partial<AppState>({ projects: [] }), conversationFixture({}), handlers);
    const first = items[0];
    if (!first?.onSelect) throw new Error('Expected first menu item with onSelect');
    first.onSelect();
    return clicks;
  };
  let inApp = 0;
  expect(run({ onPickFiles: () => { inApp++; return true; } })).toBe(0);
  expect(inApp).toBe(1);
  expect(run({ onPickFiles: () => false })).toBe(1);
  expect(run({})).toBe(1);
});

test('file picker clears stale rows on reopen and ignores lookups resolved after closing', () => withDOM(async root => {
  const homes: ((path: string) => void)[] = [];
  const listed: string[] = [];
  const platform = makePartialPlatform({
    fs: {
      ...makePartialPlatform().fs,
      home: () => new Promise<string>(resolve => { homes.push(resolve); }),
      list: async (path: string) => {
        listed.push(path);
        return [{ name: `${path.slice(1)}.txt`, isFile: true, isDirectory: false, isSymbolicLink: false }];
      },
    },
  });
  const picker = createFilePicker(root, { getPlatform: () => platform });
  const first = picker.open({ onPick: () => {} });
  homes[0]('/satu');
  await first;
  await waitFor(() => root.querySelectorAll('.folder-entry').length, 1);

  // Simulate native close (e.g. closedby="any"), then reopen while home lookup is pending.
  const dialog = requireElement<HTMLDialogElement>(root, '.file-picker-dialog');
  dialog.open = false;
  dialog.dispatchEvent(new Event('close'));
  const second = picker.open({ onPick: () => {} });
  expect(root.querySelectorAll('.folder-entry')).toHaveLength(0);
  expect(requireElement(root, '.folder-list-status').textContent).toBe('Memuat…');
  const hiddenCheck = requireElement(root, '.folder-hidden-check');
  hiddenCheck.dispatchEvent(new Event('click'));
  expect(root.querySelectorAll('.folder-entry')).toHaveLength(0);
  expect(requireElement(root, '.folder-list-status').textContent).toBe('Memuat…');

  dialog.open = false;
  dialog.dispatchEvent(new Event('close'));
  const third = picker.open({ onPick: () => {} });
  homes[2]('/tiga');
  await third;
  homes[1]('/dua');
  await second;
  expect(listed).toEqual(['/satu', '/tiga']);
}));

test('the attachment picker changes order and previews raster images while keeping file picks', () => withDOM(async root => {
  const dir = await mkdtemp(join(tmpdir(), 'stasiun-thumbnail-'));
  try {
    await mkdir(join(dir, 'folder'));
    await writeFile(join(dir, 'a.png'), PNG);
    await writeFile(join(dir, 'b.txt'), 'notes');
    await writeFile(join(dir, 'c.png'), 'invalid image');
    const platform = createNodePlatform();
    const picker = createFilePicker(root, { getPlatform: () => platform });
    let picked: string[] = [];
    await picker.open({ initialPath: dir, onPick: paths => { picked = paths; } });

    const entries = () => requireAll(root, '.folder-entry');
    const entry = (name: string) => requireItem(entries(), button => button.dataset.name === name, name);
    const icon = (name: string) => requireItem(entry(name).children, child =>
      (child.getAttribute('class') || child.className).includes('folder-entry-icon'), name);
    entry('a.png').dispatchEvent(new Event('click'));
    const sort = requireElement(root, '.folder-sort');
    requireElement(sort, '.ui-select-trigger').dispatchEvent(new Event('click'));
    requireAll(sort, '.ui-option')[1].dispatchEvent(new Event('click'));
    expect(entries().map(button => button.dataset.name)).toEqual(['folder', 'c.png', 'b.txt', 'a.png']);

    const mode = (label: string) => requireItem(requireAll(root, '.folder-view-btn'), btn => btn.textContent === label, label);
    mode('Thumbnail').dispatchEvent(new Event('click'));
    const preview = () => entry('a.png').querySelector('.folder-entry-preview');
    await waitFor(() => preview()?.src?.startsWith('data:image/png;base64,'), true);
    const previewEl = requireElement(entry('a.png'), '.folder-entry-preview');
    previewEl.dispatchEvent(new Event('load'));
    expect(previewEl.hidden).toBe(false);
    expect(icon('a.png').getAttribute('hidden')).toBe('');
    expect(entry('c.png').querySelector('.folder-entry-preview')).toBeNull();
    expect(icon('folder')).toBeDefined();
    expect(icon('b.txt')).toBeDefined();
    expect(entry('a.png').getAttribute('aria-selected')).toBe('true');
    expect(requireElement<HTMLInputElement>(root, '.folder-manual-input').value).toBe(dir);

    entry('b.txt').dispatchEvent(new Event('click'));
    mode('Daftar').dispatchEvent(new Event('click'));
    expect(preview()).toBeNull();
    expect(entry('a.png').getAttribute('aria-selected')).toBe('true');
    expect(entry('b.txt').getAttribute('aria-selected')).toBe('true');
    requireElement(root, '.btn-primary').dispatchEvent(new Event('click'));
    await waitFor(() => picker.isOpen(), false);
    expect(picked).toEqual([join(dir, 'a.png'), join(dir, 'b.txt')]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}));
