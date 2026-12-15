import { expect, test } from 'bun:test';
import { changedFiles, condenseMessage, createHandoffService } from '../../src/core/handoff.js';
import { isLimitBlocking, suggestAgent } from '../../src/core/limit-switch.js';
import { createMemoryScopes } from '../../src/core/memory/scopes.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';

const platform = createNodePlatform();

const longDetail = 'Detail implementasi dan konteks percakapan sebelumnya. '.repeat(18);

async function seed(store, conversationId, detailed = true) {
  const session = await store.saveAgentSession({ conversationId, agent: 'claude', sessionId: 's-claude' });
  await store.addMessage({ conversationId, role: 'user', text: detailed ? `Tambah tombol simpan. ${longDetail}` : 'Tambah tombol simpan' });
  await store.addMessage({
    conversationId, role: 'assistant', agent: 'claude', agentSessionId: session.id,
    text: detailed ? `Sudah kutambahkan. ${longDetail}` : 'Sudah kutambahkan.',
    steps: [{ kind: 'file', title: 'Edit', detail: 'src/ui/save.js', info: { op: 'edit', path: 'src/ui/save.js' }, state: 'done' }],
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
  expect(first.handoff.summary).toContain('Tujuan:\n- tombol simpan');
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

  await store.addMessage({ conversationId: chat.id, role: 'user', text: `Pindah agen. ${longDetail}` });
  await store.addMessage({ conversationId: chat.id, role: 'assistant', agent: 'codex', text: `Dikerjakan Codex. ${longDetail}` });
  const back = await service.prepare({ conversationId: chat.id, toAgent: 'claude', fromAgent: 'codex', prompt: 'cek' });
  expect(back.resume).toBe(true);
  expect(back.handoff.kind).toBe('return');
  expect(prompts.length).toBe(1);
  expect(prompts[0]).not.toContain('Tambah tombol simpan');
  expect(back.prompt).toContain('Ringkas.');
}));

test('short missed transcripts skip the LLM and use extractive handoff directly', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({});
  await seed(store, chat.id, false);
  let called = 0;
  const service = createHandoffService({ store, runTask: async () => { called += 1; return 'LLM'; } });
  const result = await service.prepare({ conversationId: chat.id, toAgent: 'codex', fromAgent: 'claude', prompt: 'lanjut' });
  expect(called).toBe(0);
  expect(result.handoff.summary).toContain('Tambah tombol simpan');
  expect(result.handoff.summary).toContain('File diubah: src/ui/save.js');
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
  await store.addMessage({ conversationId: chat.id, role: 'assistant', agent: 'codex', text: `Validasi formulir selesai. ${longDetail}` });
  await service.prepare({ ...input, toAgent: 'claude' });
  const fresh = await service.prepare({ ...input, toAgent: 'agy' });
  expect(prompts[2]).toContain('{"sumber":"ringkasan sebelumnya","isi":"Tujuan awal: tombol simpan"}');
  expect(prompts[2]).not.toContain('Hanya delta untuk Claude');
  expect(fresh.handoff.summary).toContain('Tujuan awal: tombol simpan');
  expect(fresh.handoff.summary).toContain('Validasi formulir selesai');
  expect(fresh.handoff.summary).toContain('File diubah: src/ui/save.js');
}));

test('changedFiles dedupes, ignores failed edits and caps the list', () => {
  const steps = [
    { kind: 'file', detail: 'a.js', info: { op: 'edit', path: 'a.js' }, state: 'done' }, { kind: 'file', detail: 'a.js', info: { op: 'edit', path: 'a.js' }, state: 'done' },
    { kind: 'file', detail: 'b.js', info: { op: 'edit', path: 'b.js' }, state: 'error' }, { kind: 'command', detail: 'ls', state: 'done' },
    { kind: 'file', info: { op: 'read', path: 'read.js' }, state: 'done' },
    { kind: 'file', info: { op: 'create', path: 'pending.js' }, state: 'running' },
  ];
  expect(changedFiles([{ id: '1', role: 'assistant', text: '', steps }])).toEqual(['a.js']);
});

test('limit switch only offers when blocked and suggests the healthiest other agent', () => {
  expect(isLimitBlocking({ status: 'allowed', utilization: 0.9 })).toBe(false);
  expect(isLimitBlocking({ status: 'rejected' })).toBe(true);
  expect(isLimitBlocking({ utilization: 1 })).toBe(true);
  const win = (remaining, label = 'x') => ({ groups: [{ label, windows: [{ kind: '5h', remaining, resetsAt: null, status: null }] }] });
  const snapshot = { data: { claude: win(0), codex: win(0.3), agy: win(0.8, 'Gemini') }, loading: {}, exhausted: {} };
  expect(suggestAgent({ snapshot, current: 'claude', models: { agy: 'gemini-3-pro' } }).agent).toBe('agy');
  // An Antigravity model without a known quota group counts as unknown and ranks below known quota.
  expect(suggestAgent({ snapshot, current: 'claude' }).agent).toBe('codex');
  expect(suggestAgent({ snapshot: { ...snapshot, exhausted: { agy: true } }, current: 'claude' }).agent).toBe('codex');
  expect(suggestAgent({ snapshot: { ...snapshot, exhausted: { agy: true, codex: true } }, current: 'claude' })).toBeNull();
  expect(suggestAgent({ snapshot: null, current: 'codex' }).agent).toBe('claude');
});

test('compact builds rolling summary, zero-token structured state, and keeps the last 5 messages', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({});
  await store.addMessage({ conversationId: chat.id, role: 'user', text: `Awal proyek. ${longDetail}` });
  await store.addMessage({
    conversationId: chat.id, role: 'assistant', agent: 'claude', text: `Rencana awal siap. ${longDetail}`,
    steps: [
      { kind: 'file', title: 'Edit', detail: 'src/app.js', info: { op: 'edit', path: 'src/app.js' }, state: 'done' },
      { kind: 'plan', title: 'Rencana', detail: '', state: 'running', info: {
        op: 'todo',
        todos: [
          { text: 'Selesai satu', status: 'completed' },
          { text: 'Kerjakan dua', status: 'in_progress' },
          { text: 'Uji tiga', status: 'pending' },
        ],
      } },
    ],
  });
  for (let i = 1; i <= 5; i += 1) {
    await store.addMessage({
      conversationId: chat.id,
      role: i % 2 === 1 ? 'user' : 'assistant',
      agent: i % 2 === 1 ? null : 'claude',
      text: `Pesan terakhir #${i}`,
    });
  }
  const prompts = [];
  const service = createHandoffService({
    store,
    runTask: async p => { prompts.push(p); return 'Tujuan:\n- Bangun fitur compact'; },
  });
  const compacted = await service.compact({ conversationId: chat.id, cwd: '/tmp/projek' });
  expect(prompts).toHaveLength(1);
  expect(compacted.tailCount).toBe(5);
  expect(compacted.summary).toContain('Bangun fitur compact');
  expect(compacted.summary).toContain('Folder kerja: /tmp/projek');
  expect(compacted.summary).toContain('File diubah: src/app.js');
  expect(compacted.summary).toContain('[~] Kerjakan dua');
  expect(compacted.summary).toContain('[ ] Uji tiga');
  expect(compacted.summary).not.toContain('Selesai satu');
  expect(compacted.summary).toContain('5 pesan terakhir:');
  for (let i = 1; i <= 5; i += 1) expect(compacted.summary).toContain(`Pesan terakhir #${i}`);
}));

test('condenseMessage keeps start, middle, and end within the character budget', () => {
  const short = 'Pesan singkat.';
  expect(condenseMessage(short, 600)).toBe(short);
  const long = `AWAL_PENTING ${'a'.repeat(400)} TENGAH_KUNCI ${'b'.repeat(400)} AKHIR_KESIMPULAN`;
  const condensed = condenseMessage(long, 180);
  expect(condensed.length).toBeLessThanOrEqual(180);
  expect(condensed).toContain('AWAL_PENTING');
  expect(condensed).toContain('TENGAH_KUNCI');
  expect(condensed).toContain('AKHIR_KESIMPULAN');
});

test('handoff and compaction redact inputs and fallback while preserving recorded work status', async () => {
  const messages = [
    { id: '1', role: 'user', text: 'api_key=SYNTHETIC_VALUE\nSENSITIVE_NEIGHBOR' },
    { id: '2', role: 'assistant', text: longDetail.repeat(2), steps: [
      { kind: 'command', state: 'error', info: { op: 'command', command: 'bun test' } },
      { kind: 'plan', info: { op: 'todo', todos: [{ text: 'Perbaiki tes', status: 'pending' }] } },
    ] },
    { id: '3', role: 'user', text: 'Selesaikan perbaikan' },
  ];
  const modelPrompts = [];
  const service = createHandoffService({
    store: {
      listMessages: async () => messages,
      getLastAgentSession: async () => null,
      getLatestHandoff: async () => null,
      addHandoff: async value => value,
    },
    runTask: async prompt => { modelPrompts.push(prompt); throw Error('Unavailable'); },
  });
  const prepared = await service.prepare({ conversationId: 'chat', toAgent: 'codex', prompt: 'Lanjut' });
  const compacted = await service.compact({ conversationId: 'chat', tailCount: 1 });
  expect(modelPrompts).toHaveLength(2);
  for (const value of [...modelPrompts, prepared.prompt, compacted.summary]) {
    expect(value).not.toContain('SYNTHETIC_VALUE');
    expect(value).not.toContain('SENSITIVE_NEIGHBOR');
  }
  expect(prepared.handoff.summary).toContain('[gagal] bun test');
  expect(prepared.handoff.summary).toContain('[ ] Perbaiki tes');
  expect(prepared.prompt.endsWith('Lanjut')).toBe(true);
});
