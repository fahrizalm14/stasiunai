import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { fileStepDiff, needsGitDiff } from '../../src/core/step-diff.js';
import type { StepInfo } from '../../src/core/types.js';
import { must } from '../platform/mock.js';
import { inTemp } from '../temp.js';

test('file steps without a CLI diff get the Git diff for their file, using absolute or relative paths', () => inTemp(async root => {
  const platform = createNodePlatform();
  const git = (args: string[]) => platform.proc.run('/usr/bin/git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  expect((await git(['init', '-q'])).code).toBe(0);
  await writeFile(`${root}/notes.md`, 'satu\ndua\n');
  await git(['add', '--', 'notes.md']);
  expect((await git(['commit', '-q', '-m', 'init'])).code).toBe(0);
  await writeFile(`${root}/notes.md`, 'satu\ntiga\n');

  const info: StepInfo = { op: 'edit', path: `${root}/notes.md`, files: [{ path: `${root}/notes.md`, op: 'edit' }] };
  const result = must(await fileStepDiff(platform, root, info), 'step diff');
  expect(result).toMatchObject({ op: 'edit', added: 1, removed: 1 });
  expect(result.diff).toEqual([expect.stringMatching(/^@@/), ' satu', '-dua', '+tiga']);

  const relative = await fileStepDiff(platform, root, { op: 'edit', files: [{ path: 'notes.md', op: 'edit' }] });
  expect(relative?.added).toBe(1);
  expect(await fileStepDiff(platform, root, { op: 'edit', files: [{ path: '/etc/hosts', op: 'edit' }] })).toBeUndefined();
  expect(await fileStepDiff(platform, root, { op: 'edit', files: [{ path: '../escape.md', op: 'edit' }] })).toBeUndefined();

  await writeFile(`${root}/.gitignore`, 'ignored.txt\n');
  await writeFile(`${root}/ignored.txt`, 'ignored content\n');
  await writeFile(`${root}/auth.json`, '{}\n');
  await writeFile(`${root}/new.md`, 'new content\n');
  expect(await fileStepDiff(platform, root, { op: 'create', path: 'ignored.txt' })).toBeUndefined();
  expect(await fileStepDiff(platform, root, { op: 'create', path: 'auth.json' })).toBeUndefined();
  expect(await fileStepDiff(platform, root, { op: 'create', path: 'new.md' }))
    .toMatchObject({ added: 1, diff: ['+new content'] });
}));

test('path-only agy edit steps need a Git diff, while reads and finished diffs do not', () => inTemp(async root => {
  const platform = createNodePlatform();
  const git = (args: string[]) => platform.proc.run('/usr/bin/git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  await git(['init', '-q']);
  await writeFile(`${root}/input.txt`, 'a\n');
  await git(['add', '--', 'input.txt']);
  await git(['commit', '-q', '-m', 'init']);
  await writeFile(`${root}/input.txt`, 'b\n');

  const edit: StepInfo = { op: 'edit', path: `${root}/input.txt`, added: 0, removed: 0, diff: [] };
  expect(needsGitDiff(edit)).toBe(true);
  expect(needsGitDiff({ op: 'read', path: `${root}/input.txt`, diff: [] })).toBe(false);
  expect(needsGitDiff({ ...edit, diff: ['+x'] })).toBe(false);
  expect(await fileStepDiff(platform, root, edit)).toMatchObject({ added: 1, removed: 1 });
  expect(await fileStepDiff(platform, root, { op: 'read', path: `${root}/input.txt` })).toBeUndefined();
}));
