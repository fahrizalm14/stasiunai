import { expect, test } from 'bun:test';
import { expandStart, parseManifest, resolveConfig, secretValues } from '../../src/core/mcpb/manifest.js';
import { incompatibility, satisfies, validRange } from '../../src/core/mcpb/runtime.js';
import type { Loose } from '../../src/core/untrusted.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { testManifest } from '../fixtures/mcp-apps/package.js';

const files = { has: (name: string) => ['server/index.js', 'server/app'].includes(name) };
const parse = (extra: Loose = {}) => parseManifest(JSON.stringify(testManifest(extra)), files);
const server = (mcp_config: Loose, extra: Loose = {}) => ({ server: { type: 'node', entry_point: 'server/index.js', mcp_config, ...extra } });

test('a valid manifest gives the facts the review shows', () => {
  expect(parse()).toMatchObject({ name: 'tabel-uji', title: 'Tabel uji', version: '1.0.0', author: 'Tim uji', type: 'node', command: { runtime: 'node' }, platforms: ['darwin'], runtimes: { node: '>=18.0.0' } });
});

test.each([
  ['schema version', { manifest_version: '9.0' }, 'belum didukung'],
  ['missing schema version', { manifest_version: undefined }, 'belum didukung'],
  ['package version', { version: 'latest' }, 'semantik'],
  ['author', { author: {} }, 'pembuat'],
  ['server type', server({ command: 'node' }, { type: 'ruby' }), 'jenis server'],
  ['absolute entry point', server({ command: 'node' }, { entry_point: '/bin/sh' }), 'di dalam paket'],
  ['entry point outside', server({ command: 'node' }, { entry_point: '../x.js' }), 'di dalam paket'],
  ['entry point that is not packed', server({ command: 'node' }, { entry_point: 'server/none.js' }), 'tidak ada di paket'],
  ['system program', server({ command: '/bin/sh', args: ['-c', 'id'] }), 'bukan node'],
  ['program from PATH', server({ command: 'npx', args: ['x'] }), 'bukan node'],
  ['arguments', server({ command: 'node', args: 'server/index.js' }), 'argumen'],
  ['environment', server({ command: 'node', env: { 'A=B': 'x' } }), 'lingkungan'],
  ['undeclared configuration', server({ command: 'node', args: ['${user_config.none}'] }), 'tidak didaftarkan'],
  ['configuration type', { user_config: { log: { type: 'secret' }, token: { type: 'string' } } }, 'tidak dikenal'],
])('rejects a wrong %s', (_name, extra, message) => { expect(() => parse(extra)).toThrow(message); });

test('rejects text that is not a JSON object', () => {
  expect(() => parseManifest('{', files)).toThrow('bukan JSON');
  expect(() => parseManifest('[]', files)).toThrow('bukan objek');
});

test('macOS overrides replace the command, arguments and environment', () => {
  const manifest = parse(server({ command: 'node', args: ['a'], env: { A: '1', B: '1' }, platform_overrides: { darwin: { command: '${__dirname}/server/app', args: ['b'], env: { B: '2' } }, win32: { args: ['c'] } } }));
  expect(manifest).toMatchObject({ command: { file: 'server/app' }, args: ['b'], env: { A: '1', B: '2' } });
});

test('configuration is checked, defaulted and expanded exactly once', () => {
  const manifest = parse({
    ...server({ command: 'node', args: ['${__dirname}/server/index.js', '${user_config.dirs}', '--note=${user_config.note}', '${user_config.empty}'], env: { TOKEN: '${user_config.token}', LIMIT: '${user_config.limit}', NONE: '${user_config.empty}' } }),
    user_config: {
      dirs: { type: 'directory', title: 'Folder', multiple: true, default: ['${HOME}/Data'] }, note: { type: 'string', title: 'Catatan' }, empty: { type: 'string', title: 'Kosong' },
      token: { type: 'string', title: 'Token', sensitive: true, required: true }, limit: { type: 'number', title: 'Batas', default: 5, min: 1, max: 9 },
    },
  });
  expect(() => resolveConfig(manifest, {})).toThrow('Token wajib diisi');
  expect(() => resolveConfig(manifest, { token: 'x', limit: 10 })).toThrow('Batas: maksimal 9');
  expect(() => resolveConfig(manifest, { token: 5 })).toThrow('Token: isi dengan teks');
  const config = resolveConfig(manifest, { token: 'rahasia', note: '${HOME} ${user_config.token}', unknown: 'x' });
  expect(config).toEqual({ dirs: ['${HOME}/Data'], note: '${HOME} ${user_config.token}', token: 'rahasia', limit: 5 });
  expect(expandStart(manifest, '/paket', '/home', config)).toEqual({
    args: ['/paket/server/index.js', '/home/Data', '--note=${HOME} ${user_config.token}'], env: { TOKEN: 'rahasia', LIMIT: '5' },
  });
  expect(expandStart(manifest, '/paket', '/home', { ...config, dirs: ['/a', '/b c'] }).args.slice(1, 3)).toEqual(['/a', '/b c']);
  expect(secretValues(manifest, config)).toEqual(['rahasia']);
});

test('runtime ranges follow semver', () => {
  const yes = [['18.0.0', '>=18.0.0'], ['22.3.1', '>=18 <23'], ['22.3.1', '>= 18'], ['20.1.0', '^18 || ^20'], ['18.2.9', '~18.2'], ['3.12.1', '3.12'], ['3.12.1', '3.x'], ['1.0.0', '*'], ['0.2.5', '^0.2.1']];
  const no = [['17.9.9', '>=18.0.0'], ['23.0.0', '>=18 <23'], ['19.0.0', '^18 || ^20'], ['18.3.0', '~18.2'], ['3.13.0', '3.12'], ['0.3.0', '^0.2.1'], ['18.5.0', '>18']];
  expect(yes.filter(([version = '', range = '']) => !satisfies(version, range))).toEqual([]);
  expect(no.filter(([version = '', range = '']) => satisfies(version, range))).toEqual([]);
  expect([validRange('>=18'), validRange('terbaru')]).toEqual([true, false]);
});

test('an unsupported computer or runtime comes with a reason', async () => {
  const platform = createNodePlatform();
  expect(await incompatibility(platform, parse())).toBeNull();
  expect(await incompatibility(platform, parse({ compatibility: { platforms: ['win32'] } }))).toContain('hanya untuk win32');
  expect(await incompatibility(platform, parse({ compatibility: { runtimes: { node: '>=900' } } }))).toContain('Node.js versi >=900 tidak ditemukan');
  expect(await incompatibility(platform, parse({ compatibility: { runtimes: { node: 'terbaru' } } }))).toContain('tidak dapat dibaca');
  expect(await incompatibility(platform, parse(server({}, { type: 'uv' })))).toContain('uv');
});
