import type { Platform } from '../platform/contract.js';
import { snapshotDirectory } from './artifact-paths.js';
import { listSessionImages, readImageDataUrl, safeArtifactName } from './artifacts.js';
import { realPath } from './scoped-files.js';

interface ImageFingerprint {
  base64: string;
  digest: string;
}

interface SaveImageInput {
  conversationId: string;
  agent: string;
  home: string;
  sourcePath: string;
}

interface GeneratedImageInput {
  agent: string;
  conversationId: string;
  sessionId?: string;
}

async function readImage(platform: Platform, path: string, scope: { home: string }): Promise<ImageFingerprint | null> {
  try {
    const url = await readImageDataUrl(platform, path, scope);
    const base64 = url.slice(url.indexOf(',') + 1);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(base64)));
    return { base64, digest: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') };
  } catch {
    return null;
  }
}

async function saveImage(platform: Platform, { conversationId, agent, home, sourcePath }: SaveImageInput, image: ImageFingerprint): Promise<string | null> {
  try {
    if (!conversationId || !platform.proc?.run) return null;
    const dir = await snapshotDirectory(platform, home, safeArtifactName(conversationId));
    const images = `${dir}/images`;
    if (!await platform.fs.exists(images)) await platform.fs.mkdirp(images);
    if (await realPath(platform, images) !== images) return null;
    const ext = sourcePath.slice(sourcePath.lastIndexOf('.'));
    const name = safeArtifactName(sourcePath.slice(0, -ext.length)).slice(0, 120);
    const dest = `${images}/${safeArtifactName(agent)}-${image.digest}-${name}${ext}`;
    if (await platform.fs.exists(dest) && await realPath(platform, dest, { file: true }) === dest) return dest;

    const temp = `${images}/.${crypto.randomUUID()}.tmp`;
    const written = await platform.proc.run('/usr/bin/base64', ['-D', '-o', temp], { input: image.base64 });
    if (written.code !== 0) return null;
    await platform.fs.rename(temp, dest);
    return dest;
  } catch {
    return null;
  }
}

/** Capture source fingerprints before a turn and register each changed image afterward. */
export async function trackGeneratedImages(platform: Platform, { agent, conversationId, sessionId }: GeneratedImageInput): Promise<(id: string | undefined) => AsyncGenerator<string>> {
  const before = new Map<string, string>();
  const home = await platform.fs.home().catch(() => '');
  async function* images(id: string | undefined): AsyncGenerator<{ path: string; image: ImageFingerprint }> {
    if (!home || !id) return;
    const files = await listSessionImages(platform, { agent, home, sessionId: id });
    for (const { path } of files.sort((a, b) => a.name.localeCompare(b.name))) {
      const image = await readImage(platform, path, { home });
      if (image) yield { path, image };
    }
  }
  for await (const { path, image } of images(sessionId)) before.set(path, image.digest);
  return async function* changes(id: string | undefined): AsyncGenerator<string> {
    for await (const { path, image } of images(id)) {
      if (before.get(path) === image.digest) continue;
      yield await saveImage(platform, { conversationId, sourcePath: path, agent, home }, image) ?? path;
    }
  };
}
