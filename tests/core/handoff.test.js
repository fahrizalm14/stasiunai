import { expect, test } from 'bun:test';
import { changedFiles, createHandoffService } from '../../src/core/handoff.js';
import { isLimitBlocking, suggestAgent } from '../../src/core/limit-switch.js';
import { createMemoryScopes } from '../../src/core/memory/scopes.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';

const platform = createNodePlatform();

async function seed(store, conversationId) {
  const session = await store.saveAgentSession({ conversationId, agent: 'claude', sessionId: 's-claude' });
  await store.addMessage({ conversationId, role: 'user', text: 'Tambah tombol simpan' });
  await store.addMessage({
    conversationId, role: 'assistant', agent: 'claude', agentSessionId: session.id,
    text: 'Sudah kutambahkan.', steps: [{ kind: 'file', title: 'Edit', detail: 'src/ui/save.js', state: 'done' }],
  });
}

test('switch builds a first message with summary, files and project memory; reuses the summary when nothing changed', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const scopes = createMemoryScopes(platform, { root: dir });
  const project = await store.createProject({ name: 'P', path: dir });
  await scopes.project(project.id).put({ name: 'pakai-bun', type: 'project', description: 'Pakai Bun', body: 'x' });
  const chat = await store.createConversation({ projectId: project.id });
  await seed(store, chat.id);

  const prompts = [];
  const memoryContext = async (_id, projectId) => (await scopes.stablePrefix(projectId)).text;
  const service = createHandoffService({ store, memoryContext, runTask: async p => { prompts.push(p); return 'Tujuan:\n- tombol simpan'; } });
  const first = await service.prepare({ conversationId: chat.id, toAgent: 'codex', fromAgent: 'claude', prompt: 'lanjut', projectId: project.id });
  expect(first.resume).toBe(false);
  expect(first.prompt).toContain('- pakai-bun: Pakai Bun');
  expect(first.prompt.indexOf('Memori proyek:')).toBeLessThan(first.prompt.indexOf('Tujuan:'));
  expect(first.prompt).toContain('Tujuan:\n- tombol simpan');
  expect(first.prompt).toContain('File diubah: src/ui/save.js');
  expect(first.prompt.endsWith('lanjut')).toBe(true);
  expect(prompts[0].startsWith('Summarize a coding chat')).toBe(true);

  const again = await service.prepare({ conversationId: chat.id, toAgent: 'agy', fromAgent: 'codex', prompt: 'ok', projectId: project.id });
  expect(prompts.length).toBe(1);
  expect(again.handoff.summary).toBe(first.handoff.summary);
  expect((await store.listHandoffs(chat.id)).length).toBe(2);
}));

test('returning to an agent with a live session sends nothing when nothing was missed, otherwise only the gap', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({});
  await seed(store, chat.id);
  const prompts = [];
  const service = createHandoffService({ store, runTask: async p => { prompts.push(p); return 'Ringkas.'; } });

  const same = await service.prepare({ conversationId: chat.id, toAgent: 'claude', prompt: 'lagi' });
  expect(same).toEqual({ prompt: 'lagi', resume: true, handoff: null });

  await store.addMessage({ conversationId: chat.id, role: 'user', text: 'Pindah agen' });
  await store.addMessage({ conversationId: chat.id, role: 'assistant', agent: 'codex', text: 'Dikerjakan Codex.' });
  const back = await service.prepare({ conversationId: chat.id, toAgent: 'claude', fromAgent: 'codex', prompt: 'cek' });
  expect(back.resume).toBe(true);
  expect(back.handoff.kind).toBe('return');
  expect(prompts.length).toBe(1);
  expect(prompts[0]).not.toContain('Tambah tombol simpan');
  expect(back.prompt).toContain('Ringkas.');
}));

test('model failure falls back to an extractive summary; empty chat adds no context', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({});
  const service = createHandoffService({ store, runTask: async () => { throw new Error('mati'); } });
  expect(await service.prepare({ conversationId: chat.id, toAgent: 'codex', prompt: 'hai' })).toEqual({ prompt: 'hai', resume: false, handoff: null });
  await seed(store, chat.id);
  const result = await service.prepare({ conversationId: chat.id, toAgent: 'codex', prompt: 'lanjut' });
  expect(result.handoff.summary).toContain('Tambah tombol simpan');
}));

test('a fresh agent uses the last cumulative summary after a return handoff', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({});
  await seed(store, chat.id);
  const prompts = [];
  const service = createHandoffService({
    store,
    runTask: async prompt => {
      prompts.push(prompt);
      if (prompts.length === 1) return 'Tujuan awal: tombol simpan';
      if (prompts.length === 2) return 'Hanya delta untuk Claude';
      throw new Error('Layanan ringkasan tidak tersedia');
    },
  });
  const input = { conversationId: chat.id, prompt: 'lanjutkan' };
  await service.prepare({ ...input, toAgent: 'codex' });
  await store.addMessage({ conversationId: chat.id, role: 'assistant', agent: 'codex', text: 'Validasi formulir selesai.' });
  await service.prepare({ ...input, toAgent: 'claude' });
  const fresh = await service.prepare({ ...input, toAgent: 'agy' });
  expect(prompts[2]).toContain('Previous summary:\nTujuan awal: tombol simpan');
  expect(prompts[2]).not.toContain('Hanya delta untuk Claude');
  expect(fresh.handoff.summary).toContain('Tujuan awal: tombol simpan');
  expect(fresh.handoff.summary).toContain('Validasi formulir selesai');
  expect(fresh.handoff.summary).toContain('File diubah: src/ui/save.js');
}));

test('changedFiles dedupes, ignores failed edits and caps the list', () => {
  const steps = [
    { kind: 'file', detail: 'a.js', state: 'done' }, { kind: 'file', detail: 'a.js', state: 'done' },
    { kind: 'file', detail: 'b.js', state: 'error' }, { kind: 'command', detail: 'ls', state: 'done' },
  ];
  expect(changedFiles([{ id: '1', role: 'assistant', text: '', steps }])).toEqual(['a.js']);
});

test('limit switch only offers when blocked and suggests the healthiest other agent', () => {
  expect(isLimitBlocking({ status: 'allowed', utilization: 0.9 })).toBe(false);
  expect(isLimitBlocking({ status: 'rejected' })).toBe(true);
  expect(isLimitBlocking({ utilization: 1 })).toBe(true);
  const win = remaining => ({ groups: [{ label: 'x', windows: [{ kind: '5h', remaining, resetsAt: null, status: null }] }] });
  const snapshot = { data: { claude: win(0), codex: win(0.3), agy: win(0.8) }, loading: {}, exhausted: {} };
  expect(suggestAgent({ snapshot, current: 'claude' }).agent).toBe('agy');
  expect(suggestAgent({ snapshot: { ...snapshot, exhausted: { agy: true } }, current: 'claude' }).agent).toBe('codex');
  expect(suggestAgent({ snapshot: { ...snapshot, exhausted: { agy: true, codex: true } }, current: 'claude' })).toBeNull();
  expect(suggestAgent({ snapshot: null, current: 'codex' }).agent).toBe('claude');
});
