import { expect, test } from 'bun:test';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { APP_VERSION } from '../../src/core/app-version.js';
import { logTurnContext, logTurnEnd } from '../../src/core/log/events.js';
import { createLogger, errorFields } from '../../src/core/log/logger.js';
import { readRecentTurnContext } from '../../src/core/log/read.js';
import { redactMessage, redactStack } from '../../src/core/log/redact.js';
import type { Platform } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { inTemp } from '../temp.js';

const platformAt = (home: string): Platform => {
  const node = createNodePlatform();
  return { ...node, fs: { ...node.fs, home: async () => home } };
};
const readLog = async (home: string, name = 'app.jsonl') => (
  (await readFile(`${home}/.stasiunai/logs/${name}`, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
);

const TOKEN = 'sk-ant-api03-abcdefghijklmnop1234567890';
const PROMPT = 'Tolong rahasiakan rencana peluncuran produk kami';
const CONTENT = 'baris rahasia dari berkas gaji karyawan';

test('messages lose credentials, environment values, prompts, quoted content and the home folder', () => {
  const message = redactMessage(`Gagal ${TOKEN} API_URL=https://x.test/y di /Users/budi/proyek: ${PROMPT}`, [PROMPT]);
  expect(message).not.toContain(TOKEN);
  expect(message).not.toContain('x.test');
  expect(message).not.toContain('budi');
  expect(message).not.toContain('rahasiakan');
  expect(message).toContain('~/proyek');
  expect(redactMessage(`Unexpected token in "${CONTENT}"`)).not.toContain('gaji');
  expect(redactMessage('JSON Parse error: Unexpected identifier "gaji"')).not.toContain('gaji');
  expect(redactMessage(`baris pertama\n${CONTENT}`)).toBe('baris pertama');
});

test('a stack keeps only its call frames', () => {
  const stack = `Error: ${CONTENT}\n${CONTENT}\n    at run (/Users/budi/app/a.ts:1:2)\nstart@tauri://localhost/assets/app.js:10:4`;
  expect(redactStack(stack)).toBe('at run (~/app/a.ts:1:2)\nstart@tauri://localhost/assets/app.js:10:4');
});

test('lines written before the platform is ready are kept, up to a limit', () => inTemp(async home => {
  const log = createLogger({ bufferLimit: 3 });
  for (let count = 0; count < 5; count++) log.info('app', 'early', { count });
  await log.attach(platformAt(home));
  const lines = await readLog(home);
  expect(lines.map(line => line.event)).toEqual(['log-dropped', 'early', 'early', 'early']);
  expect(lines[0].count).toBe(2);
}));

test('rotation keeps the total size within the fixed limit', () => inTemp(async home => {
  const log = createLogger({ maxFileBytes: 600, delayMs: 10_000 });
  await log.attach(platformAt(home));
  for (let count = 0; count < 200; count++) {
    log.info('app', 'filler', { count, message: 'x'.repeat(60) });
    if (count % 7 === 0) await log.flush();
  }
  await log.flush();
  const folder = `${home}/.stasiunai/logs`;
  const names = (await readdir(folder)).sort();
  expect(names).toEqual(['app.1.jsonl', 'app.2.jsonl', 'app.jsonl']);
  for (const name of names) expect((await stat(`${folder}/${name}`)).size).toBeLessThanOrEqual(600);
  expect((await readLog(home)).at(-1).count).toBe(199);
}));

test('a log folder that cannot be written never fails the caller', () => inTemp(async home => {
  await writeFile(`${home}/.stasiunai`, 'bukan folder');
  const log = createLogger();
  await log.attach(platformAt(home));
  expect(() => log.error('turn', 'turn-failed', { turnId: 'a' })).not.toThrow();
  await log.flush();
}));

test('a failed turn of every agent is traceable by its turn ID, without any content', () => inTemp(async home => {
  const log = createLogger();
  await log.attach(platformAt(home));
  for (const agent of ['claude', 'codex', 'agy']) {
    const ref = { chatId: `chat-${agent}`, turnId: `turn-${agent}`, agent };
    log.info('turn', 'turn-start', ref);
    const error = Object.assign(new Error(`${TOKEN} ${PROMPT}`), { code: 'EAGENT' });
    logTurnEnd(ref, {
      status: 'error', durationMs: 12, thrown: error,
      error: { code: 'EAGENT', message: `Ditolak ${TOKEN}: ${PROMPT}. Isi: '${CONTENT}'` },
    }, [PROMPT], log);
  }
  log.warn('cli', 'custom', errorFields(new Error(`password=hunter22 ${TOKEN}`)));
  await log.flush();
  const raw = await readFile(`${home}/.stasiunai/logs/app.jsonl`, 'utf8');
  for (const secret of [TOKEN, 'rahasiakan', 'gaji', 'hunter22']) expect(raw).not.toContain(secret);
  const lines = await readLog(home);
  for (const agent of ['claude', 'codex', 'agy']) {
    const turn = lines.filter(line => line.turnId === `turn-${agent}`);
    expect(turn.map(line => line.event)).toEqual(['turn-start', 'turn-failed']);
    expect(turn[1]).toMatchObject({ level: 'error', code: 'EAGENT', durationMs: 12 });
  }
}));

test('the logged app version matches the packaged one', async () => {
  const root = new URL('../../', import.meta.url);
  for (const file of ['package.json', 'src-tauri/tauri.conf.json']) {
    expect(JSON.parse(await readFile(new URL(file, root), 'utf8')).version).toBe(APP_VERSION);
  }
});

test('turn context lines carry sizes only and read back newest first', () => inTemp(async home => {
  const platform = platformAt(home);
  const log = createLogger();
  await log.attach(platform);
  const parts = { instructions: 60, context: 20, extensions: 10, device: 0, request: 5, session: 5 };
  const usage = { inputTokens: 100, cacheReadTokens: 40, outputTokens: 7, contextWindow: 200000, note: PROMPT };
  logTurnContext({ chatId: 'c', turnId: 't1', agent: 'codex' }, { enabled: true, resumed: false, model: 'm', sent: { total: 100, parts }, usage }, log);
  logTurnContext({ chatId: 'c', turnId: 't2', agent: 'agy' }, { enabled: false, resumed: true, sent: null, usage: null }, log);
  await log.flush();
  await writeFile(`${home}/.stasiunai/logs/app.jsonl`, `${await readFile(`${home}/.stasiunai/logs/app.jsonl`, 'utf8')}{"event":"turn-context"`);
  const entries = await readRecentTurnContext(platform);
  expect(entries.map(entry => entry.turnId)).toEqual(['t2', 't1']);
  expect(entries[0]).toMatchObject({ contextMode: 'off', sessionMode: 'resumed' });
  expect(entries[0].inputTokens).toBeUndefined();
  expect(entries[1]).toMatchObject({ contextMode: 'on', sessionMode: 'new', sentTotal: 100, sentInstructions: 60, inputTokens: 100, cacheReadTokens: 40, outputTokens: 7 });
  expect(JSON.stringify(entries)).not.toContain('rahasiakan');
  expect((await readRecentTurnContext(platform, 1)).length).toBe(1);
}));
