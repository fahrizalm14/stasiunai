import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, access } from 'node:fs/promises';
import { appProjectFolder } from '../../src/core/cli-skills.js';
const exists = path => access(path).then(() => true, () => false);
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { probeMcp } from '../../src/core/mcp-probe.js';
import { diagnosticFilter, catalog, extensionsForTurn, httpServer, parseSkill, creator } from '../../src/core/extensions.js';
import { codexServers, serverConfig } from '../../src/core/chat-extensions.js';
import { interactiveOptions } from '../../src/core/agents/interactive-process.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { skillCard } from '../../src/ui/extensions.js';
import { withDOM } from '../ui/dom-fixture.js';

const fixture = async run => {
  const home = realpathSync(await mkdtemp(tmpdir() + '/ext-'));
  const folder = home + '/project';
  const settings = new Map();
  const repo = { getSetting: async (k, fallback) => settings.get(k) ?? fallback, setSetting: async (k, v) => settings.set(k, v) };
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  await mkdir(folder);
  const load = id => catalog(platform, repo, folder, id);
  const turn = (prompt, agent = 'claude', opts = {}) =>
    extensionsForTurn(platform, repo, folder, 'chat', prompt, agent, { permission: 'ask', ...opts });
  try { await run({ load, folder, turn, repo, home }); }
  finally { await rm(home, { recursive: true, force: true }); }
};
const skill = '---\nname: review\ndescription: Tinjau kode\n---\nPeriksa regresi';

test('scope resolution, manual selection, per-chat switches and protected creator', () => fixture(async ({ load, turn, folder }) => {
  const { scopes, errors } = await load();
  expect(errors).toEqual([]);
  expect(parseSkill(creator).name).toBe('create_skills');
  await expect(scopes[0].skills.save('create_skills', creator)).rejects.toThrow();
  await scopes[0].skills.save('review', skill);
  await scopes[1].skills.save('review', skill + ' proyek');
  expect((await turn('tinjau')).suffix).toContain(appProjectFolder(folder) + '/skills/review/SKILL.md');
  expect(await exists(folder + '/.stasiunai')).toBe(false);
  for (const prompt of ['$review cek', '/review cek', 'cek $review']) {
    expect((await turn(prompt)).suffix).toContain('Periksa regresi proyek');
  }
  const items = (await load('chat')).items;
  await items.find(i => i.scope === 'Proyek').toggle(false);
  expect((await turn('/review')).suffix).not.toContain('Periksa regresi proyek');
  expect((await load('other')).items.find(i => i.scope === 'Proyek').enabled).toBe(true);
  await expect(scopes[1].skills.save('review', skill)).rejects.toThrow();
  expect((await turn('x', 'agy', { remote: true })).suffix).toBe('');
}));

test('server activation, local secrets, adapters and existing permission boundaries', () => fixture(async ({ load, folder, turn, repo, home }) => {
  const url = 'https://example.com/mcp';
  await (await load()).scopes[1].mcp.save('demo', url);
  const server = (await load()).items.find(i => i.name === 'demo');
  expect(server.enabled).toBe(false);
  await repo.setSetting(server.authKey, { bearer: 'sample', query: { q: 'a b' }, headers: { 'X-Test': 'yes' } });
  await server.toggle(true);
  expect(await readFile(home + '/' + appProjectFolder(folder) + '/mcp.json', 'utf8')).not.toContain('sample');
  expect(await exists(folder + '/.stasiunai')).toBe(false);
  const opts = { ...await turn('test'), permission: 'ask', onApproval() {} };
  expect(serverConfig(opts, 'claude').demo.headers.Authorization).toBe('Bearer sample');
  const config = Bun.TOML.parse(codexServers(opts)).mcp_servers.demo;
  expect(config.url).toBe(url + '?q=a+b');
  expect(config.http_headers['X-Test']).toBe('yes');
  expect(interactiveOptions('agy', opts, folder).servers[0].headers).toContainEqual({ name: 'X-Test', value: 'yes' });
  const worktree = await turn('', 'codex', { protectWrites: true });
  expect(worktree.mcpServers.map(s => s.name)).toEqual(['demo']);
  expect(worktree.suffix).toContain('ToolSearch');
  for (const flags of [{ permission: 'read' }, { sideChat: true }, { minimal: true }]) {
    expect((await turn('', 'codex', flags)).mcpServers).toEqual([]);
  }
  const plan = await turn('', 'claude', { permission: 'read' });
  expect(plan.suffix).toContain('not loaded in StasiunAI Plan: ["demo"]');
  expect((await turn('', 'agy', { permission: 'read' })).suffix).not.toContain('StasiunAI Plan');
  const allowed = await turn('', 'claude', { permission: 'read', mcpAccess: true });
  expect(allowed.mcpServers.map(s => s.name)).toEqual(['demo']);
  expect(allowed.suffix).not.toContain('not loaded in StasiunAI Plan');
  expect(() => httpServer('test', url, { bearer: 'bad\nheader' })).toThrow();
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
  expect(items.find(i => i.name === 'demo').trusted).toBe(true);
  expect(items.find(i => i.name === 'review' && i.scope === 'Proyek').base).toBe(target);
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
  const platform = { proc: { async run(cmd, args, { input }) {
    expect(args.join(' ')).not.toMatch(/local-access|test\+value|example-secret/);
    expect(input).toContain('key=test+value');
    expect(input).toContain('Authorization: Bearer local-access');
    expect(input).toContain('X-Test: example-secret');
    const msg = JSON.parse(JSON.parse(input.match(/^data-binary = (.*)$/m)[1]));
    return { code: 0, stdout: 'HTTP/2 200\r\n\r\n' + JSON.stringify({ id: msg.id, result: { protocolVersion: '2025-06-18' } }) };
  } } };
  expect(await probeMcp(platform, cfg, '/work')).toEqual([]);
});
