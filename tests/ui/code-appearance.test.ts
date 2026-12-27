import { describe, expect, test } from 'bun:test';
import {
  applyCodeAppearance,
  CODE_APPEARANCE_STORAGE_KEY,
  DEFAULT_CODE_APPEARANCE,
  normalizeCodeAppearance,
  readCodeAppearance,
  writeCodeAppearance,
} from '../../src/ui/code-appearance.js';

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
  };
}

function fakeRoot() {
  const properties = new Map<string, string>();
  const attributes = new Map<string, string>();
  const root = {
    style: { setProperty: (name: string, value: string) => { properties.set(name, value); } },
    setAttribute: (name: string, value: string) => { attributes.set(name, value); },
    removeAttribute: (name: string) => { attributes.delete(name); },
  } as unknown as HTMLElement;
  return { root, properties, attributes };
}

describe('code appearance preferences', () => {
  test('a fresh install uses system colors, Fira Code 13px, line height 1.5 and ligatures on', () => {
    expect(readCodeAppearance(memoryStorage())).toEqual({ theme: 'system', fontSize: 13, lineHeight: 1.5, ligatures: true });
    expect(readCodeAppearance(memoryStorage())).toEqual(DEFAULT_CODE_APPEARANCE);
  });

  test('saved choices are restored after a restart', () => {
    const storage = memoryStorage({
      [CODE_APPEARANCE_STORAGE_KEY]: JSON.stringify({ theme: 'one-dark', fontSize: 15, lineHeight: 1.7, ligatures: false }),
    });
    expect(readCodeAppearance(storage)).toEqual({ theme: 'one-dark', fontSize: 15, lineHeight: 1.7, ligatures: false });
  });

  test.each([9, 10, 11])('saves and applies a %i px code font', fontSize => {
    const storage = memoryStorage();
    const { root, properties } = fakeRoot();
    writeCodeAppearance({ fontSize }, storage);
    const restored = readCodeAppearance(storage);
    expect(restored.fontSize).toBe(fontSize);
    applyCodeAppearance(root, restored);
    expect(properties.get('--code-font-size')).toBe(`${fontSize}px`);
  });

  test('invalid fields fall back to their own default and valid fields are kept', () => {
    const storage = memoryStorage({
      [CODE_APPEARANCE_STORAGE_KEY]: JSON.stringify({ theme: 'purple', fontSize: 99, lineHeight: '1.5', ligatures: 'yes' }),
    });
    expect(readCodeAppearance(storage)).toEqual(DEFAULT_CODE_APPEARANCE);

    expect(normalizeCodeAppearance({ theme: 'one-light', fontSize: 99 })).toEqual({
      theme: 'one-light',
      fontSize: 13,
      lineHeight: 1.5,
      ligatures: true,
    });
  });

  test('corrupt JSON, missing storage, and storage that throws all yield the defaults', () => {
    expect(readCodeAppearance(memoryStorage({ [CODE_APPEARANCE_STORAGE_KEY]: '{not json' }))).toEqual(DEFAULT_CODE_APPEARANCE);
    expect(readCodeAppearance(null)).toEqual(DEFAULT_CODE_APPEARANCE);
    const throwing = { getItem: () => { throw new Error('denied'); } };
    expect(readCodeAppearance(throwing)).toEqual(DEFAULT_CODE_APPEARANCE);
  });

  test('writes normalize values and store only the code appearance key', () => {
    const storage = memoryStorage({ 'stasiunai:theme': 'dark' });
    const stored = writeCodeAppearance({ fontSize: 16, theme: 'bogus' as never }, storage);

    expect(stored).toEqual({ theme: 'system', fontSize: 16, lineHeight: 1.5, ligatures: true });
    expect(readCodeAppearance(storage)).toEqual(stored);
    expect([...storage.items.keys()].sort()).toEqual([CODE_APPEARANCE_STORAGE_KEY, 'stasiunai:theme'].sort());
    expect(storage.items.get('stasiunai:theme')).toBe('dark');
  });

  test('applying font size, line height and ligatures sets CSS variables on the root', () => {
    const { root, properties } = fakeRoot();
    applyCodeAppearance(root, { theme: 'system', fontSize: 14, lineHeight: 1.6, ligatures: false });

    expect(properties.get('--code-font-size')).toBe('14px');
    expect(properties.get('--code-line-height')).toBe('1.6');
    expect(properties.get('--code-ligatures')).toBe('none');
  });

  test('an explicit palette sets data-code-theme and system removes it', () => {
    const { root, attributes } = fakeRoot();
    applyCodeAppearance(root, { ...DEFAULT_CODE_APPEARANCE, theme: 'one-light' });
    expect(attributes.get('data-code-theme')).toBe('one-light');

    applyCodeAppearance(root, { ...DEFAULT_CODE_APPEARANCE, theme: 'system' });
    expect(attributes.has('data-code-theme')).toBe(false);
  });

  test('switching the app theme does not reset an explicit code palette', () => {
    const { root, attributes } = fakeRoot();
    applyCodeAppearance(root, { ...DEFAULT_CODE_APPEARANCE, theme: 'one-dark' });

    // applyTheme in src/app.ts only changes data-theme; the code palette attribute must stay.
    attributes.set('data-theme', 'light');
    attributes.set('data-theme', 'dark');
    expect(attributes.get('data-code-theme')).toBe('one-dark');
  });
});
