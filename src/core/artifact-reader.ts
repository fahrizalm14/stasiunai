// Bounded, signature-checked reads of artifact files and raster images.

import type { Platform } from '../platform/contract.js';
import { checkedArtifactPath, type ArtifactScope } from './artifact-paths.js';
import { decodeFileText, readBoundedFile } from './scoped-files.js';
import { getImageMime } from './artifact-kinds.js';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_SIGNATURES: Readonly<Record<string, (header: string) => boolean>> = {
  'image/png': header => header.startsWith('\x89PNG\r\n\x1a\n'),
  'image/jpeg': header => header.startsWith('\xff\xd8\xff'),
  'image/gif': header => header.startsWith('GIF87a') || header.startsWith('GIF89a'),
  'image/webp': header => header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP',
};

export class ArtifactTooLargeError extends Error {
  constructor() {
    super('Ukuran artifact melebihi batas 10 MB.');
  }
}

async function readArtifactData(platform: Platform, path: string): Promise<string> {
  const { base64, truncated } = await readBoundedFile(platform, path, MAX_IMAGE_BYTES);
  if (truncated) throw new ArtifactTooLargeError();
  return base64;
}

export async function readArtifactText(platform: Platform, filePath: unknown, scope: ArtifactScope): Promise<string> {
  const path = await checkedArtifactPath(platform, filePath, scope, { file: true });
  return decodeFileText(await readArtifactData(platform, path));
}

/** Text above this size is shown as a plain-text beginning until the user asks for a full render. */
export const LARGE_TEXT_BYTES = 300 * 1024;
export const PREVIEW_HEAD_BYTES = 100 * 1024;

export type ArtifactTextPreview =
  | { oversize: false, text: string, bytes: number }
  /** Above the read limit: only the beginning is available. */
  | { oversize: true, head: string };

export async function readArtifactTextPreview(platform: Platform, filePath: unknown, scope: ArtifactScope): Promise<ArtifactTextPreview> {
  const path = await checkedArtifactPath(platform, filePath, scope, { file: true });
  const { base64, truncated } = await readBoundedFile(platform, path, MAX_IMAGE_BYTES);
  if (truncated) {
    const head = await readBoundedFile(platform, path, PREVIEW_HEAD_BYTES, { clip: true });
    return { oversize: true, head: decodeFileText(head.base64) };
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return { oversize: false, text: decodeFileText(base64), bytes: base64.length / 4 * 3 - padding };
}

/** Read a supported raster image into a data URL. */
export async function readImageDataUrl(platform: Platform, filePath: unknown, scope: ArtifactScope): Promise<string> {
  const mime = getImageMime(filePath);
  if (!mime) throw new Error('Format gambar tidak didukung.');
  const path = await checkedArtifactPath(platform, filePath, scope, { file: true });
  return readRasterImageDataUrl(platform, path, mime);
}

/** Read a bounded, signature-checked raster image from a previously validated path. */
export async function readRasterImageDataUrl(platform: Platform, path: string, mime: string | null = getImageMime(path)): Promise<string> {
  if (!mime) throw new Error('Format gambar tidak didukung.');
  const base64 = await readArtifactData(platform, path);
  checkImageSignature(base64, mime);
  return `data:${mime};base64,${base64}`;
}

function checkImageSignature(base64: string, mime: string): void {
  const matches = IMAGE_SIGNATURES[mime];
  if (!matches || !matches(atob(base64.slice(0, 16)))) throw new Error('Isi file tidak sesuai dengan format gambar.');
}

/** Read bytes from a canonical path already checked by the caller. */
export async function readArtifactBytes(platform: Platform, path: string, imageMime?: string | null): Promise<Uint8Array<ArrayBuffer>> {
  const base64 = await readArtifactData(platform, path);
  if (imageMime) checkImageSignature(base64, imageMime);
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
}
