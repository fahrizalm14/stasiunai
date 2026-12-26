import { expect, test } from 'bun:test';
import { createInputHistory } from '../../src/ui/composer-history.js';

test('ArrowUp walks back through sent texts and stops at the oldest', () => {
  const history = createInputHistory();
  history.record('satu');
  history.record('dua');
  expect(history.previous('')).toBe('dua');
  expect(history.previous('dua')).toBe('satu');
  expect(history.previous('satu')).toBeNull();
});

test('ArrowDown walks forward and restores the unsent draft after the newest entry', () => {
  const history = createInputHistory();
  history.record('satu');
  history.record('dua');
  expect(history.previous('draf baru')).toBe('dua');
  expect(history.previous('dua')).toBe('satu');
  expect(history.next()).toBe('dua');
  expect(history.next()).toBe('draf baru');
  expect(history.browsing()).toBe(false);
  expect(history.next()).toBeNull();
});

test('the draft is saved only on the first ArrowUp of a walk', () => {
  const history = createInputHistory();
  history.record('satu');
  expect(history.previous('pertama')).toBe('satu');
  expect(history.previous('satu')).toBeNull();
  expect(history.next()).toBe('pertama');
});

test('consecutive duplicates and empty texts are not recorded', () => {
  const history = createInputHistory();
  history.record('');
  history.record('sama');
  history.record('sama');
  history.record('lain');
  history.record('sama');
  expect(history.previous('')).toBe('sama');
  expect(history.previous('')).toBe('lain');
  expect(history.previous('')).toBe('sama');
  expect(history.previous('')).toBeNull();
});

test('only the newest entries past the limit are kept', () => {
  const history = createInputHistory({ limit: 2 });
  history.record('a');
  history.record('b');
  history.record('c');
  expect(history.previous('')).toBe('c');
  expect(history.previous('')).toBe('b');
  expect(history.previous('')).toBeNull();
});

test('reset leaves browsing without losing entries', () => {
  const history = createInputHistory();
  history.record('satu');
  history.previous('x');
  history.reset();
  expect(history.browsing()).toBe(false);
  expect(history.previous('')).toBe('satu');
});

test('an empty history never navigates', () => {
  const history = createInputHistory();
  expect(history.previous('x')).toBeNull();
  expect(history.browsing()).toBe(false);
});
