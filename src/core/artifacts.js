// Artifact discovery, path validation, version snapshotting, and safe image loading.

import { checkedArtifactPath, isAllowedArtifactPath, normalizePath, resolveArtifactPath, snapshotDirectory } from './artifact-paths.js';
import { decodeFileText, readBoundedFile } from './scoped-files.js';

export { checkedArtifactPath, isAllowedArtifactPath, normalizePath, resolveArtifactPath, validateLocalPreviewUrl } from './artifact-paths.js';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;


/** @typedef {'html'|'markdown'|'svg'|'image'|'pdf'} ArtifactKind */
/** @typedef {{ path: string, name: string, kind: ArtifactKind, source: 'step'|'antigravity' }} ArtifactItem */

/** @type {Record<string, ArtifactKind>} */
export const ARTIFACT_EXTENSIONS = {
  '.html': 'html',
  '.htm': 'html',
  '.md': 'markdown',
  '.svg': 'svg',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.pdf': 'pdf',
};

/** @type {Record<string, string>} */
const IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const IMAGE_SIGNATURES = {
  'image/png': header => header.startsWith('\x89PNG\r\n\x1a\n'),
  'image/jpeg': header => header.startsWith('\xff\xd8\xff'),
  'image/gif': header => header.startsWith('GIF87a') || header.startsWith('GIF89a'),
  'image/webp': header => header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP',
};

const TEXT_KINDS = new Set(['html', 'markdown', 'svg']);

/**
 * Extract lowercase file extension including leading dot.
 * @param {string} filePath
 * @returns {string}
 */
function extOf(filePath) {
  if (typeof filePath !== 'string') return '';
  const base = filePath.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/**
 * Determine artifact kind from file extension, or null if unsupported.
 * @param {string} filePath
 * @returns {ArtifactKind | null}
 */
export function getArtifactKind(filePath) {
  return ARTIFACT_EXTENSIONS[extOf(filePath)] ?? null;
}

/**
 * Return true if filePath has a supported artifact extension.
 * @param {string} filePath
 * @returns {boolean}
 */
export function isArtifactPath(filePath) {
  return getArtifactKind(filePath) !== null;
}

/**
 * Return MIME type for a raster image path, or null.
 * @param {string} filePath
 * @returns {string | null}
 */
export function getImageMime(filePath) {
  return IMAGE_MIMES[extOf(filePath)] ?? null;
}

/**
 * Return true if the artifact kind is text-based and eligible for version snapshots.
 * @param {ArtifactKind | null} kind
 * @returns {boolean}
 */
export function isTextArtifactKind(kind) {
  return Boolean(kind && TEXT_KINDS.has(kind));
}

/**
 * Produce a safe filesystem component name from a file path or ID.
 * @param {string} filePath
 * @returns {string}
 */
export function safeArtifactName(filePath) {
  const base = String(filePath || '').split('/').pop() || '';
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '');
  return cleaned.slice(0, 200) || 'artifact';
}

/**
 * Build a versioned snapshot filename: `<n>-<safe-name>`.
 * @param {number} version
 * @param {string} filePath
 * @returns {string}
 */
export function versionedFilename(version, filePath) {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Versi artifact tidak valid.');
  return `${version}-${safeArtifactName(filePath)}`;
}

/**
 * Extract candidate file paths from an agent step's detail/title.
 * @param {any} detail
 * @returns {string[]}
 */
function extractPathsFromDetail(detail) {
  /** @type {string[]} */
  const out = [];
  const visit = (val) => {
    if (!val) return;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) return;
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          visit(JSON.parse(trimmed));
          return;
        } catch {
          // Fall through to plain text extraction
        }
      }
      if (!trimmed.includes('\n') && isArtifactPath(trimmed)) {
        out.push(trimmed);
      } else {
        const matches = trimmed.match(/(?:~\/|\/|[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._\/-]+\.(?:html|htm|md|svg|png|jpe?g|gif|webp|pdf)\b/gi);
        if (matches) out.push(...matches);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) visit(item);
      return;
    }
    if (typeof val === 'object') {
      for (const key of ['file_path', 'path', 'TargetFile', 'AbsolutePath', 'Path', 'file']) {
        if (typeof val[key] === 'string') out.push(val[key]);
      }
      if (Array.isArray(val.changes)) visit(val.changes);
    }
  };
  visit(detail);
  return out;
}

/**
 * Extract allowed artifact items from `kind: 'file'` steps in conversation messages.
 * @param {import('../ui/state.js').ChatMessage[]} messages
 * @param {{ cwd?: string, home?: string }} scope
 * @returns {ArtifactItem[]}
 */
export function extractStepArtifacts(messages, { cwd = '', home = '' } = {}) {
  const seen = new Set();
  /** @type {ArtifactItem[]} */
  const items = [];

  for (const msg of messages || []) {
    for (const step of msg.steps || []) {
      if (step?.kind !== 'file') continue;
      const candidates = [
        ...extractPathsFromDetail(step.detail),
        ...extractPathsFromDetail(step.title),
      ];
      for (const raw of candidates) {
        const abs = resolveArtifactPath(raw, cwd, home);
        if (!abs || seen.has(abs)) continue;
        const kind = getArtifactKind(abs);
        if (!kind || !isAllowedArtifactPath(abs, { cwd, home })) continue;
        seen.add(abs);
        items.push({
          path: abs,
          name: abs.split('/').pop() || abs,
          kind,
          source: 'step',
        });
      }
    }
  }
  return items;
}

/**
 * List top-level artifact files in ~/.gemini/antigravity/brain/<sessionId>/ (ignoring dot-entries and scratch).
 * @param {import('../platform/contract.js').Platform} platform
 * @param {{ sessionId: string, home: string }} opts
 * @returns {Promise<ArtifactItem[]>}
 */
export async function listAntigravityArtifacts(platform, { sessionId, home }) {
  if (!sessionId || !home) return [];
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(sessionId)) return [];

  const dir = `${normalizePath(home)}/.gemini/antigravity/brain/${sessionId}`;
  let entries;
  try {
    entries = await platform.fs.list(await checkedArtifactPath(platform, dir, { home }));
  } catch {
    return [];
  }

  /** @type {ArtifactItem[]} */
  const items = [];
  for (const entry of entries || []) {
    if (!entry?.isFile || entry.isSymbolicLink) continue;
    if (!entry.name || entry.name.startsWith('.') || /[/\0\r\n]/.test(entry.name) || entry.name === 'scratch') continue;
    const kind = getArtifactKind(entry.name);
    if (!kind) continue;
    items.push({
      path: `${dir}/${entry.name}`,
      name: entry.name,
      kind,
      source: 'antigravity',
    });
  }
  return items;
}

/**
 * Collect all artifacts for a conversation (from file steps and Antigravity brain folder).
 * @param {import('../platform/contract.js').Platform} platform
 * @param {import('../ui/state.js').Conversation} conv
 * @returns {Promise<{ home: string, cwd: string, items: ArtifactItem[] }>}
 */
export async function collectConversationArtifacts(platform, conv) {
  const home = normalizePath(await platform.fs.home());
  const cwd = normalizePath(conv?.cwd || home, home);
  const stepItems = extractStepArtifacts(conv?.messages || [], { cwd, home });
  const agySession = conv?.sessions?.agy;
  const agyItems = agySession
    ? await listAntigravityArtifacts(platform, { sessionId: agySession, home })
    : [];

  const seen = new Set();
  /** @type {ArtifactItem[]} */
  const items = [];
  for (const item of [...stepItems, ...agyItems]) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    items.push(item);
  }
  return { home, cwd, items };
}

/**
 * Snapshot a text artifact to ~/.stasiunai/artifacts/<conversationId>/<version>-<safe-name>.
 * Binary artifacts skip copying and return snapshotPath: null.
 * @param {import('../platform/contract.js').Platform} platform
 * @param {{ conversationId: string, filePath: string, version: number, cwd: string, home: string, previousContent?: string }} opts
 * @returns {Promise<{ version: number, snapshotPath: string | null, binary: boolean, content?: string } | null>}
 */
export async function snapshotArtifactVersion(platform, { conversationId, filePath, version, cwd, home, previousContent }) {
  const scope = { cwd, home };
  if (!isTextArtifactKind(getArtifactKind(filePath))) {
    await checkedArtifactPath(platform, filePath, scope, { file: true });
    return { version, snapshotPath: null, binary: true };
  }
  const filename = versionedFilename(version, filePath);
  const content = decodeFileText(await readArtifactData(platform, filePath, scope));
  if (content === previousContent) return null;
  const dir = await snapshotDirectory(platform, home, safeArtifactName(conversationId));
  const snapshotPath = `${dir}/${filename}`;
  // Rename replaces the directory entry even if an old snapshot is a link.
  const tmp = `${dir}/.${crypto.randomUUID()}.tmp`;
  await platform.fs.writeText(tmp, content);
  await platform.fs.rename(tmp, snapshotPath);
  return { version, snapshotPath, binary: false, content };
}

async function readArtifactData(platform, filePath, scope) {
  const path = await checkedArtifactPath(platform, filePath, scope, { file: true });
  const { base64, truncated } = await readBoundedFile(platform, path, MAX_IMAGE_BYTES);
  if (truncated) throw new Error('Ukuran artifact melebihi batas 10 MB.');
  return base64;
}

export async function readArtifactText(platform, filePath, scope) {
  return decodeFileText(await readArtifactData(platform, filePath, scope));
}

/** Read a supported raster image into a data URL. */
export async function readImageDataUrl(platform, filePath, scope) {
  const mime = getImageMime(filePath);
  if (!mime) throw new Error('Format gambar tidak didukung.');
  const base64 = await readArtifactData(platform, filePath, scope);
  if (!IMAGE_SIGNATURES[mime](atob(base64.slice(0, 16)))) throw new Error('Isi file tidak sesuai dengan format gambar.');
  return `data:${mime};base64,${base64}`;
}
