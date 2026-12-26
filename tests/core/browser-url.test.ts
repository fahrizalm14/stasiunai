import { expect, test } from 'bun:test';
import { resolveBrowserUrl } from '../../src/core/browser-url.js';

test('completes typed addresses with the right scheme', () => {
  const cases: Array<[string, string, boolean]> = [
    ['5173', 'http://localhost:5173/', true],
    ['localhost:3000/a?x=1#b', 'http://localhost:3000/a?x=1#b', true],
    ['localhost', 'http://localhost/', true],
    ['http://0.0.0.0:8000', 'http://localhost:8000/', true],
    ['http://[::1]:3000', 'http://[::1]:3000/', true],
    ['app.localhost:3000', 'http://app.localhost:3000/', true],
    ['https://localhost:3000', 'https://localhost:3000/', true],
    [' example.com/docs ', 'https://example.com/docs', false],
    ['example.com:8443', 'https://example.com:8443/', false],
  ];
  for (const [input, url, local] of cases) expect(resolveBrowserUrl(input)).toEqual({ url, local });
});

test('refuses script, file, credential and malformed addresses', () => {
  for (const input of [
    '', 'dua kata', 'kata', 'javascript:alert(1)', 'javascript://x%0aalert(1)', 'data:text/html,x', 'file:///etc/passwd',
    'http://127.0.0.1@evil.com', 'user:pw@example.com', 'http://localhost:99999', 'https:\\\\example.com', null,
  ]) expect(resolveBrowserUrl(input)).toEqual({ error: 'invalid' });
});

test('plain http is only for this machine', () => {
  expect(resolveBrowserUrl('http://example.com')).toEqual({ error: 'insecure' });
  expect(resolveBrowserUrl('http://localhost.evil.com:3000')).toEqual({ error: 'insecure' });
});

test('never frames the app itself, under any loopback name', () => {
  const own = 'http://127.0.0.1:4100/?token=x';
  for (const input of ['4100', '127.0.0.1:4100', 'http://127.1:4100', 'http://[::1]:4100', 'http://0.0.0.0:4100']) {
    expect(resolveBrowserUrl(input, own)).toEqual({ error: 'self' });
  }
  expect(resolveBrowserUrl('https://app.example.com/x', 'https://app.example.com/')).toEqual({ error: 'self' });
  const resolved = resolveBrowserUrl('4101', own);
  expect('url' in resolved ? resolved.url : undefined).toBe('http://localhost:4101/');
});
