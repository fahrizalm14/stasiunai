import { expect, test } from 'bun:test';
import { changesSince, inScope, scopePaths, turnsWithChanges } from '../../src/ui/panel-changes-scope.js';
import type { GitStatusEntry } from '../../src/core/git.js';
import type { AgentStep, ChatMessage } from '../../src/ui/state.js';
import { agentStep, chatMessage } from './partial-fixtures.js';

const edit = (path: string, op: 'edit' | 'create' = 'edit'): AgentStep => agentStep({ state: 'done', info: { op, path, added: 1, removed: 0 } });
const failed = (path: string): AgentStep => agentStep({ state: 'error', info: { op: 'edit', path, added: 1, removed: 0 } });

const messages: ChatMessage[] = [
  chatMessage({ id: 'u1', role: 'user', steps: [] }),
  chatMessage({ id: 'a1', role: 'assistant', steps: [edit('/repo/src/a.js'), failed('/repo/src/broken.js')] }),
  chatMessage({ id: 'a2', role: 'assistant', steps: [{ state: 'done', info: { op: 'read', path: '/repo/README.md' } }] }),
  chatMessage({ id: 'a3', role: 'assistant', steps: [edit('/repo/src/b.js'), edit('/repo/src/a.js', 'create')] }),
];

test('turns with changes are numbered by assistant order and listed newest first', () => {
  const turns = turnsWithChanges(messages);
  expect(turns.map(turn => [turn.id, turn.number])).toEqual([['a3', 3], ['a1', 1]]);
  expect(turns[0].files.map(file => file.path).sort()).toEqual(['/repo/src/a.js', '/repo/src/b.js']);
});

test('the chat scope collects every path a successful step touched, and nothing from failed steps', () => {
  const paths = scopePaths('chat', messages, '');
  expect([...paths].sort()).toEqual(['/repo/src/a.js', '/repo/src/b.js']);
});

test('the turn scope follows the selected turn and falls back to the newest turn with changes', () => {
  expect([...scopePaths('turn', messages, 'a1')]).toEqual(['/repo/src/a.js']);
  expect([...scopePaths('turn', messages, 'missing')].sort()).toEqual(['/repo/src/a.js', '/repo/src/b.js']);
});

test('the folder and branch scopes do not filter by chat paths', () => {
  expect(scopePaths('folder', messages, '').size).toBe(0);
  expect(scopePaths('branch', messages, '').size).toBe(0);
});

test('status paths match absolute step paths under the repo root', () => {
  const paths = new Set(['/repo/src/a.js']);
  expect(inScope({ path: 'src/a.js' }, { root: '/repo', prefix: '' }, paths)).toBe(true);
  expect(inScope({ path: 'src/c.js' }, { root: '/repo', prefix: '' }, paths)).toBe(false);
});

test('a working folder inside the repo matches its folder-relative status paths', () => {
  // git.status() strips the folder prefix, so a folder /repo/app reports `src/a.js` for /repo/app/src/a.js.
  const paths = new Set(['/repo/app/src/a.js']);
  expect(inScope({ path: 'src/a.js' }, { root: '/repo', prefix: 'app/' }, paths)).toBe(true);
  expect(inScope({ path: 'src/b.js' }, { root: '/repo', prefix: 'app/' }, paths)).toBe(false);
  expect(inScope({ path: 'app/src/a.js' }, { root: '/repo', prefix: '' }, paths)).toBe(true);
});

test('a same-named file in another folder of the repo does not match', () => {
  const paths = new Set(['/repo/app/src/a.js']);
  expect(inScope({ path: 'src/a.js' }, { root: '/repo', prefix: '' }, paths)).toBe(false);
});

test('a relative step path matches the folder-relative status path inside the repo', () => {
  const paths = new Set(['src/a.js']);
  expect(inScope({ path: 'src/a.js' }, { root: '/repo', prefix: 'app/' }, paths)).toBe(true);
  expect(inScope({ path: 'src/b.js' }, { root: '/repo', prefix: 'app/' }, paths)).toBe(false);
  expect(inScope({ path: 'src/a.js' }, { root: '/repo', prefix: '' }, paths)).toBe(true);
});

test('a renamed file matches when either its new or original path was touched', () => {
  const paths = new Set(['/repo/old/name.js']);
  expect(inScope({ path: 'new/name.js', origPath: 'old/name.js' }, { root: '/repo', prefix: '' }, paths)).toBe(true);
});

test('with a base commit, the chat scope keeps committed files and adds untracked ones only once', () => {
  const status: GitStatusEntry[] = [
    { path: 'src/a.js', x: ' ', y: 'M', kind: 'modified' },
    { path: 'notes/new.md', x: '?', y: '?', kind: 'untracked' },
  ];
  const sinceBase: GitStatusEntry[] = [
    { path: 'src/a.js', x: ' ', y: ' ', kind: 'modified' },
    { path: 'src/b.js', x: 'A', y: ' ', kind: 'added' },
  ];
  expect(changesSince(status, sinceBase).map(file => file.path)).toEqual(['src/a.js', 'src/b.js', 'notes/new.md']);
});

test('without a base commit, the chat scope keeps the folder status as it is', () => {
  const status: GitStatusEntry[] = [{ path: 'src/a.js', x: ' ', y: 'M', kind: 'modified' }];
  expect(changesSince(status, null)).toBe(status);
});
