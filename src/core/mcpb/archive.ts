// Read and unpack an MCPB (ZIP) archive without trusting anything in it. The whole directory is checked before the
// first byte is written, and extraction only creates new regular files below one empty folder.
import type { Platform } from '../../platform/contract.js';
import { ARCHIVE_COPY, ARCHIVE_EXTRACT, ARCHIVE_RANGE } from './archive-scripts.js';

const PERL = '/usr/bin/perl';
export const ARCHIVE_LIMITS = { archive: 100 * 1048576, unpacked: 500 * 1048576, entries: 20_000, directory: 8 * 1048576 };
const TAIL = 22 + 65_535;
const END = 0x06054b50, CENTRAL = 0x02014b50;

export interface ArchiveEntry {
  name: string;
  offset: number;
  packed: number;
  size: number;
  crc: number;
  method: 0 | 8;
  executable: boolean;
}

const damaged = (reason: string) => new Error(`Paket ditolak: ${reason}`);

/** Copy the chosen file, so nobody can swap its content between the check and the extraction. */
export async function copyArchive(platform: Platform, from: string, to: string): Promise<void> {
  const result = await platform.proc.run(PERL, ['-MFcntl=:DEFAULT,:mode', '-e', ARCHIVE_COPY, '--', from, to, String(ARCHIVE_LIMITS.archive)], { timeout: 60_000 });
  if (result.code === 3) throw damaged(`ukurannya melebihi ${ARCHIVE_LIMITS.archive / 1048576} MB.`);
  if (result.code !== 0) throw new Error('File paket tidak dapat dibaca.');
}

/** `offset` below zero counts from the end. Returns the bytes and the file size. */
async function range(platform: Platform, path: string, offset: number, length: number): Promise<{ bytes: Uint8Array; start: number; size: number }> {
  const result = await platform.proc.run(PERL, ['-MMIME::Base64=encode_base64', '-e', ARCHIVE_RANGE, '--', path, String(offset), String(length)], { timeout: 30_000 });
  const [start, size, data] = result.stdout.split('\n');
  if (result.code !== 0 || result.truncated || data === undefined) throw damaged('isinya tidak dapat dibaca.');
  return { bytes: Uint8Array.from(atob(data), char => char.charCodeAt(0)), start: Number(start), size: Number(size) };
}

/** Entry name as a safe relative path, or an error. Directories end with a slash. */
export function safeEntryName(name: string): string {
  const path = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!path || name.length > 1024 || /[\\\u0000-\u001f\u007f]/.test(name) || name.startsWith('/') || /^[a-z]:/i.test(name)
    || path.split('/').some(part => !part || part === '.' || part === '..' || new TextEncoder().encode(part).length > 255)) {
    throw damaged(`nama file "${name.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 80)}" tidak aman.`);
  }
  return name;
}

export async function readArchive(platform: Platform, path: string): Promise<ArchiveEntry[]> {
  const tail = await range(platform, path, -TAIL, TAIL);
  const view = new DataView(tail.bytes.buffer);
  let end = -1;
  for (let at = tail.bytes.length - 22; at >= 0 && end < 0; at -= 1) {
    if (view.getUint32(at, true) !== END) continue;
    // The directory must end exactly where its end record starts; other matches are file data or a comment.
    if (view.getUint32(at + 12, true) + view.getUint32(at + 16, true) === tail.start + at) end = at;
  }
  if (end < 0) throw damaged('file ini bukan arsip .mcpb yang utuh.');
  const count = view.getUint16(end + 10, true), length = view.getUint32(end + 12, true), offset = view.getUint32(end + 16, true);
  if (view.getUint16(end + 4, true) || view.getUint16(end + 6, true) || view.getUint16(end + 8, true) !== count || count === 0xffff || offset === 0xffffffff) {
    throw damaged('format arsip ini tidak didukung.');
  }
  if (count > ARCHIVE_LIMITS.entries) throw damaged(`jumlah file melebihi ${ARCHIVE_LIMITS.entries}.`);
  if (length > ARCHIVE_LIMITS.directory) throw damaged('daftar filenya terlalu besar.');
  return parseDirectory((await range(platform, path, offset, length)).bytes, count, offset);
}

function parseDirectory(bytes: Uint8Array, count: number, dataEnd: number): ArchiveEntry[] {
  const view = new DataView(bytes.buffer);
  const entries: ArchiveEntry[] = [];
  const kinds = new Map<string, 'file' | 'folder'>();
  let at = 0, total = 0;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== CENTRAL) throw damaged('daftar filenya rusak.');
    const system = view.getUint8(at + 5), flags = view.getUint16(at + 8, true), method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true), packed = view.getUint32(at + 20, true), size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const next = at + 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    const mode = view.getUint32(at + 38, true) >>> 16, offset = view.getUint32(at + 42, true);
    if (next > bytes.length) throw damaged('daftar filenya rusak.');
    let raw: string;
    try { raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(at + 46, at + 46 + nameLength)); }
    catch { throw damaged('ada nama file yang bukan UTF-8.'); }
    const name = safeEntryName(raw);
    at = next;
    if (flags & 0x2041) throw damaged('isinya terenkripsi.');
    if (packed === 0xffffffff || size === 0xffffffff || offset + packed > dataEnd) throw damaged('daftar filenya rusak.');
    const type = system === 3 ? mode & 0o170000 : 0, folder = name.endsWith('/');
    if (type && type !== (folder ? 0o040000 : 0o100000)) throw damaged(`"${name}" adalah tautan atau file khusus.`);
    if (folder && size) throw damaged('daftar filenya rusak.');
    if (method !== 0 && method !== 8) throw damaged('metode kompresinya tidak didukung.');
    total += size;
    if (total > ARCHIVE_LIMITS.unpacked) throw damaged(`isinya melebihi ${ARCHIVE_LIMITS.unpacked / 1048576} MB setelah dibuka.`);
    register(kinds, name);
    entries.push({ name, offset, packed, size, crc, method, executable: system === 3 && (mode & 0o111) !== 0 });
  }
  if (at !== bytes.length) throw damaged('daftar filenya rusak.');
  return entries;
}

/** macOS folders ignore case and Unicode form, so names that only differ there would overwrite each other. */
function register(kinds: Map<string, 'file' | 'folder'>, name: string): void {
  const folder = name.endsWith('/');
  const parts = (folder ? name.slice(0, -1) : name).normalize('NFC').toLowerCase().split('/');
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const key = parts.slice(0, depth).join('/'), last = depth === parts.length, known = kinds.get(key);
    const kind = last && !folder ? 'file' : 'folder';
    if (known && (known === 'file' || kind === 'file')) throw damaged(`nama file "${name}" ganda.`);
    kinds.set(key, kind);
  }
}

/** Unpack checked entries into an existing empty folder. */
export async function extractArchive(platform: Platform, path: string, entries: ArchiveEntry[], folder: string): Promise<void> {
  const list = entries.map(entry => [entry.offset, entry.packed, entry.size, entry.crc, entry.method, entry.executable ? 1 : 0,
    btoa(String.fromCharCode(...new TextEncoder().encode(entry.name)))].join(' ')).join('\n');
  const result = await platform.proc.run(PERL, ['-MFcntl=:DEFAULT', '-MMIME::Base64=decode_base64', '-MCompress::Raw::Zlib', '-e', ARCHIVE_EXTRACT, '--', path, folder],
    { input: list + '\n', timeout: 300_000 });
  if (result.code !== 0) throw damaged('ada file yang rusak atau tidak cocok dengan daftarnya.');
}
