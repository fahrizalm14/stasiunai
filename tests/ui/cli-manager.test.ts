import { expect, test } from 'bun:test';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandArgs, runManagement, summarizeInventory } from '../../src/core/cli-manager.js';
import { skillStore } from '../../src/core/cli-skills.js';
import { createNodePlatform } from '../../src/platform/node.js';
import type { RunOptions } from '../../src/platform/contract.js';
import { makePartialPlatform } from './editor-platform-fixture.js';

const server = { section: 'mcp', action: 'add', name: 'demo', target: 'https://example.org/mcp' };

test('MCP transports and scopes use separate arguments for each CLI', () => {
  expect(commandArgs({ ...server, agent: 'claude', project: true })).toEqual([
    'mcp', 'add', '--scope', 'project', '--transport', 'http', 'demo', server.target]);
  expect(commandArgs({ ...server, agent: 'codex' })).toEqual(['mcp', 'add', 'demo', '--url', server.target]);
  expect(commandArgs({ ...server, agent: 'agy' })).toEqual(['mcp', 'add', '--type', 'http', 'demo', server.target]);
  for (const agent of ['claude', 'codex', 'agy']) {
    const request = { ...server, agent, target: '/dir with space/app', args: ['--foo', 'a b'] };
    expect(commandArgs(request).slice(-4)).toEqual(['--', request.target, '--foo', 'a b']);
    for (const name of ['--help', '../bad', '', 'x y']) expect(() => commandArgs({ ...request, name })).toThrow();
    expect(() => commandArgs({ ...request, target: 'https://a:b@example.org' , args: [] })).toThrow();
  }
});

test('plugins use supported verbs and the Codex Bun launcher', async () => {
  const request = { section: 'plugin', name: 'one@market', action: 'install' };
  expect(commandArgs({ ...request, agent: 'agy' })).toEqual(['plugin', 'install', 'one@market']);
  expect(commandArgs({ ...request, agent: 'claude', action: 'update' })).toEqual(['plugin', 'update', 'one@market']);
  expect(() => commandArgs({ ...request, agent: 'codex', action: 'enable' })).toThrow();
  const calls: Array<[string, string[], RunOptions | undefined]> = [];
  const defaults = makePartialPlatform();
  const platform = makePartialPlatform({
    fs: { ...defaults.fs, home: async () => '/user', exists: async () => true },
    proc: { ...defaults.proc, run: async (command: string, args: string[], options?: RunOptions) => {
      calls.push([command, args, options]);
      return { code: 0, stdout: '', stderr: '', signal: null, truncated: false };
    } },
  });
  await runManagement(platform, { ...request, agent: 'codex' });
  expect(calls[0][0]).toBe('/user/.bun/bin/bun');
  expect(calls[0][1].slice(1)).toEqual(['plugin', 'add', 'one@market']);
});

test('inventory hides raw server parameters and nested credentials', () => {
  const result = summarizeInventory('[{"name":"server","enabled":true,"transport":{"env":{"TOKEN":"private"}}}]', true);
  expect(result).toBe('server · aktif');
  expect(summarizeInventory('demo: https://host/private - ✓ Connected\nAuthorization: secret', false)).toBe('demo · Connected');
  expect(summarizeInventory('{"marketplaces":[{"name":"local","plugins":[{"name":"a"}]}]}', true)).toBe('a@local');
  expect(() => summarizeInventory('bad response', true)).toThrow();
});

test('project skills reject traversal, stale writes and symlink redirects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stasiun-skills-'));
  try {
    const platform = createNodePlatform();
    const skills = await skillStore(platform, 'codex', root);
    const text = '---\nname: demo\ndescription: hello\n---\nisi';
    expect(await skills.list()).toEqual([]);
    await skills.save('demo', text);
    expect(await skills.list()).toEqual(['demo']);
    expect(await skills.read('demo')).toBe(text);
    await skills.save('demo', text + '!', text);
    await expect(skills.save('demo', text, text)).rejects.toThrow();
    await expect(skills.save('demo', text)).rejects.toThrow();
    await expect(skills.read('../demo')).rejects.toThrow();
    await symlink(root, join(root, '.claude'));
    await expect((await skillStore(platform, 'claude', root)).save('demo', text)).rejects.toThrow();
    expect(await (await skillStore(platform, 'agy', root)).read('demo')).toBe(text + '!');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Claude checks one server without displaying its private configuration', async () => {
  const defaults = makePartialPlatform();
  const platform = makePartialPlatform({
    fs: { ...defaults.fs, home: async () => '/home', exists: async () => true },
    proc: { ...defaults.proc, run: async (_cmd: string, args: string[], opts?: RunOptions) => {
      expect(args).toEqual(['mcp', 'get', 'demo']);
      expect(opts?.cwd).toBe('/project');
      return { code: 0, stdout: 'demo:\n  Status: ✓ Connected\n  Env: SECRET=hidden', stderr: '', signal: null, truncated: false };
    } },
  });
  expect(await runManagement(platform, { ...server, action: 'get', agent: 'claude', project: true }, '/project')).toBe('demo · Connected');
});

test('marketplace commands distinguish catalog updates from plugin installs', () => {
  for (const agent of ['claude', 'codex']) {
    const request = { agent, section: 'marketplace', name: 'sample' };
    expect(commandArgs({ ...request, action: 'list' })).toEqual(['plugin', 'marketplace', 'list', '--json']);
    expect(commandArgs({ ...request, action: 'update' })).toEqual(['plugin', 'marketplace', agent === 'claude' ? 'update' : 'upgrade', 'sample']);
    expect(commandArgs({ ...request, action: 'remove' })).toEqual(['plugin', 'marketplace', 'remove', 'sample']);
    expect(commandArgs({ ...request, action: 'add', name: 'owner/sample' })).toEqual(['plugin', 'marketplace', 'add', 'owner/sample']);
    expect(() => commandArgs({ ...request, action: 'add', name: '--flag/path' })).toThrow();
  }
});
