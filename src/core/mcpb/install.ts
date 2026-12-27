// Install, update and remove MCPB packages. Nothing from a package runs before `installPackage`, which the
// UI only calls after the user approved the review.
import type { Platform } from '../../platform/contract.js';
import type { SettingsRepo } from '../chat-extensions.js';
import type { CatalogScope, McpItem } from '../extensions.js';
import { endConnector } from '../mcp/connectors.js';
import type { McpHub } from '../mcp/hub.js';
import { openMcpSession } from '../mcp/session.js';
import { type BundleRef, connectorKey, mcpStore } from '../mcp-store.js';
import { realPath } from '../scoped-files.js';
import { copyArchive, extractArchive, readArchive } from './archive.js';
import { type BundleManifest, type ConfigValues, resolveConfig } from './manifest.js';
import { incompatibility } from './runtime.js';
import { installedManifest, packageFolder, packagesFolder, readManifest, startServer } from './start.js';

const PROBE_TIMEOUT = 30_000;
const STAGING = /^\.staging-[0-9a-f-]{36}$/;
const modifying = new Set<string>();

async function modify<T>(base: string, work: () => Promise<T>): Promise<T> {
  if (modifying.has(base)) throw new Error('Paket MCPB di lokasi ini sedang diproses. Coba lagi setelah selesai.');
  modifying.add(base);
  try { return await work(); } finally { modifying.delete(base); }
}

/** A checked package that is not installed yet. */
export interface StagedPackage {
  base: string;
  staging: string;
  manifest: BundleManifest;
  /** Connector name made from the package name. */
  name: string;
  /** File name the user picked. */
  source: string;
  /** Why it cannot run on this computer. */
  problem: string | null;
}

export interface InstallTarget {
  platform: Platform;
  repo: SettingsRepo;
  hub: McpHub;
  scope: Pick<CatalogScope, 'base' | 'keyBase'>;
}

async function run(platform: Platform, command: string, args: string[], problem: string): Promise<void> {
  const result = await platform.proc.run(command, args, { timeout: 60_000 });
  if (result.code !== 0) throw new Error(problem);
}

/** The package folder of a location, checked to be a real folder and not a link to somewhere else. */
async function safeFolder(platform: Platform, base: string): Promise<string> {
  const folder = packagesFolder(base);
  await platform.fs.mkdirp(folder);
  if (await realPath(platform, folder) !== folder) throw new Error('Folder paket MCP tidak aman.');
  return folder;
}

function connectorName(manifest: BundleManifest): string {
  const name = manifest.name.normalize('NFKD').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!name) throw new Error('Nama paket tidak dapat dipakai sebagai nama konektor.');
  return name;
}

/** Copy, check and unpack a package into a temporary folder. Leaves nothing behind when it is rejected. */
export async function stagePackage(platform: Platform, base: string, file: string): Promise<StagedPackage> {
  const folder = await safeFolder(platform, base);
  // Leftovers of an app that was closed during a review.
  await platform.proc.run('/usr/bin/find', [folder, '-maxdepth', '1', '-type', 'd', '-name', '.staging-*', '-mmin', '+1440', '-exec', '/bin/rm', '-rf', '{}', '+'],
    { timeout: 30_000 }).catch(() => {});
  const staging = `${folder}/.staging-${crypto.randomUUID()}`, archive = staging + '/package.mcpb', files = staging + '/files';
  await platform.fs.mkdirp(files);
  try {
    await copyArchive(platform, await realPath(platform, file, { file: true }), archive);
    const entries = await readArchive(platform, archive);
    const names = new Set<string>(entries.map(entry => entry.name));
    if (!names.has('manifest.json')) throw new Error('Paket ditolak: manifest.json tidak ada.');
    await extractArchive(platform, archive, entries, files);
    const manifest = await readManifest(platform, files, names);
    const { command } = manifest;
    // Some packers drop the executable bit; the user is about to approve exactly this program.
    if ('file' in command && manifest.type === 'binary') await run(platform, '/bin/chmod', ['u+x', `${files}/${command.file}`], 'Program paket tidak dapat disiapkan.');
    return { base, staging, manifest, name: connectorName(manifest), source: file.slice(file.lastIndexOf('/') + 1).slice(0, 255), problem: await incompatibility(platform, manifest) };
  } catch (error) {
    await discard(platform, base, staging);
    throw error;
  }
}

async function discard(platform: Platform, base: string, staging: string): Promise<void> {
  const folder = packagesFolder(base);
  if (!staging.startsWith(folder + '/') || !STAGING.test(staging.slice(folder.length + 1))) return;
  await platform.proc.run('/bin/rm', ['-rf', '--', staging], { timeout: 60_000 }).catch(() => {});
}

export const discardPackage = (platform: Platform, staged: StagedPackage): Promise<void> => discard(platform, staged.base, staged.staging);

/** The connector this package would update, or an error when its name is taken by something else. */
export async function installedVersion(platform: Platform, base: string, name: string): Promise<BundleRef | null> {
  const items = (await mcpStore(platform, base)).items;
  const same = items.find(item => item.name.toLowerCase() === name.toLowerCase());
  if (same && (!same.bundle || same.name !== name)) throw new Error(`Konektor bernama ${same.name} sudah ada. Hapus atau ganti namanya dulu.`);
  return same?.bundle ?? null;
}

/** Start the server once and list its tools. No tool is executed. */
async function probe(platform: Platform, name: string, folder: string, manifest: BundleManifest, config: unknown, cwd: string): Promise<void> {
  const server = await startServer(platform, name, folder, manifest, config);
  let session;
  try {
    session = await openMcpSession({ platform, cwd, timeoutMs: PROBE_TIMEOUT, server: { command: server.target, args: server.args.map(String), env: server.env } });
    await session.listTools();
  } catch (error) {
    throw new Error(`Paket tidak dapat dijalankan: ${error instanceof Error ? error.message : 'server MCP tidak menjawab.'}`);
  } finally { session?.close(); }
}

/**
 * Install or update an approved package. The connector only switches to the new files after the new server
 * answered, so any failure leaves the previous version, its configuration and its switches as they were.
 */
export async function installPackage(target: InstallTarget, staged: StagedPackage, config: ConfigValues, expectedDir?: string | null): Promise<void> {
  try {
    await modify(target.scope.base, () => installApproved(target, staged, config, expectedDir));
  } finally { await discardPackage(target.platform, staged); }
}

async function installApproved({ platform, repo, hub, scope }: InstallTarget, staged: StagedPackage, config: ConfigValues, expectedDir?: string | null): Promise<void> {
  const { base, keyBase } = scope, { name, manifest } = staged;
  if (staged.base !== base) throw new Error('Lokasi pemasangan berubah. Pilih paket lagi.');
  if (staged.problem) throw new Error(staged.problem);
  resolveConfig(manifest, config);
  const previous = await installedVersion(platform, base, name);
  if (expectedDir !== undefined && (previous?.dir ?? null) !== expectedDir) throw new Error('Versi terpasang berubah. Pilih paket lagi.');
  const bundle: BundleRef = { version: manifest.version, dir: `${manifest.version}-${crypto.randomUUID().slice(0, 8)}`, source: staged.source };
  const folder = packageFolder(base, name, bundle), parent = folder.slice(0, folder.lastIndexOf('/'));
  await safeFolder(platform, base);
  await platform.fs.mkdirp(parent);
  if (await realPath(platform, parent) !== parent) throw new Error('Folder paket MCP tidak aman.');
  const key = connectorKey(keyBase, name, 'mcpb:' + name), authKey = 'ext.auth.' + key;
  const settings: [string, unknown][] = [[authKey, { config }]];
  if (!previous) settings.push(['ext.trust.' + key, true], ['ext.default.' + key, true]);
  const before = await Promise.all(settings.map(async ([key]) => [key, await repo.getSetting(key, null)] as const));
  try {
    await platform.fs.rename(staged.staging + '/files', folder);
    await probe(platform, name, folder, manifest, config, base);
    for (const [key, value] of settings) await repo.setSetting(key, value);
    await (await mcpStore(platform, base)).save(name, bundle);
  } catch (error) {
    await Promise.all(before.map(([key, value]) => repo.setSetting(key, value).catch(() => {})));
    await platform.proc.run('/bin/rm', ['-rf', '--', previous ? folder : parent], { timeout: 60_000 }).catch(() => {});
    throw error;
  }
  if (previous) {
    // Sessions a running turn opened from the old files while the new version was checked.
    await endConnector(hub, { name, authKey });
    await run(platform, '/bin/rm', ['-rf', '--', packageFolder(base, name, previous)], 'Versi baru terpasang, tetapi file versi lama tidak dapat dihapus.');
  }
}

async function checkInstalled(platform: Platform, item: McpItem): Promise<void> {
  const current = await installedVersion(platform, item.base, item.name);
  if (!current || current.dir !== item.bundle?.dir) throw new Error('Versi terpasang berubah. Buka ulang pengaturan paket.');
}

/** Save new configuration for an installed package after checking that the server still starts with it. */
export async function configurePackage({ platform, repo, hub }: InstallTarget, item: McpItem, config: ConfigValues): Promise<void> {
  const bundle = item.bundle;
  if (!bundle) return;
  await modify(item.base, async () => {
    await checkInstalled(platform, item);
    const { folder, manifest } = await installedManifest(platform, item.base, item.name, bundle);
    await probe(platform, item.name, folder, manifest, config, item.base);
    await repo.setSetting(item.authKey, { config });
    await endConnector(hub, item);
  });
}

/** Stop and remove a package together with its configuration and permission. */
export async function removePackage({ platform, repo, hub }: InstallTarget, item: McpItem): Promise<void> {
  if (!item.bundle) return;
  await modify(item.base, async () => {
    await checkInstalled(platform, item);
    const folder = await safeFolder(platform, item.base);
    await (await mcpStore(platform, item.base)).save(item.name, null);
    await endConnector(hub, item);
    const key = connectorKey(item.keyBase, item.name, item.target);
    await Promise.all([
      repo.setSetting(item.authKey, null),
      repo.setSetting('ext.trust.' + key, false),
      repo.setSetting('ext.default.' + key, false),
      run(platform, '/bin/rm', ['-rf', '--', `${folder}/${item.name}`], 'Konektor dihapus, tetapi file paketnya tidak dapat dihapus.'),
    ]);
  });
}
