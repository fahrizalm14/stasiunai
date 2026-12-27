import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import { copyArchive, extractArchive, readArchive } from '../../src/core/mcpb/archive.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { zip, type ZipFile } from '../fixtures/mcp-apps/zip.js';
import { inTemp } from '../temp.js';

const platform = createNodePlatform();

/** Copy, check and unpack like the installer does. `area/files` is the only folder that may change. */
async function unpack(cwd: string, data: Uint8Array): Promise<string> {
  const area = join(cwd, 'area'), folder = join(area, 'files');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(cwd, 'source.mcpb'), data);
  await copyArchive(platform, join(cwd, 'source.mcpb'), join(area, 'copy'));
  const entries = await readArchive(platform, join(area, 'copy'));
  await extractArchive(platform, join(area, 'copy'), entries, folder);
  return folder;
}

describe('MCPB archive', () => {
  test('unpacks deflated, stored, large and executable files exactly', () => inTemp(async cwd => {
    const noise = randomBytes(700_000), repeated = Buffer.alloc(3_000_000, 'abc');
    const folder = await unpack(cwd, zip([
      { name: 'manifest.json', data: '{}' }, { name: 'server/' }, { name: 'server/noise.bin', data: noise }, { name: 'server/repeated.txt', data: repeated },
      { name: 'server/stored', data: noise, store: true }, { name: 'bin/tabél', data: '#!/bin/sh\n', mode: 0o100755 }, { name: 'empty' },
    ], 'a comment'));
    expect(readFileSync(join(folder, 'server/noise.bin')).equals(noise)).toBe(true);
    expect(readFileSync(join(folder, 'server/repeated.txt')).equals(repeated)).toBe(true);
    expect(readFileSync(join(folder, 'server/stored')).equals(noise)).toBe(true);
    expect(statSync(join(folder, 'bin/tabél')).mode & 0o777).toBe(0o755);
    expect(statSync(join(folder, 'manifest.json')).mode & 0o111).toBe(0);
    expect(statSync(join(folder, 'empty')).size).toBe(0);
  }));

  test('reads an archive made by another packer', () => inTemp(async cwd => {
    const file = new JSZip().file('manifest.json', '{"a":1}').file('server/index.js', 'x'.repeat(5000));
    const folder = await unpack(cwd, await file.generateAsync({ type: 'uint8array', compression: 'DEFLATE', streamFiles: true }));
    expect(readFileSync(join(folder, 'manifest.json'), 'utf8')).toBe('{"a":1}');
    expect(readFileSync(join(folder, 'server/index.js'), 'utf8')).toHaveLength(5000);
  }));

  const hostile: [string, ZipFile[]][] = [
    ['parent folder', [{ name: '../outside', data: 'x' }]],
    ['nested parent folder', [{ name: 'a/../../outside', data: 'x' }]],
    ['absolute path', [{ name: '/tmp/outside', data: 'x' }]],
    ['backslash path', [{ name: '..\\outside', data: 'x' }]],
    ['drive path', [{ name: 'C:/outside', data: 'x' }]],
    ['line break in a name', [{ name: 'a\nb', data: 'x' }]],
    ['symbolic link', [{ name: 'link', data: '../..', mode: 0o120777 }, { name: 'link/outside', data: 'x' }]],
    ['device', [{ name: 'device', mode: 0o060644 }]],
    ['names that differ only in case', [{ name: 'a', data: '1' }, { name: 'A', data: '2' }]],
    ['file used as a folder', [{ name: 'a', data: '1' }, { name: 'a/b', data: '2' }]],
    ['encrypted file', [{ name: 'a', data: '1', flags: 0x801 }]],
    ['too much content', [{ name: 'a', size: 400 * 1048576 }, { name: 'b', size: 400 * 1048576 }]],
  ];
  for (const [label, files] of hostile) {
    test('rejects before unpacking: ' + label, () => inTemp(async cwd => {
      expect(await unpack(cwd, zip(files)).catch(error => String(error))).toContain('Paket ditolak');
      expect(readdirSync(join(cwd, 'area/files'))).toEqual([]);
      expect(existsSync(join(cwd, 'outside')) || existsSync(join(cwd, 'area/outside')) || existsSync('/tmp/outside')).toBe(false);
    }));
  }

  const broken: [string, ZipFile[]][] = [
    ['wrong checksum', [{ name: 'a', data: 'hello', crc: 1 }]],
    ['content larger than declared', [{ name: 'a', data: 'x'.repeat(200_000), size: 10 }]],
    ['content smaller than declared', [{ name: 'a', data: 'x', size: 10 }]],
    ['other name in the file header', [{ name: 'a', localName: '../outside', data: 'x' }]],
  ];
  for (const [label, files] of broken) {
    test('rejects while unpacking: ' + label, () => inTemp(async cwd => {
      expect(await unpack(cwd, zip(files)).catch(error => String(error))).toContain('Paket ditolak');
      expect(readdirSync(join(cwd, 'area')).sort()).toEqual(['copy', 'files']);
      expect(readdirSync(cwd).sort()).toEqual(['area', 'source.mcpb']);
    }));
  }

  test('rejects truncated files, other formats and links to a package', () => inTemp(async cwd => {
    const whole = zip([{ name: 'a', data: randomBytes(5000) }]);
    for (const data of [whole.subarray(0, 3000), whole.subarray(100), Buffer.from('not an archive'), Buffer.alloc(0)]) {
      expect(await unpack(join(cwd, crypto.randomUUID()), data).catch(error => String(error))).toContain('Error');
    }
    writeFileSync(join(cwd, 'real'), whole);
    symlinkSync(join(cwd, 'real'), join(cwd, 'link'));
    await expect(copyArchive(platform, join(cwd, 'link'), join(cwd, 'copy'))).rejects.toThrow('tidak dapat dibaca');
  }));
});
