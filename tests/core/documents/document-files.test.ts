import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, chmod, symlink, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createNodePlatform } from '../../../src/platform/node.js';
import { readDocumentFile, saveDocumentFile, digestBytes, readImageFileBytes } from '../../../src/core/documents/document-files.js';
import { MAX_DOCUMENT_BYTES } from '../../../src/core/documents/document-kinds.js';
import { inTemp } from '../../temp.js';
import { fixtureBytes } from './libs.js';

describe('core/documents/document-files', () => {
  test('binary documents round-trip byte-for-byte and keep file permissions', () => inTemp(async root => {
    const platform = createNodePlatform();
    const original = await fixtureBytes('sample.xlsx');
    await writeFile(join(root, 'data.xlsx'), original);
    await chmod(join(root, 'data.xlsx'), 0o640);
    const read = await readDocumentFile(platform, root, 'data.xlsx');
    expect(read.kind).toBe('xlsx');
    expect(read.problem).toBeNull();
    expect(read.bytes).toEqual(original);
    expect(read.digest).toBe(await digestBytes(original));

    const changed = Uint8Array.from([...original.subarray(0, 10), 0, 255, 128, 13, 10]);
    const res = await saveDocumentFile(platform, root, 'data.xlsx', changed, { baseDigest: read.digest });
    expect(res.saved).toBe(true);
    expect(new Uint8Array(await readFile(join(root, 'data.xlsx')))).toEqual(changed);
    expect((await stat(join(root, 'data.xlsx'))).mode & 0o777).toBe(0o640);
    expect((await readdir(root)).filter(name => name.includes('stasiunai-tmp'))).toEqual([]);
  }));

  test('detects external changes before overwriting; force overwrites explicitly', () => inTemp(async root => {
    const platform = createNodePlatform();
    await writeFile(join(root, 'a.csv'), 'x,y\n');
    const read = await readDocumentFile(platform, root, 'a.csv');
    await writeFile(join(root, 'a.csv'), 'x,y\n1,2\n'); // another app edits the file
    const mine = new TextEncoder().encode('x,y\n9,9\n');
    const res = await saveDocumentFile(platform, root, 'a.csv', mine, { baseDigest: read.digest });
    expect(res).toMatchObject({ saved: false, conflict: true });
    expect(await readFile(join(root, 'a.csv'), 'utf8')).toBe('x,y\n1,2\n');
    const forced = await saveDocumentFile(platform, root, 'a.csv', mine, { baseDigest: read.digest, force: true });
    expect(forced.saved).toBe(true);
    expect(await readFile(join(root, 'a.csv'), 'utf8')).toBe('x,y\n9,9\n');
  }));

  test('a deleted file is a conflict, not a silent re-create', () => inTemp(async root => {
    const platform = createNodePlatform();
    await writeFile(join(root, 'gone.pdf'), await fixtureBytes('sample.pdf'));
    const read = await readDocumentFile(platform, root, 'gone.pdf');
    await Bun.$`rm ${join(root, 'gone.pdf')}`.quiet();
    const res = await saveDocumentFile(platform, root, 'gone.pdf', read.bytes, { baseDigest: read.digest });
    expect(res.conflict).toBe(true);
  }));

  test('a failing write leaves the original file untouched', () => inTemp(async root => {
    const base = createNodePlatform();
    await writeFile(join(root, 'keep.docx'), await fixtureBytes('sample.docx'));
    const read = await readDocumentFile(base, root, 'keep.docx');
    const platform: typeof base = {
      ...base,
      proc: {
        ...base.proc,
        run: (cmd, args, opts) => (opts?.input ? Promise.resolve({ stdout: '', stderr: 'disk penuh', code: 1, signal: null, truncated: false }) : base.proc.run(cmd, args, opts)),
      },
    };
    await expect(saveDocumentFile(platform, root, 'keep.docx', Uint8Array.from([1, 2, 3]), { baseDigest: read.digest })).rejects.toThrow('disk penuh');
    expect(new Uint8Array(await readFile(join(root, 'keep.docx')))).toEqual(new Uint8Array(read.bytes));
  }));

  test('stays inside the workspace and refuses credentials, symlinks, and existing targets for Save As', () => inTemp(async dir => {
    const platform = createNodePlatform();
    const root = join(dir, 'proj');
    await mkdir(root, { recursive: true });
    await writeFile(join(dir, 'outside.csv'), 'a\n');
    await symlink(join(dir, 'outside.csv'), join(root, 'link.csv'));
    await writeFile(join(root, 'ok.csv'), 'a\n');
    const bytes = new TextEncoder().encode('b\n');
    await expect(readDocumentFile(platform, root, '../outside.csv')).rejects.toThrow();
    await expect(readDocumentFile(platform, root, 'link.csv')).rejects.toThrow(/luar folder kerja/);
    await expect(saveDocumentFile(platform, root, '.env.csv', bytes)).rejects.toThrow(/kredensial/);
    await expect(saveDocumentFile(platform, root, 'ok.csv', bytes, { createOnly: true })).rejects.toThrow(/sudah ada/);
    await expect(saveDocumentFile(platform, root, 'notes.txt', bytes)).rejects.toThrow(/editor dokumen/);
    const created = await saveDocumentFile(platform, root, 'baru.csv', bytes, { createOnly: true });
    expect(created).toMatchObject({ saved: true, relPath: 'baru.csv' });
  }));

  test('reports oversize and corrupt files as problems instead of opening them', () => inTemp(async root => {
    const platform = createNodePlatform();
    await writeFile(join(root, 'big.csv'), Buffer.alloc(MAX_DOCUMENT_BYTES.csv + 1, 97));
    await writeFile(join(root, 'bad.pptx'), 'not a zip');
    expect((await readDocumentFile(platform, root, 'big.csv')).problem).toMatch(/terlalu besar/);
    expect((await readDocumentFile(platform, root, 'bad.pptx')).problem).toMatch(/rusak/);
  }));

  test('replacement images must be raster images', () => inTemp(async root => {
    const platform = createNodePlatform();
    await writeFile(join(root, 'a.png'), Uint8Array.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(root, 'a.txt'), 'x');
    expect((await readImageFileBytes(platform, join(root, 'a.png'))).length).toBe(4);
    await expect(readImageFileBytes(platform, join(root, 'a.txt'))).rejects.toThrow(/gambar/);
  }));
});
