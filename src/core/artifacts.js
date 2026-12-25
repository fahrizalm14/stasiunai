// Artifact discovery, path validation, version snapshotting, and safe image loading.

import { BRAIN_DIR, CODEX_IMAGES_DIR, LEGACY_BRAIN_DIR, SNAPSHOT_DIR, UPLOADS_DIR, checkedArtifactPath, isAllowedArtifactPath, normalizePath, resolveArtifactPath, snapshotDirectory } from './artifact-paths.js';
import { hideDuplicateImageCopies } from './artifact-copies.js';
import { documentKindForPath } from './documents/document-kinds.js';
import { decodeFileText, isInsidePath, readBoundedFile, realPath } from './scoped-files.js';
import { splitUploadedImages } from './uploaded-images.js';

export { checkedArtifactPath, isAllowedArtifactPath, normalizePath, resolveArtifactPath } from './artifact-paths.js';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;


/** @typedef {'html'|'markdown'|'text'|'svg'|'image'|'pdf'|'document'} ArtifactKind */
/** @typedef {{ path: string, name: string, kind: ArtifactKind, source: 'step'|'antigravity'|'codex'|'upload', projectRoot?: string }} ArtifactItem */

/** @type {Record<string, ArtifactKind>} */
export const ARTIFACT_EXTENSIONS = {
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

const TEXT_KINDS = new Set(['html', 'markdown', 'text', 'svg']);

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
        const matches = trimmed.match(/(?:~\/|\/|[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._\/-]+\.(?:html|htm|md|svg|png|jpe?g|gif|webp|pdf|csv|tsv|xlsx|xls|docx|pptx)\b/gi);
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
 * Absolute path of the artifact a single file step refers to (first allowed one), or ''.
 * @param {{ kind?: string, detail?: unknown, title?: unknown }} step
 * @param {{ cwd?: string, home?: string, projectRoot?: string, outputRoot?: string }} scope
 * @returns {string}
 */
export function artifactPathForStep(step, scope) {
  return extractStepArtifacts(/** @type {any} */ ([{ steps: [step] }]), scope)[0]?.path ?? '';
}

/**
 * Extract allowed artifact items from `kind: 'file'` steps in conversation messages.
 * @param {import('../ui/state.js').ChatMessage[]} messages
 * @param {{ cwd?: string, home?: string, projectRoot?: string }} scope
 * @returns {ArtifactItem[]}
 */
export function extractStepArtifacts(messages, { cwd = '', home = '', projectRoot = '' } = {}) {
  const seen = new Set();
  /** @type {ArtifactItem[]} */
  const items = [];

  for (const msg of messages || []) {
    for (const step of msg.steps || []) {
      if (step?.kind !== 'file') continue;
      const candidates = [
        step.info?.path,
        ...(step.info?.files ?? []).map(file => file.path),
        ...extractPathsFromDetail(step.detail),
        ...extractPathsFromDetail(step.title),
      ];
      for (const raw of candidates) {
        const abs = resolveArtifactPath(raw, cwd, home);
        if (!abs || seen.has(abs)) continue;
        const kind = getArtifactKind(abs);
        if (!kind || !isAllowedArtifactPath(abs, { cwd, home, projectRoot })) continue;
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

/** Only an explicit delivery line can register a file mentioned in assistant text. */
function reportedArtifactPaths(text) {
  return [...String(text ?? '').matchAll(/^Artefak:[ \t]+(`?)(\/[^\r\n\0`]+)\1[ \t]*$/gim)]
    .map(match => match[2].trim());
}

/**
 * List top-level files of one agent-owned folder (dot-entries, scratch and symlinks are skipped).
 * @param {import('../platform/contract.js').Platform} platform
 * @param {string} dir Absolute folder under an allowed root.
 * @param {string} home
 * @param {'antigravity'|'codex'} source
 * @param {{ imagesOnly?: boolean }} [options]
 * @returns {Promise<ArtifactItem[]>}
 */
async function listAgentFolder(platform, dir, home, source, { imagesOnly = false } = {}) {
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
    if (!kind || kind === 'text' || (imagesOnly && kind !== 'image')) continue;
    items.push({ path: `${dir}/${entry.name}`, name: entry.name, kind, source });
  }
  return items;
}

const SESSION_ID = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/;

/**
 * List top-level artifact files in the Antigravity brain folder for one conversation.
 * @param {import('../platform/contract.js').Platform} platform
 * @param {{ sessionId: string, home: string }} opts
 * @returns {Promise<ArtifactItem[]>}
 */
export async function listAntigravityArtifacts(platform, { sessionId, home }) {
  if (!sessionId || !home || typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return [];
  const root = normalizePath(home);
  for (const base of [BRAIN_DIR, LEGACY_BRAIN_DIR]) {
    const items = await listAgentFolder(platform, `${root}/${base}/${sessionId}`, root, 'antigravity');
    if (items.length) return items;
  }
  return [];
}

/**
 * List images generated by Codex's built-in image tool for one thread.
 * @param {import('../platform/contract.js').Platform} platform
 * @param {{ sessionId: string, home: string }} opts
 * @returns {Promise<ArtifactItem[]>}
 */
export async function listCodexImages(platform, { sessionId, home }) {
  if (!sessionId || !home || typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return [];
  const root = normalizePath(home);
  return listAgentFolder(platform, `${root}/${CODEX_IMAGES_DIR}/${sessionId}`, root, 'codex', { imagesOnly: true });
}

/**
 * Images an agent session has produced in its own output folder (empty for agents without one).
 * @param {import('../platform/contract.js').Platform} platform
 * @param {{ agent: string, sessionId?: string|null, home: string }} opts
 * @returns {Promise<ArtifactItem[]>}
 */
export async function listSessionImages(platform, { agent, sessionId, home }) {
  if (!sessionId) return [];
  const items = agent === 'codex' ? await listCodexImages(platform, { sessionId, home })
    : agent === 'agy' ? await listAntigravityArtifacts(platform, { sessionId, home }) : [];
  return items.filter(item => item.kind === 'image');
}

/**
 * Files the agent named in `Artefak:` lines that exist inside an allowed folder.
 * @param {import('../platform/contract.js').Platform} platform
 * @param {string} text
 * @param {{ cwd?: string, home?: string, projectRoot?: string, outputRoot?: string }} scope
 */
export async function collectReportedArtifacts(platform, text, { cwd, home, projectRoot = '', outputRoot = '' }) {
  const reported = [];
  const scope = { cwd, home, projectRoot };
  for (const path of new Set(reportedArtifactPaths(text).slice(-100))) {
    if (!getArtifactKind(path) || !isAllowedArtifactPath(path, scope)
      || (outputRoot && !isInsidePath(outputRoot, normalizePath(path)))) continue;
    try {
      if (!await platform.fs.exists(path)) continue;
      const canonical = await checkedArtifactPath(platform, path, scope, { file: true });
      if (outputRoot && canonical !== normalizePath(path)) continue;
      if (getArtifactKind(canonical) === getArtifactKind(path)) {
        reported.push({ path: normalizePath(path), name: path.split('/').at(-1), kind: getArtifactKind(path), source: 'step' });
      }
    } catch { /* A report is a hint until the filesystem confirms it. */ }
  }
  return reported;
}

/**
 * Documents the agent reported anywhere on disk. They are only listed here: opening one outside the chat's
 * folders asks the user first.
 */
async function collectReportedDocuments(platform, messages) {
  const text = messages.filter(message => message.role === 'assistant' && message.status === 'done')
    .map(message => String(message.text ?? '').slice(message.answerOffset ?? 0)).join('\n');
  const found = [];
  for (const raw of new Set(reportedArtifactPaths(text).slice(-100))) {
    const path = normalizePath(raw);
    const kind = getArtifactKind(path);
    if (!kind || !documentKindForPath(path)) continue;
    const canonical = await realPath(platform, path, { file: true }).catch(() => '');
    if (getArtifactKind(canonical) === kind) found.push({ path, name: path.split('/').at(-1), kind, source: 'step' });
  }
  return found;
}

/**
 * Collect artifacts from file steps, attachments, and agent output folders.
 * @param {import('../platform/contract.js').Platform} platform
 * @param {import('../ui/state.js').Conversation} conv
 * @param {{ projectRoot?: string }} [options] Absolute project folder of the conversation, if any.
 * @returns {Promise<{ home: string, cwd: string, items: ArtifactItem[] }>}
 */
export async function collectConversationArtifacts(platform, conv, { projectRoot = '' } = {}) {
  const home = normalizePath(await platform.fs.home());
  const cwd = normalizePath(conv?.cwd || home, home);
  const project = normalizePath(projectRoot, home);
  const messages = conv?.messages || [];
  const legacy = messages.filter(message => !message.managedArtifacts);
  const hasManagedTurns = legacy.length !== messages.length;
  const stepItems = extractStepArtifacts(legacy, { cwd, home, projectRoot: project });
  const outputRoot = `${home}/${SNAPSHOT_DIR}/${safeArtifactName(conv?.id)}/output`;
  const outputs = messages.filter(message => message.managedArtifacts).flatMap(message =>
    (message.steps ?? []).filter(step => step.output && step.kind === 'file' && typeof step.detail === 'string')
      .map(step => `Artefak: ${step.detail}`)).join('\n');
  const managed = outputs ? await collectReportedArtifacts(platform, outputs, { home, outputRoot }) : [];
  const reported = await collectReportedArtifacts(platform,
    legacy.filter(message => message.role === 'assistant').map(message => message.text).join('\n'), { cwd, home, projectRoot: project });
  const documents = await collectReportedDocuments(platform, messages);
  const uploadsRoot = `${home}/${UPLOADS_DIR}`;
  const uploads = messages.filter(message => message.role === 'user')
    .flatMap(message => splitUploadedImages(message.text).paths)
    .filter(path => normalizePath(path) === path && isInsidePath(uploadsRoot, path))
    .map(path => ({ path, name: path.split('/').at(-1), kind: 'image', source: 'upload' }));
  const agySession = !hasManagedTurns && conv?.sessions?.agy;
  const agyItems = agySession
    ? await listAntigravityArtifacts(platform, { sessionId: agySession, home })
    : [];
  const codexSession = !hasManagedTurns && conv?.sessions?.codex;
  const codexItems = codexSession ? await listCodexImages(platform, { sessionId: codexSession, home }) : [];

  const seen = new Set();
  /** @type {ArtifactItem[]} */
  const items = [];
  for (const item of [...managed, ...stepItems, ...reported, ...documents, ...uploads, ...agyItems, ...codexItems]) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    items.push(item);
  }
  const scope = { cwd, home, projectRoot: project };
  const copyRoots = [`${home}/${CODEX_IMAGES_DIR}`, `${home}/${SNAPSHOT_DIR}`];
  return { home, cwd, items: await hideDuplicateImageCopies(items, { copyRoots, digestOf: path => imageDigest(platform, path, scope) }) };
}

/** SHA-256 of a supported image's base64 bytes; '' when the file is not a readable image. */
async function imageDigest(platform, filePath, scope) {
  try {
    const url = await readImageDataUrl(platform, filePath, scope);
    const base64 = url.slice(url.indexOf(',') + 1);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(base64));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return '';
  }
}

/**
 * Snapshot a text artifact to ~/.stasiunai/artifacts/<conversationId>/<version>-<safe-name>.
 * Binary artifacts skip copying and return snapshotPath: null.
 * @param {import('../platform/contract.js').Platform} platform
 * @param {{ conversationId: string, filePath: string, version: number, cwd: string, home: string, projectRoot?: string, previousContent?: string, previousDigest?: string }} opts
 * @returns {Promise<{ version: number, snapshotPath: string | null, binary: boolean, content?: string, digest?: string } | null>}
 */
export async function snapshotArtifactVersion(platform, { conversationId, filePath, version, cwd, home, projectRoot = '', previousContent, previousDigest }) {
  const scope = { cwd, home, projectRoot };
  if (!isTextArtifactKind(getArtifactKind(filePath))) {
    await checkedArtifactPath(platform, filePath, scope, { file: true });
    return { version, snapshotPath: null, binary: true };
  }
  const filename = versionedFilename(version, filePath);
  const content = await readArtifactText(platform, filePath, scope);
  if (content === previousContent) return null;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  if (digest === previousDigest) return null;
  const dir = await snapshotDirectory(platform, home, safeArtifactName(conversationId));
  const snapshotPath = `${dir}/${crypto.randomUUID()}-${filename}`;
  // Rename replaces the directory entry even if an old snapshot is a link.
  const tmp = `${dir}/.${crypto.randomUUID()}.tmp`;
  await platform.fs.writeText(tmp, content);
  await platform.fs.rename(tmp, snapshotPath);
  return { version, snapshotPath, binary: false, content, digest };
}

async function readArtifactData(platform, path) {
  const { base64, truncated } = await readBoundedFile(platform, path, MAX_IMAGE_BYTES);
  if (truncated) throw new Error('Ukuran artifact melebihi batas 10 MB.');
  return base64;
}

export async function readArtifactText(platform, filePath, scope) {
  const path = await checkedArtifactPath(platform, filePath, scope, { file: true });
  return decodeFileText(await readArtifactData(platform, path));
}

/** Read a supported raster image into a data URL. */
export async function readImageDataUrl(platform, filePath, scope) {
  const mime = getImageMime(filePath);
  if (!mime) throw new Error('Format gambar tidak didukung.');
  const path = await checkedArtifactPath(platform, filePath, scope, { file: true });
  return readRasterImageDataUrl(platform, path, mime);
}

/** Read a bounded, signature-checked raster image from a previously validated path. */
export async function readRasterImageDataUrl(platform, path, mime = getImageMime(path)) {
  if (!mime) throw new Error('Format gambar tidak didukung.');
  const base64 = await readArtifactData(platform, path);
  if (!IMAGE_SIGNATURES[mime](atob(base64.slice(0, 16)))) throw new Error('Isi file tidak sesuai dengan format gambar.');
  return `data:${mime};base64,${base64}`;
}
