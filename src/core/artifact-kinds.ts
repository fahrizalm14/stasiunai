// Artifact kinds, item shapes, and file-name helpers shared by discovery and reading.

import { isCredentialPath } from './workspace-paths.js';

export type ArtifactKind = 'html' | 'markdown' | 'text' | 'svg' | 'image' | 'pdf' | 'document' | 'binary';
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

// Files that count as artifacts only when they are delivered explicitly. An ordinary source edit in a
// project must not turn into an artifact, so step detection and chat links keep using getArtifactKind.
const DELIVERED_TEXT = new Set((
  'json jsonc json5 jsonl ndjson geojson webmanifest map yaml yml toml ini cfg conf properties plist xml xsd xsl lock '
  + 'log diff patch rst adoc tex bib srt vtt ics vcf http rest '
  + 'sql prisma graphql gql proto js mjs cjs jsx ts mts cts tsx vue svelte astro css scss sass less '
  + 'py pyi ipynb rb php java kt kts gradle groovy scala swift m mm c h cc cpp cxx hpp hh cs fs fsx go rs zig nim '
  + 'dart lua pl pm r jl ex exs erl hs clj cljs ml sol asm s wat vim '
  + 'sh bash zsh fish ps1 bat cmd tf hcl nix cmake mk dockerfile ejs hbs mustache liquid njk pug'
).split(' '));
const DELIVERED_BINARY = new Set((
  'zip tar gz tgz bz2 tbz2 xz txz zst 7z rar jar war apk aab ipa dmg pkg deb rpm exe msi whl gem crate nupkg vsix '
  + 'sqlite sqlite3 db parquet wasm bin so dylib dll o a class pyc '
  + 'ico icns bmp tiff avif heic psd ai sketch fig ttf otf woff woff2 mp3 wav ogg m4a mp4 mov webm '
  + 'doc ppt odt ods odp rtf epub'
).split(' '));
const DELIVERED_NAMES = new Set([
  'dockerfile', 'containerfile', 'makefile', 'justfile', 'procfile', 'gemfile', 'rakefile', 'jenkinsfile', 'vagrantfile',
  'license', 'readme', 'changelog', 'gitignore', 'gitattributes', 'dockerignore', 'editorconfig', 'prettierrc',
  'eslintrc', 'nvmrc',
]);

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

/** Name to look up in DELIVERED_NAMES: no leading dot, and no `<uuid>-<version>-` prefix of a saved copy. */
function plainName(filePath: string): string {
  return basename(filePath).toLowerCase().replace(/^[0-9a-f-]{36}-\d+-/, '').replace(/^\./, '');
}

/** Kind of a file delivered on purpose, including code, data, and archives. Credential files never qualify. */
export function getDeliveryKind(filePath: unknown): ArtifactKind | null {
  if (typeof filePath !== 'string' || isCredentialPath(filePath)) return null;
  const known = getArtifactKind(filePath);
  if (known) return known;
  const ext = extOf(filePath).slice(1);
  if (DELIVERED_TEXT.has(ext) || DELIVERED_NAMES.has(plainName(filePath))) return 'text';
  return DELIVERED_BINARY.has(ext) ? 'binary' : null;
}

/** Short type label for lists: the extension when the kind alone says too little. */
export function artifactTypeLabel(filePath: string, kind: ArtifactKind): string {
  return ((kind === 'text' || kind === 'binary') && extOf(filePath).slice(1) || kind).toUpperCase();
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
