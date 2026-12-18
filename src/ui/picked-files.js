// Turn paths chosen in the in-app file picker into File-like objects for readAttachment.
// Uses only the platform contract: proc.run for size and image bytes, fs.readText for text.

/** @param {string} path */
function baseName(path) {
  return String(path || '').split('/').filter(Boolean).pop() || 'lampiran';
}

/** @param {string} b64 */
function decodeBase64(b64) {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Size of a file in bytes via `/usr/bin/stat`.
 * @param {import('../platform/contract.js').Platform} platform
 * @param {string} path
 */
async function fileSize(platform, path) {
  const result = await platform.proc.run('/usr/bin/stat', ['-f', '%z', path]);
  const size = Number(String(result?.stdout ?? '').trim());
  if (result?.code !== 0 || !Number.isFinite(size)) throw new Error(`Ukuran file "${baseName(path)}" tidak dapat dibaca.`);
  return size;
}

/**
 * Build a File-like object for one picked path. Contents are read lazily, so
 * readAttachment can reject a file by size or type before anything is read.
 * @param {import('../platform/contract.js').Platform} platform
 * @param {string} path absolute path
 * @returns {Promise<{ name: string, size: number, type: string, text: () => Promise<string>, arrayBuffer: () => Promise<ArrayBuffer> }>}
 */
export async function pickedFile(platform, path) {
  const size = await fileSize(platform, path);
  return {
    name: baseName(path),
    size,
    type: '',
    text: () => platform.fs.readText(path),
    async arrayBuffer() {
      const result = await platform.proc.run('/usr/bin/base64', ['-i', path]);
      if (result?.code !== 0 || result?.truncated) throw new Error('read failed');
      return decodeBase64(String(result.stdout ?? '')).buffer;
    },
  };
}

/**
 * Build File-like objects for every picked path; a path that cannot be read
 * becomes an error message instead of failing the whole batch.
 * @param {import('../platform/contract.js').Platform} platform
 * @param {string[]} paths
 */
export async function pickedFiles(platform, paths) {
  /** @type {Awaited<ReturnType<typeof pickedFile>>[]} */
  const files = [];
  /** @type {string[]} */
  const errors = [];
  for (const path of paths) {
    try {
      files.push(await pickedFile(platform, path));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : `Gagal membaca "${baseName(path)}".`);
    }
  }
  return { files, errors };
}
