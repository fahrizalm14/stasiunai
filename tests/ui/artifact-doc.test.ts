import { expect, test } from 'bun:test';
import { wrapHtmlDocument, wrapSvgDocument } from '../../src/ui/artifact-doc.js';

const dark = { scheme: 'dark', bg: '#131317', fg: '#ffffff', border: '#202024', accent: '#8ab4f8' };

test('unstyled HTML gets themed defaults, styled HTML is left alone', () => {
  const plain = wrapHtmlDocument('<!doctype html><html><head><title>t</title></head><body>Hai</body></html>', dark);
  expect(plain).toContain('color-scheme:dark');
  expect(plain).toContain('background:#131317');
  expect(plain.indexOf('<style>')).toBeGreaterThan(plain.indexOf('<head>'));
  expect(plain.endsWith('<body>Hai</body></html>')).toBe(true);

  const fragment = wrapHtmlDocument('<h1>Halo</h1>', dark);
  expect(fragment.startsWith('<!doctype html><meta charset="utf-8"><style>')).toBe(true);
  const withDoctype = wrapHtmlDocument('<!DOCTYPE html><p>x</p>', dark);
  expect(withDoctype.startsWith('<!DOCTYPE html><meta charset="utf-8"><style>')).toBe(true);

  const styled = '<html><head><style>body{background:red}</style></head><body>x</body></html>';
  expect(wrapHtmlDocument(styled, dark)).toBe(styled);
  const linked = '<link rel="stylesheet" href="a.css"><p>x</p>';
  expect(wrapHtmlDocument(linked, dark)).toBe(linked);
});

test('SVG drops the XML prolog and is centered, scaled and given a system font', () => {
  const out = wrapSvgDocument('<?xml version="1.0"?>\n<svg viewBox="0 0 4 2"><rect/></svg>');
  expect(out).not.toContain('<?xml');
  expect(out).toContain('place-items:center');
  expect(out).toContain('font-family:system-ui');
  expect(out.endsWith('<svg viewBox="0 0 4 2"><rect/></svg>')).toBe(true);
});
