// Builds the test server as a .mcpb package: `bun tests/fixtures/mcp-apps/package.ts <output.mcpb> [version]`.
import { writeFileSync } from 'node:fs';
import type { Loose } from '../../../src/core/untrusted.js';
import { zip, type ZipFile } from './zip.js';

export const testManifest = (extra: Loose = {}): Loose => ({
  manifest_version: '0.3', name: 'tabel-uji', display_name: 'Tabel uji', version: '1.0.0',
  description: 'Tabel interaktif dengan tiga baris fiktif.', author: { name: 'Tim uji' },
  server: {
    type: 'node', entry_point: 'server/index.js',
    mcp_config: { command: 'node', args: ['${__dirname}/server/index.js'], env: { MCP_TEST_LOG: '${user_config.log}', MCP_TEST_TOKEN: '${user_config.token}' } },
  },
  user_config: {
    log: { type: 'string', title: 'Berkas catatan', description: 'Setiap alat yang dijalankan dicatat di sini.' },
    token: { type: 'string', title: 'Token uji', description: 'Nilai rahasia bohongan.', sensitive: true },
  },
  compatibility: { platforms: ['darwin'], runtimes: { node: '>=18.0.0' } },
  ...extra,
});

let bundled: Promise<string> | null = null;
export const serverCode = (): Promise<string> => (bundled ??= Bun.build({ entrypoints: [import.meta.dir + '/stdio.ts'], target: 'node' }).then(async build => {
  const [output] = build.outputs;
  if (!build.success || !output) throw new Error('The test server could not be bundled.');
  return output.text();
}));

export async function testPackage(extra: Loose = {}, files?: ZipFile[]): Promise<Buffer> {
  return zip([{ name: 'manifest.json', data: JSON.stringify(testManifest(extra)) }, ...(files ?? [{ name: 'server/index.js', data: await serverCode() }])]);
}

if (import.meta.main) {
  const [, , output, version = '1.0.0'] = process.argv;
  if (!output) throw new Error('Usage: bun tests/fixtures/mcp-apps/package.ts <output.mcpb> [version]');
  writeFileSync(output, await testPackage({ version }));
}
