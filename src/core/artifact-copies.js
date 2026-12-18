import { isInsidePath } from './scoped-files.js';

/**
 * Keep one image row per content. A copy made by Codex or StasiunAI is hidden when the same bytes
 * already exist as a file the user owns, such as the project file. When no owned file exists, the
 * first copy with those bytes stays so the image is not lost. Non-image items are never changed.
 * @template {{ path: string, kind: string }} T
 * @param {T[]} items
 * @param {{ copyRoots: string[], digestOf: (path: string) => Promise<string> }} options
 *   `copyRoots` are the app-managed folders that hold copies; `digestOf` returns '' for unreadable files.
 * @returns {Promise<T[]>}
 */
export async function hideDuplicateImageCopies(items, { copyRoots, digestOf }) {
  const rows = await Promise.all(items.map(async item => {
    if (item.kind !== 'image') return { item, copy: false, digest: '' };
    const copy = copyRoots.some(root => isInsidePath(root, item.path));
    return { item, copy, digest: await digestOf(item.path) };
  }));
  const owned = new Set(rows.filter(row => row.digest && !row.copy).map(row => row.digest));
  const kept = new Set();
  return rows.filter(({ copy, digest }) => {
    if (!copy || !digest) return true;
    if (owned.has(digest) || kept.has(digest)) return false;
    kept.add(digest);
    return true;
  }).map(row => row.item);
}
