import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const testRoot = fileURLToPath(new URL('../.stasiunai-test/', import.meta.url));

export async function inTemp(task) {
  await mkdir(testRoot, { recursive: true });
  const cwd = await mkdtemp(join(testRoot, 'run-'));
  try {
    return await task(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
