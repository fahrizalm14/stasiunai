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

async function readArtifactData(platform: Platform, path: string): Promise<string> {
  const { base64, truncated } = await readBoundedFile(platform, path, MAX_IMAGE_BYTES);
  if (truncated) throw new Error('Ukuran artifact melebihi batas 10 MB.');
  return base64;
}

export async function readArtifactText(platform: Platform, filePath: unknown, scope: ArtifactScope): Promise<string> {
  const path = await checkedArtifactPath(platform, filePath, scope, { file: true });
  return decodeFileText(await readArtifactData(platform, path));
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
  const matches = IMAGE_SIGNATURES[mime];
  if (!matches || !matches(atob(base64.slice(0, 16)))) throw new Error('Isi file tidak sesuai dengan format gambar.');
  return `data:${mime};base64,${base64}`;
}
