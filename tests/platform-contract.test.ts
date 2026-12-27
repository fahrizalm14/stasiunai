import { expect, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractCases } from './platform-contract.js';

for (const name of Object.keys(contractCases)) {
  test(`Node contract: ${name}`, async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'stasiun-platform-')));
    try {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, 'platform-contract-node.ts'), name], {
        env: { ...process.env, HOME: home, STASIUN_LIVE: '0' },
        stderr: 'pipe',
      });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(stderr).toBe('');
      expect(code).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  // Some cases wait for real process timeouts.
  }, 30_000);
}
