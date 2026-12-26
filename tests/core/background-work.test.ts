import { expect, test } from 'bun:test';
import { createBackgroundWork, normalizeStepKey, type BackgroundEvent } from '../../src/core/background-work.js';

const running = (key: string | number, extra: Partial<BackgroundEvent> = {}): BackgroundEvent => ({
  kind: 'tool', title: 'Subagen', key, background: true, ...extra,
});

test('background step identities are normalized across adapter key types', () => {
  expect(normalizeStepKey(running(7))).toBe('7');
  expect(normalizeStepKey(running(' 7 '))).toBe('7');
  expect(normalizeStepKey({ kind: ' Command ', title: ' Tidur ', background: true })).toBe('command:Tidur');
});

test('an owner keeps its folder until its own terminal callback and closed owners stay closed', () => {
  const work = createBackgroundWork();
  work.start({ owner: 'old', conversationId: 'a', cwd: '/repo/', requestedCwd: '~/repo', event: running('task') });
  expect(work.usesFolder('/repo')).toBe(true);
  expect(work.usesFolder('~/repo')).toBe(true);
  expect(work.hasStep('a', { key: 'task' })).toBe(true);

  work.clearOwner('old');
  work.start({ owner: 'old', conversationId: 'a', cwd: '/repo', event: running('task') });
  expect(work.size).toBe(0);

  work.start({ owner: 'next', conversationId: 'a', cwd: '/repo', event: running('task') });
  // A stale terminal callback from the old owner does not clear the newer owner.
  expect(work.settle('old', { key: 'task', background: true })).toBe(false);
  expect(work.hasStep('a', { key: 'task' })).toBe(true);
  expect(work.settle('next', { key: 'task' })).toBe(true);
  expect(work.size).toBe(0);
});

test('closed owners are bounded without reviving recent closed owners', () => {
  const work = createBackgroundWork();
  const event = { background: true, key: 'a', kind: 'tool', title: 'x' };
  for (let i = 0; i < 600; i++) work.clearOwner(`old-${i}`);
  work.clearOwner('recent');
  expect(work.start({ owner: 'recent', conversationId: 'c', cwd: '/tmp', event })).toBeNull();
  expect(work.size).toBe(0);
});
