// Safe text and image attachment validation, filename sanitization, and upload persistence.

import { nextId } from './state.js';
import type { Platform } from '../platform/contract.js';

export const MAX_ATTACHMENT_BYTES = 512 * 1024; // 512 KB
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB, same cap as image artifacts

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const IMAGE_MAGIC: Record<string, (b: Uint8Array) => boolean> = {
  'image/png': b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': b => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38
    && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61,
  'image/webp': b => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
};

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

export interface PendingAttachment {
  id: string;
  name: string;
  safeName: string;
  size: number;
  content: string;
  kind?: 'text' | 'image';
  mime?: string;
  base64?: string;
}

export type AttachmentResult =
  | { ok: true; attachment: PendingAttachment }
  | { ok: false; error: string };

/** The parts of a File this module reads; a real File or a test double both fit. */
export interface AttachmentFileLike {
  name?: string;
  size?: number;
  type?: string;
  text?: () => Promise<string>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}

/**
 * Sanitize an uploaded filename to safe characters `[A-Za-z0-9._-]` without path traversal (`..`).
 */
export function sanitizeAttachmentName(rawName: string): string {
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

/** Check whether a file looks like a supported text file by MIME type or extension. */
export function isSupportedTextFile(file: AttachmentFileLike): boolean {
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

/** Validate and read a File-like object into a PendingAttachment. */
export async function readTextAttachment(file: AttachmentFileLike): Promise<AttachmentResult> {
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
    content = await file.text!();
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

/** Image extension to MIME type, or null when the name is not a supported raster image. */
export function imageMimeFor(name: string | undefined): string | null {
  const lower = String(name || '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  return dot >= 0 ? IMAGE_TYPES[lower.slice(dot)] ?? null : null;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Validate (size, extension and magic bytes, never the declared type alone) and read an image. */
export async function readImageAttachment(file: AttachmentFileLike): Promise<AttachmentResult> {
  const name = String(file?.name || 'gambar.png');
  const mime = imageMimeFor(name);
  if (!mime) return { ok: false, error: `Format gambar "${name}" tidak didukung (PNG, JPG, GIF, WebP).` };
  if (Number(file?.size ?? 0) > MAX_IMAGE_UPLOAD_BYTES) return { ok: false, error: `Gambar "${name}" melebihi batas 10 MB.` };
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer!());
  } catch {
    return { ok: false, error: `Gagal membaca gambar "${name}".` };
  }
  if (bytes.length > MAX_IMAGE_UPLOAD_BYTES) return { ok: false, error: `Gambar "${name}" melebihi batas 10 MB.` };
  if (!IMAGE_MAGIC[mime]!(bytes)) return { ok: false, error: `Isi "${name}" tidak sesuai dengan format gambar.` };
  return {
    ok: true,
    attachment: {
      id: nextId('att'), name, safeName: sanitizeAttachmentName(name), size: bytes.length,
      content: '', kind: 'image', mime, base64: toBase64(bytes),
    },
  };
}

/** Read any supported attachment: images by signature, everything else as text. */
export function readAttachment(file: AttachmentFileLike): Promise<AttachmentResult> {
  return imageMimeFor(file?.name) ? readImageAttachment(file) : readTextAttachment(file);
}

/** Generate a safe random upload batch ID. */
function createUploadId(): string {
  const raw = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : nextId('up');
  return raw.replace(/[^A-Za-z0-9_-]/g, '');
}

/**
 * Write pending attachments to `~/.stasiunai/uploads/<id>/<safeName>` (or reference names in demo/fake mode)
 * and return the prompt augmented with `Lampiran: <path>` lines.
 */
export async function buildPromptWithAttachments(
  platform: Platform | null,
  prompt: string,
  attachments: PendingAttachment[],
  isDemoOrFake: boolean,
  onWritten: (path: string) => unknown = () => {},
): Promise<string> {
  if (!attachments?.length) return prompt;

  const lines: string[] = [];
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

  const usedNames = new Set<string>();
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
    if (att.kind === 'image') {
      if (!att.base64 || !platform.proc?.run) throw new Error('Platform ini belum mendukung unggah gambar.');
      // Binary-safe write: base64 decodes straight into the file, no shell involved.
      const result = await platform.proc.run('/usr/bin/base64', ['-D', '-o', destPath], { input: att.base64 });
      if (result.code !== 0) throw new Error('Gagal menyimpan gambar unggahan.');
    } else {
      await platform.fs.writeText(destPath, att.content);
    }
    onWritten(destPath);
    lines.push(`Lampiran: ${destPath}`);
  }

  return `${prompt}\n\n${lines.join('\n')}`;
}
