// Guess how to run a project's dev servers from its package.json scripts and lock files.

import type { DirEntry, Platform } from '../../platform/contract.js';
import { decodeFileText, readBoundedFile } from '../scoped-files.js';
import { field, isRecord, str } from '../untrusted.js';

export type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm';

/** One command the user confirmed. `dir` is relative to the working folder, '' is the folder itself. */
export interface ServerCommand {
  dir: string;
  command: string;
}

export interface DetectedServer extends ServerCommand {
  /** The script behind the command, shown so the user can judge the guess. */
  script: string;
  /** Preselected in the confirmation dialog. */
  suggested: boolean;
}

interface PackageInfo {
  expo: boolean;
  dir: string;
  scripts: [string, string][];
  manager: PackageManager | null;
}

const MAX_PACKAGE_BYTES = 262144;
const MAX_FOLDERS = 120;
const MAX_PACKAGES = 24;
const SKIPPED = /^(?:\..*|node_modules|dist|build|out|target|vendor|coverage|tmp|temp|ios|android|public|assets|docs|examples?|fixtures|tests?|__.*__)$/i;
const LOCK_FILES: [string, PackageManager][] = [
  ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'], ['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm'],
];

const RUN_NAME = /^(?:dev|develop|start|serve)(?:[:-]|$)/i;
const HELPER_NAME = /^(?:pre|post|build|test|lint|type|format|check|clean|deploy|release|preview|storybook)/i;
const FRONTEND = /\b(?:vite|next|nuxt|nuxi|astro|remix|react-router|react-scripts|gatsby|webpack-dev-server|parcel|expo|vinxi|ng|vue-cli-service)\b|\bwebpack\s+serve\b/;
const DEV_SERVER = /\b(?:vite(?:\s+(?:dev|serve))?(?=\s*(?:$|-|&))|(?:next|nuxt|nuxi|astro|remix|react-router|wrangler|vinxi)\s+dev|expo\s+start|react-scripts\s+start|gatsby\s+develop|ng\s+serve|vue-cli-service\s+serve|webpack\s+serve|webpack-dev-server|nodemon|ts-node-dev|tsnd|(?:tsx|node)\s.*\bwatch\b|tsx\s+watch|nest\s+start.*--watch|bun\s.*--(?:hot|watch)|php\s+artisan\s+serve)\b/;
const PRODUCTION = /\b(?:next\s+start|nuxt\s+start|vite\s+preview|astro\s+preview|remix-serve|react-router-serve|serve\s+-s)\b|NODE_ENV=production|\b(?:node|bun)\s+\S*(?:dist|build|\.output)\//;
// Runs scripts of other packages, so those packages do not need their own process.
const ORCHESTRATOR = /\b(?:turbo|concurrently|npm-run-all|run-p|lerna|nx|wireit|mprocs)\b|--(?:filter|prefix|workspaces?|recursive|parallel|cwd)\b|\bpnpm\s+-r\b|\byarn\s+workspaces?\b|\bcd\s+\S/;
const WATCH_BUILD = /\b(?:tsc|tsup|rollup|esbuild|unbuild|tailwindcss|sass)\b|\bvite\s+build\b/;

function managerOf(entries: readonly DirEntry[], pkg: unknown): PackageManager | null {
  const declared = /^(bun|pnpm|yarn|npm)@/.exec(str(field(pkg, 'packageManager')))?.[1];
  if (declared) return declared as PackageManager;
  return LOCK_FILES.find(([file]) => entries.some(entry => entry.name === file && entry.isFile))?.[1] ?? null;
}

/** How likely a script is the one used during development. Zero or less is never offered. */
function scriptScore(name: string, body: string): number {
  if (HELPER_NAME.test(name)) return 0;
  const server = DEV_SERVER.test(body);
  if (!RUN_NAME.test(name) && !server) return 0;
  const base = name === 'dev' ? 6 : /^(?:start:dev|develop)$/.test(name) ? 5 : name === 'start' ? 4 : RUN_NAME.test(name) ? 3 : 1;
  return Math.max(1, base + (server ? 10 : 0) - (PRODUCTION.test(body) ? 5 : 0));
}

/** The script to run, judged by its content first and its name second. */
export function pickScript(scripts: readonly [string, string][]): [string, string] | null {
  let best: [string, string] | null = null;
  let bestScore = 0;
  for (const [name, body] of scripts) {
    const score = scriptScore(name, body);
    if (score > bestScore) { best = [name, body]; bestScore = score; }
  }
  return best;
}

async function readPackage(platform: Platform, path: string): Promise<unknown> {
  try {
    const file = await readBoundedFile(platform, path, MAX_PACKAGE_BYTES);
    return file.truncated ? null : JSON.parse(decodeFileText(file.base64).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export function hasExpo(pkg: unknown) {
  return ['dependencies', 'devDependencies'].some(key => str(field(field(pkg, key), 'expo')).trim() !== '');
}

function hasExpoWeb(pkg: unknown, appConfig: unknown) {
  const hasWebDep = ['dependencies', 'devDependencies'].some(key => str(field(field(pkg, key), 'react-native-web')).trim() !== '');
  if (!hasWebDep) return false;
  const platforms = field(field(appConfig, 'expo'), 'platforms');
  return !Array.isArray(platforms) || platforms.includes('web');
}

export async function expoProject(platform: Platform, cwd: string, args: string[]) {
  const pkg = await readPackage(platform, cwd + '/package.json');
  if (!hasExpo(pkg)) return undefined;
  const appConfig = await readPackage(platform, cwd + '/app.json');
  const scriptName = args[1] === 'run' ? args[2] : args[1];
  const script = str(field(field(pkg, 'scripts'), scriptName ?? ''));
  const localOnly = /(?:^|\s)(?:--localhost|--host[= ]localhost|--tunnel)(?:\s|$)/.test([script, ...args].join(' '));
  return { host: '', port: 0, localOnly, web: hasExpoWeb(pkg, appConfig) };
}

/** Packages in the working folder and up to two levels below it, such as `backend` and `apps/web`. */
async function findPackages(platform: Platform, root: string): Promise<PackageInfo[]> {
  const found: PackageInfo[] = [];
  let level = [''];
  let visited = 0;
  for (let depth = 0; depth <= 2 && level.length; depth += 1) {
    const next: string[] = [];
    for (const dir of level) {
      if (visited >= MAX_FOLDERS || found.length >= MAX_PACKAGES) return found;
      visited += 1;
      const path = dir ? `${root}/${dir}` : root;
      const entries = await platform.fs.list(path).catch((error: unknown) => {
        if (!dir) throw error;
        return [];
      });
      if (entries.some(entry => entry.name === 'package.json' && entry.isFile)) {
        const pkg = await readPackage(platform, `${path}/package.json`);
        const scripts = field(pkg, 'scripts');
        found.push({
          dir,
          expo: hasExpo(pkg),
          manager: managerOf(entries, pkg),
          scripts: isRecord(scripts)
            ? Object.entries(scripts).filter((item): item is [string, string] => typeof item[1] === 'string')
            : [],
        });
        // A package below the root owns its subfolders.
        if (dir) continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory && !entry.isSymbolicLink && !SKIPPED.test(entry.name)) {
          next.push(dir ? `${dir}/${entry.name}` : entry.name);
        }
      }
    }
    level = next.sort();
  }
  return found;
}

/** Quote a script name for the command line that `parseCommandLine` reads back. */
const quoted = (name: string) => (/^[\w:.@/-]+$/.test(name) ? name : `'${name.replace(/'/g, `'"'"'`)}'`);

/** Servers of a working folder. Frontends come first, because the first address opens in the Browser tab. */
export async function detectServers(platform: Platform, root: string): Promise<DetectedServer[]> {
  const packages = await findPackages(platform, root);
  const rootManager = packages.find(item => !item.dir)?.manager ?? null;
  const picked = packages.flatMap(item => {
    const script = pickScript(item.scripts);
    if (!script && item.expo) return [{ dir: item.dir, name: '', body: 'expo start', manager: item.manager }];
    if (!script) return [];
    const [name, body] = script;
    return [{ dir: item.dir, name, body, manager: item.manager ?? rootManager ?? 'npm' }];
  });
  const rootRunsAll = picked.some(item => !item.dir && ORCHESTRATOR.test(item.body));
  const rank = (item: { body: string }) => (FRONTEND.test(item.body) ? 0 : 1);
  return picked
    .map(item => ({ ...item, onlyBuilds: WATCH_BUILD.test(item.body) && !DEV_SERVER.test(item.body) }))
    .sort((a, b) => rank(a) - rank(b))
    .map(item => ({
      dir: item.dir,
      command: !item.name ? './node_modules/.bin/expo start' : `${item.manager} run ${quoted(item.name)}`,
      script: item.body,
      suggested: rootRunsAll ? !item.dir : !item.onlyBuilds,
    }));
}

export async function detectExpo(platform: Platform, folder: string) {
  return (await findPackages(platform, folder)).some(pkg => pkg.expo);
}

/** Absolute folders of the Expo packages in a working folder. */
export async function expoFolders(platform: Platform, folder: string) {
  const root = folder.replace(/\/$/, '');
  return (await findPackages(platform, root)).filter(pkg => pkg.expo).map(pkg => (pkg.dir ? `${root}/${pkg.dir}` : root));
}
