// Find the Node.js or Python a package needs. StasiunAI ships neither, so a package may be incompatible here.
import type { Platform } from '../../platform/contract.js';
import { COMMON_BIN_DIRS, loginPathDirs } from '../agents/cli-locate.js';
import type { BundleManifest, RuntimeName } from './manifest.js';

export interface Runtime { path: string; version: string }

const LABEL: Record<RuntimeName, string> = { node: 'Node.js', python: 'Python' };
const found = new WeakMap<Platform, Map<string, Runtime>>();

/** First installed runtime that satisfies `range`. A miss is not remembered, so a later install is noticed. */
export async function findRuntime(platform: Platform, name: RuntimeName, range = '*'): Promise<Runtime | null> {
  const known = found.get(platform) ?? new Map<string, Runtime>();
  found.set(platform, known);
  const key = `${name} ${range}`, cached = known.get(key);
  if (cached && await platform.fs.exists(cached.path)) return cached;
  const home = await platform.fs.home();
  const dirs = [...new Set([...COMMON_BIN_DIRS, `${home}/.local/bin`, `${home}/.volta/bin`, ...await loginPathDirs(platform), '/usr/bin'])];
  for (const program of name === 'node' ? ['node'] : ['python3', 'python']) {
    for (const dir of dirs) {
      const path = `${dir}/${program}`;
      if (!await platform.fs.exists(path)) continue;
      // Apple's placeholder opens an installer dialog when the developer tools are missing.
      if (path === '/usr/bin/python3' && !await platform.fs.exists('/Library/Developer/CommandLineTools/usr/bin/python3')) continue;
      const version = await versionOf(platform, path);
      if (!version || !satisfies(version, range)) continue;
      const runtime = { path, version };
      known.set(key, runtime);
      return runtime;
    }
  }
  return null;
}

async function versionOf(platform: Platform, path: string): Promise<string | null> {
  try {
    const { code, stdout } = await platform.proc.run(path, ['--version'], { timeout: 5_000 });
    return code === 0 ? /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? null : null;
  } catch { return null; }
}

/** Why the package cannot run on this computer, or null. */
export async function incompatibility(platform: Platform, manifest: BundleManifest): Promise<string | null> {
  if (manifest.platforms.length && !manifest.platforms.includes('darwin')) return `Paket ini hanya untuk ${manifest.platforms.join(', ').slice(0, 80)}, bukan macOS.`;
  if (manifest.type === 'uv') return 'Paket jenis uv mengunduh Python dan dependensi saat dijalankan. StasiunAI belum mendukungnya.';
  if (!('runtime' in manifest.command)) return null;
  const name = manifest.command.runtime, range = manifest.runtimes[name] ?? '*';
  if (!validRange(range)) return `Syarat versi ${LABEL[name]} "${range.slice(0, 40)}" tidak dapat dibaca.`;
  if (await findRuntime(platform, name, range)) return null;
  return `${LABEL[name]}${range === '*' ? '' : ` versi ${range}`} tidak ditemukan di komputer ini. Pasang dulu, lalu pilih paket lagi.`;
}

type Version = [number, number, number];
const COMPARATOR = /^(>=|<=|>|<|=|\^|~)?v?(\d+)(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?$/i;

const comparators = (range: string): string[][] =>
  range.split('||').map(part => part.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/[\s,]+/).filter(item => item && !/^[x*]$/i.test(item)));

export const validRange = (range: string): boolean => comparators(range).every(group => group.every(item => COMPARATOR.test(item)));

const compare = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** The part of semver ranges manifests use: comparators, ^, ~, x-ranges and `||`. */
export function satisfies(version: string, range: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  const own: Version = [major, minor, patch];
  return comparators(range).some(group => group.every(item => {
    const match = COMPARATOR.exec(item);
    if (!match) return false;
    const digits = match.slice(2, 5).map(part => part === undefined || /[x*]/i.test(part) ? null : Number(part));
    const low: Version = [digits[0] ?? 0, digits[1] ?? 0, digits[2] ?? 0];
    const next: Version = digits[1] === null ? [low[0] + 1, 0, 0] : digits[2] === null ? [low[0], low[1] + 1, 0] : [low[0], low[1], low[2] + 1];
    switch (match[1]) {
      case '>=': return compare(own, low) >= 0;
      case '>': return compare(own, next) >= 0;
      case '<': return compare(own, low) < 0;
      case '<=': return compare(own, next) < 0;
      case '^': return compare(own, low) >= 0 && compare(own, low[0] ? [low[0] + 1, 0, 0] : low[1] ? [0, low[1] + 1, 0] : next) < 0;
      case '~': return compare(own, low) >= 0 && compare(own, digits[1] === null ? next : [low[0], low[1] + 1, 0]) < 0;
      default: return compare(own, low) >= 0 && compare(own, next) < 0;
    }
  }));
}
