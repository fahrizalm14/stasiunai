// Artifact kinds, item shapes, and file-name helpers shared by discovery and reading.

export type ArtifactKind = 'html' | 'markdown' | 'text' | 'svg' | 'image' | 'pdf' | 'document';
export type ArtifactSource = 'step' | 'antigravity' | 'codex' | 'upload';

export interface ArtifactItem {
  path: string;
  name: string;
  kind: ArtifactKind;
  source: ArtifactSource;
  projectRoot?: string;
}
export const ARTIFACT_EXTENSIONS: Readonly<Record<string, ArtifactKind>> = {
  '.html': 'html',
  '.htm': 'html',
  '.md': 'markdown',
  '.txt': 'text',
  '.csv': 'text',
  '.tsv': 'text',
  '.svg': 'svg',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.pdf': 'pdf',
  '.xlsx': 'document',
  '.xls': 'document',
  '.docx': 'document',
  '.pptx': 'document',
};

const IMAGE_MIMES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const TEXT_KINDS: ReadonlySet<string> = new Set(['html', 'markdown', 'text', 'svg']);

/** Last path segment, or the whole path when the segment is empty. */
export function basename(path: string): string {
  return path.split('/').pop() || path;
}

/** Extract lowercase file extension including leading dot. */
function extOf(filePath: unknown): string {
  if (typeof filePath !== 'string') return '';
  const base = filePath.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/** Determine artifact kind from file extension, or null if unsupported. */
export function getArtifactKind(filePath: unknown): ArtifactKind | null {
  return ARTIFACT_EXTENSIONS[extOf(filePath)] ?? null;
}

/** Return true if filePath has a supported artifact extension. */
export function isArtifactPath(filePath: unknown): boolean {
  return getArtifactKind(filePath) !== null;
}

/** Return MIME type for a raster image path, or null. */
export function getImageMime(filePath: unknown): string | null {
  return IMAGE_MIMES[extOf(filePath)] ?? null;
}

/** Return true if the artifact kind is text-based and eligible for version snapshots. */
export function isTextArtifactKind(kind: ArtifactKind | null | undefined): boolean {
  return Boolean(kind && TEXT_KINDS.has(kind));
}

/** Produce a safe filesystem component name from a file path or ID. */
export function safeArtifactName(filePath: unknown): string {
  const base = String(filePath || '').split('/').pop() || '';
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '');
  return cleaned.slice(0, 200) || 'artifact';
}

/** Build a versioned snapshot filename: `<n>-<safe-name>`. */
export function versionedFilename(version: number, filePath: unknown): string {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Versi artifact tidak valid.');
  return `${version}-${safeArtifactName(filePath)}`;
}
