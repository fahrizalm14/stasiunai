import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNodePlatform } from '../../src/platform/node.js';
import { must } from '../platform/mock.js';
import {
  copyEntry,
  createFile,
  createFolder,
  listDir,
  MAX_EDITOR_BYTES,
  readEditableFile,
  readWorkspaceImage,
  renameEntry,
  saveEditableFile,
  trashEntry,
} from '../../src/core/workspace-editor.js';
import { inTemp } from '../temp.js';

function wrappedNodePlatform() {
  const base = createNodePlatform();
  const trashed: string[] = [];
  return {
    trashed,
    platform: {
      ...base,
      fs: {
        ...base.fs,
        async trash(path: string) {
          trashed.push(path);
        },
      },
    },
  };
}

describe('core/workspace-editor', () => {
  test('listDir sorts directories first, filters hidden by default, and reads nested folders', () => inTemp(async root => {
    await mkdir(join(root, 'src', 'ui'), { recursive: true });
    await writeFile(join(root, 'README.md'), '# Hello\n');
    await writeFile(join(root, '.env'), 'SECRET=123\n');
    await writeFile(join(root, '.gitignore'), 'node_modules\n');
    await writeFile(join(root, 'src', 'app.js'), 'export const x = 1;\n');
    await writeFile(join(root, 'src', 'ui', 'view.js'), 'export {};\n');

    const { platform } = wrappedNodePlatform();
    const visible = await listDir(platform, root, '');
    expect(visible.entries.map(e => e.name)).toEqual(['src', 'README.md']);

    const withHidden = await listDir(platform, root, '', { showHidden: true });
    expect(withHidden.entries.map(e => e.name)).toEqual(['src', '.env', '.gitignore', 'README.md']);
    expect(withHidden.entries.find(e => e.name === '.env')?.credential).toBe(true);
    expect(withHidden.entries.find(e => e.name === '.gitignore')?.credential).toBe(false);

    const nested = await listDir(platform, root, 'src/ui');
    expect(nested.entries.map(e => e.relPath)).toEqual(['src/ui/view.js']);
  }));

  test('blocks traversal, absolute paths, outside symlinks, and credential files', () => inTemp(async dir => {
    const root = join(dir, 'proj');
    const outside = join(dir, 'outside');
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'nope');
    await writeFile(join(root, '.env'), 'API_KEY=abc');
    await writeFile(join(root, '.env.local'), 'API_KEY=abc');
    await writeFile(join(root, 'auth.json'), '{}');
    await writeFile(join(root, 'oauth_creds.json'), '{}');
    await symlink(join(outside, 'secret.txt'), join(root, 'escape-file.txt'));
    await symlink(outside, join(root, 'escape-dir'));

    const { platform, trashed } = wrappedNodePlatform();

    await expect(readEditableFile(platform, root, '../outside/secret.txt')).rejects.toThrow();
    await expect(readEditableFile(platform, root, '/etc/hosts')).rejects.toThrow();
    await expect(readEditableFile(platform, root, 'escape-file.txt')).rejects.toThrow();
    await expect(listDir(platform, root, 'escape-dir')).rejects.toThrow();

    for (const cred of ['.env', '.env.local', 'auth.json', 'oauth_creds.json']) {
      await expect(readEditableFile(platform, root, cred)).rejects.toThrow(/kredensial/i);
      await expect(saveEditableFile(platform, root, cred, 'x')).rejects.toThrow(/kredensial/i);
    }
    await expect(createFile(platform, root, '', '.env.prod', 'x')).rejects.toThrow(/kredensial/i);
    await writeFile(join(root, 'plain.txt'), 'hi');
    await expect(renameEntry(platform, root, 'plain.txt', 'auth.json')).rejects.toThrow(/kredensial/i);

    await expect(trashEntry(platform, root, '')).rejects.toThrow();
    await expect(trashEntry(platform, root, 'escape-file.txt')).rejects.toThrow();
    expect(trashed).toEqual([]);
  }));

  test('detects binary files and files larger than MAX_EDITOR_BYTES', () => inTemp(async root => {
    await writeFile(join(root, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]));
    await writeFile(join(root, 'huge.txt'), 'a'.repeat(MAX_EDITOR_BYTES + 10));

    const { platform } = wrappedNodePlatform();
    const bin = await readEditableFile(platform, root, 'bin.dat');
    expect(bin.unreadable).toBe('binary');
    expect(bin.content).toBe('');

    const huge = await readEditableFile(platform, root, 'huge.txt');
    expect(huge.unreadable).toBe('too-large');
    expect(huge.content).toBe('');
  }));

  test('rejects non-UTF-8 files without touching disk bytes and keeps UTF-8/empty files editable', () => inTemp(async root => {
    const latin1Bytes = Buffer.from('caf\xe9\n', 'latin1');
    await writeFile(join(root, 'latin1.txt'), latin1Bytes);
    await writeFile(join(root, 'utf8.txt'), 'café 🚀\n', 'utf8');
    await writeFile(join(root, 'empty.txt'), '', 'utf8');

    const { platform } = wrappedNodePlatform();
    const latin1 = await readEditableFile(platform, root, 'latin1.txt');
    expect(latin1.unreadable).toBe('encoding');
    expect(latin1.content).toBe('');
    expect(latin1.digest).toBe('');
    expect(await readFile(join(root, 'latin1.txt'))).toEqual(latin1Bytes);

    const utf8 = await readEditableFile(platform, root, 'utf8.txt');
    expect(utf8.unreadable).toBeNull();
    expect(utf8.content).toBe('café 🚀\n');
    const savedUtf8 = await saveEditableFile(platform, root, 'utf8.txt', 'naïve ✨\n', { baseDigest: utf8.digest });
    expect(savedUtf8.saved).toBe(true);
    expect(await readFile(join(root, 'utf8.txt'), 'utf8')).toBe('naïve ✨\n');

    const empty = await readEditableFile(platform, root, 'empty.txt');
    expect(empty.unreadable).toBeNull();
    expect(empty.content).toBe('');
    const savedEmpty = await saveEditableFile(platform, root, 'empty.txt', 'isi baru\n', { baseDigest: empty.digest });
    expect(savedEmpty.saved).toBe(true);
    expect(await readFile(join(root, 'empty.txt'), 'utf8')).toBe('isi baru\n');
  }));

  test('saves UTF-8 text and detects external conflicts unless forced', () => inTemp(async root => {
    const file = join(root, 'notes.md');
    await writeFile(file, 'initial\n');

    const { platform } = wrappedNodePlatform();
    const opened = await readEditableFile(platform, root, 'notes.md');
    expect(opened.content).toBe('initial\n');

    const firstSave = await saveEditableFile(platform, root, 'notes.md', 'edited\n', { baseDigest: opened.digest });
    expect(firstSave.saved).toBe(true);
    expect(firstSave.conflict).toBe(false);

    // Simulate external edit (e.g. by an AI agent).
    await writeFile(file, 'agent edit\n');
    const conflictSave = await saveEditableFile(platform, root, 'notes.md', 'my stale edit\n', { baseDigest: firstSave.digest });
    expect(conflictSave.saved).toBe(false);
    expect(conflictSave.conflict).toBe(true);
    expect((await readEditableFile(platform, root, 'notes.md')).content).toBe('agent edit\n');

    const forced = await saveEditableFile(platform, root, 'notes.md', 'forced edit\n', { baseDigest: firstSave.digest, force: true });
    expect(forced.saved).toBe(true);
    expect((await readEditableFile(platform, root, 'notes.md')).content).toBe('forced edit\n');
  }));

  test('creates files/folders, renames entries, and moves non-root entries to trash', () => inTemp(async root => {
    const { platform, trashed } = wrappedNodePlatform();
    const folder = await createFolder(platform, root, '', 'docs');
    expect(folder.relPath).toBe('docs');

    const file = await createFile(platform, root, 'docs', 'guide.md', '# Guide');
    expect(file.relPath).toBe('docs/guide.md');
    await expect(createFile(platform, root, 'docs', 'guide.md', 'dup')).rejects.toThrow(/sudah ada/i);

    const renamed = await renameEntry(platform, root, 'docs/guide.md', 'manual.md');
    expect(renamed.relPath).toBe('docs/manual.md');

    await trashEntry(platform, root, 'docs/manual.md');
    expect(trashed.length).toBe(1);
    expect(trashed[0].endsWith('/docs/manual.md')).toBe(true);
  }));

  test('readWorkspaceImage validates PNG signature and blocks outside symlinks', () => inTemp(async dir => {
    const root = join(dir, 'proj');
    const outside = join(dir, 'outside');
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    await writeFile(join(root, 'pic.png'), pngBytes);
    await writeFile(join(root, 'fake.png'), 'not a png');
    await writeFile(join(outside, 'ext.png'), pngBytes);
    await symlink(join(outside, 'ext.png'), join(root, 'link.png'));

    const { platform } = wrappedNodePlatform();
    const img = must(await readWorkspaceImage(platform, root, 'pic.png'), 'workspace image');
    expect(img.mime).toBe('image/png');
    expect(img.dataUrl.startsWith('data:image/png;base64,')).toBe(true);

    expect(await readWorkspaceImage(platform, root, 'fake.png').catch(() => 'invalid')).toBe('invalid');
    await expect(readWorkspaceImage(platform, root, 'link.png')).rejects.toThrow();
  }));

  test('copyEntry deduplicates files, copies folders skipping credentials/symlinks, and blocks self-copy', () => inTemp(async dir => {
    const root = join(dir, 'proj');
    const outside = join(dir, 'outside');
    await mkdir(join(root, 'src', 'sub'), { recursive: true });
    await mkdir(join(root, 'target'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(root, 'app.js'), 'export const v = 1;');
    await writeFile(join(root, 'src', 'a.js'), 'a');
    await writeFile(join(root, 'src', 'sub', 'b.js'), 'b');
    await writeFile(join(root, 'src', '.env'), 'SECRET=1');
    await writeFile(join(outside, 'x.txt'), 'x');
    await symlink(join(outside, 'x.txt'), join(root, 'src', 'escape.txt'));

    const { platform } = wrappedNodePlatform();
    const copy1 = await copyEntry(platform, root, 'app.js', '');
    expect(copy1.relPath).toBe('app copy.js');
    const copy2 = await copyEntry(platform, root, 'app.js', '');
    expect(copy2.relPath).toBe('app copy 2.js');

    const movedCopy = await copyEntry(platform, root, 'app.js', 'target');
    expect(movedCopy.relPath).toBe('target/app.js');

    await expect(copyEntry(platform, root, 'src', 'src')).rejects.toThrow();
    await expect(copyEntry(platform, root, 'src', 'src/sub')).rejects.toThrow();

    const dirCopy = await copyEntry(platform, root, 'src', '');
    expect(dirCopy.relPath).toBe('src copy');
    expect(dirCopy.isDirectory).toBe(true);
    expect(dirCopy.skipped).toBe(2);

    const copiedList = await listDir(platform, root, 'src copy', { showHidden: true });
    expect(copiedList.entries.map(e => e.name)).toEqual(['sub', 'a.js']);
    const copiedSub = await listDir(platform, root, 'src copy/sub');
    expect(copiedSub.entries.map(e => e.name)).toEqual(['b.js']);
  }));
});
