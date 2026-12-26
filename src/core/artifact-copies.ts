import { isInsidePath } from './scoped-files.js';

export interface ImageCopyOptions {
  /** App-managed folders that hold copies. */
  copyRoots: string[];
  /** Returns '' for unreadable files. */
  digestOf: (path: string) => Promise<string>;
}

interface ImageCopyRow<T> {
  item: T;
  copy: boolean;
  digest: string;
}

/**
 * Keep one image row per content. A copy made by Codex or StasiunAI is hidden when the same bytes
 * already exist as a file the user owns, such as the project file. When no owned file exists, the
 * first copy with those bytes stays so the image is not lost. Non-image items are never changed.
 */
export async function hideDuplicateImageCopies<T extends { path: string; kind: string }>(
  items: T[],
  { copyRoots, digestOf }: ImageCopyOptions,
): Promise<T[]> {
  const rows: ImageCopyRow<T>[] = await Promise.all(items.map(async (item): Promise<ImageCopyRow<T>> => {
    if (item.kind !== 'image') return { item, copy: false, digest: '' };
    const copy = copyRoots.some(root => isInsidePath(root, item.path));
    return { item, copy, digest: await digestOf(item.path) };
  }));
  const owned = new Set(rows.filter(row => row.digest && !row.copy).map(row => row.digest));
  const kept = new Set<string>();
  return rows.filter(({ copy, digest }) => {
    if (!copy || !digest) return true;
    if (owned.has(digest) || kept.has(digest)) return false;
    kept.add(digest);
    return true;
  }).map(row => row.item);
}
