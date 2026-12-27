import { expect, test } from 'bun:test';
import { join } from 'node:path';

const native = join(import.meta.dir, '../../src-tauri');
const read = (path: string) => Bun.file(join(native, path)).text();

// Tauri refuses a registered command that is missing from either list, and only the real app shows it.
test('every native command is declared and allowed', async () => {
  const [main, build] = await Promise.all([read('src/main.rs'), read('build.rs')]);
  const handlers = main.match(/generate_handler!\[([^\]]*)\]/)?.[1] ?? '';
  const commands = [...handlers.matchAll(/(\w+)\s*(?:,|$)/g)].map(match => match[1]!);
  expect(commands).toContain('browser_agent_read');
  const declared = new Set([...build.matchAll(/"(\w+)"/g)].map(match => match[1]!));
  expect(commands.filter(command => !declared.has(command))).toEqual([]);
  const allowed = (await Promise.all(['main', 'sessions'].map(name => read(`capabilities/${name}.json`)))).join('\n');
  expect(commands.filter(command => !allowed.includes(`"allow-${command.replaceAll('_', '-')}"`))).toEqual([]);
});
