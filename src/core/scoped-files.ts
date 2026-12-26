// Host filesystem helpers for workspace previews and Trash.

import type { Platform } from '../platform/contract.js';

const PERL = '/usr/bin/perl';
const REAL_PATH = `
  my ($input, $file) = @ARGV;
  my $path = realpath($input);
  defined($path) or die "$!\\n";
  (!$file || -f $path) or die "File biasa diperlukan.\\n";
  print $path;
`;

// Open a regular file and check its size before producing any base64 output. The
// read limit also applies if the file grows after stat. O_NONBLOCK avoids FIFO waits.
const READ_BOUNDED = `
  my ($path, $limit, $clip) = @ARGV;
  sysopen(my $file, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or die "$!\\n";
  my @info = stat($file);
  @info && S_ISREG($info[2]) or die "File biasa diperlukan.\\n";
  if (!$clip && $info[7] > $limit) { print '1'; exit; }
  my $count = read($file, my $data, $limit + 1);
  defined($count) or die "$!\\n";
  my $large = $info[7] > $limit || $count > $limit;
  print $large ? '1' : '0';
  print encode_base64(substr($data, 0, $limit), '') if $clip || !$large;
`;

export interface BoundedFile {
  base64: string;
  truncated: boolean;
}

/** Normalize an absolute POSIX path before passing it to the host. */
export function normalizeAbsolutePath(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/') || /[\0\r\n]/.test(path)) return '';
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}

export function isInsidePath(root: string, path: string): boolean {
  return Boolean(root && path !== root && path.startsWith(root === '/' ? '/' : `${root}/`));
}

export async function realPath(platform: Platform, path: string, { file = false }: { file?: boolean } = {}): Promise<string> {
  if (!path || normalizeAbsolutePath(path) !== path) throw new Error('Path absolut tidak valid.');
  // The in-memory platform has no symlinks or host filesystem access.
  if (platform.kind === 'fake') return path;
  const result = await platform.proc.run(PERL, ['-MCwd=realpath', '-e', REAL_PATH, '--', path, file ? '1' : '0'], { timeout: 5000 });
  if (result.code !== 0 || result.truncated || normalizeAbsolutePath(result.stdout) !== result.stdout || !result.stdout) {
    throw new Error('Path tidak dapat diperiksa. Pastikan file atau folder masih tersedia.');
  }
  return result.stdout;
}

export async function readBoundedFile(
  platform: Platform,
  path: string,
  limit: number,
  { clip = false, timeout = 15000 }: { clip?: boolean, timeout?: number } = {},
): Promise<BoundedFile> {
  if (platform.kind === 'fake') {
    const bytes = new TextEncoder().encode(await platform.fs.readText(path));
    const truncated = bytes.length > limit;
    if (truncated && !clip) return { base64: '', truncated };
    let binary = '';
    for (let offset = 0; offset < Math.min(bytes.length, limit); offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 8192, limit)));
    }
    return { base64: btoa(binary), truncated };
  }
  const result = await platform.proc.run(PERL, [
    '-MFcntl=:DEFAULT,:mode', '-MMIME::Base64=encode_base64', '-e', READ_BOUNDED,
    '--', path, String(limit), clip ? '1' : '0',
  ], { timeout });
  if (result.code !== 0) throw new Error((result.stderr || '').trim() || 'Gagal membaca file.');
  const raw = result.stdout || '';
  const maxLength = 4 * Math.ceil(limit / 3);
  if (result.truncated || raw.length > maxLength + 1) return { base64: '', truncated: true };
  const flag = raw[0];
  const base64 = raw.slice(1);
  if (!['0', '1'].includes(flag) || base64.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw new Error('Data file tidak valid.');
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  if (base64.length / 4 * 3 - padding > limit) return { base64: '', truncated: true };
  return { base64, truncated: flag === '1' };
}

export function decodeFileText(base64: string): string {
  if (!base64) return '';
  if (typeof Uint8Array.fromBase64 === 'function') {
    return new TextDecoder().decode(Uint8Array.fromBase64(base64));
  }
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
