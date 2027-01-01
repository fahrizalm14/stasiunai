import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, access } from 'node:fs/promises';
import { appProjectFolder } from '../../src/core/cli-skills.js';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { probeMcp } from '../../src/core/mcp-probe.js';
import {
  CATALOG_HEADER, SELECTED_SKILL_HEADER, diagnosticFilter, catalog, extensionsForTurn, httpServer, mayUseMcp, parseSkill, creator,
  type CatalogItem, type McpItem, type SkillItem,
} from '../../src/core/extensions.js';
import { codexServers, serverConfig, type SettingsRepo } from '../../src/core/chat-extensions.js';
import { interactiveOptions } from '../../src/core/agents/interactive-process.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { skillCard } from '../../src/ui/extensions.js';
import { withDOM } from '../ui/dom-fixture.js';
import { mockExecResult, mockPlatform, must } from '../platform/mock.js';

const exists = (path: string) => access(path).then(() => true, () => false);

function findItem<T extends CatalogItem>(items: CatalogItem[], predicate: (item: CatalogItem) => item is T): T {
  return must(items.find(predicate), 'catalog item');
}
const findMcp = (items: CatalogItem[], name: string): McpItem =>
  findItem(items, (item): item is McpItem => item.kind === 'MCP' && item.name === name);
const findSkill = (items: CatalogItem[], name: string, scope: string): SkillItem =>
  findItem(items, (item): item is SkillItem => item.kind === 'Skills' && item.name === name && item.scope === scope);

interface ExtensionFixture {
  load: (id?: string) => ReturnType<typeof catalog>;
  folder: string;
  turn: (prompt: string, agent?: string, opts?: Parameters<typeof extensionsForTurn>[6]) => ReturnType<typeof extensionsForTurn>;
  repo: SettingsRepo;
  home: string;
}

const fixture = async (run: (ctx: ExtensionFixture) => Promise<void>) => {
  const home = realpathSync(await mkdtemp(tmpdir() + '/ext-'));
  const folder = home + '/project';
  const settings = new Map<string, unknown>();
  const repo: SettingsRepo = {
    getSetting: async (k, fallback) => (settings.has(k) ? settings.get(k) : fallback),
    setSetting: async (k, v) => { settings.set(k, v); },
  };
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  await mkdir(folder);
  const load = (id?: string) => catalog(platform, repo, folder, id);
  const turn: ExtensionFixture['turn'] = (prompt, agent = 'claude', opts = {}) =>
    extensionsForTurn(platform, repo, folder, 'chat', prompt, agent, { permission: 'ask', ...opts });
  try { await run({ load, folder, turn, repo, home }); }
  finally { await rm(home, { recursive: true, force: true }); }
};
const skill = '---\nname: review\ndescription: Tinjau kode\n---\nPeriksa regresi';

test('scope resolution, manual selection, per-chat switches and protected creator', () => fixture(async ({ load, turn, folder }) => {
  const { scopes, errors } = await load();
  expect(errors).toEqual([]);
  expect(parseSkill(creator).name).toBe('stasiunai-create-skills');
  await expect(scopes[0].skills.save('stasiunai-create-skills', creator)).rejects.toThrow();
  await scopes[0].skills.save('review', skill);
  await scopes[1].skills.save('review', skill + ' proyek');
  expect((await turn('tinjau')).suffix).toContain(appProjectFolder(folder) + '/skills/review/SKILL.md');
  expect(await exists(folder + '/.stasiunai')).toBe(false);
  for (const prompt of ['$review cek', '/review cek', 'cek $review']) {
    expect((await turn(prompt)).suffix).toContain('Periksa regresi proyek');
  }
  const items = (await load('chat')).items;
  await findSkill(items, 'review', 'Proyek').toggle(false);
  expect((await turn('/review')).suffix).not.toContain('Periksa regresi proyek');
  expect(findSkill((await load('other')).items, 'review', 'Proyek').enabled).toBe(true);
  await expect(scopes[1].skills.save('review', skill)).rejects.toThrow();
  expect((await turn('x', 'agy', { sideChat: true })).suffix).toBe('');
}));

test('server activation, local secrets, adapters and existing permission boundaries', () => fixture(async ({ load, folder, turn, repo, home }) => {
  const url = 'https://example.com/mcp';
  await must((await load()).scopes[1].mcp, 'project mcp').save('demo', url);
  const server = findMcp((await load()).items, 'demo');
  expect(server.enabled).toBe(false);
  await repo.setSetting(server.authKey, { bearer: 'sample', query: { q: 'a b' }, headers: { 'X-Test': 'yes' } });
  await server.toggle(true);
  expect(await readFile(home + '/' + appProjectFolder(folder) + '/mcp.json', 'utf8')).not.toContain('sample');
  expect(await exists(folder + '/.stasiunai')).toBe(false);
  const opts = { ...await turn('test'), permission: 'ask' as const, onApproval() {} };
  const claudeHeaders = serverConfig(opts, 'claude').demo.headers as Record<string, string> | undefined;
  expect(claudeHeaders?.Authorization).toBe('Bearer sample');
  const config = (Bun.TOML.parse(codexServers(opts)) as { mcp_servers: { demo: { url: string; http_headers: Record<string, string> } } }).mcp_servers.demo;
  expect(config.url).toBe(url + '?q=a+b');
  expect(config.http_headers['X-Test']).toBe('yes');
  // McpServer.args is unknown[] while AgentOptions.mcpServers expects string[].
  const agyOpts = { ...opts, prompt: 'test', cwd: folder, mcpServers: opts.mcpServers.map(s => ({ ...s, args: s.args.map(String) })) };
  expect(must(interactiveOptions('agy', agyOpts, folder).servers, 'agy servers')[0].headers).toContainEqual({ name: 'X-Test', value: 'yes' });
  // TurnExtensionOptions omits protectWrites; widen here to match AgentOptions runtime callers.
  const worktree = await turn('', 'codex', { protectWrites: true } as Parameters<ExtensionFixture['turn']>[2] & { protectWrites: boolean });
  expect(worktree.mcpServers.map(s => s.name)).toEqual(['demo']);
  expect(worktree.suffix).toContain('ToolSearch');
  for (const flags of [{ permission: 'read' }, { sideChat: true }, { minimal: true }]) {
    expect((await turn('', 'codex', flags)).mcpServers).toEqual([]);
  }
  const plan = await turn('', 'claude', { permission: 'read' });
  expect(plan.suffix).toContain('not loaded in StasiunAI Plan: ["demo"]');
  const agyPlan = await turn('', 'agy', { permission: 'read' });
  expect(agyPlan.mcpServers).toEqual([]);
  expect(agyPlan.suffix).toContain('not loaded in StasiunAI Plan: ["demo"]');
  const agyAllowed = await turn('', 'agy', { permission: 'read', mcpAccess: true });
  expect(agyAllowed.mcpServers.map(s => s.name)).toEqual(['demo']);
  expect(agyAllowed.suffix).not.toContain('not loaded in StasiunAI Plan');
  const agyAuto = await turn('', 'agy', { permission: 'edit' });
  expect(agyAuto.mcpServers.map(s => s.name)).toEqual(['demo']);
  const allowed = await turn('', 'claude', { permission: 'read', mcpAccess: true });
  expect(allowed.mcpServers.map(s => s.name)).toEqual(['demo']);
  expect(allowed.suffix).not.toContain('not loaded in StasiunAI Plan');
  expect(() => httpServer('test', url, { bearer: 'bad\nheader' })).toThrow();
}));

test('a built-in server is announced when MCP may run, and its name cannot be taken over', () => fixture(async ({ load, turn }) => {
  const builtinMcp = [{ name: 'stasiunai-browser', policy: 'Browser policy.' }];
  const ready = await turn('', 'codex', { builtinMcp });
  expect(ready.suffix).toContain('Allowed MCP: ["stasiunai-browser"]');
  expect(ready.suffix).toContain('Browser policy.');
  expect(ready.mcpServers).toEqual([]);
  expect((await turn('', 'claude', { permission: 'read', builtinMcp })).suffix).not.toContain('Browser policy.');

  await must((await load()).scopes[1].mcp, 'project mcp').save('stasiunai-browser', 'https://example.com/mcp');
  await findMcp((await load()).items, 'stasiunai-browser').toggle(true);
  expect((await turn('', 'codex')).mcpServers.map(server => server.name)).toEqual(['stasiunai-browser']);
  const taken = await turn('', 'codex', { builtinMcp });
  expect(taken.mcpServers).toEqual([]);
  expect(taken.unavailableMcp.join()).toContain('stasiunai-browser memakai nama bawaan');

  expect(mayUseMcp('claude', { permission: 'edit' })).toBe(true);
  for (const blocked of [{ permission: 'read' }, { permission: 'edit', sideChat: true }]) {
    expect(mayUseMcp('claude', blocked)).toBe(false);
  }
}));

test('symlinked configuration is rejected', () => fixture(async ({ folder, load, home }) => {
  await mkdir(home + '/.stasiunai/projects', { recursive: true });
  await symlink(folder, home + '/' + appProjectFolder(folder));
  expect((await load()).errors.length).toBeGreaterThan(0);
}));

test('legacy in-repo project folder is copied once with its settings and left in place', () => fixture(async ({ load, folder, home, repo }) => {
  await mkdir(folder + '/.stasiunai/skills/review', { recursive: true });
  await writeFile(folder + '/.stasiunai/skills/review/SKILL.md', skill);
  await writeFile(folder + '/.stasiunai/mcp.json', JSON.stringify({ mcpServers: { demo: { type: 'http', url: 'https://example.com/mcp' } } }));
  const legacyKey = JSON.stringify([folder + '/.stasiunai', 'MCP', 'demo', 'https://example.com/mcp']);
  await repo.setSetting('ext.trust.' + legacyKey, true);
  const { items, errors } = await load();
  expect(errors).toEqual([]);
  const target = home + '/' + appProjectFolder(folder);
  expect(await readFile(target + '/skills/review/SKILL.md', 'utf8')).toBe(skill);
  expect(findMcp(items, 'demo').trusted).toBe(true);
  expect(findSkill(items, 'review', 'Proyek').base).toBe(target);
  expect(await exists(folder + '/.stasiunai/mcp.json')).toBe(true);
  await rm(target + '/skills', { recursive: true });
  await load();
  expect(await exists(target + '/skills')).toBe(false);
}));

test('proposal works on replay and invalid proposals stay visible', () => withDOM(() => {
  const card = skillCard();
  const text = 'Tinjau\n```stasiunai-skill\n' + skill + '\n```';
  expect(card.update(text)).toBe('Tinjau');
  expect(card.node.hidden).toBe(false);
  expect(card.update(text.replace('name:', 'invalid:'))).toContain('invalid:');
  expect(card.node.hidden).toBe(true);
}));

test('authenticated probe and diagnostics keep header and query values private', async () => {
  const cfg = httpServer('demo', 'https://example.org/mcp', {
    headers: { 'X-Test': 'example-secret' }, bearer: 'local-access', query: { key: 'test value' },
  });
  const filter = diagnosticFilter([cfg]);
  const event = filter({ type: 'error', message: 'Bearer local-access key=test+value example-secret' });
  expect(event.message).not.toMatch(/local-access|test\+value|example-secret/);
  const platform = mockPlatform({
    proc: {
      async run(_cmd, args, opts) {
        const input = opts?.input ?? '';
        expect(args.join(' ')).not.toMatch(/local-access|test\+value|example-secret/);
        expect(input).toContain('key=test+value');
        expect(input).toContain('Authorization: Bearer local-access');
        expect(input).toContain('X-Test: example-secret');
        const msg = JSON.parse(JSON.parse(must(input.match(/^data-binary = (.*)$/m), 'data-binary line')[1])) as { id: number };
        return mockExecResult({ code: 0, stdout: 'HTTP/2 200\r\n\r\n' + JSON.stringify({ id: msg.id, result: { protocolVersion: '2025-06-18' } }) });
      },
    },
  });
  expect(await probeMcp(platform, cfg, '/work')).toEqual([]);
});

test('stasiunai-create-skills stays compact on ordinary prompts and expands on demand or explicit mention', () => fixture(async ({ turn }) => {
  const ordinary = await turn('perbaiki tombol simpan');
  expect(ordinary.suffix).toContain(CATALOG_HEADER);
  expect(ordinary.suffix).toContain('"skill":"stasiunai-create-skills"');
  expect(ordinary.suffix).not.toContain('fenced stasiunai-skill');
  expect(ordinary.expandedBuiltins).toEqual([]);

  const indonesian = await turn('buatkan skillnya dari diskusi ini');
  expect(indonesian.suffix).toContain('End the reply with one fenced stasiunai-skill block');
  expect(indonesian.expandedBuiltins).toEqual(['stasiunai-create-skills']);
  expect(indonesian.catalogKey).toBe(ordinary.catalogKey);

  const explicit = await turn('$stasiunai-create-skills');
  expect(explicit.suffix).toContain('End the reply with one fenced stasiunai-skill block');
  expect(explicit.expandedBuiltins).toEqual(['stasiunai-create-skills']);
  expect(explicit.catalogKey).toBe(ordinary.catalogKey);
}));

test('StasiunAI skills are bundled, replace on-disk copies and expand only for matching prompts', () => fixture(async ({ load, turn, home }) => {
  const names = ['stasiunai-create-skills', 'stasiunai-customizations', 'stasiunai-guide', 'stasiunai-conversations', 'stasiunai-plugins'];
  const dir = home + '/.stasiunai/skills/stasiunai-guide';
  await mkdir(dir, { recursive: true });
  await writeFile(dir + '/SKILL.md', skill.replace('review', 'stasiunai-guide'));
  const { items, scopes, errors } = await load();
  expect(errors).toEqual([]);
  expect(items.map(i => [i.name, i.scope])).toEqual(names.map(name => [name, 'Bawaan']));
  expect(items.every(i => i.enabled)).toBe(true);
  await expect(scopes[0].skills.save('stasiunai-guide', null, 'x')).rejects.toThrow('bawaan');

  expect((await turn('perbaiki tombol simpan')).expandedBuiltins).toEqual([]);
  expect((await turn('coba cek kenapa StasiunAI boros token')).expandedBuiltins).toEqual([]);
  expect((await turn('ringkas file ini')).expandedBuiltins).toEqual([]);
  expect((await turn('cek bug mcp')).expandedBuiltins).toEqual([]);
  expect((await turn('bagaimana cara memakai worktree?')).expandedBuiltins).toEqual(['stasiunai-guide']);
  for (const prompt of [
    'cara tambah repo kedua ke proyek', 'bagaimana clone repo dari github ke proyek', 'cara sematkan proyek',
    'kenapa agen gak bisa buka situs ini', 'gimana cara pakai browser di stasiunai?', 'cara setup remote akses',
  ]) expect([prompt, (await turn(prompt)).expandedBuiltins]).toEqual([prompt, ['stasiunai-guide']]);
  for (const prompt of ['bagaimana struktur project ini', 'how does this repo handle auth', 'cara hapus folder node_modules', 'perbaiki situs ini di browser']) {
    expect([prompt, (await turn(prompt)).expandedBuiltins]).toEqual([prompt, []]);
  }
  expect((await turn('pasang konektor')).expandedBuiltins).toEqual(['stasiunai-plugins']);
  expect((await turn('ringkas progres')).expandedBuiltins).toEqual(['stasiunai-conversations']);
  expect((await turn('ganti preset')).expandedBuiltins).toEqual(['stasiunai-customizations']);
  expect((await turn('/skill stasiunai-guide')).suffix).toContain('# StasiunAI guide');
}));

test('delivered catalog skips repeats, sends deltas, and invalidates on edits or toggles', () => fixture(async ({ load, turn }) => {
  await (await load()).scopes[1].skills.save('review', skill);
  await must((await load()).scopes[1].mcp, 'project mcp').save('demo', 'https://example.com/mcp');
  const first = await turn('halo');
  expect(first.suffix).toContain(CATALOG_HEADER);
  expect(first.suffix).toContain('SKILL.md');
  expect(first.suffix).not.toContain('ToolSearch');

  // Unchanged catalog + ordinary prompt -> zero extension bytes.
  const second = await turn('lanjut', 'claude', { delivered: { catalogKey: first.catalogKey, builtins: [] } });
  expect(second.suffix).toBe('');
  expect(second.catalogKey).toBe(first.catalogKey);

  // Explicit skill on resumed turn -> only selected skill payload, no repeated policy/Allowed MCP.
  const selected = await turn('$review cek', 'claude', { delivered: { catalogKey: first.catalogKey, builtins: [] } });
  expect(selected.suffix.startsWith(SELECTED_SKILL_HEADER + '\n')).toBe(true);
  expect(selected.suffix).toContain('Periksa regresi');
  expect(selected.suffix).not.toContain(CATALOG_HEADER);
  expect(selected.suffix).not.toContain('Allowed MCP:');

  // Built-in skill expands once per session, then stays quiet.
  const skillTurn = await turn('buatkan skillnya', 'claude', { delivered: { catalogKey: first.catalogKey, builtins: [] } });
  expect(skillTurn.suffix.startsWith(SELECTED_SKILL_HEADER + '\n')).toBe(true);
  expect(skillTurn.suffix).toContain('stasiunai-skill');
  expect(skillTurn.suffix).not.toContain(CATALOG_HEADER);
  expect(skillTurn.expandedBuiltins).toEqual(['stasiunai-create-skills']);
  const skillRepeat = await turn('ubah deskripsi skillnya', 'claude', {
    delivered: { catalogKey: first.catalogKey, builtins: skillTurn.expandedBuiltins },
  });
  expect(skillRepeat.suffix).toBe('');

  // Editing SKILL.md body changes catalogKey and resends the full catalog.
  await (await load()).scopes[1].skills.save('review', skill + ' diperbarui', skill);
  const edited = await turn('halo', 'claude', { delivered: { catalogKey: first.catalogKey, builtins: ['stasiunai-create-skills'] } });
  expect(edited.catalogKey).not.toBe(first.catalogKey);
  expect(edited.suffix).toContain(CATALOG_HEADER);

  // Toggling MCP on changes catalogKey and emits the ToolSearch hint.
  const server = findMcp((await load('chat')).items, 'demo');
  await server.toggle(true);
  const withMcp = await turn('halo', 'claude', { delivered: { catalogKey: edited.catalogKey, builtins: [] } });
  expect(withMcp.catalogKey).not.toBe(edited.catalogKey);
  expect(withMcp.suffix).toContain(CATALOG_HEADER);
  expect(withMcp.suffix).toContain('ToolSearch');
  expect(withMcp.suffix).toContain('Allowed MCP: ["demo"]');

  // Resumed Plan turn with withheld MCP sends only the compact MCP request instruction.
  const planFirst = await turn('cek', 'claude', { permission: 'read' });
  const planNext = await turn('cek lagi', 'claude', { permission: 'read', delivered: { catalogKey: planFirst.catalogKey, builtins: [] } });
  expect(planNext.suffix).toContain('not loaded in StasiunAI Plan: ["demo"]');
  expect(planNext.suffix).toContain('```stasiunai-permission\nmcp\n```');
  expect(planNext.suffix).not.toContain(CATALOG_HEADER);
}));
