import { expect, test } from 'bun:test';
import { join } from 'node:path';
import main from '../../src-tauri/capabilities/main.json';

const root = join(import.meta.dir, '../..');
const read = (path: string) => Bun.file(join(root, path)).text();

test('every Remote command called by the UI is registered and allowed by the ACL', async () => {
  const [bridge, host, build] = await Promise.all([
    read('src/platform/tauri.ts'), read('src-tauri/src/main.rs'), read('src-tauri/build.rs'),
  ]);
  const commands = [...new Set([...bridge.matchAll(/'(remote_[a-z_]+)'/g)].flatMap(match => match[1] ?? []))];
  expect(commands).toContain('remote_get_executable_path');

  const missing = commands.filter(command =>
    !new RegExp(`::${command}\\b`).test(host)
    || !build.includes(`"${command}"`)
    || !main.permissions.includes(`allow-${command.replaceAll('_', '-')}`));
  expect(missing).toEqual([]);
});
