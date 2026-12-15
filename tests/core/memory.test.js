import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { buildIndex } from '../../src/core/memory/index.js';
import { createExtractor } from '../../src/core/memory/extract.js';
import { createMemoryScopes } from '../../src/core/memory/scopes.js';
import { createMemoryStore } from '../../src/core/memory/store.js';
import { applyBlock, BEGIN, createMemorySync, END } from '../../src/core/memory/sync.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createMemoryServices } from '../../src/ui/memory-services.js';
import { withStoreDir } from '../store/fixture.js';

const platform = createNodePlatform();
const fact = (name, extra = {}) => ({ name, type: 'user', description: `Fakta ${name}`, body: 'Isi.', ...extra });

test('store creates, deduplicates, updates, removes and undoes without touching unchanged files', () => withStoreDir(async dir => {
  const store = createMemoryStore(platform, { dir: `${dir}/memory` });
  const first = await store.put(fact('bahasa'));
  expect(first.action).toBe('created');
  const path = `${dir}/memory/bahasa.md`;
  const before = (await stat(path)).mtimeMs;
  expect((await store.put(fact('bahasa'))).action).toBe('unchanged');
  expect((await stat(path)).mtimeMs).toBe(before);

  const dup = await store.put(fact('bahasa-lain', { description: 'fakta  BAHASA!' }));
  expect(dup.action).toBe('updated');
  expect((await store.list()).map(m => m.name)).toEqual(['bahasa']);

  const updated = await store.put(fact('bahasa', { body: 'Baru.' }));
  await store.undo(updated);
  expect((await store.get('bahasa')).body).toBe('Isi.');

  const removed = await store.remove('bahasa');
  expect(await store.list()).toEqual([]);
  await store.undo(removed);
  expect((await store.list()).length).toBe(1);
  expect(await readFile(`${dir}/memory/INDEX.md`, 'utf8')).toContain('- bahasa: fakta BAHASA!');
  await expect(store.put(fact('Salah Nama!'))).rejects.toThrow('Nama memori');
}));

test('index is deterministic, ordered, and fits its byte budget', () => {
  const a = [fact('b', { type: 'project' }), fact('a'), fact('c', { type: 'feedback' })];
  const text = buildIndex(a);
  expect(text).toBe(buildIndex([...a].reverse()));
  expect(text.indexOf('- a:')).toBeLessThan(text.indexOf('- c:'));
  expect(text.indexOf('- c:')).toBeLessThan(text.indexOf('- b:'));
  const many = Array.from({ length: 300 }, (_, i) => fact(`m${String(i).padStart(3, '0')}`, { description: 'x'.repeat(140) }));
  expect(new TextEncoder().encode(buildIndex(many, 3000)).length).toBeLessThanOrEqual(3000);
  expect(buildIndex([])).toBe('');
});

test('applyBlock keeps outside text, replaces in place, and refuses corrupt markers', () => {
  const block = `${BEGIN}\nA\n${END}`;
  expect(applyBlock('milik saya\n', block)).toBe(`milik saya\n\n${block}\n`);
  const once = applyBlock('atas\n\n' + block + '\nbawah\n', `${BEGIN}\nB\n${END}`);
  expect(once).toBe(`atas\n\n${BEGIN}\nB\n${END}\nbawah\n`);
  expect(applyBlock(`x ${BEGIN} tanpa akhir`, block)).toBeNull();
  expect(applyBlock(`${block}\n${block}`, block)).toBeNull();
});

test('sync writes only on flush, only when bytes change, and keeps user text', () => withStoreDir(async dir => {
  const memory = createMemoryStore(platform, { dir: `${dir}/.stasiunai/memory` });
  const sync = createMemorySync(platform, { memory, home: dir });
  await mkdir(`${dir}/.claude`, { recursive: true });
  await writeFile(`${dir}/.claude/CLAUDE.md`, 'aturan saya\n');
  await memory.put(fact('bahasa'));
  sync.markDirty();

  const written = await sync.flush();
  expect(written.map(r => r.status)).toEqual(['written', 'written', 'written']);
  const claude = await readFile(`${dir}/.claude/CLAUDE.md`, 'utf8');
  expect(claude.startsWith('aturan saya\n')).toBe(true);
  expect(claude).toContain('- bahasa: Fakta bahasa');
  expect(await readFile(`${dir}/.gemini/AGENTS.md`, 'utf8')).toContain(BEGIN);

  expect(await sync.flush()).toEqual([]);
  const mtime = (await stat(`${dir}/.claude/CLAUDE.md`)).mtimeMs;
  expect((await sync.flush({ force: true })).map(r => r.status)).toEqual(['unchanged', 'unchanged', 'unchanged']);
  expect((await stat(`${dir}/.claude/CLAUDE.md`)).mtimeMs).toBe(mtime);

  await writeFile(`${dir}/.codex/AGENTS.md`, `rusak ${BEGIN}`);
  sync.markDirty();
  const again = await sync.flush();
  expect(again.find(r => r.agent === 'codex').status).toBe('skipped');
  expect(await readFile(`${dir}/.codex/AGENTS.md`, 'utf8')).toBe(`rusak ${BEGIN}`);
}));

test('project link is created only when AGENTS.md exists and CLAUDE.md does not', () => withStoreDir(async dir => {
  const sync = createMemorySync(platform, { memory: createMemoryStore(platform, { dir: `${dir}/m` }), home: dir });
  expect(await sync.ensureProjectLink(dir)).toBe(false);
  await writeFile(`${dir}/AGENTS.md`, 'x');
  const created = await Promise.all([sync.ensureProjectLink(dir), sync.ensureProjectLink(dir)]);
  expect(created.filter(Boolean)).toHaveLength(1);
  expect(await readFile(`${dir}/CLAUDE.md`, 'utf8')).toBe('@AGENTS.md\n');
  expect(await sync.ensureProjectLink(dir)).toBe(false);
}));

test('a fresh Claude project session shares instructions; resuming defers edits', () => withStoreDir(async dir => {
  const platform = createNodePlatform();
  platform.fs.home = async () => dir;
  const cwd = `${dir}/project`;
  await mkdir(cwd);
  await writeFile(`${cwd}/AGENTS.md`, 'Aturan proyek');
  let session = null;
  const repo = {
    async listMessages() { return []; },
    async getLastAgentSession() { return session; },
  };
  const memory = createMemoryServices({ getPlatform: () => platform, getRepo: () => repo });
  const input = { conversationId: 'chat', toAgent: 'claude', projectId: 'project', cwd, prompt: 'Mulai' };
  expect(await platform.fs.exists(`${dir}/.claude/CLAUDE.md`)).toBe(false);
  expect((await memory.prepareContext(input)).resume).toBe(false);
  expect(await readFile(`${cwd}/CLAUDE.md`, 'utf8')).toBe('@AGENTS.md\n');
  const rules = `${dir}/.claude/CLAUDE.md`;
  const before = await readFile(rules, 'utf8');
  await memory.remember('Gunakan Bun');
  session = { sessionId: 'claude' };
  expect((await memory.prepareContext(input)).resume).toBe(true);
  expect(await readFile(rules, 'utf8')).toBe(before);
  session = null;
  await memory.prepareContext(input);
  expect(await readFile(rules, 'utf8')).toContain('Gunakan Bun');
}));

test('a memory edit during a flush is synced at the next session boundary', async () => {
  const platform = createFakePlatform();
  const memory = createMemoryStore(platform);
  const sync = createMemorySync(platform, { memory });
  const writeStarted = Promise.withResolvers();
  const resumeWrite = Promise.withResolvers();
  const writeText = platform.fs.writeText;
  platform.fs.writeText = async (path, text) => {
    if (path.endsWith('/.claude/CLAUDE.md.stasiunai.tmp')) {
      writeStarted.resolve();
      await resumeWrite.promise;
    }
    await writeText(path, text);
  };

  const first = sync.flush();
  await writeStarted.promise;
  await memory.put(fact('revisi'));
  sync.markDirty();
  resumeWrite.resolve();
  await first;
  expect(sync.isDirty).toBe(true);
  await Promise.all([sync.flush(), sync.flush()]);
  expect(sync.isDirty).toBe(false);
  for (const file of ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/AGENTS.md']) {
    expect(await platform.fs.readText(`~/${file}`)).toContain('- revisi: Fakta revisi');
  }
});

test('memory extraction resumes from a stored message ID after reopening', async () => {
  const prompts = [];
  const platform = createFakePlatform({
    delay: 0,
    scenario({ args }) { prompts.push(args.at(-1)); return 'empty-memory'; },
    loadSample: async () => ({
      stdout: [
        { type: 'item.completed', item: { type: 'agent_message', text: '[]' } },
        { type: 'turn.completed', usage: {} },
      ].map(row => JSON.stringify(row)).join('\n'),
    }),
  });
  const settings = new Map();
  const rows = [{ id: 'db-1', role: 'assistant', status: 'done', text: 'Konteks lama. '.repeat(60) }];
  const repo = {
    async listMessages() { return [...rows]; },
    async getSetting(key) { return settings.get(key) ?? null; },
    async setSetting(key, value) { settings.set(key, value); },
  };
  const deps = { getPlatform: () => platform, getRepo: () => repo };
  const conversation = { persisted: true, id: 'chat', messages: [{ ...rows[0], id: 'ui-1' }] };
  await createMemoryServices(deps).extractFrom(conversation);
  expect(settings.get('memoryMark:chat')).toStartWith('db-1|');

  rows.push({ id: 'db-2', role: 'user', text: 'Konteks baru. '.repeat(60) });
  const reopened = { ...conversation, messages: [...rows] };
  await createMemoryServices(deps).extractFrom(reopened);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('Konteks baru');
  expect(prompts[1]).not.toContain('Konteks lama');
  expect(settings.get('memoryMark:chat')).toStartWith('db-2|');
});

test('extractor skips small or unchanged input, saves valid items, drops secrets, and marks sync dirty', () => withStoreDir(async dir => {
  const scopes = createMemoryScopes(platform, { root: dir });
  const memory = scopes.global;
  let dirty = 0;
  let calls = 0;
  let output = JSON.stringify([
    fact('suka-bun', { type: 'feedback', scope: 'global' }),
    fact('pakai-bun', { type: 'project', scope: 'project' }),
    fact('rahasia', { body: 'token: abcdef123456' }),
    { name: 'Rusak', type: 'x' },
  ]);
  const marks = new Map();
  const extractor = createExtractor({
    scopes,
    sync: { markDirty() { dirty += 1; } },
    runTask: async () => { calls += 1; return `Berikut: ${output}`; },
    getMark: async id => marks.get(id) ?? null,
    setMark: async (id, mark) => { marks.set(id, mark); },
  });
  const long = 'kalimat panjang '.repeat(60);
  const messages = [{ id: '1', role: 'user', text: long }, { id: '2', role: 'assistant', text: long }];

  expect((await extractor.run('c', [{ id: '1', role: 'user', text: 'pendek' }])).skipped).toBe('too-small');
  expect(calls).toBe(0);
  const result = await extractor.run('c', messages, { projectId: 'p1' });
  expect(result.saved.map(r => `${r.scope}:${r.memory.name}`)).toEqual(['global:suka-bun', 'project:pakai-bun']);
  expect((await scopes.project('p1').list()).map(m => m.name)).toEqual(['pakai-bun']);
  expect((await memory.list()).map(m => m.name)).toEqual(['suka-bun']);
  expect(dirty).toBe(1);
  expect((await extractor.run('c', messages)).skipped).toBe('too-small');
  expect(calls).toBe(1);
  const more = [...messages, { id: '3', role: 'user', text: long }];
  output = '[]';
  expect((await extractor.run('c', more)).saved).toEqual([]);
  expect(calls).toBe(2);
}));

test('project scope is isolated, validated, only listed in its own first-message context', () => withStoreDir(async dir => {
  const scopes = createMemoryScopes(platform, { root: dir });
  await scopes.global.put(fact('umum'));
  await scopes.project('p1').put(fact('khusus', { type: 'project' }));
  expect((await scopes.global.list()).map(m => m.name)).toEqual(['umum']);
  expect(await scopes.firstMessageContext(null)).toBe('');
  expect(await scopes.firstMessageContext('p2')).toBe('');
  const context = await scopes.firstMessageContext('p1');
  expect(context).toContain('- khusus:');
  expect(context).not.toContain('umum');
  expect(() => scopes.project('../x')).toThrow('ID proyek');
}));

test('managed block always starts with the stable app note, even with no memories', () => withStoreDir(async dir => {
  const memory = createMemoryStore(platform, { dir: `${dir}/.stasiunai/memory` });
  const sync = createMemorySync(platform, { memory, home: dir });
  await sync.flush({ force: true });
  const text = await readFile(`${dir}/.claude/CLAUDE.md`, 'utf8');
  expect(text).toContain('panel Artefak');
  expect(text).not.toContain('Memori (baca file');
  const before = (await stat(`${dir}/.claude/CLAUDE.md`)).mtimeMs;
  await sync.flush({ force: true });
  expect((await stat(`${dir}/.claude/CLAUDE.md`)).mtimeMs).toBe(before);
}));
