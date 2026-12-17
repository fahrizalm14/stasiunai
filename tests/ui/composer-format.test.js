import { expect, test } from 'bun:test';
import { continueList, toggleWrap } from '../../src/ui/composer-format.js';
import { renderUserText } from '../../src/ui/user-text.js';
import { handleComposerShortcut } from '../../src/ui/composer-shortcuts.js';
import { withDOM } from './dom-fixture.js';

/** @param {string} value */
function fakeTextarea(value) {
  return {
    value,
    selectionStart: value.length,
    selectionEnd: value.length,
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    dispatchEvent() {},
  };
}

/** @param {Partial<KeyboardEvent>} init */
function key(init) {
  return { key: 'Enter', shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, isComposing: false,
    defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...init };
}

test('⌘+Enter adds a line or list item, plain Enter is left to send', () => {
  globalThis.Event ??= class { constructor(type) { this.type = type; } };
  const textarea = fakeTextarea('- satu');
  expect(handleComposerShortcut(textarea, key({ metaKey: true }))).toBe(true);
  expect(textarea.value).toBe('- satu\n• ');
  expect(handleComposerShortcut(textarea, key({ metaKey: true }))).toBe(true);
  expect(textarea.value).toBe('- satu\n');
  const plain = fakeTextarea('baris');
  expect(handleComposerShortcut(plain, key({ metaKey: true }))).toBe(true);
  expect(plain.value).toBe('baris\n');
  // Shift+Enter continues a list, otherwise keeps the native newline.
  expect(handleComposerShortcut(fakeTextarea('• a'), key({ shiftKey: true }))).toBe(true);
  expect(handleComposerShortcut(fakeTextarea('biasa'), key({ shiftKey: true }))).toBe(false);
  // Plain Enter always falls through to send, even on a list line.
  expect(handleComposerShortcut(fakeTextarea('- satu'), key({}))).toBe(false);
  expect(handleComposerShortcut(fakeTextarea('kirim saja'), key({}))).toBe(false);
  // Typing "-" then space at the start of a line shows a bullet right away.
  const typed = fakeTextarea('-');
  expect(handleComposerShortcut(typed, key({ key: ' ' }))).toBe(true);
  expect(typed.value).toBe('• ');
  expect(handleComposerShortcut(fakeTextarea('a -'), key({ key: ' ' }))).toBe(false);
});

test('continueList starts the next bullet and numbered item', () => {
  const bullet = '- satu';
  expect(continueList(bullet, bullet.length, bullet.length))
    .toEqual({ value: '- satu\n• ', start: 9, end: 9 });
  const numbered = 'intro\n  2. dua';
  const next = continueList(numbered, numbered.length, numbered.length);
  expect(next.value).toBe('intro\n  2. dua\n  3. ');
  expect(next.start).toBe(next.value.length);
});

test('continueList ends the list on an empty item and ignores plain lines', () => {
  const text = '- satu\n- ';
  expect(continueList(text, text.length, text.length)).toEqual({ value: '- satu\n', start: 7, end: 7 });
  expect(continueList('biasa', 5, 5)).toBeNull();
  expect(continueList('- satu', 0, 6)).toBeNull();
});

test('toggleWrap wraps and unwraps a selection', () => {
  const wrapped = toggleWrap('halo dunia', 5, 10, '**');
  expect(wrapped).toEqual({ value: 'halo **dunia**', start: 7, end: 12 });
  expect(toggleWrap(wrapped.value, wrapped.start, wrapped.end, '**')).toEqual({ value: 'halo dunia', start: 5, end: 10 });
  expect(toggleWrap('x', 1, 1, '`')).toEqual({ value: 'x``', start: 2, end: 2 });
});

test('renderUserText keeps plain text as text and builds lists without HTML parsing', () => withDOM(() => {
  const plain = document.createElement('div');
  renderUserText(plain, 'Cek <b>ini</b>.');
  expect(plain.textContent).toBe('Cek <b>ini</b>.');
  expect(plain.children.length).toBe(0);

  document.createTextNode = text => Object.assign(document.createElement('#text'), { textContent: text });
  const rich = document.createElement('div');
  renderUserText(rich, 'Langkah:\n• satu <i>\n- **dua**\n\n3. tiga');
  expect(rich.children.map(child => child.tag)).toEqual(['p', 'ul', 'ol']);
  const [, ul, ol] = rich.children;
  expect(ul.children.map(li => li.textContent)).toEqual(['satu <i>', 'dua']);
  expect(ul.children[1].children[0].tag).toBe('strong');
  expect(ol.attrs.get('start')).toBe('3');
}));
