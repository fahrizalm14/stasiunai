import { expect, test } from 'bun:test';
import { createConversationService } from '../../src/core/conversations.js';
import { collectConversationArtifacts } from '../../src/core/artifacts.js';
import { createWorkspaceFiles } from '../../src/core/workspace-files.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createMemoryServices } from '../../src/ui/memory-services.js';
import { createMessageNode } from '../../src/ui/message-node.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { activeTurnPrompt } from '../../src/ui/turn-dock.js';
import { chatActionRanges, parseMemoryRequest } from '../../src/core/chat-actions.js';
import { finishChatOutputs, type TurnOutputMessage } from '../../src/core/turn-artifacts.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { Platform } from '../../src/platform/contract.js';
import type { AgentId, AgentStep, ChatMessage, Conversation, PermissionPreset } from '../../src/ui/state.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { withStoreDir } from '../store/fixture.js';
import { childElements, requireAll, requireElement, waitFor, withDOM } from './dom-fixture.js';
import { chatMessage, partial } from './partial-fixtures.js';

const renderedText = (el: Element): string => {
  const parts = [el.textContent || ''];
  const walk = (node: Element) => {
    for (const child of childElements(node)) {
      const md = child.shadowRoot?.querySelector('.plain-fallback')?.textContent;
      if (md) parts.push(md);
      walk(child);
    }
  };
  walk(el);
  return parts.join('\n');
};

const fence = (name: string, body: string) => `\`\`\`${name}\n${body}\n\`\`\``;

type RespondFn = (args: { agent: AgentId; options: AgentOptions; conv: Conversation; platform: Platform }) => string | Promise<string>;

async function setup(home: string, respond: RespondFn) {
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const repo = await openStore(platform, { dir: `${home}/.stasiunai` });
  const chats = createConversationService(platform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  for (const agent of ['claude', 'codex', 'agy'] as AgentId[]) {
    store.state.modelsByAgent[agent] = [{ id: `model-${agent}`, label: agent, efforts: [] }];
  }
  const memory = createMemoryServices({ getPlatform: () => platform, getRepo: () => repo });
  const conv = store.getActiveConversation();
  conv.cwd = `${home}/project`;
  await platform.fs.mkdirp(conv.cwd);
  let settled: PromiseWithResolvers<ChatMessage | null> | undefined;
  const turns = createChatTurns({
    store, getPlatform: () => platform, getChats: () => chats, scheduleFrame: queueMicrotask,
    prepareContext: async input => {
      const prepared = await memory.prepareContext({ ...input, fromAgent: input.fromAgent ?? undefined });
      return { ...prepared, handoff: prepared.handoff ?? undefined };
    },
    prepareMemoryAction: (conversation, request) => memory.prepareMemoryAction(conversation, request),
    onTurnSettled: (_, __, message) => settled?.resolve(message),
    async *startTurn(_, agent, options) {
      yield { type: 'text', delta: await respond({ agent, options, conv, platform }) };
      yield { type: 'done', status: 'success' };
    },
  });
  async function send(agent: AgentId, prompt: string, permission: PermissionPreset = 'edit') {
    conv.activeAgent = agent;
    conv.activeModel = `model-${agent}`;
    conv.activePermission = permission;
    settled = Promise.withResolvers<ChatMessage | null>();
    expect(turns.send(prompt)).toBe(true);
    const message = await settled.promise;
    if (!message) throw new Error('Expected settled message');
    expect(message.status).toBe('done');
    if (!message.storedId) throw new Error('Expected storedId on settled message');
    const stored = await repo.getMessage(message.storedId);
    if (!stored) throw new Error('Expected stored message');
    return mapStoredMessage(stored);
  }
  return { send, platform, conv, memory, repo };
}

test('an optional Plan document stays in the chat output, separate from project files and CLI artifacts', () => withStoreDir(async home => {
  const seen: AgentOptions[] = [];
  const { send, platform, conv, repo } = await setup(home, async ({ options, conv, platform }) => {
    seen.push(options);
    const output = `${home}/.stasiunai/artifacts/${conv.id}/output`;
    if (options.permission === 'read-only') {
      expect(options.artifactOutput).toBeUndefined();
      if (!options.prompt.includes('Simpan rencana sebagai dokumen')) return 'Baca sumber, lalu uji.';
      return `Rencana sudah siap.\n\n${fence('stasiunai-plan-document', '# Rencana\n\nBaca sumber.')}`;
    }
    expect(options.artifactOutput).toBe(output);
    await platform.fs.writeText(`${output}/plan.md`, '# Rencana revisi');
    const example = fence('text', `Artefak: ${output}/contoh.md`);
    await platform.fs.writeText(`${output}/contoh.md`, 'Tidak didaftarkan');
    const projectFile = `${conv.cwd}/notes.md`;
    await platform.fs.writeText(projectFile, 'File proyek');
    return `Revisi selesai.\n\n${example}\n\nArtefak: ${projectFile}\nArtefak: ${output}/plan.md`;
  });
  await send('claude', 'Rencanakan saja', 'read-only');
  const output = `${home}/.stasiunai/artifacts/${conv.id}/output`;
  const planPath = `${output}/plan.md`;
  expect(await platform.fs.exists(planPath)).toBe(false);
  const plan = await send('claude', 'Simpan rencana sebagai dokumen', 'read-only');
  expect(plan.steps).toContainEqual(expect.objectContaining({ output: true, detail: planPath }));
  expect(await platform.fs.readText(planPath)).toContain('# Rencana');
  const workspace = createWorkspaceFiles(platform, repo);
  await workspace.capture(conv);
  await send('codex', 'Revisi dokumen');
  await send('agy', 'Perbarui dokumen');
  await workspace.capture(conv);
  expect(seen.map(options => options.prompt).every(prompt => prompt.includes(output))).toBe(true);
  expect((await collectConversationArtifacts(platform, conv)).items.map(item => item.path)).toEqual([planPath]);
  expect((await workspace.list(conv.id, home)).map(row => row.path)).toEqual([planPath, planPath]);
  expect(await platform.fs.readText(planPath)).toBe('# Rencana revisi');
  await withDOM(root => {
    const opened: string[] = [];
    const reopened = createMessageNode(plan, { onRetry: () => {}, onOpenArtifact: path => opened.push(path) });
    root.append(reopened.el);
    expect(requireElement(reopened.el, '.answer-files').hidden).toBe(false);
    requireElement(reopened.el, '.answer-file').dispatchEvent(new Event('click'));
    expect(opened).toEqual([planPath]);
    expect(reopened.el.textContent).not.toContain('stasiunai-plan-document');
    reopened.cleanup?.();
  });
}), 15_000);

test('memory action survives history, waits for confirmation and shares one store across agents with extraction off', () => withStoreDir(async home => {
  let requested: { action: string; scope: string; text?: string; target?: string } = { action: 'add', scope: 'session', text: 'Gunakan laporan ringkas' };
  const { send, memory, conv, repo } = await setup(home, () =>
    `Saya siapkan perubahan memori.\n\n${fence('stasiunai-memory', JSON.stringify(requested))}`);
  expect(await memory.getExtractMode()).toBe('off');
  const added = await send('claude', 'Simpan ke memori sesi');
  expect(added.memoryAction?.status).toBe('pending');
  const parts = memory.services();
  if (!parts) throw new Error('Expected memory services');
  const notes = parts.scopes.session(conv.id);
  expect(await notes.list()).toEqual([]);
  await withDOM(async root => {
    const card = createMessageNode(added, { onRetry: () => {}, onMemoryAction: async (id, approve) => {
      const result = await memory.resolveMemoryAction(conv, id, approve);
      card.update({ ...added, memoryAction: result });
    } });
    root.append(card.el);
    const save = requireAll(root, 'button').find(node => node.textContent === 'Simpan');
    if (!save) throw new Error('Expected Simpan button');
    save.dispatchEvent(new Event('click'));
    save.dispatchEvent(new Event('click'));
    await waitFor(() => root.querySelector('.turn-card-status')?.textContent, 'Perubahan disimpan.');
    expect(root.textContent).not.toContain('stasiunai-memory');
    card.cleanup?.();
  });
  const [note] = await notes.list();
  expect(note.text).toBe('Gunakan laporan ringkas');
  await expect(memory.resolveMemoryAction(conv, added.id, true)).rejects.toThrow('sudah ditangani');
  requested = { action: 'edit', scope: 'session', target: note.text, text: 'Gunakan laporan terperinci' };
  const edited = await send('codex', 'Ubah memori sesi');
  expect((await memory.resolveMemoryAction(conv, edited.id, true)).status).toBe('applied');
  expect((await notes.list())[0].text).toBe('Gunakan laporan terperinci');
  requested = { action: 'remove', scope: 'session', target: requested.text };
  const removed = await send('agy', 'Hapus memori sesi');
  await memory.resolveMemoryAction(conv, removed.id, true);
  expect(await notes.list()).toEqual([]);
  const removedRow = await repo.getMessage(removed.id);
  expect((removedRow?.meta as { memoryAction?: { status?: string } } | undefined)?.memoryAction?.status).toBe('applied');
}), 20_000);

test('protocol blocks stay hidden in Work Block and during streaming across memory, skill, plan-document and permission', async () => {
  await withDOM(root => {
    const base: ChatMessage = chatMessage({
      id: 'm1',
      role: 'assistant',
      agent: 'claude',
      model: 'claude-sonnet',
      status: 'streaming',
      text: 'Memeriksa konteks.\n\n```stasiunai-mem',
      steps: [{ id: 's1', kind: 'read' as AgentStep['kind'], title: 'Membaca', detail: 'a.js', state: 'done', textOffset: 18 }],
    });
    const node = createMessageNode(base, { onRetry: () => {} });
    root.append(node.el);
    expect(renderedText(node.el)).not.toContain('stasiunai-mem');

    // Unclosed memory block while streaming stays hidden
    node.update({
      ...base,
      text: 'Memeriksa konteks.\n\n```stasiunai-memory\n{"action":"add","scope":"session"',
    });
    expect(renderedText(node.el)).not.toContain('stasiunai-memory');

    // Unclosed skill and permission blocks while streaming stay hidden
    node.update({
      ...base,
      text: 'Memeriksa konteks.\n\n```stasiunai-sk',
    });
    expect(renderedText(node.el)).not.toContain('stasiunai-sk');

    node.update({
      ...base,
      text: 'Memeriksa konteks.\n\n```stasiunai-permission\nauto',
    });
    expect(renderedText(node.el)).not.toContain('stasiunai-permission');

    // A block followed by more work produces no card, so it stays readable once the turn settles
    const inWorkBlock = 'Catatan awal.\n\n```stasiunai-memory\n{"action":"add","scope":"session","text":"Tes"}\n```\n\nSelesai.';
    node.update({
      ...base,
      status: 'done',
      text: inWorkBlock,
      steps: [{ id: 's1', kind: 'read' as AgentStep['kind'], title: 'Membaca', detail: 'a.js', state: 'done', textOffset: inWorkBlock.indexOf('Selesai.') }],
    });
    expect(renderedText(node.el)).toContain('stasiunai-memory');
    expect(renderedText(node.el)).toContain('Selesai.');

    // 4-backtick skill block containing inner 3-backtick code fence renders skill card cleanly
    const skillText = 'Skill siap ditinjau.\n\n````stasiunai-skill\n---\nname: contoh-skill\ndescription: Deskripsi contoh\n---\n\n```js\nconsole.log(1);\n```\n````';
    node.update({
      ...base,
      status: 'done',
      text: skillText,
      steps: [],
    });
    expect(renderedText(node.el)).not.toContain('stasiunai-skill');
    expect(node.el.querySelector<HTMLElement>('.ext-card')?.hidden).toBe(false);
    expect(node.el.querySelector('.ext-card')?.textContent).toContain('contoh-skill');
    node.cleanup?.();
  });
});

test('rejected memory actions name the reason and keep the block in the answer', async () => {
  const request = (text: string) => JSON.stringify({ action: 'add', scope: 'project', text });
  expect(() => parseMemoryRequest(request('a'.repeat(501)))).toThrow('500 karakter');
  expect(() => parseMemoryRequest(request('password=rahasia123'))).toThrow('data sensitif');
  expect(() => parseMemoryRequest('{')).toThrow('format tidak valid');
  expect(parseMemoryRequest(request('a'.repeat(500))).text).toHaveLength(500);

  const message: TurnOutputMessage = { status: 'done', text: fence('stasiunai-memory', request('a'.repeat(501))) };
  await finishChatOutputs(partial<Platform>({}), message, { outputRoot: '', plan: false, prepareMemory: async value => value });
  expect(message.appActionError).toContain('500 karakter');
  expect(message.appActionStart).toBeUndefined();
});

test('streaming hides only blocks that can still become a card', () => {
  const block = fence('stasiunai-memory', '{}');
  expect(chatActionRanges(`Siap.\n\n${block}`)).toHaveLength(1);
  expect(chatActionRanges(`${block}\n\n${fence('stasiunai-plan', '- [x] a')}`)).toHaveLength(1);
  expect(chatActionRanges(`Contoh:\n\n${block}\n\nItu formatnya.`)).toEqual([]);
  expect(chatActionRanges('Kode:\n\n```s')).toEqual([]);
  expect(chatActionRanges('Kode:\n\n```stasiunai-sk')).toHaveLength(1);
});

test('a permission block is hidden once its matching offer exists', async () => {
  await withDOM(root => {
    const text = `Perlu MCP.\n\n${fence('stasiunai-permission', 'mcp')}`;
    const message = chatMessage({ id: 'p1', role: 'assistant', agent: 'claude', status: 'done', text, steps: [] });
    const node = createMessageNode(message, { onRetry: () => {} });
    root.append(node.el);
    expect(renderedText(node.el)).toContain('stasiunai-permission');
    node.update({ ...message, mcpIssue: { canRetry: false } });
    expect(renderedText(node.el)).not.toContain('stasiunai-permission');
    node.cleanup?.();
  });
});

test('an MCP offer after a finished answer is a button under it, not a dock card', async () => {
  await withDOM(root => {
    const message = chatMessage({
      id: 'o1', role: 'assistant', agent: 'claude', status: 'done', text: 'Selesai.', steps: [],
      mcpIssue: { canRetry: true, auto: true },
    });
    const clicked: string[] = [];
    const node = createMessageNode(message, { onRetry: () => {}, onRecoverMcp: id => { clicked.push(id); } });
    root.append(node.el);
    const offer = node.el.querySelector<HTMLButtonElement>('.msg-mcp-offer');
    expect(offer?.hidden).toBe(false);
    offer?.dispatchEvent(new Event('click'));
    expect(clicked).toEqual(['o1']);

    const conv = createConversation({});
    conv.messages = [message];
    expect(activeTurnPrompt(conv)).toBeNull();
    // Asked for by the agent: still a card, without the button.
    const asked = { ...message, mcpIssue: { canRetry: true } };
    conv.messages = [asked];
    expect(activeTurnPrompt(conv)?.kind).toBe('mcp');
    node.update(asked);
    expect(offer?.hidden).toBe(true);
    node.cleanup?.();
  });
});

