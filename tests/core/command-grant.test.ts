import { expect, test } from 'bun:test';
import { commandGrantKey, commandGrantKeys, commandTargetsOutside } from '../../src/core/command-grant.js';

const key = (command: string, cwd?: string) => commandGrantKey({ command, cwd });

test('git network commands match per repo and remote, across the forms the agents use', () => {
  const push = key('git push origin main', '/w');
  expect(push).not.toBeNull();
  for (const same of ['git push -u origin fitur', 'git push origin main 2>&1', "/bin/zsh -lc 'git push origin main'",
    'git -C /w push origin', 'cd /w && git push origin main']) expect(key(same, '/w')).toBe(push);
  for (const other of ['git push upstream main', 'git pull origin main', 'git push --force origin main', 'git push origin +main',
    'git push origin :main', 'git push --receive-pack=x origin', 'git push --prune origin', 'git push -p origin', 'git push origin --delete main', 'git -C /lain push origin']) expect(key(other, '/w')).not.toBe(push);
});

test('safe developer CLI families and && chains are rememberable per folder', () => {
  expect(key('gh pr view 12', '/w')).toBe(key('gh pr view 99', '/w'));
  expect(key('gh pr view 12', '/w')).not.toBe(key('gh pr merge 12', '/w'));
  expect(key('bun test tests/a.test.ts', '/w')).toBe(key('bun test tests/b.test.ts', '/w'));
  expect(key('bun run typecheck', '/w')).toBe(key('bun run typecheck', '/w'));
  expect(key('bun run typecheck', '/w')).not.toBe(key('bun run build', '/w'));

  const chained = commandGrantKeys({ command: 'git fetch origin && git push -u origin fitur', cwd: '/w' });
  expect(chained).toEqual([
    key('git fetch origin', '/w')!,
    key('git push origin main', '/w')!,
  ]);
});

test('other commands must be identical in the same folder', () => {
  expect(key('ssh server uptime', '/w')).toBe(key('ssh server uptime', '/w'));
  expect(key('ssh server uptime', '/w')).not.toBe(key('ssh server reboot', '/w'));
  expect(key('ssh server uptime', '/w')).not.toBe(key('ssh server uptime', '/x'));
});

test('commands that can hide destructive or dynamic shell constructs are never remembered', () => {
  for (const command of ['', 'git push; rm x', 'git push && rm x', 'git push | sh', 'git push $(x)', 'git push `x`', 'a\nb',
    "zsh -lc 'git push; rm x'", 'echo x > y', 'cd /w && git push && rm x']) expect(key(command, '/w')).toBeNull();
});

test('commandTargetsOutside detects cd and git -C escapes outside writable roots', () => {
  expect(commandTargetsOutside('git push origin main', '/w/wt', ['/w/wt', '/out'])).toBe(false);
  expect(commandTargetsOutside('cd sub && bun test', '/w/wt', ['/w/wt'])).toBe(false);
  expect(commandTargetsOutside('cd .. && git status', '/w/wt', ['/w/wt'])).toBe(true);
  expect(commandTargetsOutside('git -C /w/origin push', '/w/wt', ['/w/wt'])).toBe(true);
  expect(commandTargetsOutside("/bin/zsh -lc 'cd /w/origin && rm -rf dist'", '/w/wt', ['/w/wt'])).toBe(true);
  expect(commandTargetsOutside('cd && ls', '/w/wt', ['/w/wt'])).toBe(true);
});
