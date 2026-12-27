import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { activeMcp, catalog, diagnosticFilter, extensionsForTurn, mcpServerOf, type McpItem } from '../../src/core/extensions.js';
import type { SettingsRepo } from '../../src/core/chat-extensions.js';
import type { ConnectorScope } from '../../src/core/mcp/connectors.js';
import { createMcpHub } from '../../src/core/mcp/hub.js';
import { prepareShortcut, runShortcut, shortcutCandidates } from '../../src/core/mcp/shortcuts.js';
import { configurePackage, discardPackage, installedVersion, installPackage, removePackage, stagePackage } from '../../src/core/mcpb/install.js';
import type { ConfigValues } from '../../src/core/mcpb/manifest.js';
import type { Loose } from '../../src/core/untrusted.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { testManifest, testPackage } from '../fixtures/mcp-apps/package.js';
import { zip, type ZipFile } from '../fixtures/mcp-apps/zip.js';
import { must } from '../platform/mock.js';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const task of cleanup.splice(0).reverse()) await task(); });

async function setup() {
  const home = mkdtempSync('/private/tmp/sai-mcpb-');
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const started: { pid: Promise<number | null>; line: string; env: Record<string, unknown> }[] = [], spawn = platform.proc.spawn.bind(platform.proc);
  platform.proc.spawn = (command, args, options) => {
    const child = spawn(command, args, options);
    started.push({ pid: child.pid, line: [command, ...args].join(' '), env: { ...options?.env } });
    return child;
  };
  const hub = createMcpHub(platform, { home });
  cleanup.push(() => rmSync(home, { recursive: true, force: true }), () => hub.dispose());
  const settings = new Map<string, unknown>();
  const repo: SettingsRepo = {
    getSetting: async (key, fallback) => (settings.has(key) ? settings.get(key) : fallback),
    setSetting: async (key, value) => { settings.set(key, value); },
  };
  const load = async () => (await catalog(platform, repo, home, 'chat-1', 'MCP'));
  const scope = must((await load()).scopes[0], 'scope'), target = { platform, repo, hub, scope };
  const connectors: ConnectorScope = { platform, repo, folder: home, chatId: 'chat-1' };
  const items = async () => (await load()).items.filter((item): item is McpItem => item.kind === 'MCP');
  const stage = async (data: Uint8Array, name = 'tabel.mcpb') => { writeFileSync(`${home}/${name}`, data); return stagePackage(platform, scope.base, `${home}/${name}`); };
  return {
    home, platform, hub, repo, settings, scope, target, connectors, started, stage, items, log: home + '/calls.log',
    install: async (extra: Loose = {}, config: ConfigValues = {}, files?: ZipFile[]) => installPackage(target, await stage(await testPackage(extra, files)), config),
    item: async () => must((await items())[0], 'connector'),
    folders: () => { const root = `${scope.base}/mcpb`; return existsSync(root) ? readdirSync(root).flatMap(name => readdirSync(`${root}/${name}`).map(dir => `${name}/${dir}`)) : []; },
    openTable: async () => {
      const shortcut = must((await shortcutCandidates(hub, connectors)).tools.find(tool => tool.tool === 'show_rows'), 'shortcut');
      return runShortcut(hub, await prepareShortcut(hub, connectors, shortcut), { id: 'a' });
    },
  };
}
const alive = (pid: number | null) => { try { process.kill(must(pid, 'pid'), 0); return true; } catch { return false; } };
async function until(check: () => boolean) { for (let turn = 0; turn < 100 && !check(); turn++) await Bun.sleep(30); expect(check()).toBe(true); }
const nodeServer = (code: string, extra: Loose = {}): [Loose, ZipFile[]] => [extra, [{ name: 'server/index.js', data: code }]];

test('the test package installs and its table opens over stdio without a port', async () => {
  const run = await setup();
  const staged = await run.stage(await testPackage());
  expect(staged).toMatchObject({ name: 'tabel-uji', source: 'tabel.mcpb', problem: null, manifest: { version: '1.0.0' } });
  expect(run.started).toEqual([]);
  await installPackage(run.target, staged, { log: run.log });
  expect(await run.item()).toMatchObject({ name: 'tabel-uji', target: 'mcpb:tabel-uji', enabled: true, bundle: { version: '1.0.0', source: 'tabel.mcpb' } });
  expect(existsSync(run.log)).toBe(false);
  const opened = await run.openTable();
  expect(opened.resource.html).toContain('<table');
  expect(opened.result.structuredContent).toMatchObject({ count: 1 });
  expect(readFileSync(run.log, 'utf8').trim().split('\n')).toHaveLength(1);
  const pid = must(await must(run.started.at(-1), 'server').pid, 'pid');
  expect((await run.platform.proc.run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN'], { timeout: 10_000 })).stdout).toBe('');
});

test('cancelling the review runs nothing and leaves nothing', async () => {
  const run = await setup(), commands: string[] = [], original = run.platform.proc.run.bind(run.platform.proc);
  run.platform.proc.run = (command, args, options) => { commands.push([command, ...args].join(' ')); return original(command, args, options); };
  await discardPackage(run.platform, await run.stage(await testPackage()));
  expect(run.started).toEqual([]);
  expect(commands.filter(line => line.includes('server/index.js') && !line.startsWith('/usr/bin/'))).toEqual([]);
  expect(readdirSync(run.scope.base + '/mcpb')).toEqual([]);
  expect(await run.items()).toEqual([]);
});

test('a hostile package writes nothing outside the install area', async () => {
  const run = await setup(), manifest = { name: 'manifest.json', data: JSON.stringify(testManifest()) }, main = { name: 'server/index.js', data: '1' };
  const before = readdirSync(run.home);
  for (const extra of [{ name: '../../../pwned', data: 'x' }, { name: '/private/tmp/sai-pwned', data: 'x' }, { name: 'link', data: '../../../..', mode: 0o120777 }]) {
    await expect(run.stage(zip([manifest, main, extra]), 'x.mcpb')).rejects.toThrow();
  }
  await expect(run.stage(Buffer.from('bukan zip'), 'x.mcpb')).rejects.toThrow();
  await expect(run.stage(zip([main]), 'x.mcpb')).rejects.toThrow('manifest.json tidak ada');
  expect(readdirSync(run.home).filter(name => !before.includes(name) && name !== 'x.mcpb' && name !== '.stasiunai')).toEqual([]);
  expect(existsSync('/private/tmp/sai-pwned')).toBe(false);
  expect(readdirSync(run.scope.base + '/mcpb')).toEqual([]);
  expect(run.started).toEqual([]);
});

test('an incompatible or misconfigured package is not installed', async () => {
  const run = await setup();
  const staged = await run.stage(await testPackage({ compatibility: { runtimes: { node: '>=900' } } }));
  expect(staged.problem).toContain('Node.js versi >=900');
  await expect(installPackage(run.target, staged, {})).rejects.toThrow('tidak ditemukan');
  await expect(run.install({ user_config: { log: { type: 'string', title: 'Catatan', required: true }, token: { type: 'string' } } })).rejects.toThrow('Catatan wajib diisi');
  expect(await run.items()).toEqual([]);
  expect(run.started).toEqual([]);
});

test('Python and a program inside the package run too', async () => {
  const run = await setup();
  const python = [
    'import json, sys', 'for line in sys.stdin:', '    m = json.loads(line)', "    if 'id' not in m: continue",
    "    r = {'protocolVersion': '2025-11-25', 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'p', 'version': '1'}} if m['method'] == 'initialize' else {'tools': [{'name': 'hitung', 'inputSchema': {'type': 'object'}}]}",
    "    print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': r}), flush=True)", '',
  ].join('\n');
  await run.install({ name: 'uji-python', server: { type: 'python', entry_point: 'main.py', mcp_config: { command: 'python', args: ['${__dirname}/main.py'] } }, compatibility: {} }, {}, [{ name: 'main.py', data: python }]);
  await run.install({ name: 'uji-program', server: { type: 'binary', entry_point: 'bin/app', mcp_config: { command: '${__dirname}/bin/app' } } }, {}, [{ name: 'bin/app', data: '#!/usr/bin/env python3\n' + python, mode: 0o100644 }]);
  expect((await run.items()).map(item => item.name).sort()).toEqual(['uji-program', 'uji-python']);
});

test('secrets stay out of the connector file, the agent configuration and diagnostics', async () => {
  const run = await setup(), secret = 'nilai-rahasia-uji';
  await run.install({}, { token: secret });
  expect(must(run.started.at(-1), 'server').env.MCP_TEST_TOKEN).toBe(secret);
  expect(run.started.some(({ line }) => line.includes(secret))).toBe(false);
  const { stdout } = await run.platform.proc.run('/usr/bin/grep', ['-rl', secret, run.home], { timeout: 10_000 });
  expect(stdout).toBe('');
  const server = await mcpServerOf(run.platform, run.repo, await run.item());
  expect(diagnosticFilter([server])({ type: 'error', message: `gagal: ${secret}` }).message).not.toContain(secret);
});

test('a package that cannot start is reported to the turn instead of breaking it', async () => {
  const run = await setup();
  await run.install();
  rmSync(run.scope.base + '/mcpb/tabel-uji', { recursive: true });
  const turn = await extensionsForTurn(run.platform, run.repo, run.home, 'chat-1', 'halo', 'claude', { permission: 'edit' } as Parameters<typeof extensionsForTurn>[6]);
  expect(turn.mcpServers).toEqual([]);
  expect(turn.unavailableMcp.join()).toContain('File paket tidak ditemukan');
});

test('the name of another connector is not taken over', async () => {
  const run = await setup();
  await must(run.scope.mcp, 'store').save('Tabel-Uji', 'https://contoh.test/mcp');
  await expect(installedVersion(run.platform, run.scope.base, 'tabel-uji')).rejects.toThrow('Tabel-Uji sudah ada');
  await expect(run.install()).rejects.toThrow('sudah ada');
  expect((await run.items()).map(item => item.target)).toEqual(['https://contoh.test/mcp']);
});

test('an update replaces the version and stops the old process', async () => {
  const run = await setup();
  await run.install({}, { log: run.log });
  await run.openTable();
  const old = await must(run.started.at(-1), 'server').pid;
  await run.install({ version: '1.1.0' }, { log: run.log });
  await until(() => !alive(old));
  expect((await run.item()).bundle?.version).toBe('1.1.0');
  expect(run.folders()).toEqual([expect.stringMatching(/^tabel-uji\/1\.1\.0-/)]);
  expect((await run.openTable()).result.structuredContent).toMatchObject({ count: 1 });
});

test('a failed update keeps the old version, files and configuration', async () => {
  const run = await setup();
  await run.install({}, { log: run.log });
  const before = await run.item(), folders = run.folders();
  const [extra, files] = nodeServer('process.exit(1)', { version: '2.0.0' });
  await expect(run.install(extra, {}, files)).rejects.toThrow('tidak dapat dijalankan');
  expect((await run.item()).bundle).toEqual(before.bundle);
  expect(run.folders()).toEqual(folders);
  expect(run.settings.get(before.authKey)).toEqual({ config: { log: run.log } });
  await run.openTable();
  expect(existsSync(run.log)).toBe(true);
});

test('new configuration is used by the next start, and a wrong one is refused', async () => {
  const run = await setup();
  await run.install({}, { log: run.log });
  await configurePackage(run.target, await run.item(), { log: run.home + '/lain.log' });
  await run.openTable();
  expect([existsSync(run.log), existsSync(run.home + '/lain.log')]).toEqual([false, true]);
  await expect(configurePackage(run.target, await run.item(), { log: 5 })).rejects.toThrow('isi dengan teks');
  expect(run.settings.get((await run.item()).authKey)).toEqual({ config: { log: run.home + '/lain.log' } });
});

test('switching off or deleting stops the process and blocks the shortcut', async () => {
  const run = await setup();
  await run.install({}, { log: run.log });
  const { shortcut, session } = await run.openTable();
  const first = await must(run.started.at(-1), 'server').pid;
  expect(alive(first)).toBe(true);
  await (await run.item()).toggle(false);
  await run.hub.revoke('tabel-uji', null);
  await until(() => !alive(first));
  const count = run.started.length;
  await expect(prepareShortcut(run.hub, run.connectors, shortcut)).rejects.toThrow();
  await expect(run.hub.call(session, 'show_rows', { id: 'a' }, 'app')).rejects.toThrow();
  expect(run.started).toHaveLength(count);

  await (await run.item()).toggle(true);
  await prepareShortcut(run.hub, run.connectors, shortcut);
  const second = await must(run.started.at(-1), 'server').pid, item = await run.item();
  await removePackage(run.target, item);
  await until(() => !alive(second));
  await expect(prepareShortcut(run.hub, run.connectors, shortcut)).rejects.toThrow();
  expect([await run.items(), run.folders(), run.settings.get(item.authKey)]).toEqual([[], [], null]);
  expect((await activeMcp(run.platform, run.repo, run.home, 'chat-1')).length).toBe(0);
  expect(readFileSync(run.log, 'utf8').trim().split('\n')).toHaveLength(1);
});
