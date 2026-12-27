// Versioned copies of binary artifacts. Bytes are never loaded into the app: size, hash, and copy run as processes.

import type { Platform } from '../platform/contract.js';

/** Binary artifacts above this size are recorded without a copy. */
export const MAX_BINARY_VERSION_BYTES = 25 * 1024 * 1024;

async function output(platform: Platform, command: string, args: string[]): Promise<string> {
  const result = await platform.proc.run(command, args, { timeout: 30000 });
  if (result.code !== 0) throw new Error('File artifact tidak dapat disalin.');
  return result.stdout.trim();
}

async function fileSize(platform: Platform, path: string): Promise<number> {
  const size = Number.parseInt(await output(platform, '/usr/bin/wc', ['-c', '--', path]), 10);
  if (!Number.isSafeInteger(size)) throw new Error('Ukuran file artifact tidak terbaca.');
  return size;
}

async function fileDigest(platform: Platform, path: string): Promise<string> {
  const digest = (await output(platform, '/usr/bin/shasum', ['-a', '256', '--', path])).match(/[0-9a-f]{64}/)?.[0];
  if (!digest) throw new Error('Hash file artifact tidak terbaca.');
  return digest;
}

async function discard(platform: Platform, path: string): Promise<void> {
  await platform.proc.run('/bin/rm', ['-f', '--', path]).catch(() => {});
}

/**
 * Copy a checked source file into the snapshot folder.
 * Returns null when the content is unchanged, and 'reference' when the file is too large to keep.
 */
export async function copyBinaryVersion(platform: Platform, source: string, { directory, filename, previousDigest }: {
  directory: () => Promise<string>;
  filename: string;
  previousDigest?: string;
}): Promise<{ snapshotPath: string | null; digest: string } | null> {
  const reference = { snapshotPath: null, digest: 'reference' };
  if (await fileSize(platform, source) > MAX_BINARY_VERSION_BYTES) return previousDigest === 'reference' ? null : reference;
  if (previousDigest && await fileDigest(platform, source) === previousDigest) return null;
  const dir = await directory();
  const tmp = `${dir}/.${crypto.randomUUID()}.tmp`;
  try {
    await output(platform, '/bin/cp', ['--', source, tmp]);
    // Hash the copy: the source may change while the turn's files are being recorded.
    const digest = await fileDigest(platform, tmp);
    if (digest === previousDigest) return null;
    const snapshotPath = `${dir}/${crypto.randomUUID()}-${filename}`;
    await platform.fs.rename(tmp, snapshotPath);
    return { snapshotPath, digest };
  } finally {
    await discard(platform, tmp);
  }
}
