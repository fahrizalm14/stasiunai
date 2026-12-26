import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { buildPromptWithAttachments, readAttachment, readImageAttachment } from '../../src/ui/attachments.js';
import { imagePathsFromSteps, splitUploadedImages } from '../../src/ui/message-images.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC'), c => c.charCodeAt(0));
const file = (name, bytes) => ({ name, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length), text: async () => 'teks' });

test('image uploads are checked by extension, size and magic bytes', async () => {
  expect((await readImageAttachment(file('a.png', PNG))).ok).toBe(true);
  expect((await readImageAttachment(file('a.png', new Uint8Array([1, 2, 3, 4])))).error).toContain('tidak sesuai');
  expect((await readImageAttachment(file('a.bmp', PNG))).error).toContain('tidak didukung');
  expect((await readImageAttachment({ ...file('big.png', PNG), size: 11 * 1024 * 1024 })).error).toContain('10 MB');
  expect((await readAttachment(file('catatan.txt', PNG))).attachment.kind).toBeUndefined();
  expect((await readAttachment(file('foto.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0])))).attachment.kind).toBe('image');
});

test('image attachments are written as real binary files and referenced in the prompt', () => withStoreDir(async dir => {
  const platform = createNodePlatform();
  const home = `${dir}/home`;
  await platform.fs.mkdirp(home);
  const fake = { ...platform, fs: { ...platform.fs, home: async () => home } };
  const { attachment } = await readImageAttachment(file('Foto Saya.png', PNG));
  const prompt = await buildPromptWithAttachments(fake, 'lihat ini', [attachment], false);
  const path = /Lampiran: (\S+)/.exec(prompt)[1];
  expect(path.startsWith(`${home}/.stasiunai/uploads/`)).toBe(true);
  expect(new Uint8Array(await readFile(path))).toEqual(PNG);
  const { text, paths } = splitUploadedImages(prompt);
  expect(text).toBe('lihat ini');
  expect(paths).toEqual([path]);
}));

test('chat image helpers only accept absolute image paths from file steps', () => {
  expect(imagePathsFromSteps([
    { kind: 'file', detail: '/a/b.png' }, { kind: 'file', detail: '/a/b.png' }, { kind: 'file', detail: 'rel.png' },
    { kind: 'command', detail: '/x.png' }, { kind: 'file', detail: '/a/doc.md' }, { kind: 'file', detail: '/a/c.JPG\nlain' },
  ])).toEqual(['/a/b.png']);
});
