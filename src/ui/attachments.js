// Safe text-file attachment validation, filename sanitization, and upload persistence.

import { nextId } from './state.js';

export const MAX_ATTACHMENT_BYTES = 512 * 1024; // 512 KB

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.json', '.jsonc', '.css', '.scss', '.less', '.html', '.htm', '.xml', '.svg',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.sh', '.bash', '.zsh',
  '.fish', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h',
  '.cpp', '.hpp', '.cs', '.php', '.sql', '.csv', '.tsv', '.log', '.env',
  '.gitignore', '.dockerignore', '.editorconfig', '.vue', '.svelte', '.astro',
  '.graphql', '.gql', '.prisma', '.tf', '.hcl', '.makefile', '.dockerfile',
]);

const TEXT_MIME_PREFIXES = ['text/'];
const TEXT_MIME_EXACT = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/x-sh',
  'application/sql',
  'image/svg+xml',
]);

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   safeName: string,
 *   size: number,
 *   content: string,
 * }} PendingAttachment
 */

/**
 * Sanitize an uploaded filename to safe characters `[A-Za-z0-9._-]` without path traversal (`..`).
 * @param {string} rawName
 * @returns {string}
 */
export function sanitizeAttachmentName(rawName) {
  const base = String(rawName || '').split(/[\\/]/).pop() || '';
  let cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_');
  while (cleaned.includes('..')) {
    cleaned = cleaned.replace(/\.\./g, '_');
  }
  cleaned = cleaned.replace(/^\.+/, '');
  if (!cleaned || /^[._-]+$/.test(cleaned)) {
    return 'lampiran.txt';
  }
  return cleaned.slice(0, 120);
}

/**
 * Check whether a file looks like a supported text file by MIME type or extension.
 * @param {{ name?: string, type?: string }} file
 * @returns {boolean}
 */
export function isSupportedTextFile(file) {
  const mime = String(file?.type || '').toLowerCase().trim();
  if (mime) {
    if (TEXT_MIME_PREFIXES.some((p) => mime.startsWith(p))) return true;
    if (TEXT_MIME_EXACT.has(mime)) return true;
  }
  const name = String(file?.name || '').toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot >= 0) {
    const ext = name.slice(dot);
    if (TEXT_EXTENSIONS.has(ext)) return true;
  }
  // Allow extensionless common text filenames like Makefile, Dockerfile, README, LICENSE
  const base = name.split(/[\\/]/).pop() || '';
  if (['readme', 'license', 'makefile', 'dockerfile', 'procfile'].includes(base)) return true;
  return false;
}

/**
 * Validate and read a File-like object into a PendingAttachment.
 * @param {{ name: string, size: number, type?: string, text: () => Promise<string> }} file
 * @returns {Promise<{ ok: true, attachment: PendingAttachment } | { ok: false, error: string }>}
 */
export async function readTextAttachment(file) {
  const name = String(file?.name || 'lampiran.txt');
  const size = Number(file?.size ?? 0);

  if (size > MAX_ATTACHMENT_BYTES) {
    return { ok: false, error: `File "${name}" melebihi batas 512 KB.` };
  }
  if (!isSupportedTextFile(file)) {
    return { ok: false, error: `File "${name}" bukan file teks yang didukung.` };
  }

  let content = '';
  try {
    content = await file.text();
  } catch {
    return { ok: false, error: `Gagal membaca file "${name}".` };
  }

  if (content.includes('\0')) {
    return { ok: false, error: `File "${name}" terdeteksi sebagai file biner dan ditolak.` };
  }
  if (new TextEncoder().encode(content).byteLength > MAX_ATTACHMENT_BYTES) {
    return { ok: false, error: `File "${name}" melebihi batas 512 KB.` };
  }

  return {
    ok: true,
    attachment: {
      id: nextId('att'),
      name,
      safeName: sanitizeAttachmentName(name),
      size,
      content,
    },
  };
}

/**
 * Generate a safe random upload batch ID.
 * @returns {string}
 */
function createUploadId() {
  const raw = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : nextId('up');
  return raw.replace(/[^A-Za-z0-9_-]/g, '');
}

/**
 * Write pending attachments to `~/.stasiunai/uploads/<id>/<safeName>` (or reference names in demo/fake mode)
 * and return the prompt augmented with `Lampiran: <path>` lines.
 * @param {import('../platform/contract.js').Platform | null} platform
 * @param {string} prompt
 * @param {PendingAttachment[]} attachments
 * @param {boolean} isDemoOrFake
 * @returns {Promise<string>}
 */
export async function buildPromptWithAttachments(platform, prompt, attachments, isDemoOrFake) {
  if (!attachments?.length) return prompt;

  const lines = [];
  if (isDemoOrFake || !platform?.fs?.home || !platform?.fs?.mkdirp || !platform?.fs?.writeText) {
    for (const att of attachments) {
      lines.push(`Lampiran: ${sanitizeAttachmentName(att.safeName || att.name)}`);
    }
    return `${prompt}\n\n${lines.join('\n')}`;
  }

  const home = (await platform.fs.home()).replace(/\/+$/, '');
  const uploadsRoot = `${home}/.stasiunai/uploads`;
  const batchId = createUploadId();
  const batchDir = `${uploadsRoot}/${batchId}`;
  await platform.fs.mkdirp(batchDir);

  const usedNames = new Set();
  for (const att of attachments) {
    let safe = sanitizeAttachmentName(att.safeName || att.name);
    if (usedNames.has(safe)) {
      let n = 2;
      while (usedNames.has(`${n}_${safe}`)) n += 1;
      safe = `${n}_${safe}`;
    }
    usedNames.add(safe);

    const destPath = `${batchDir}/${safe}`;
    if (!destPath.startsWith(`${uploadsRoot}/`) || destPath.includes('..')) {
      throw new Error('Path lampiran tidak valid.');
    }
    await platform.fs.writeText(destPath, att.content);
    lines.push(`Lampiran: ${destPath}`);
  }

  return `${prompt}\n\n${lines.join('\n')}`;
}
