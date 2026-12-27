import { expect, test } from 'bun:test';
import { changedFiles, condenseMessage, createHandoffService, MAX_TRANSCRIPT_CHARS } from '../../src/core/handoff.js';
import type { HandoffStep, HandoffStore, Msg, ProgressListener, SummaryMeta } from '../../src/core/handoff.js';
import { isLimitBlocking, suggestAgent } from '../../src/core/limit-switch.js';
import type { AgentId, AgentQuota, QuotaSnapshot } from '../../src/core/quota.js';
import { createMemoryScopes } from '../../src/core/memory/scopes.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { must } from '../platform/mock.js';
import { withStoreDir } from '../store/fixture.js';

type Store = Awaited<ReturnType<typeof openStore>>;
type HandoffService = ReturnType<typeof createHandoffService>;
type ProgressEvent = Parameters<ProgressListener>[0];

function stubStore(overrides: Partial<HandoffStore>): HandoffStore {
  return {
    listMessages: async () => [],
    getLastAgentSession: async () => null,
    getLatestHandoff: async () => null,
    addHandoff: async () => undefined,
    ...overrides,
  };
}

const platform = createNodePlatform();

const longDetail = 'Detail implementasi dan konteks percakapan sebelumnya. '.repeat(18);

async function seed(store: Store, conversationId: string, detailed = true) {
  const session = must(await store.saveAgentSession({ conversationId, agent: 'claude', sessionId: 's-claude' }), 'session');
  await store.addMessage({ conversationId, role: 'user', text: detailed ? `Tambah tombol simpan. ${longDetail}` : 'Tambah tombol simpan' });
  await store.addMessage({
    conversationId, role: 'assistant', agent: 'claude', agentSessionId: session.id,
    text: detailed ? `Sudah kutambahkan. ${longDetail}` : 'Sudah kutambahkan.',
    steps: [{ id: 's1', kind: 'file', title: 'Edit', detail: 'src/ui/save.js', info: { op: 'edit', path: 'src/ui/save.js' }, state: 'done' }],
  });
}

test('switch builds a first message with summary, files and project memory; reuses the summary when nothing changed', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const scopes = createMemoryScopes(platform, { root: dir });
  const project = must(await store.createProject({ name: 'P', path: dir }), 'project');
  await scopes.project(project.id).put({ name: 'pakai-bun', type: 'project', description: 'Pakai Bun', body: 'x' });
  const chat = must(await store.createConversation({ projectId: project.id }), 'chat');
  await seed(store, chat.id);

  const prompts: string[] = [];
  const memoryContext = async (_id: string, projectId: string | null) => (await scopes.stablePrefix(projectId)).text;
  const service = createHandoffService({ store, memoryContext, runTask: async p => { prompts.push(p); return 'Tujuan:\n- tombol simpan'; } });
  const first = await service.prepare({ conversationId: chat.id, toAgent: 'codex', fromAgent: 'claude', prompt: 'lanjut', projectId: project.id });
  expect(first.resume).toBe(false);
  expect(first.prompt).toContain('- pakai-bun: Pakai Bun');
  expect(first.prompt.indexOf('Memori proyek:')).toBeLessThan(first.prompt.indexOf('Tujuan:'));
  expect(must(first.handoff, 'first.handoff').summary).toContain('Tujuan:\n- tombol simpan');
  expect(first.prompt).toContain('File diubah: src/ui/save.js');
  expect(first.prompt.endsWith('lanjut')).toBe(true);
  expect(prompts[0].startsWith('Summarize a coding chat')).toBe(true);

  const again = await service.prepare({ conversationId: chat.id, toAgent: 'agy', fromAgent: 'codex', prompt: 'ok', projectId: project.id });
  expect(prompts.length).toBe(1);
  expect(must(again.handoff, 'again.handoff').summary).toBe(must(first.handoff, 'first.handoff').summary);
  expect((await store.listHandoffs(chat.id)).length).toBe(2);
}));

test('returning to an agent with a live session sends nothing when nothing was missed, otherwise only the gap', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await seed(store, chat.id);
  const prompts: string[] = [];
  const service = createHandoffService({ store, runTask: async p => { prompts.push(p); return 'Ringkas.'; } });

  const same = await service.prepare({ conversationId: chat.id, toAgent: 'claude', prompt: 'lagi' });
  expect(same).toEqual({ prompt: 'lagi', resume: true, handoff: null });

  await store.addMessage({ conversationId: chat.id, role: 'user', text: `Pindah agen. ${longDetail}` });
  await store.addMessage({ conversationId: chat.id, role: 'assistant', agent: 'codex', text: `Dikerjakan Codex. ${longDetail}` });
  const back = await service.prepare({ conversationId: chat.id, toAgent: 'claude', fromAgent: 'codex', prompt: 'cek' });
  expect(back.resume).toBe(true);
  expect(must(back.handoff, 'back.handoff').kind).toBe('return');
  expect(prompts.length).toBe(1);
  expect(prompts[0]).not.toContain('Tambah tombol simpan');
  expect(back.prompt).toContain('Ringkas.');
}));

test('short missed transcripts skip the LLM and use extractive handoff directly', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await seed(store, chat.id, false);
  let called = 0;
  const service = createHandoffService({ store, runTask: async () => { called += 1; return 'LLM'; } });
  const result = await service.prepare({ conversationId: chat.id, toAgent: 'codex', fromAgent: 'claude', prompt: 'lanjut' });
  expect(called).toBe(0);
  expect(must(result.handoff, 'result.handoff').summary).toContain('Tambah tombol simpan');
  expect(must(result.handoff, 'result.handoff').summary).toContain('File diubah: src/ui/save.js');
}));

test('switch reuses the newest covered prefix and adds a short tail locally', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  const conversationId = chat.id;
  await seed(store, conversationId);
  const [first, last] = await store.listMessages(conversationId);
  await store.addHandoff({ conversationId, kind: 'switch', toAgent: 'agy',
    summary: 'Ringkasan usang', uptoMessageId: first.id });
  await store.addMessage({ conversationId, role: 'user', text: 'Wajib tes pada macOS.' });
  const tail = must((await store.listMessages(conversationId)).at(-1), 'tail');
  await store.saveCompaction(conversationId, 'claude', {
    summary: 'Paket penuh beserta kutipan lama', body: 'Tombol sudah siap.', uptoMessageId: last.id,
    lastMessageId: tail.id, createdAt: Date.now(), pending: false,
  });
  await store.saveCompaction(conversationId, 'agy', {
    summary: 'Belum tercakup', body: '', uptoMessageId: tail.id, lastMessageId: tail.id,
  });
  let calls = 0;
  const service = createHandoffService({ store, runTask: async () => { calls++; return 'Ringkasan'; } });
  const result = await service.prepare({ conversationId, toAgent: 'codex', prompt: 'lanjut' });
  expect(calls).toBe(0);
  expect(result.prompt).toContain('Tombol sudah siap.');
  expect(result.prompt).toContain('Wajib tes pada macOS.');
  expect(result.prompt).toContain('src/ui/save.js');
  expect(result.prompt).not.toContain('Ringkasan usang');
  expect(result.prompt).not.toContain('Paket penuh');
  expect(must(result.handoff, 'result.handoff').uptoMessageId).toBe(tail.id);
}));

test('a short addition that exceeds the summary budget is merged without replaying covered messages', async () => {
  const prompts: string[] = [];
  const store = stubStore({
    listMessages: async () => [
      { id: 'a', role: 'user', text: 'Jangan diproses ulang.' },
      { id: 'b', role: 'user', text: 'Aturan baru '.repeat(20) },
    ],
    getLatestHandoff: async () => ({ id: 'h1', conversationId: 'chat', kind: 'switch', fromAgent: null, toAgent: 'codex', toModel: null, summary: 'x'.repeat(1750), uptoMessageId: 'a', createdAt: 0 }),
    listCompactions: async () => [{ body: 'Ringkasan tanpa acuan', uptoMessageId: 'hilang' }],
    addHandoff: async row => ({ id: 'h2', fromAgent: null, toModel: null, createdAt: 0, ...row }),
  });
  const service = createHandoffService({ store, runTask: async prompt => { prompts.push(prompt); return 'Gabungan'; } });
  await service.prepare({ conversationId: 'chat', toAgent: 'codex', prompt: 'lanjut' });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Aturan baru');
  expect(prompts[0]).not.toContain('Jangan diproses ulang');
  expect(prompts[0]).not.toContain('Ringkasan tanpa acuan');
});

test('model failure falls back to an extractive summary; empty chat adds no context', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  const service = createHandoffService({ store, runTask: async () => { throw new Error('mati'); } });
  expect(await service.prepare({ conversationId: chat.id, toAgent: 'codex', prompt: 'hai' })).toEqual({ prompt: 'hai', resume: false, handoff: null });
  await seed(store, chat.id);
  const result = await service.prepare({ conversationId: chat.id, toAgent: 'codex', prompt: 'lanjut' });
  expect(must(result.handoff, 'result.handoff').summary).toContain('Tambah tombol simpan');
}));

test('a fresh agent uses the last cumulative summary after a return handoff', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await seed(store, chat.id);
  const prompts: string[] = [];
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
  expect(must(fresh.handoff, 'fresh.handoff').summary).toContain('Tujuan awal: tombol simpan');
  expect(must(fresh.handoff, 'fresh.handoff').summary).toContain('Validasi formulir selesai');
  expect(must(fresh.handoff, 'fresh.handoff').summary).toContain('File diubah: src/ui/save.js');
}));

test('changedFiles dedupes, ignores failed edits and caps the list', () => {
  const steps: HandoffStep[] = [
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
  const win = (agent: AgentId, remaining: number, label = 'x'): AgentQuota => ({
    agent, updatedAt: '', groups: [{ label, windows: [{ kind: '5h', remaining, resetsAt: null, status: null }] }],
  });
  const snapshot: QuotaSnapshot = {
    data: { claude: win('claude', 0), codex: win('codex', 0.3), agy: win('agy', 0.8, 'Gemini') },
    loading: { claude: false, codex: false, agy: false },
    exhausted: { claude: false, codex: false, agy: false },
  };
  expect(must(suggestAgent({ snapshot, current: 'claude', models: { agy: 'gemini-3-pro' } }), 'suggest agy').agent).toBe('agy');
  // An Antigravity model without a known quota group counts as unknown and ranks below known quota.
  expect(must(suggestAgent({ snapshot, current: 'claude' }), 'suggest codex').agent).toBe('codex');
  expect(must(suggestAgent({ snapshot: { ...snapshot, exhausted: { claude: false, codex: false, agy: true } }, current: 'claude' }), 'suggest without agy').agent).toBe('codex');
  expect(suggestAgent({ snapshot: { ...snapshot, exhausted: { claude: false, codex: true, agy: true } }, current: 'claude' })).toBeNull();
  expect(must(suggestAgent({ snapshot: null, current: 'codex' }), 'suggest from null').agent).toBe('claude');
});

test('compact builds rolling summary, zero-token structured state, and keeps the last 5 messages', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await store.addMessage({ conversationId: chat.id, role: 'user', text: `Awal proyek. ${longDetail}` });
  await store.addMessage({
    conversationId: chat.id, role: 'assistant', agent: 'claude', text: `Rencana awal siap. ${longDetail}`,
    steps: [
      { id: 's1', kind: 'file', title: 'Edit', detail: 'src/app.js', info: { op: 'edit', path: 'src/app.js' }, state: 'done' },
      { id: 's2', kind: 'plan', title: 'Rencana', detail: '', state: 'running', info: {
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
  const prompts: string[] = [];
  const service = createHandoffService({
    store,
    runTask: async p => { prompts.push(p); return 'Tujuan:\n- Bangun fitur compact'; },
  });
  const compacted = must(await service.compact({ conversationId: chat.id, cwd: '/tmp/projek' }), 'compacted');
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
  const messages: Msg[] = [
    { id: '1', role: 'user', text: 'api_key=SYNTHETIC_VALUE\nSENSITIVE_NEIGHBOR' },
    { id: '2', role: 'assistant', text: '```stasiunai-plan\n- [x] OLD_PLAN\n```\n' + longDetail.repeat(2), steps: [
      { kind: 'command', state: 'done', info: { op: 'command', command: 'OLD_SUCCESS' } },
      { kind: 'command', state: 'error', info: { op: 'command', command: 'bun test' } },
      { kind: 'plan', info: { op: 'todo', todos: [{ text: 'Perbaiki tes', status: 'pending' }] } },
    ] },
    { id: '3', role: 'user', text: 'Selesaikan perbaikan' },
  ];
  const modelPrompts: string[] = [];
  const service = createHandoffService({
    store: stubStore({
      listMessages: async () => messages,
      addHandoff: async value => ({ id: 'h1', fromAgent: null, toModel: null, createdAt: 0, ...value }),
    }),
    runTask: async prompt => { modelPrompts.push(prompt); throw Error('Unavailable'); },
  });
  const prepared = await service.prepare({ conversationId: 'chat', toAgent: 'codex', prompt: 'Lanjut' });
  const compacted = must(await service.compact({ conversationId: 'chat', tailCount: 1 }), 'compacted');
  expect(modelPrompts).toHaveLength(2);
  for (const value of [...modelPrompts, prepared.prompt, compacted.summary]) {
    expect(value).not.toContain('SYNTHETIC_VALUE');
    expect(value).not.toContain('SENSITIVE_NEIGHBOR');
    expect(value).not.toContain('OLD_PLAN');
    expect(value).not.toContain('OLD_SUCCESS');
  }
  expect(must(prepared.handoff, 'prepared.handoff').summary).toContain('[gagal] bun test');
  expect(must(prepared.handoff, 'prepared.handoff').summary).toContain('[ ] Perbaiki tes');
  expect(prepared.prompt.endsWith('Lanjut')).toBe(true);
});

// Stage A: repeated compaction must keep messages that were never summarized.
async function compactAndStore(service: HandoffService, store: Store, chatId: string, options: Partial<Parameters<HandoffService['compact']>[0]> = {}) {
  const previous = await store.getSetting(`compactContext:${chatId}:claude`, null) as { body?: string; uptoMessageId?: string | null } | null;
  const result = must(await service.compact({
    conversationId: chatId,
    previousSummary: previous?.body ?? '',
    previousUptoId: previous?.uptoMessageId ?? null,
    ...options,
  }), 'compact result');
  await store.saveCompaction(chatId, 'claude', {
    summary: result.summary, body: result.body, uptoMessageId: result.uptoMessageId,
    lastMessageId: result.lastMessageId, tailCount: result.tailCount, pending: false, createdAt: Date.now(),
  });
  return result;
}

async function addAlternating(store: Store, chatId: string, from: number, to: number) {
  for (let i = from; i <= to; i += 1) {
    await store.addMessage({
      conversationId: chatId, role: i % 2 ? 'user' : 'assistant', agent: i % 2 ? null : 'claude',
      text: i === 1 ? 'Wajib kompatibel dengan v1.' : `Pesan pendek ${i}.`,
    });
  }
}

test('stage A: second compaction after 4 then 10 messages still summarizes the first messages', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await addAlternating(store, chat.id, 1, 4);
  const prompts: string[] = [];
  const service = createHandoffService({
    store,
    runTask: async prompt => { prompts.push(prompt); return prompt.includes('v1') ? 'Syarat: kompatibel dengan v1.' : 'Ringkasan.'; },
  });
  await compactAndStore(service, store, chat.id);
  await addAlternating(store, chat.id, 5, 10);
  const second = await compactAndStore(service, store, chat.id);
  expect(second.body).toContain('Wajib kompatibel dengan v1.');
  expect(second.summary).toContain('Wajib kompatibel dengan v1.');
}));

test('stage A: legacy packet with empty body does not hide messages from the next compaction', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await addAlternating(store, chat.id, 1, 10);
  const ids = (await store.listMessages(chat.id)).map(m => m.id);
  await store.saveCompaction(chat.id, 'claude', {
    summary: '', body: '', uptoMessageId: ids[3], lastMessageId: ids[3], tailCount: 5, pending: false, createdAt: Date.now(),
  });
  const prompts: string[] = [];
  const service = createHandoffService({ store, runTask: async prompt => { prompts.push(prompt); return 'Syarat: v1.'; } });
  const result = await compactAndStore(service, store, chat.id);
  expect(result.body).toContain('Wajib kompatibel dengan v1.');
  expect(result.uptoMessageId).toBe(ids[4]);
}));

test('stage A: compaction with no new text calls no summarizer and keeps the pointer', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await addAlternating(store, chat.id, 1, 10);
  let calls = 0;
  const service = createHandoffService({ store, runTask: async () => { calls += 1; return 'Ringkasan.'; } });
  const first = await compactAndStore(service, store, chat.id, { tailCount: 2 });
  const callsAfterFirst = calls;
  const second = await compactAndStore(service, store, chat.id, { tailCount: 2 });
  expect(calls).toBe(callsAfterFirst);
  expect(second.uptoMessageId).toBe(first.uptoMessageId);
  expect(second.body).toBe(first.body);
}));

test('a tool-only message after the quoted tail does not advance compaction coverage', async () => {
  const messages: Msg[] = [
    { id: 'm1', role: 'user', text: 'Perbarui konfigurasi.' },
    { id: 'm2', role: 'user', text: 'Wajib kompatibel dengan v1.' },
    { id: 'm3', role: 'assistant', text: '', steps: [{ kind: 'tool' }] },
  ];
  const service = createHandoffService({
    store: stubStore({ listMessages: async () => messages }),
    runTask: async prompt => prompt.includes('kompatibel') ? 'Wajib kompatibel dengan v1.' : '',
  });
  const first = must(await service.compact({ conversationId: 'chat', tailCount: 1 }), 'first');
  expect(first.lastMessageId).toBe('m3');
  expect(first.uptoMessageId).toBe('m1');
  expect(first.body).not.toContain('v1');
  expect(first.summary).toContain('v1');
  messages.push({ id: 'm4', role: 'user', text: 'Lanjut.' });
  for (const previousUptoId of [first.uptoMessageId, 'm3']) {
    const next = must(await service.compact({
      conversationId: 'chat', tailCount: 1, previousSummary: first.body, previousUptoId,
    }), 'next');
    expect(next.uptoMessageId).toBe('m2');
    expect(next.body).toContain('v1');
  }
});

// Stage B: markers at the start, middle and end must reach the summarizer for long chats.
const STAGE_B_MARKERS = ['WAJIB-V1', 'KEPUTUSAN-B', 'AKHIR-C'];

function stageBMessages(n: number) {
  return Array.from({ length: n }, (_, i) => {
    let marker = '';
    if (i === 0) marker = STAGE_B_MARKERS[0];
    if (i === Math.floor(n / 2)) marker = STAGE_B_MARKERS[1];
    if (i === n - 1) marker = STAGE_B_MARKERS[2];
    return { role: i % 2 ? 'assistant' : 'user', text: `${marker} Log sintetis untuk pemeriksaan token.`.repeat(43), i };
  });
}

async function seedStageB(store: Store, chatId: string, messages: Array<{ role: string; text: string }>) {
  for (const message of messages) {
    await store.addMessage({ conversationId: chatId, role: message.role, agent: message.role === 'assistant' ? 'claude' : null, text: message.text });
  }
}

for (const n of [12, 13, 24, 60]) {
  test(`stage B: start, middle and end markers reach the summary for ${n} messages`, () => withStoreDir(async dir => {
    const store = await openStore(platform, { dir });
    const chat = must(await store.createConversation({}), 'chat');
    await seedStageB(store, chat.id, stageBMessages(n));
    const prompts: string[] = [];
    const service = createHandoffService({
      store,
      runTask: async prompt => {
        prompts.push(prompt);
        return STAGE_B_MARKERS.filter(marker => prompt.includes(marker)).join(' ') || 'Log sintetis.';
      },
    });
    const result = await service.prepare({ conversationId: chat.id, toAgent: 'codex', prompt: 'lanjut' });
    for (const marker of STAGE_B_MARKERS) expect(must(result.handoff, 'result.handoff').summary).toContain(marker);
    expect(prompts.every(prompt => prompt.length < 9000)).toBe(true);
  }));
}

test('stage B: a later correction is sent after the older rule and the prompt says the newer one wins', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  const filler = ' Catatan rutin tanpa keputusan baru.'.repeat(30);
  const texts = Array.from({ length: 24 }, (_, i) => `Pesan ${i}.${filler}`);
  texts[0] = `Tujuan awal: Migrasikan pengaturan.${filler}`;
  texts[4] = `Wajib membaca berkas v1.${filler}`;
  texts[20] = `Batalkan dukungan v1, gunakan v2.${filler}`;
  await seedStageB(store, chat.id, texts.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text })));
  const prompts: string[] = [];
  const service = createHandoffService({
    store,
    runTask: async prompt => {
      prompts.push(prompt);
      // A real model carries the decision forward through the rolling summary, so the fake does too.
      return prompt.includes('Batalkan dukungan v1') || prompt.includes('Keputusan terakhir')
        ? 'Keputusan terakhir: gunakan v2.'
        : 'Ringkasan.';
    },
  });
  const result = await service.prepare({ conversationId: chat.id, toAgent: 'codex', prompt: 'lanjut' });
  const joined = prompts.join('\n');
  expect(joined.indexOf('Wajib membaca berkas v1')).toBeLessThan(joined.indexOf('Batalkan dukungan v1'));
  expect(joined.indexOf('Tujuan awal: Migrasikan pengaturan')).toBeLessThan(joined.indexOf('Batalkan dukungan v1'));
  expect(prompts.every(prompt => prompt.includes('newer message overrides'))).toBe(true);
  expect(must(result.handoff, 'result.handoff').summary).toContain('gunakan v2');
}));

test('stage B: a failing middle chunk falls back for that range without dropping later chunks', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await seedStageB(store, chat.id, stageBMessages(24));
  let calls = 0;
  const service = createHandoffService({
    store,
    runTask: async prompt => {
      calls += 1;
      if (calls === 2) throw new Error('Layanan ringkasan tidak tersedia');
      return STAGE_B_MARKERS.filter(marker => prompt.includes(marker)).join(' ') || 'Log sintetis.';
    },
  });
  const result = await service.prepare({ conversationId: chat.id, toAgent: 'codex', prompt: 'lanjut' });
  expect(calls).toBeGreaterThanOrEqual(3);
  for (const marker of STAGE_B_MARKERS) expect(must(result.handoff, 'result.handoff').summary).toContain(marker);
}));

test('failed chunks stay outside saved compaction coverage and are retried', async () => {
  const messages: Msg[] = Array.from({ length: 80 }, (_, index) => ({
    id: `m${index}`, role: index % 2 ? 'assistant' : 'user',
    text: (index === 30 ? 'WAJIB-V1 ' : '') + longDetail,
  }));
  let calls = 0;
  const service = createHandoffService({
    store: stubStore({ listMessages: async () => messages }),
    async runTask(prompt) {
      calls += 1;
      if (calls === 2) throw Error('Unavailable');
      return prompt.includes('WAJIB-V1') ? 'WAJIB-V1' : 'Ringkasan.';
    },
  });
  const first = must(await service.compact({ conversationId: 'chat', tailCount: 1 }), 'first');
  expect(calls).toBeGreaterThan(2);
  expect(first.summary).toContain('WAJIB-V1');
  expect(first.body).not.toContain('WAJIB-V1');
  expect(Number(must(first.uptoMessageId, 'first.uptoMessageId').slice(1))).toBeLessThan(30);
  const retry = must(await service.compact({
    conversationId: 'chat', tailCount: 1, previousSummary: first.body, previousUptoId: first.uptoMessageId,
  }), 'retry');
  expect(retry.body).toContain('WAJIB-V1');
  expect(retry.uptoMessageId).toBe('m79');
});

test('long messages reach handoff and compaction in full, including messages in the compacted tail', async () => {
  const marker = 'Wajib pertahankan format v1.';
  const message: Msg = {
    id: 'm1', role: 'user',
    text: `${'Catatan awal. '.repeat(100)}\n  ${marker}${'\n  Catatan lanjutan.'.repeat(800)}`,
  };
  const prompts: string[] = [];
  const service = createHandoffService({
    store: stubStore({
      listMessages: async () => [message],
      addHandoff: async input => ({ id: 'h1', fromAgent: null, toModel: null, createdAt: 0, ...input }),
    }),
    runTask: async prompt => {
      prompts.push(prompt);
      return prompt.includes(marker) ? marker : 'Ringkasan.';
    },
  });
  const records = () => prompts.flatMap(prompt =>
    must(prompt.split('New messages:\n').at(-1), 'transcript').split('\n').map(line => JSON.parse(line) as { isi: string; sumber: string }));
  const handoff = await service.prepare({ conversationId: 'c1', toAgent: 'codex', prompt: 'Lanjut.' });
  expect(handoff.prompt).toContain(marker);
  expect(records().map(record => record.isi).join('')).toBe(must(message.text, 'message.text'));
  expect(records().every(record => record.sumber.startsWith('pengguna'))).toBe(true);
  expect(prompts.every(prompt => must(prompt.split('New messages:\n').at(-1), 'transcript').length <= MAX_TRANSCRIPT_CHARS)).toBe(true);

  prompts.length = 0;
  const compacted = must(await service.compact({ conversationId: 'c1' }), 'compacted');
  expect(compacted.summary).toContain(marker);
  expect(compacted.uptoMessageId).toBe('m1');
  expect(records().map(record => record.isi).join('')).toBe(must(message.text, 'message.text'));

  prompts.length = 0;
  const again = must(await service.compact({
    conversationId: 'c1', previousSummary: compacted.body, previousUptoId: compacted.uptoMessageId,
  }), 'again');
  expect(again.summary).toBe(compacted.summary);
  expect(prompts).toHaveLength(0);
});

test('a failed fragment never marks an incomplete message as covered', async () => {
  const message: Msg = { id: 'm1', role: 'user', text: 'Wajib pertahankan v1. '.repeat(3000) };
  let calls = 0;
  const service = createHandoffService({
    store: stubStore({ listMessages: async () => [message] }),
    async runTask() {
      calls += 1;
      if (calls === 2) throw Error('Unavailable');
      return 'Wajib pertahankan v1.';
    },
  });
  const first = must(await service.compact({ conversationId: 'c1' }), 'first');
  expect(calls).toBeGreaterThan(2);
  expect(first.uptoMessageId).toBeNull();
  const next = must(await service.compact({ conversationId: 'c1', previousSummary: first.body, previousUptoId: first.uptoMessageId }), 'next');
  expect(next.uptoMessageId).toBe('m1');
});

test('a partial switch remains in history and a later switch retries its source messages', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await seed(store, chat.id);
  const prepare = { conversationId: chat.id, toAgent: 'codex', prompt: 'lanjut' };
  const offline = createHandoffService({ store, runTask: async () => { throw Error('Unavailable'); } });
  const first = await offline.prepare(prepare);
  const reopened = await openStore(platform, { dir });
  expect((await reopened.listHandoffs(chat.id))[0].id).toBe(must(first.handoff, 'first.handoff').id);
  const online = createHandoffService({
    store: reopened,
    runTask: async prompt => prompt.includes('Tambah tombol simpan') ? 'Tujuan ditemukan kembali.' : '',
  });
  const next = await online.prepare({ ...prepare, toAgent: 'agy' });
  expect(next.prompt).toContain('Tujuan ditemukan kembali.');
}));

test('stage B: secrets in early and late chunks never reach the summarizer or the summary', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  const messages = stageBMessages(24);
  messages[1].text = `api_key=SYNTHETIC_SECRET ${messages[1].text}`;
  messages[22].text = `api_key=SYNTHETIC_SECRET ${messages[22].text}`;
  await seedStageB(store, chat.id, messages);
  const prompts: string[] = [];
  const service = createHandoffService({ store, runTask: async prompt => { prompts.push(prompt); return 'Ringkasan.'; } });
  const result = await service.prepare({ conversationId: chat.id, toAgent: 'codex', prompt: 'lanjut' });
  expect(prompts.length).toBeGreaterThan(1);
  for (const value of [...prompts, must(result.handoff, 'result.handoff').summary, result.prompt]) expect(value).not.toContain('SYNTHETIC_SECRET');
}));

test('stage D: handoff and compaction pass their kind and conversation to runTask without changing the prompt', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await seedStageB(store, chat.id, stageBMessages(24));
  const metas: SummaryMeta[] = [];
  const prompts: string[] = [];
  const service = createHandoffService({
    store,
    runTask: async (prompt, _signal, meta) => { prompts.push(prompt); if (meta) metas.push(meta); return 'Ringkasan.'; },
  });
  await service.prepare({ conversationId: chat.id, toAgent: 'codex', prompt: 'lanjut' });
  const afterSwitch = metas.length;
  await service.compact({ conversationId: chat.id, tailCount: 1 });
  expect(afterSwitch).toBeGreaterThan(0);
  expect(metas.slice(0, afterSwitch).every(meta => meta.kind === 'handoff' && meta.conversationId === chat.id)).toBe(true);
  expect(metas.length).toBeGreaterThan(afterSwitch);
  expect(metas.slice(afterSwitch).every(meta => meta.kind === 'compact' && meta.conversationId === chat.id)).toBe(true);
  expect(prompts.every(prompt => prompt.startsWith('Summarize a coding chat'))).toBe(true);
}));

// Stage F: repeated tool output stays out of app prompts; status, the failure and file paths remain,
// and the full detail stays in history.
test('stage F: repeated command output never changes the handoff prompt, while status, failure and file paths remain', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const noisy = `${Array.from({ length: 400 }, (_, i) => `LOG ulang ${i}: menunggu modul`).join('\n')}\nFAIL_DI_TENGAH: assertion gagal pada modul utama`;
  const build = async (detail: string) => {
    const chat = must(await store.createConversation({}), 'chat');
    await store.addMessage({ conversationId: chat.id, role: 'user', text: 'Perbaiki tes' });
    await store.addMessage({
      conversationId: chat.id, role: 'assistant', agent: 'claude', text: `Sudah dicoba. ${longDetail}`,
      steps: [
        { id: 's1', kind: 'command', state: 'error', title: 'Perintah', detail, info: { op: 'command', command: 'bun test' } },
        { id: 's2', kind: 'file', state: 'done', title: 'Edit', detail: 'src/ui/save.js', info: { op: 'edit', path: 'src/ui/save.js' } },
      ],
    });
    return chat;
  };
  const noisyChat = await build(noisy);
  const quietChat = await build('ok');
  const prompts: string[] = [];
  const service = createHandoffService({ store, runTask: async prompt => { prompts.push(prompt); return 'Ringkasan.'; } });
  const withLog = await service.prepare({ conversationId: noisyChat.id, toAgent: 'codex', prompt: 'lanjut' });
  const withoutLog = await service.prepare({ conversationId: quietChat.id, toAgent: 'codex', prompt: 'lanjut' });

  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toBe(prompts[1]);
  for (const prompt of prompts) expect(prompt).not.toContain('LOG ulang');
  expect(withLog.prompt).toBe(withoutLog.prompt);
  expect(must(withLog.handoff, 'withLog.handoff').summary).not.toContain('FAIL_DI_TENGAH');
  expect(must(withLog.handoff, 'withLog.handoff').summary).toContain('[gagal] bun test');
  expect(must(withLog.handoff, 'withLog.handoff').summary).toContain('File diubah: src/ui/save.js');
  const [assistant] = (await store.listMessages(noisyChat.id)).filter(m => m.role === 'assistant');
  expect(assistant.steps[0].detail).toContain('FAIL_DI_TENGAH');
}));

test('a retried prompt is sent once: the switch summary leaves out the stored copy of it', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = must(await store.createConversation({}), 'chat');
  await seed(store, chat.id, false);
  await store.addMessage({ conversationId: chat.id, role: 'user', text: 'Coba lagi ini' });
  const service = createHandoffService({ store, runTask: async () => 'LLM' });
  // The recovered session is ended, so the next turn starts from the switch summary.
  const result = await service.prepare({ conversationId: chat.id, toAgent: 'codex', fromAgent: 'claude', prompt: 'Coba lagi ini' });
  expect(must(result.handoff, 'result.handoff').summary).toContain('Tambah tombol simpan');
  expect(must(result.handoff, 'result.handoff').summary).not.toContain('Coba lagi ini');
  expect(result.prompt.split('Coba lagi ini').length - 1).toBe(1);
}));

test('compact cancellation stops remaining chunks and reports progress', async () => {
  const controller = new AbortController();
  const progress: ProgressEvent[] = [];
  let calls = 0;
  const service = createHandoffService({
    store: stubStore({ async listMessages() { return [{ id: 'm1', role: 'user', text: 'Long history. '.repeat(2000) }]; } }),
    async runTask(_prompt, signal) {
      calls += 1;
      expect(signal).toBe(controller.signal);
      controller.abort();
      return 'Summary';
    },
  });
  await expect(service.compact({
    conversationId: 'chat', signal: controller.signal,
    onProgress: value => progress.push(value),
  })).rejects.toThrow();
  expect(calls).toBe(1);
  expect(progress[0].current).toBe(1);
  expect(progress[0].total).toBeGreaterThan(1);
});

test('compact packs a 32-message sample into three bounded prompts in source order', async () => {
  const messages: Msg[] = Array.from({ length: 32 }, (_, i) => ({
    id: `m${i}`, role: i % 2 ? 'assistant' : 'user',
    text: `Pesan ${i}: ${'Catatan sintetis dengan "kutipan" dan hasil pengujian.\n'.repeat(33).trimEnd()}`,
  }));
  const prompts: string[] = [];
  const progress: ProgressEvent[] = [];
  const service = createHandoffService({
    store: stubStore({ listMessages: async () => messages }),
    async runTask(prompt) { prompts.push(prompt); return 'Ringkasan.'; },
  });
  const result = must(await service.compact({ conversationId: 'sample', onProgress: event => progress.push(event) }), 'result');
  const transcripts = prompts.map(prompt => must(prompt.split('New messages:\n').at(-1), 'transcript'));
  expect(prompts).toHaveLength(3);
  expect(transcripts[0].length).toBeGreaterThan(20_000);
  expect(transcripts.every(transcript => transcript.length <= MAX_TRANSCRIPT_CHARS)).toBe(true);
  expect(prompts.every(prompt => prompt.length < 36_000)).toBe(true);
  expect(transcripts.flatMap(transcript => transcript.split('\n').map(line => (JSON.parse(line) as { isi: string }).isi)))
    .toEqual(messages.map(message => must(message.text, 'message.text')));
  expect(progress).toEqual([1, 2, 3].map(current => ({ current, total: 3 })));
  expect(result.uptoMessageId).toBe('m31');
  expect(result.summary).toContain('Pesan 31:');
});

test('compact timeout skips remaining model calls and still carries explicit user rules and work state', async () => {
  const messages: Msg[] = Array.from({ length: 80 }, (_, i) => ({
    id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: longDetail,
  }));
  messages[0].text = `Gunakan TARGET-V1. Jangan hapus cadangan TARGET-V1. ${longDetail}`;
  messages[10].text += ` WAJIB-JAGA-FORMAT selama migrasi. ${longDetail}`;
  messages[60].text = `Batalkan TARGET-V1. Versi aktif sekarang TARGET-V2. ${longDetail}`;
  messages[79].text = `Hasil terakhir: tes gagal. ${longDetail}`;
  messages[79].steps = [{ kind: 'command', state: 'error', info: { op: 'command', command: 'bun test' } }];
  const progress: ProgressEvent[] = [];
  let calls = 0;
  const service = createHandoffService({
    store: stubStore({ listMessages: async () => messages }),
    async runTask() { calls += 1; throw new DOMException('Timeout', 'TimeoutError'); },
  });
  const result = must(await service.compact({ conversationId: 'sample', onProgress: event => progress.push(event) }), 'result');
  expect(calls).toBe(1);
  expect(must(progress.at(-1), 'last progress').current).toBe(progress[0].total);
  expect(progress[0].total).toBeGreaterThan(2);
  expect(result.uptoMessageId).toBeNull();
  const rules = must(result.summary.split('Aturan dan keputusan eksplisit pengguna').at(-1), 'rules');
  expect(rules).toContain('WAJIB-JAGA-FORMAT');
  expect(rules).toContain('Gunakan TARGET-V2.');
  expect(rules).not.toContain('Gunakan TARGET-V1.');
  expect(rules).toContain('Jangan hapus cadangan TARGET-V1.');
  expect(result.summary).toContain('Hasil terakhir: tes gagal.');
  expect(result.summary).toContain('[gagal] bun test');
});
