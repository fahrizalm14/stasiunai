import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Guards the global design system: colors come from tokens.css and every token a stylesheet uses exists.
const STYLES = join(import.meta.dir, '../../styles');
const files = readdirSync(STYLES).filter(name => name.endsWith('.css'));
const read = (name: string): string => readFileSync(join(STYLES, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// Custom properties set at runtime from JS (inline style), not declared in a stylesheet.
const RUNTIME_VARS = new Set(['--panel-width']);

test('stylesheets outside tokens.css use no raw color literals', () => {
  const offenders: string[] = [];
  for (const name of files.filter(n => n !== 'tokens.css')) {
    read(name).split('\n').forEach((line, i) => {
      if (/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/.test(line)) offenders.push(`${name}:${i + 1}: ${line.trim()}`);
    });
  }
  expect(offenders).toEqual([]);
});

test('every var(--x) used in a stylesheet is declared somewhere', () => {
  const declared = new Set();
  const used = new Map();
  for (const name of files) {
    const css = read(name);
    for (const [, prop] of css.matchAll(/(--[a-z0-9-]+)\s*:/g)) declared.add(prop);
    for (const [, prop] of css.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) if (!used.has(prop)) used.set(prop, name);
  }
  const missing = [...used].filter(([prop]) => !declared.has(prop) && !RUNTIME_VARS.has(prop)).map(([p, f]) => `${p} (${f})`);
  expect(missing).toEqual([]);
});

test('index.html links every stylesheet exactly once, tokens first', () => {
  const html = readFileSync(join(import.meta.dir, '../../index.html'), 'utf8');
  const linked = [...html.matchAll(/href="\.\/styles\/([a-z0-9-]+\.css)"/g)].map(m => m[1]);
  expect(linked[0]).toBe('tokens.css');
  expect([...linked].sort()).toEqual([...files].sort());
});

test('both dark theme blocks declare the same tokens with the same values', () => {
  const css = read('tokens.css');
  const block = (start: string): Record<string, string> => {
    const from = css.indexOf('{', css.indexOf(start)) + 1;
    let depth = 1;
    let i = from;
    while (depth && i < css.length) { if (css[i] === '{') depth++; else if (css[i] === '}') depth--; i++; }
    return Object.fromEntries([...css.slice(from, i - 1).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
  };
  expect(block(':root:not([data-theme="light"])')).toEqual(block(':root[data-theme="dark"]'));
});

test('index.html loads no remote scripts, so startup never waits on a CDN', () => {
  const html = readFileSync(join(import.meta.dir, '../../index.html'), 'utf8');
  expect(html).not.toMatch(/<script[^>]+src="https?:/i);
  for (const [, src] of html.matchAll(/<script[^>]+src="\.\/(src\/vendor\/[^"]+)"/g)) {
    expect(readFileSync(join(import.meta.dir, '../..', src), 'utf8').length).toBeGreaterThan(1000);
  }
});
