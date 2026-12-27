// Turn an installed package into a stdio connector: manifest and files are checked again on every start.
import type { Platform } from '../../platform/contract.js';
import type { BundleRef, HttpServer } from '../mcp-store.js';
import { decodeFileText, isInsidePath, readBoundedFile, realPath } from '../scoped-files.js';
import { type BundleManifest, expandStart, type PackageFiles, parseManifest, resolveConfig, secretValues } from './manifest.js';
import { findRuntime, incompatibility } from './runtime.js';

const MANIFEST_LIMIT = 1048576;

export const packagesFolder = (base: string): string => base + '/mcpb';
export const packageFolder = (base: string, name: string, bundle: BundleRef): string => `${packagesFolder(base)}/${name}/${bundle.dir}`;

export async function readManifest(platform: Platform, folder: string, files: PackageFiles = { has: () => true }): Promise<BundleManifest> {
  const data = await readBoundedFile(platform, folder + '/manifest.json', MANIFEST_LIMIT);
  if (data.truncated) throw new Error('manifest.json terlalu besar.');
  return parseManifest(decodeFileText(data.base64), files);
}

/** Start command of an unpacked package. `args` and `env` can hold secrets and must not be logged. */
export async function startServer(platform: Platform, name: string, folder: string, manifest: BundleManifest, stored: unknown): Promise<HttpServer> {
  const problem = await incompatibility(platform, manifest);
  if (problem) throw new Error(problem);
  const config = resolveConfig(manifest, stored);
  let command: string;
  if ('runtime' in manifest.command) {
    const { runtime } = manifest.command;
    const found = await findRuntime(platform, runtime, manifest.runtimes[runtime]);
    if (!found) throw new Error('Program yang menjalankan paket tidak ditemukan.');
    command = found.path;
  } else {
    command = await realPath(platform, `${folder}/${manifest.command.file}`, { file: true });
    if (!isInsidePath(folder, command)) throw new Error('Program paket berada di luar folder pemasangan.');
  }
  const { args, env } = expandStart(manifest, folder, await platform.fs.home(), config);
  return { name, target: command, args, env, enabled: true, headers: {}, query: '', secrets: secretValues(manifest, config) };
}

export async function packageServer(platform: Platform, base: string, name: string, bundle: BundleRef, stored: unknown): Promise<HttpServer> {
  const { folder, manifest } = await installedManifest(platform, base, name, bundle);
  return startServer(platform, name, folder, manifest, stored);
}

export async function installedManifest(platform: Platform, base: string, name: string, bundle: BundleRef): Promise<{ folder: string; manifest: BundleManifest }> {
  const folder = packageFolder(base, name, bundle);
  if (!await platform.fs.exists(folder) || await realPath(platform, folder) !== folder) throw new Error('File paket tidak ditemukan. Pasang lagi dari file .mcpb.');
  if (await realPath(platform, folder + '/manifest.json', { file: true }) !== folder + '/manifest.json') throw new Error('Manifest paket tidak aman.');
  return { folder, manifest: await readManifest(platform, folder) };
}
