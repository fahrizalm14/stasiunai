import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../.stasiunai-test/', import.meta.url));

export async function withStoreDir(run) {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'store-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
