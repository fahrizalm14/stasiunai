import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { buildPromptWithAttachments, readAttachment, readImageAttachment, type AttachmentFileLike, type AttachmentResult } from '../../src/ui/attachments.js';

function isError(result: AttachmentResult): result is Extract<AttachmentResult, { ok: false }> {
  return !result.ok;
}
import { imagePathsFromSteps, splitUploadedImages } from '../../src/ui/message-images.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC'), c => c.charCodeAt(0));
const file = (name: string, bytes: Uint8Array): AttachmentFileLike => ({
  name,
  size: bytes.length,
  arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer,
  text: async () => 'teks',
});

test('image uploads are checked by extension, size and magic bytes', async () => {
  expect((await readImageAttachment(file('a.png', PNG))).ok).toBe(true);
  const badMagic = await readImageAttachment(file('a.png', new Uint8Array([1, 2, 3, 4])));
  expect(badMagic.ok).toBe(false);
  if (isError(badMagic)) expect(badMagic.error).toContain('tidak sesuai');
  const badExt = await readImageAttachment(file('a.bmp', PNG));
  expect(badExt.ok).toBe(false);
  if (isError(badExt)) expect(badExt.error).toContain('tidak didukung');
  const tooBig = await readImageAttachment({ ...file('big.png', PNG), size: 11 * 1024 * 1024 });
  expect(tooBig.ok).toBe(false);
  if (isError(tooBig)) expect(tooBig.error).toContain('10 MB');
  const textAtt = await readAttachment(file('catatan.txt', PNG));
  expect(textAtt.ok).toBe(true);
  if (textAtt.ok) expect(textAtt.attachment.kind).toBeUndefined();
  const jpgAtt = await readAttachment(file('foto.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0])));
  expect(jpgAtt.ok).toBe(true);
  if (jpgAtt.ok) expect(jpgAtt.attachment.kind).toBe('image');
});

test('image attachments are written as real binary files and referenced in the prompt', () => withStoreDir(async dir => {
  const platform = createNodePlatform();
  const home = `${dir}/home`;
  await platform.fs.mkdirp(home);
  const fake = { ...platform, fs: { ...platform.fs, home: async () => home } };
  const result = await readImageAttachment(file('Foto Saya.png', PNG));
  if (isError(result)) throw new Error(`Expected image attachment: ${result.error}`);
  const prompt = await buildPromptWithAttachments(fake, 'lihat ini', [result.attachment], false);
  const match = /Lampiran: (\S+)/.exec(prompt);
  if (!match) throw new Error(`Expected attachment path in prompt: ${prompt}`);
  const path = match[1];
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
