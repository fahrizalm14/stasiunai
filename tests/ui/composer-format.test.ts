import { expect, test } from 'bun:test';
import { continueList, toggleWrap } from '../../src/ui/composer-format.js';
import { renderUserText } from '../../src/ui/user-text.js';
import { handleComposerShortcut } from '../../src/ui/composer-shortcuts.js';
import { childElements, withDOM } from './dom-fixture.js';

function fakeTextarea(value: string): HTMLTextAreaElement {
  const box = {
    value,
    selectionStart: value.length,
    selectionEnd: value.length,
    setSelectionRange(start: number, end: number) { box.selectionStart = start; box.selectionEnd = end; },
    dispatchEvent() { return true; },
  };
  return box as unknown as HTMLTextAreaElement;
}

function key(init: Partial<KeyboardEvent>): KeyboardEvent {
  const ev = { key: 'Enter', shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, isComposing: false,
    defaultPrevented: false, preventDefault() { ev.defaultPrevented = true; }, ...init };
  return ev as unknown as KeyboardEvent;
}

test('⌘+Enter adds a line or list item, plain Enter is left to send', () => {
  globalThis.Event ??= class { type: string; constructor(type: string) { this.type = type; } } as unknown as typeof Event;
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
  if (!next) throw new Error('expected next list edit');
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

  document.createTextNode = text => Object.assign(document.createElement('#text'), { textContent: text }) as unknown as Text;
  const rich = document.createElement('div');
  renderUserText(rich, 'Langkah:\n• satu <i>\n- **dua**\n\n3. tiga');
  const blocks = childElements(rich);
  expect(blocks.map(child => child.tag)).toEqual(['p', 'ul', 'ol']);
  const [, ul, ol] = blocks;
  if (!ul || !ol) throw new Error('expected ul and ol elements');
  const items = childElements(ul);
  expect(items.map(li => li.textContent)).toEqual(['satu <i>', 'dua']);
  expect(childElements(items[1]!)[0]?.tag).toBe('strong');
  expect(ol.attrs.get('start')).toBe('3');
}));
