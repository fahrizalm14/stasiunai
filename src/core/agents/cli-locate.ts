import type { Platform } from '../../platform/contract.js';

/**
 * Finds the executables of the agent CLIs.
 *
 * Search order: the built-in location, common install folders, then the login PATH.
 * Every returned path is absolute. A miss is never cached, so a CLI installed while
 * the app runs is found on the next call.
 */

export type CliName = 'claude' | 'codex' | 'agy';

const CLI_NAMES: readonly string[] = ['claude', 'codex', 'agy'];

export function isCliName(value: unknown): value is CliName {
  return typeof value === 'string' && CLI_NAMES.includes(value);
}

export type LocatorPlatform = Pick<Platform, 'fs' | 'proc'>;

export interface CliLocation {
  /** Absolute path of the program to start. */
  command: string;
  /** Arguments placed before the caller's own arguments (Codex through Bun passes codex.js here). */
  prefix: string[];
}

export interface CliLocateOptions {
  /** Explicit program path for Claude or Antigravity. For Codex, the Bun path. */
  command?: string;
  /** Explicit Bun path for Codex. Takes precedence over `command`. */
  bunPath?: string;
  /** Explicit path to Codex's codex.js launcher, run through Bun. */
  codexPath?: string;
}

export const COMMON_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
const PATH_PROBE_TIMEOUT_MS = 5_000;

export function cliMissingError(cli: CliName) {
  return Object.assign(new Error(`CLI ${cli} belum terpasang.`), { code: 'ECLIMISSING', cli });
}

export function isCliMissingError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ECLIMISSING';
}

export async function locateCli(
  platform: LocatorPlatform,
  cli: CliName,
  options: CliLocateOptions = {},
): Promise<CliLocation> {
  if (cli === 'codex') return locateCodex(platform, options);
  if (options.command) return { command: absolute(options.command), prefix: [] };

  const home = await platform.fs.home();
  const found = await firstFound(platform, [
    `${home}/.local/bin/${cli}`,
    ...COMMON_BIN_DIRS.map(dir => `${dir}/${cli}`),
  ]) ?? await fromLoginPath(platform, cli);
  if (!found) throw cliMissingError(cli);
  return { command: found, prefix: [] };
}

async function locateCodex(platform: LocatorPlatform, options: CliLocateOptions): Promise<CliLocation> {
  const home = await platform.fs.home();
  const bun = options.bunPath ?? options.command;
  const launcher = options.codexPath ?? `${home}/.bun/install/global/node_modules/@openai/codex/bin/codex.js`;
  // Explicit paths from the caller are trusted; the spawn reports them if they are wrong.
  if (bun || options.codexPath) {
    return { command: absolute(bun ?? `${home}/.bun/bin/bun`), prefix: [absolute(launcher)] };
  }

  const defaultBun = `${home}/.bun/bin/bun`;
  if (await platform.fs.exists(defaultBun) && await platform.fs.exists(launcher)) {
    return { command: defaultBun, prefix: [launcher] };
  }

  const binary = await firstFound(platform, COMMON_BIN_DIRS.map(dir => `${dir}/codex`))
    ?? await fromLoginPath(platform, 'codex');
  if (!binary) throw cliMissingError('codex');
  return { command: binary, prefix: [] };
}

function absolute(path: string): string {
  if (!path.startsWith('/')) throw Object.assign(new Error('Path perintah harus absolut.'), { code: 'EINVAL' });
  return path;
}

async function firstFound(platform: LocatorPlatform, candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (await platform.fs.exists(candidate)) return candidate;
  }
  return null;
}

/** Absolute folders of the login PATH. A failed probe counts as empty. */
export async function loginPathDirs(platform: LocatorPlatform): Promise<string[]> {
  let stdout = '';
  try {
    ({ stdout } = await platform.proc.run('/usr/bin/env', [], { timeout: PATH_PROBE_TIMEOUT_MS }));
  } catch {
    return [];
  }
  const line = stdout.split('\n').find(text => text.startsWith('PATH='));
  return line ? line.slice('PATH='.length).split(':').filter(dir => dir.startsWith('/')) : [];
}

async function fromLoginPath(platform: LocatorPlatform, name: string): Promise<string | null> {
  return firstFound(platform, (await loginPathDirs(platform)).map(dir => `${dir}/${name}`));
}
