import { expect, test } from 'bun:test';
import { APP_NOTE } from '../../src/core/memory/prefix.js';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { buildIndex } from '../../src/core/memory/index.js';
import type { Memory } from '../../src/core/memory/format.js';
import { createExtractor } from '../../src/core/memory/extract.js';
import { createMemoryScopes } from '../../src/core/memory/scopes.js';
import { createMemoryStore } from '../../src/core/memory/store.js';
import { containsSecret } from '../../src/core/memory/secrets.js';
import { BEGIN, cleanLegacyBlocks, END, ensureProjectLink, removeBlockText } from '../../src/core/memory/sync.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import type { Platform } from '../../src/platform/contract.js';
import { createMemoryServices } from '../../src/ui/memory-services.js';
import { must } from '../platform/mock.js';
import { withStoreDir } from '../store/fixture.js';

type ExtractorScopes = Parameters<typeof createExtractor>[0]['scopes'];

const platform = createNodePlatform();
const fact = (name: string, extra: Partial<Memory> = {}): Memory => ({ name, type: 'user', description: `Fakta ${name}`, body: 'Isi.', ...extra });

/** Node platform rooted at a temp home that records every file write. */
function recordingPlatform(home: string): { platform: Platform; writes: string[] } {
  const base = createNodePlatform();
  const writes: string[] = [];
  const fs: Platform['fs'] = Object.create(base.fs);
  fs.home = async () => home;
  fs.writeText = async (path, text) => { writes.push(path); return base.fs.writeText(path, text); };
  fs.rename = async (from, to) => { writes.push(to); return base.fs.rename(from, to); };
  // An empty login PATH keeps the CLI lookup away from the CLIs installed on this machine.
  const run: Platform['proc']['run'] = async (cmd, args, options) => cmd === '/usr/bin/env' && !args.length
    ? { stdout: 'PATH=\n', stderr: '', code: 0, signal: null, truncated: false }
    : base.proc.run(cmd, args, options);
  return { platform: { ...base, fs, proc: { ...base.proc, run } }, writes };
}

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
  expect(must(await store.get('bahasa'), 'bahasa').body).toBe('Isi.');

  const removed = await store.remove('bahasa');
  expect(await store.list()).toEqual([]);
  await store.undo(removed);
  expect((await store.list()).length).toBe(1);
  await expect(store.put(fact('Salah Nama!'))).rejects.toThrow('Nama memori');
}));

test('pending files are kept out of the active list and the index; entry limit applies', () => withStoreDir(async dir => {
  const store = createMemoryStore(platform, { dir: `${dir}/m`, maxEntries: 2 });
  await store.put(fact('a'));
  await store.put(fact('b', { status: 'pending', origin: 'auto', created: 5 }));
  expect((await readFile(`${dir}/m/b.md`, 'utf8'))).toContain('status: pending');
  expect((await store.listActive()).map(m => m.name)).toEqual(['a']);
  expect(await store.index()).not.toContain('- b:');
  await expect(store.put(fact('c'))).rejects.toThrow('Memori penuh');
  const kept = await store.put(fact('b', { body: 'Baru.' }));
  expect(kept.memory).toMatchObject({ origin: 'auto', created: 5 });
}));

test('index is deterministic, ordered, and fits its byte budget', () => {
  const a = [fact('b', { type: 'project' }), fact('a'), fact('c', { type: 'feedback' })];
  expect(buildIndex(a)).toBe(buildIndex([...a].reverse()));
  const many = Array.from({ length: 300 }, (_, i) => fact(`m${String(i).padStart(3, '0')}`, { description: 'x'.repeat(140) }));
  expect(new TextEncoder().encode(buildIndex(many, 3000)).length).toBeLessThanOrEqual(3000);
  expect(buildIndex([])).toBe('');
});

test('removeBlockText cuts only between the markers and refuses corrupt markers', () => {
  const block = `${BEGIN}\nA\n${END}`;
  expect(removeBlockText(`atas\n\n${block}\nbawah\n`)).toBe('atas\nbawah\n');
  expect(removeBlockText(`milik saya\n\n${block}\n`)).toBe('milik saya\n');
  expect(removeBlockText(`${block}\n`)).toBe('');
  expect(removeBlockText('tanpa blok\n')).toBe('tanpa blok\n');
  expect(removeBlockText(`x ${BEGIN} tanpa akhir`)).toBeNull();
  expect(removeBlockText(`${block}\n${block}`)).toBeNull();
});

test('legacy cleanup only runs on request and keeps user text', () => withStoreDir(async dir => {
  await mkdir(`${dir}/.claude`, { recursive: true });
  await mkdir(`${dir}/.codex`, { recursive: true });
  await writeFile(`${dir}/.claude/CLAUDE.md`, `aturan saya\n\n${BEGIN}\nlama\n${END}\n`);
  await writeFile(`${dir}/.codex/AGENTS.md`, `rusak ${BEGIN}`);
  const results = await cleanLegacyBlocks(platform, { home: dir });
  expect(results.map(r => r.status)).toEqual(['removed', 'corrupt', 'missing']);
  expect(await readFile(`${dir}/.claude/CLAUDE.md`, 'utf8')).toBe('aturan saya\n');
  expect(await readFile(`${dir}/.codex/AGENTS.md`, 'utf8')).toBe(`rusak ${BEGIN}`);
}));

test('project link is created only when AGENTS.md exists and CLAUDE.md does not', () => withStoreDir(async dir => {
  expect(await ensureProjectLink(platform, dir)).toBe(false);
  await writeFile(`${dir}/AGENTS.md`, 'x');
  const created = await Promise.all([ensureProjectLink(platform, dir), ensureProjectLink(platform, dir)]);
  expect(created.filter(Boolean)).toHaveLength(1);
  expect(await readFile(`${dir}/CLAUDE.md`, 'utf8')).toBe('@AGENTS.md\n');
}));

test('new memories are born in the session; edits and deletes append corrections; secrets are refused', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const scopes = createMemoryScopes(platform, { root: dir, repo });
  const session = scopes.session(chat.id);
  const { row } = await session.add('Pakai Bun untuk tes');
  expect(row).toMatchObject({ status: 'active', origin: 'manual', kind: 'fact' });
  expect((await session.add('pakai bun untuk tes!')).action).toBe('unchanged');
  await expect(session.add('token: abcdef123456')).rejects.toThrow('Berisi data sensitif, tidak disimpan.');
  expect(containsSecret('api_key=xyz')).toBe(true);

  await session.edit(row.id, 'Pakai Bun untuk semua tes');
  const removed = await session.remove(row.id);
  expect(await session.list()).toEqual([]);
  await session.restore(row.id, must(removed.previous, 'removed.previous'));
  expect((await session.list()).map(i => i.text)).toEqual(['Pakai Bun untuk semua tes']);
  const kinds = (await session.rows()).map(r => r.kind);
  expect(kinds).toEqual(['fact', 'correction', 'correction', 'correction']);
  expect(await scopes.global.list()).toEqual([]);
}));

test('promote moves a session memory up, dedupes against the target, and refuses pending ones', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const project = must(await repo.createProject({ name: 'P', path: dir }), 'project');
  const chat = must(await repo.createConversation({ projectId: project.id }), 'chat');
  const scopes = createMemoryScopes(platform, { root: dir, repo });
  const session = scopes.session(chat.id);
  const { row } = await session.add('Selalu pakai tab');
  const ref = (id: string) => ({ scope: 'session' as const, id, conversationId: chat.id });

  const up = await scopes.promote(ref(row.id), 'project', { projectId: project.id });
  expect(up.action).toBe('created');
  expect(await session.list()).toEqual([]);
  const [moved] = await scopes.project(project.id).list();
  expect(moved).toMatchObject({ description: 'Selalu pakai tab', origin: 'manual' });

  const again = (await session.add('selalu pakai TAB')).row;
  expect((await scopes.promote(ref(again.id), 'project', { projectId: project.id })).action).not.toBe('created');
  expect((await scopes.project(project.id).list()).length).toBe(1);

  await scopes.promote({ scope: 'project', name: moved.name, projectId: project.id }, 'global');
  expect(await scopes.project(project.id).list()).toEqual([]);
  expect((await scopes.global.list()).map(m => m.description)).toEqual(['selalu pakai TAB']);

  const pending = (await session.add('Saran model', { status: 'pending', origin: 'auto' })).row;
  await expect(scopes.promote(ref(pending.id), 'global')).rejects.toThrow('Setujui');
}));

test('session memories are deleted together with their conversation', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  await repo.addSessionMemory({ conversationId: chat.id, text: 'x' });
  expect((await repo.listSessionMemories(chat.id)).length).toBe(1);
  await repo.deleteConversation(chat.id);
  expect(await repo.listSessionMemories(chat.id)).toEqual([]);
}));

test('extraction is off by default; when on, results are pending session memories and never sent', () => withStoreDir(async dir => {
  const { platform: rec } = recordingPlatform(dir);
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const long = 'kalimat panjang '.repeat(80);
  await repo.addMessage({ conversationId: chat.id, role: 'user', text: long });
  await repo.addMessage({ conversationId: chat.id, role: 'assistant', agent: 'claude', text: long });
  await repo.addMessage({ conversationId: chat.id, role: 'user', text: long });
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const conversation = { id: chat.id, persisted: true };
  expect((await services.extractFrom(conversation))?.skipped).toBe('disabled');

  await services.setExtractMode('suggest');
  const scopes = must(services.services(), 'services').scopes;
  const extractor = createExtractor({
    scopes,
    runTask: async () => JSON.stringify([
      { text: 'Pengguna suka jawaban singkat', scope: 'global' },
      { text: 'password: hunter22', scope: 'session' },
    ]),
    getMark: async () => null, setMark: async () => {},
  });
  const result = await extractor.run(chat.id, await repo.listMessages(chat.id));
  expect(result.saved).toHaveLength(1);
  expect((await extractor.run(chat.id, [{ id: 's1', role: 'user', text: 'singkat' }])).skipped).toBe('too-small');
  const [item] = await scopes.session(chat.id).list();
  expect(item).toMatchObject({ status: 'pending', origin: 'auto', suggestedScope: 'global' });
  expect(await scopes.global.list()).toEqual([]);

  const first = await services.prepareContext({ conversationId: chat.id, toAgent: 'codex', fromAgent: 'claude', cwd: dir, prompt: 'lanjut' });
  expect(first.prompt).not.toContain('jawaban singkat');
  await scopes.session(chat.id).approve(item.id);
  expect((await scopes.session(chat.id).list())[0].status).toBe('active');
}));

test('resume sends no memory; a new session and an agent switch do; nothing is written to agent rules files', () => withStoreDir(async dir => {
  const { platform: rec, writes } = recordingPlatform(dir);
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const scopes = must(services.services(), 'services').scopes;
  await scopes.global.put(fact('bahasa', { description: 'Jawab dalam Bahasa Indonesia' }));
  await scopes.session(chat.id).add('Fokus ke modul memori');

  const fresh = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'Mulai' });
  expect(fresh.resume).toBe(false);
  expect(fresh.prompt).toContain('Jawab dalam Bahasa Indonesia');
  expect(fresh.prompt).toContain('- Fokus ke modul memori');
  expect(fresh.prompt.indexOf('Memori global:')).toBeLessThan(fresh.prompt.indexOf('Catatan memori sesi ini:'));

  const session = must(await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's1' }), 'session');
  await repo.addMessage({ conversationId: chat.id, role: 'user', text: 'Mulai' });
  await repo.addMessage({ conversationId: chat.id, role: 'assistant', agent: 'claude', agentSessionId: session.id, text: 'Oke.' });
  await must(fresh.acknowledge, 'fresh.acknowledge')('s1');
  const resumed = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'lagi' });
  expect(resumed).toMatchObject({ prompt: 'lagi', resume: true });

  const switched = await services.prepareContext({ conversationId: chat.id, toAgent: 'codex', fromAgent: 'claude', cwd: dir, prompt: 'ganti' });
  expect(switched.resume).toBe(false);
  expect(switched.prompt).toContain('Jawab dalam Bahasa Indonesia');

  expect(writes.filter(path => /\/\.(claude|codex|gemini)\//.test(path))).toEqual([]);
  expect(writes.every(path => path.startsWith(`${dir}/.stasiunai/`))).toBe(true);
}));

test('snapshot is frozen mid-session; "Terapkan sekarang" appends one note sent with the next resumed message', () => withStoreDir(async dir => {
  const { platform: rec } = recordingPlatform(dir);
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const scopes = must(services.services(), 'services').scopes;
  await scopes.global.put(fact('lama', { description: 'Fakta lama' }));
  const fresh = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'Mulai' });
  await must(fresh.acknowledge, 'fresh.acknowledge')('s1');
  const snapshot = await repo.getAgentContext(chat.id, 'claude', 's1');
  const session = must(await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's1' }), 'session');
  await repo.addMessage({ conversationId: chat.id, role: 'assistant', agent: 'claude', agentSessionId: session.id, text: 'Oke.' });

  await scopes.global.put(fact('baru', { description: 'Fakta baru' }));
  const plain = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'lagi' });
  expect(plain.prompt).toBe('lagi');
  expect(await repo.getAgentContext(chat.id, 'claude', 's1')).toEqual(snapshot);

  expect((await services.applyNow({ id: chat.id, activeAgent: 'claude', sessions: { claude: 's1' } })).applied).toBe(true);
  const updated = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'lanjut' });
  expect(updated.prompt).toContain('Pembaruan memori');
  expect(updated.prompt).toContain('Fakta baru');
  expect(updated.prompt).not.toContain('Fakta lama');
  expect(updated.prompt.endsWith('lanjut')).toBe(true);
  expect((await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'x' })).prompt).toContain('Fakta baru');
  await must(updated.acknowledge, 'updated.acknowledge')('s1');
  expect((await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'y' })).prompt).toBe('y');
  expect((await services.applyNow({ id: chat.id, activeAgent: 'claude', sessions: { claude: 's1' } })).applied).toBe(false);
}));

test('auto mode keeps shared suggestions pending and supports explicit promotion', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const project = must(await repo.createProject({ name: 'P', path: dir }), 'project');
  const chat = must(await repo.createConversation({ projectId: project.id }), 'chat');
  const services = createMemoryServices({ getPlatform: () => platform, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const scopes = must(services.services(), 'services').scopes;
  const run = (output: unknown) => createExtractor({
    scopes, runTask: async () => JSON.stringify(output), getMark: async () => null, setMark: async () => {},
  }).run(chat.id, [
    { id: '1', role: 'user', text: 'kalimat panjang '.repeat(80) },
    { id: '2', role: 'assistant', text: 'jawaban panjang '.repeat(80) },
    { id: '3', role: 'user', text: 'lanjutan panjang '.repeat(80) },
  ], { projectId: project.id, mode: 'auto' });

  const result = await run([
    { text: 'Pengguna ingin jawaban dalam Bahasa Indonesia', scope: 'global' },
    { text: 'Proyek ini memakai Bun tanpa TypeScript', scope: 'project' },
    { text: 'Fokus chat ini pada modul memori', scope: 'session' },
    { text: 'token: abcdef123456', scope: 'global' },
  ]);
  expect(result.saved.map(r => [r.scope, r.row.status])).toEqual([
    ['session', 'pending'], ['session', 'pending'], ['session', 'active'],
  ]);
  expect(await scopes.global.list()).toEqual([]);
  expect(await scopes.project(project.id).list()).toEqual([]);

  const session = scopes.session(chat.id);
  const pending = result.saved[0].row;
  const item = { scope: 'session' as const, id: pending.id, conversationId: chat.id };
  await expect(scopes.promote(item, 'global')).rejects.toThrow('Setujui');
  const approved = must(await session.approve(pending.id), 'approved');
  await scopes.promote({ ...item, id: approved.id }, 'global');
  expect((await scopes.global.listActive())[0]).toMatchObject({ approved: true, origin: 'auto', source: chat.id });
}));

test('undoing an automatic extraction preserves later edits in session and global memory', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const services = createMemoryServices({ getPlatform: () => platform, getRepo: () => repo, root: dir });
  const scopes = must(services.services(), 'services').scopes;
  const globalSave = await scopes.global.put(fact('bahasa'));
  const localSave = await scopes.session(chat.id).add('Gunakan bahasa Indonesia', { origin: 'auto' });
  await scopes.global.put({ ...must(globalSave.memory, 'globalSave.memory'), body: 'Hasil suntingan pengguna.' });
  await scopes.session(chat.id).edit(localSave.row.id, 'Gunakan bahasa Inggris');
  await services.undoSaved([
    { scope: 'global', ...globalSave },
    { scope: 'session', conversationId: chat.id, ...localSave },
  ]);
  expect(must(await scopes.global.get('bahasa'), 'bahasa').body).toBe('Hasil suntingan pengguna.');
  expect((await scopes.session(chat.id).list())[0].text).toBe('Gunakan bahasa Inggris');
}));

test('extraction mode defaults to off, reads the old switch as suggest, and rejects unknown modes', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const services = createMemoryServices({ getPlatform: () => platform, getRepo: () => repo, root: `${dir}/.stasiunai` });
  expect(await services.getExtractMode()).toBe('off');
  await repo.setSetting('memory.autoExtract', true);
  expect(await services.getExtractMode()).toBe('suggest');
  await services.setExtractMode('auto');
  expect(await services.getExtractMode()).toBe('auto');
  await expect(services.setExtractMode('x')).rejects.toThrow('Mode memori');
}));

test('context off resumes the same agent session and keeps switch summaries without tool results', () => withStoreDir(async dir => {
  const { platform: rec } = recordingPlatform(dir);
  const repo = await openStore(platform, { dir });
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const steps = [{ id: 'f', kind: 'file' as const, title: 'Edit', detail: '', state: 'done' as const, info: { op: 'edit' as const, path: 'src/lama.ts' } }];

  for (const enabled of [false, true]) {
    await services.setContextEnabled(enabled);
    expect(await services.getContextEnabled()).toBe(enabled);
    for (const [agent, other] of [['claude', 'codex'], ['codex', 'agy'], ['agy', 'claude']] as const) {
      const chat = must(await repo.createConversation({}), 'chat');
      const answer = async (by: string, sessionId: string) => {
        await repo.addMessage({ conversationId: chat.id, role: 'user', text: `Tugas ${by}` });
        const session = must(await repo.saveAgentSession({ conversationId: chat.id, agent: by, sessionId }), 'session');
        await repo.addMessage({ conversationId: chat.id, role: 'assistant', agent: by, agentSessionId: session.id, text: 'Oke.', steps });
      };
      const input = { conversationId: chat.id, cwd: dir, prompt: 'Lanjut' };
      await answer(agent, 's-own');

      const same = await services.prepareContext({ ...input, toAgent: agent, fromAgent: agent, sessionId: 's-own' });
      expect(same).toMatchObject({ resume: true, handoff: null, historyOff: !enabled });
      expect(same).not.toHaveProperty('resetSession');
      expect(same.prompt.startsWith(APP_NOTE)).toBe(true);
      await must(same.acknowledge, 'acknowledge')('s-own');
      const next = await services.prepareContext({ ...input, toAgent: agent, fromAgent: agent, sessionId: 's-own' });
      expect(next).toMatchObject({ resume: true, prompt: 'Lanjut', handoff: null, historyOff: !enabled });
      expect(next).not.toHaveProperty('resetSession');

      const switched = await services.prepareContext({ ...input, toAgent: other, fromAgent: agent });
      expect(switched).toMatchObject({ resume: false, handoff: { kind: 'switch' } });
      expect(switched.prompt).toContain('handoff pindah agen');
      expect(switched.prompt.includes('src/lama.ts')).toBe(enabled);

      await answer(other, 's-other');
      const back = await services.prepareContext({ ...input, toAgent: agent, fromAgent: other, sessionId: 's-own' });
      expect(back).toMatchObject({ resume: true, handoff: { kind: 'return' } });
      expect(back.prompt).toContain('handoff kembali');
      expect(back.prompt.includes('src/lama.ts')).toBe(enabled);
    }
  }
}));

test('context off still sends a compaction summary once without tool results', () => withStoreDir(async dir => {
  const { platform: rec } = recordingPlatform(dir);
  const repo = await openStore(platform, { dir });
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const steps = [
    { id: 'f', kind: 'file' as const, title: 'Edit', detail: '', state: 'done' as const, info: { op: 'edit' as const, path: 'src/lama.ts' } },
    { id: 'p', kind: 'plan' as const, title: 'Rencana', detail: '', state: 'done' as const, info: { op: 'todo' as const, todos: [{ text: 'Cek hasil', status: 'in_progress' as const }] } },
    { id: 'c', kind: 'command' as const, title: 'bun test', detail: '', state: 'error' as const, info: { op: 'command' as const, command: 'bun test' } },
  ];

  for (const enabled of [false, true]) {
    const chat = must(await repo.createConversation({}), 'chat');
    const session = must(await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's-old' }), 'session');
    await repo.addMessage({ conversationId: chat.id, role: 'user', text: 'Gunakan TypeScript strict. Obrolan lama' });
    await repo.addMessage({ conversationId: chat.id, role: 'assistant', agent: 'claude', agentSessionId: session.id, text: 'Oke.', steps });
    expect(await services.compactConversation({ id: chat.id, persisted: true, activeAgent: 'claude', cwd: dir, sessions: { claude: 's-old' } })).not.toBeNull();
    const input = { conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'Lanjut' };
    await services.setContextEnabled(enabled);
    const first = await services.prepareContext(input);
    expect(first).toMatchObject({ resetSession: true, historyOff: !enabled });
    expect(first.prompt).toContain('Obrolan lama');
    expect(first.prompt).toContain('Gunakan TypeScript strict.');
    expect(first.prompt.includes('Status kerja:')).toBe(enabled);
    expect(first.prompt.includes('src/lama.ts')).toBe(enabled);
    expect(first.prompt.includes('Cek hasil')).toBe(enabled);
    await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's-new' });
    await must(first.acknowledge, 'acknowledge')('s-new');
    expect(await services.prepareContext({ ...input, sessionId: 's-new' })).toMatchObject({ resume: true, prompt: 'Lanjut' });
  }
}));

test('compactConversation resets the active session and injects compacted context with last 5 messages on next turn', () => withStoreDir(async dir => {
  const { platform: rec } = recordingPlatform(dir);
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const session = must(await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's-old' }), 'session');
  for (let i = 1; i <= 6; i += 1) {
    await repo.addMessage({
      conversationId: chat.id,
      role: i % 2 === 1 ? 'user' : 'assistant',
      agent: i % 2 === 1 ? null : 'claude',
      agentSessionId: i % 2 === 1 ? null : session.id,
      text: `Obrolan ke-${i}`,
    });
  }

  const conv: { id: string; persisted: boolean; activeAgent: string; cwd: string; sessions: Record<string, string | undefined> } =
    { id: chat.id, persisted: true, activeAgent: 'claude', cwd: dir, sessions: { claude: 's-old' } };
  const compacted = await services.compactConversation(conv);
  expect(compacted).not.toBeNull();
  expect(conv.sessions.claude).toBeUndefined();

  expect(await repo.listLatestAgentSessions(chat.id)).toEqual([]);
  const next = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'Lanjut kerja', sessionId: 's-old' });
  expect(next.resetSession).toBe(true);
  expect(next.resume).toBe(false);
  expect(next.prompt).toContain('dipadatkan');
  expect(next.prompt).toContain('5 pesan terakhir:');
  expect(next.prompt).toContain('Obrolan ke-6');
  expect(next.prompt).toContain('Obrolan ke-2');
  expect(next.prompt.endsWith('Lanjut kerja')).toBe(true);

  await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's-fresh' });
  await must(next.acknowledge, 'next.acknowledge')('s-fresh');
  const after = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'Pesan berikut', sessionId: 's-fresh' });
  expect(after.resume).toBe(true);
  expect(after.prompt).toBe('Pesan berikut');
  await repo.deleteConversation(chat.id);
  expect(await repo.getSetting(`compactContext:${chat.id}:claude`)).toBeNull();
}));

test('extraction redacts whole sensitive messages, excludes existing memories and retries without advancing on failure', async () => {
  let mark: string | null = null;
  let output = 'invalid';
  const prompts: string[] = [];
  const scopes = {
    session: () => ({
      list: async () => [{ status: 'pending', text: 'CANDIDATE_WAITING' }],
      async add() {
        throw new Error('SQLite unavailable');
      },
    }),
  } as unknown as ExtractorScopes;
  const extract = createExtractor({
    scopes,
    getMark: async () => mark,
    setMark: async (_id, value) => { mark = value; },
    runTask: async prompt => { prompts.push(prompt); return output; },
  });
  const messages = [
    { id: 'a', role: 'assistant', text: 'BEGIN_CREDENTIAL_BLOCK\napi_key=SYNTHETIC_VALUE\nEND_CREDENTIAL_BLOCK' },
    { id: 'b', role: 'user', text: 'START_DECISION '.padEnd(12000, 'x') + 'END_DECISION' },
  ];
  expect((await extract.run('chat', messages)).skipped).toBe('retry');
  expect(mark).toBeNull();
  output = '[{"text":"Preferensi baru","scope":"session"}]';
  expect((await extract.run('chat', messages)).skipped).toBe('retry');
  expect(mark).toBeNull();
  output = '[]';
  expect((await extract.run('chat', messages)).skipped).toBeNull();
  expect(mark as string | null).toBe('b');
  const supplied = prompts.join('\n');
  expect(supplied).toContain('START_DECISION');
  expect(supplied).toContain('END_DECISION');
  for (const value of ['BEGIN_CREDENTIAL_BLOCK', 'SYNTHETIC_VALUE', 'END_CREDENTIAL_BLOCK', 'CANDIDATE_WAITING']) {
    expect(supplied).not.toContain(value);
  }
});

test('apply now computes a delta from each destination snapshot', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const services = createMemoryServices({ getPlatform: () => platform, getRepo: () => repo, root: dir });
  const { scopes } = must(services.services(), 'services');
  const prepare = (toAgent: string, sessionId?: string) => services.prepareContext({ conversationId: chat.id, toAgent, sessionId, cwd: dir, prompt: 'Lanjut' });
  const start = async (agent: string, sessionId: string) => {
    const initial = await prepare(agent);
    await repo.saveAgentSession({ conversationId: chat.id, agent, sessionId });
    await must(initial.acknowledge, 'initial.acknowledge')(sessionId);
  };
  await start('claude', 's-old');
  await scopes.global.put(fact('alpha', { description: 'Preferensi Alpha' }));
  await start('codex', 's-new');
  await scopes.global.put(fact('beta', { description: 'Preferensi Beta' }));
  await services.applyNow({ id: chat.id });
  const old = await prepare('claude', 's-old');
  const recent = await prepare('codex', 's-new');
  expect(old.prompt).toContain('Preferensi Alpha');
  expect(old.prompt).toContain('Preferensi Beta');
  expect(recent.prompt).not.toContain('Preferensi Alpha');
  expect(recent.prompt).toContain('Preferensi Beta');
}));

test('legacy shared auto memories require approval before appearing in context or the index', () => withStoreDir(async dir => {
  const store = createMemoryStore(platform, { dir });
  await writeFile(`${dir}/legacy.md`, '---\nname: legacy\ndescription: Memori lama\ntype: user\norigin: auto\n---\n');
  await writeFile(`${dir}/INDEX.md`, 'Memori lama');
  const legacy = must(await store.get('legacy'), 'legacy');
  expect(legacy.status).toBe('pending');
  expect(await store.listActive()).toEqual([]);
  expect(await readFile(`${dir}/INDEX.md`, 'utf8')).toBe('');
  await store.put({ ...legacy, status: undefined, approved: true });
  expect(await store.listActive()).toHaveLength(1);
}));

test('stage A: two compactions through the UI service keep the first rule after reopening the chat', () => withStoreDir(async dir => {
  const { platform: rec } = recordingPlatform(dir);
  let repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const session = must(await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's-1' }), 'session');
  const add = (i: number, text: string) => repo.addMessage({
    conversationId: chat.id,
    role: i % 2 === 1 ? 'user' : 'assistant',
    agent: i % 2 === 1 ? null : 'claude',
    agentSessionId: i % 2 === 1 ? null : session.id,
    text,
  });
  for (let i = 1; i <= 4; i += 1) await add(i, i === 1 ? 'Wajib kompatibel dengan v1.' : `Pesan awal ${i}.`);

  const conv: { id: string; persisted: boolean; activeAgent: string; cwd: string; sessions: Record<string, string | undefined> } =
    { id: chat.id, persisted: true, activeAgent: 'claude', cwd: dir, sessions: { claude: 's-1' } };
  await services.compactConversation(conv);
  const first = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'Lanjut' });
  expect(first.prompt).toContain('Wajib kompatibel dengan v1.');
  await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's-2' });
  await must(first.acknowledge, 'first.acknowledge')('s-2');

  for (let i = 5; i <= 10; i += 1) await add(i, `Lanjutan ${i}.`);
  repo = await openStore(platform, { dir });
  conv.sessions = { claude: 's-2' };
  await services.compactConversation(conv);
  const second = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'Lanjut lagi' });
  expect(second.resume).toBe(false);
  expect(second.prompt).toContain('Wajib kompatibel dengan v1.');
  expect(second.prompt.endsWith('Lanjut lagi')).toBe(true);
  await repo.deleteConversation(chat.id);
}));

test('stage E: two projects keep their own facts in new and resumed sessions, and pending candidates stay out', () => withStoreDir(async dir => {
  const { platform: rec } = recordingPlatform(dir);
  const repo = await openStore(platform, { dir });
  const projA = must(await repo.createProject({ name: 'A', path: `${dir}/a` }), 'projA');
  const projB = must(await repo.createProject({ name: 'B', path: `${dir}/b` }), 'projB');
  const chatA = must(await repo.createConversation({ projectId: projA.id }), 'chatA');
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const scopes = must(services.services(), 'services').scopes;
  await scopes.global.put(fact('bahasa', { description: 'Jawab dalam Bahasa Indonesia' }));
  await scopes.project(projA.id).put(fact('stack-a', { type: 'project', description: 'Proyek A memakai Bun', body: 'FAKTA_PROYEK_A' }));
  await scopes.project(projB.id).put(fact('stack-b', { type: 'project', description: 'Proyek B memakai Node', body: 'FAKTA_PROYEK_B' }));
  await scopes.session(chatA.id).add('KANDIDAT_PENDING_A', { status: 'pending' });

  const fresh = await services.prepareContext({ conversationId: chatA.id, toAgent: 'claude', projectId: projA.id, cwd: dir, prompt: 'Mulai' });
  expect(fresh.resume).toBe(false);
  expect(fresh.prompt).toContain('Jawab dalam Bahasa Indonesia');
  expect(fresh.prompt).toContain('FAKTA_PROYEK_A');
  expect(fresh.prompt).not.toContain('FAKTA_PROYEK_B');
  expect(fresh.prompt).not.toContain('KANDIDAT_PENDING_A');

  const session = must(await repo.saveAgentSession({ conversationId: chatA.id, agent: 'claude', sessionId: 's-a' }), 'session');
  await repo.addMessage({ conversationId: chatA.id, role: 'user', text: 'Mulai' });
  await repo.addMessage({ conversationId: chatA.id, role: 'assistant', agent: 'claude', agentSessionId: session.id, text: 'Oke.' });
  await must(fresh.acknowledge, 'fresh.acknowledge')('s-a');
  const resumed = await services.prepareContext({ conversationId: chatA.id, toAgent: 'claude', projectId: projA.id, cwd: dir, prompt: 'lagi' });
  expect(resumed).toMatchObject({ prompt: 'lagi', resume: true });

  const chatB = must(await repo.createConversation({ projectId: projB.id }), 'chatB');
  const other = await services.prepareContext({ conversationId: chatB.id, toAgent: 'claude', projectId: projB.id, cwd: dir, prompt: 'Mulai' });
  expect(other.prompt).toContain('Jawab dalam Bahasa Indonesia');
  expect(other.prompt).toContain('FAKTA_PROYEK_B');
  expect(other.prompt).not.toContain('FAKTA_PROYEK_A');
  expect(other.prompt).not.toContain('KANDIDAT_PENDING_A');
}));

test('stage G: a running or deleted chat is not summarized, so no summary cost is spent', () => withStoreDir(async dir => {
  const { platform: rec } = recordingPlatform(dir);
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  await repo.addMessage({ conversationId: chat.id, role: 'user', text: 'Pesan pertama' });
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const parts = must(services.services(), 'services');
  let summarized = 0;
  const realCompact = parts.handoff.compact;
  parts.handoff.compact = async input => { summarized += 1; return realCompact(input); };

  expect(await services.compactConversation({ id: chat.id, persisted: true, activeAgent: 'claude', running: true })).toBeNull();
  expect(await services.compactConversation({ id: chat.id, persisted: true, activeAgent: 'claude', deleting: true })).toBeNull();
  expect(summarized).toBe(0);
  expect(await repo.getSetting(`compactContext:${chat.id}:claude`, null)).toBeNull();
  parts.handoff.compact = realCompact;
}));

test('stage G: compacting again while the packet is still pending keeps the first rule', () => withStoreDir(async dir => {
  const { platform: rec } = recordingPlatform(dir);
  const repo = await openStore(platform, { dir });
  const chat = must(await repo.createConversation({}), 'chat');
  const services = createMemoryServices({ getPlatform: () => rec, getRepo: () => repo, root: `${dir}/.stasiunai` });
  const session = must(await repo.saveAgentSession({ conversationId: chat.id, agent: 'claude', sessionId: 's-1' }), 'session');
  const add = (i: number, text: string) => repo.addMessage({
    conversationId: chat.id, role: i % 2 ? 'user' : 'assistant', agent: i % 2 ? null : 'claude',
    agentSessionId: i % 2 ? null : session.id, text,
  });
  for (let i = 1; i <= 4; i += 1) await add(i, i === 1 ? 'Wajib kompatibel dengan v1.' : `Pesan awal ${i}.`);
  const conv = { id: chat.id, persisted: true, activeAgent: 'claude', cwd: dir, sessions: { claude: 's-1' } };
  await services.compactConversation(conv);
  for (let i = 5; i <= 10; i += 1) await add(i, `Lanjutan ${i}.`);
  await services.compactConversation(conv);
  const packet = await repo.getSetting(`compactContext:${chat.id}:claude`, null) as { pending: boolean; body: string } | null;
  expect(must(packet, 'packet').pending).toBe(true);
  expect(must(packet, 'packet').body).toContain('Wajib kompatibel dengan v1.');
  const next = await services.prepareContext({ conversationId: chat.id, toAgent: 'claude', cwd: dir, prompt: 'Lanjut' });
  expect(next.prompt).toContain('Wajib kompatibel dengan v1.');
}));
