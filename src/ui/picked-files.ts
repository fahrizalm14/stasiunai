// Turn paths chosen in the in-app file picker into File-like objects for readAttachment.
// Uses only the platform contract: proc.run for size and image bytes, fs.readText for text.

import type { Platform } from '../platform/contract.js';

export interface PickedFile {
  name: string;
  size: number;
  type: string;
  text: () => Promise<string>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export interface PickedFilesResult {
  files: PickedFile[];
  errors: string[];
}

function baseName(path: string): string {
  return String(path || '').split('/').filter(Boolean).pop() || 'lampiran';
}

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Size of a file in bytes via `/usr/bin/stat`.
 */
async function fileSize(platform: Platform, path: string): Promise<number> {
  const result = await platform.proc.run('/usr/bin/stat', ['-f', '%z', path]);
  const size = Number(String(result?.stdout ?? '').trim());
  if (result?.code !== 0 || !Number.isFinite(size)) throw new Error(`Ukuran file "${baseName(path)}" tidak dapat dibaca.`);
  return size;
}

/**
 * Build a File-like object for one picked path. Contents are read lazily, so
 * readAttachment can reject a file by size or type before anything is read.
 * @param path absolute path
 */
export async function pickedFile(platform: Platform, path: string): Promise<PickedFile> {
  const size = await fileSize(platform, path);
  return {
    name: baseName(path),
    size,
    type: '',
    text: () => platform.fs.readText(path),
    async arrayBuffer() {
      const result = await platform.proc.run('/usr/bin/base64', ['-i', path]);
      if (result?.code !== 0 || result?.truncated) throw new Error('read failed');
      // The bytes come from `new Uint8Array(length)`, so the backing buffer is a plain ArrayBuffer.
      return decodeBase64(String(result.stdout ?? '')).buffer as ArrayBuffer;
    },
  };
}

/**
 * Build File-like objects for every picked path; a path that cannot be read
 * becomes an error message instead of failing the whole batch.
 */
export async function pickedFiles(platform: Platform, paths: string[]): Promise<PickedFilesResult> {
  const files: PickedFile[] = [];
  const errors: string[] = [];
  for (const path of paths) {
    try {
      files.push(await pickedFile(platform, path));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : `Gagal membaca "${baseName(path)}".`);
    }
  }
  return { files, errors };
}
