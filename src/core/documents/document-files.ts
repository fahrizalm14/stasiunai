// Binary-safe document read/save inside the workspace with external-change detection.
// Binary data never goes through fs.writeText: bytes travel as base64 to a small perl
// helper that writes a sibling temp file and renames it over the target atomically.

import { isCredentialPath, resolveSafePath, resolveWorkspaceRoot, validateRelPath } from '../workspace-editor.js';
import { readBoundedFile, normalizeAbsolutePath } from '../scoped-files.js';
import { getImageMime } from '../artifacts.js';
import { MAX_DOCUMENT_BYTES, containerProblem, documentKindForPath } from './document-kinds.js';
import type { DocumentKind } from './document-kinds.js';
import type { Platform } from '../../platform/contract.js';

export interface DocumentDigestResult {
  relPath: string;
  path: string;
  kind: DocumentKind;
  digest: string;
  tooLarge: boolean;
}

export interface DocumentFileResult {
  relPath: string;
  path: string;
  kind: DocumentKind;
  bytes: Uint8Array;
  digest: string;
  problem: string | null;
}

export interface SaveDocumentOptions {
  baseDigest?: string;
  force?: boolean;
  createOnly?: boolean;
}

export interface SaveDocumentResult {
  saved: boolean;
  conflict: boolean;
  digest?: string;
  diskDigest?: string;
  relPath?: string;
}

interface RawBytesResult {
  bytes: Uint8Array;
  tooLarge: boolean;
}

const PERL = '/usr/bin/perl';
// Fake (in-memory) platform stores binary payloads as tagged base64 text.
const FAKE_BINARY_TAG = '\u0000stasiunai-b64:';

// Reads base64 from stdin, writes a temp file next to the target (same filesystem),
// keeps the original permission bits, then renames over the target.
const WRITE_ATOMIC = `
  my ($path) = @ARGV;
  local $/; my $b64 = <STDIN>;
  my $data = decode_base64($b64 // '');
  my $tmp = $path . '.stasiunai-tmp-' . $$;
  sysopen(my $fh, $tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0644) or die "$!\\n";
  binmode($fh);
  print {$fh} $data or do { unlink $tmp; die "$!\\n" };
  close($fh) or do { unlink $tmp; die "$!\\n" };
  my @info = stat($path);
  chmod($info[2] & 07777, $tmp) if @info;
  rename($tmp, $path) or do { unlink $tmp; die "$!\\n" };
`;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

// Streams the file in 64 KiB chunks into SHA-256 without transferring base64 bytes over IPC.
const DIGEST_BOUNDED = `
  my ($path, $limit) = @ARGV;
  sysopen(my $file, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or die "$!\\n";
  my @info = stat($file);
  @info && S_ISREG($info[2]) or die "File biasa diperlukan.\\n";
  if ($info[7] > $limit) { print '1'; exit; }
  my $sha = Digest::SHA->new(256);
  my $total = 0;
  my $buf;
  while (1) {
    my $n = read($file, $buf, 65536);
    defined($n) or die "$!\\n";
    last if $n == 0;
    $total += $n;
    if ($total > $limit) { print '1'; exit; }
    $sha->add($buf);
  }
  print '0' . $sha->hexdigest;
`;

export function base64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array();
  const ctor = Uint8Array as Uint8ArrayConstructor & { fromBase64?: (input: string) => Uint8Array };
  if (typeof ctor.fromBase64 === 'function') return ctor.fromBase64(base64);
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** SHA-256 hex digest of raw bytes. */
export async function digestBytes(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function readRawBytes(platform: Platform, path: string, limit: number): Promise<RawBytesResult> {
  if (platform.kind === 'fake') {
    const text = await platform.fs.readText(path);
    const bytes = text.startsWith(FAKE_BINARY_TAG)
      ? base64ToBytes(text.slice(FAKE_BINARY_TAG.length))
      : new TextEncoder().encode(text);
    return bytes.length > limit ? { bytes: new Uint8Array(), tooLarge: true } : { bytes, tooLarge: false };
  }
  const { base64, truncated } = await readBoundedFile(platform, path, limit);
  return truncated ? { bytes: new Uint8Array(), tooLarge: true } : { bytes: base64ToBytes(base64), tooLarge: false };
}

async function readFileDigest(platform: Platform, path: string, limit: number): Promise<{ digest: string; tooLarge: boolean }> {
  if (platform.kind === 'fake') {
    const { bytes, tooLarge } = await readRawBytes(platform, path, limit);
    return tooLarge ? { digest: '', tooLarge: true } : { digest: await digestBytes(bytes), tooLarge: false };
  }
  const result = await platform.proc.run(PERL, [
    '-MFcntl=:DEFAULT,:mode', '-MDigest::SHA', '-e', DIGEST_BOUNDED,
    '--', path, String(limit),
  ], { timeout: 15000 });
  if (result.code !== 0) throw new Error((result.stderr || '').trim() || 'Gagal memeriksa file.');
  const raw = result.stdout || '';
  if (raw === '1') return { digest: '', tooLarge: true };
  if (raw.length === 65 && raw[0] === '0' && /^[0-9a-f]{64}$/.test(raw.slice(1))) {
    return { digest: raw.slice(1), tooLarge: false };
  }
  throw new Error('Data ringkasan file tidak valid.');
}

/** Write bytes to an absolute, already-validated path. */
export async function writeBytesAtomic(platform: Platform, path: string, bytes: Uint8Array): Promise<void> {
  if (platform.kind === 'fake') {
    await platform.fs.writeText(path, FAKE_BINARY_TAG + bytesToBase64(bytes));
    return;
  }
  const result = await platform.proc.run(PERL, [
    '-MMIME::Base64=decode_base64', '-MFcntl=:DEFAULT', '-e', WRITE_ATOMIC, '--', path,
  ], { input: bytesToBase64(bytes), timeout: 30000 });
  if (result.code !== 0) throw new Error((result.stderr || '').trim() || 'Gagal menyimpan file.');
}

/** Read only the SHA-256 digest of a workspace document without transferring its bytes. */
export async function readDocumentDigest(platform: Platform, cwd: string, relPath: string): Promise<DocumentDigestResult> {
  const kind = documentKindForPath(relPath);
  if (!kind) throw new Error('Jenis file ini tidak memiliki editor dokumen.');
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: true });
  const { digest, tooLarge } = await readFileDigest(platform, safe.path, MAX_DOCUMENT_BYTES[kind]);
  return { relPath: safe.relPath, path: safe.path, kind, digest, tooLarge };
}

/** Read a document file from the workspace as raw bytes. */
export async function readDocumentFile(platform: Platform, cwd: string, relPath: string): Promise<DocumentFileResult> {
  const kind = documentKindForPath(relPath);
  if (!kind) throw new Error('Jenis file ini tidak memiliki editor dokumen.');
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: true });
  const limit = MAX_DOCUMENT_BYTES[kind];
  const { bytes, tooLarge } = await readRawBytes(platform, safe.path, limit);
  if (tooLarge) {
    const mb = Math.round(limit / 1024 / 1024);
    return { relPath: safe.relPath, path: safe.path, kind, bytes, digest: '', problem: `File terlalu besar untuk editor dokumen (batas ${mb} MB).` };
  }
  const digest = await digestBytes(bytes);
  return { relPath: safe.relPath, path: safe.path, kind, bytes, digest, problem: containerProblem(kind, bytes) };
}

/**
 * Save document bytes, refusing to overwrite when the file changed since baseDigest (unless force).
 * The caller's in-memory edits are untouched on any failure.
 */
export async function saveDocumentFile(
  platform: Platform,
  cwd: string,
  relPath: string,
  bytes: Uint8Array,
  { baseDigest = '', force = false, createOnly = false }: SaveDocumentOptions = {},
): Promise<SaveDocumentResult> {
  if (!(bytes instanceof Uint8Array)) throw new Error('Data dokumen tidak valid.');
  const cleanRel = validateRelPath(relPath);
  if (isCredentialPath(cleanRel)) throw new Error('File kredensial tidak dapat dibuka atau diubah di editor.');
  const kind = documentKindForPath(cleanRel);
  if (!kind) throw new Error('Jenis file ini tidak memiliki editor dokumen.');
  if (bytes.length > MAX_DOCUMENT_BYTES[kind]) throw new Error('Hasil dokumen melebihi batas ukuran editor.');
  const root = await resolveWorkspaceRoot(platform, cwd);
  const expected = root === '/' ? `/${cleanRel}` : `${root}/${cleanRel}`;
  const exists = await platform.fs.exists(expected);

  let target = expected;
  if (exists) {
    if (createOnly) throw new Error('File tujuan sudah ada. Pilih nama lain.');
    const safe = await resolveSafePath(platform, cwd, cleanRel, { mustExist: true, file: true });
    if (safe.isSymlinked) throw new Error('File symlink tidak dapat ditimpa langsung dari editor.');
    target = safe.path;
    if (!force && baseDigest) {
      const { digest: diskDigest, tooLarge } = await readFileDigest(platform, target, MAX_DOCUMENT_BYTES[kind]);
      if (tooLarge || diskDigest !== baseDigest) return { saved: false, conflict: true, diskDigest };
    }
  } else {
    const safe = await resolveSafePath(platform, cwd, cleanRel, { mustExist: false });
    target = safe.path;
    if (!force && baseDigest) return { saved: false, conflict: true, diskDigest: '' };
  }

  await writeBytesAtomic(platform, target, bytes);
  return { saved: true, conflict: false, digest: await digestBytes(bytes), relPath: cleanRel };
}

const MAX_REPLACEMENT_IMAGE_BYTES = 10 * 1024 * 1024;

/** Read a raster image chosen by the user (for replacing a picture inside a document). */
export async function readImageFileBytes(platform: Platform, absPath: string): Promise<Uint8Array> {
  const path = normalizeAbsolutePath(absPath);
  if (!path || isCredentialPath(path)) throw new Error('File gambar tidak valid.');
  if (!getImageMime(path)) throw new Error('Pilih file gambar PNG, JPEG, GIF, atau WebP.');
  const { bytes, tooLarge } = await readRawBytes(platform, path, MAX_REPLACEMENT_IMAGE_BYTES);
  if (tooLarge) throw new Error('Gambar terlalu besar (batas 10 MB).');
  return bytes;
}
