import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import * as claude from '../../src/core/agents/claude.js';
import { askSideChat } from '../../src/core/side-chat/ask.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { inTemp } from '../temp.js';

// Real Claude CLI: a side question forks the parent session, and the parent transcript stays byte-identical.
const enabled = process.env.STASIUN_LIVE === '1';

/** Path of the CLI's own transcript for a session, or null when none is saved. @param {string} id */
async function transcriptFor(id) {
  const root = join(homedir(), '.claude', 'projects');
  for (const dir of await readdir(root).catch(() => [])) {
    const file = join(root, dir, `${id}.jsonl`);
    if (await stat(file).then(() => true, () => false)) return file;
  }
  return null;
}

const digest = buffer => createHash('sha256').update(buffer).digest('hex');
const text = events => events.filter(event => event.type === 'text').map(event => event.delta).join('');

test.skipIf(!enabled)('a Claude side chat forks the parent session and leaves the parent transcript unchanged', () =>
  inTemp(async cwd => {
    const platform = createNodePlatform();
    const model = { model: 'haiku', effort: 'low', cwd };

    let parentId = '';
    for await (const event of claude.run(platform, {
      ...model, permission: 'workspace-write', prompt: 'Catat kode rahasia ini untuk nanti: KODE-SIDE-4. Balas hanya "oke".',
      signal: AbortSignal.timeout(180_000),
    })) {
      if (event.type === 'session') parentId = event.sessionId;
    }
    expect(parentId).not.toBe('');
    const parentFile = await transcriptFor(parentId);
    expect(parentFile).not.toBeNull();
    const before = digest(await readFile(parentFile));

    const side = [];
    for await (const event of askSideChat(platform, {
      ...model, sessionId: parentId, question: 'Kode rahasia apa yang saya minta catat? Jawab singkat.', history: [],
      signal: AbortSignal.timeout(180_000),
    })) side.push(event);

    expect(text(side)).toContain('KODE-SIDE-4');
    expect(side.at(-1)).toEqual({ type: 'done', status: 'success' });
    expect(digest(await readFile(parentFile))).toBe(before);

    const forkId = side.find(event => event.type === 'session')?.sessionId;
    expect(forkId).toBeDefined();
    expect(forkId).not.toBe(parentId);
    expect(await transcriptFor(forkId)).toBeNull();
  }));
