import { expect, test } from 'bun:test';
import { markdownToHtml } from '../../src/ui/markdown-renderer.js';
import { createMarkdownView } from '../../src/ui/markdown.js';
import { withDOM } from './dom-fixture.js';

test('fenced code blocks render an icon-only copy button with a label', () => {
  const html = markdownToHtml('```sh\nbun test\n```');
  expect(html).toContain('<button type="button" class="copy-btn" aria-label="Salin kode" title="Salin kode"></button>');
  expect(html).not.toContain('>Salin<');
  expect(html).toContain('<span>sh</span>');
});

test('details and summary render safely while attributes and other raw HTML remain escaped', () => {
  const html = markdownToHtml('<details> <summary>Daftar file</summary>\n\nRancangan: a.md\n\n</details>');
  expect(html).toContain('<details>');
  expect(html).toContain('<summary>Daftar file</summary>');
  expect(html).toContain('</details>');
  expect(html).toContain('Rancangan: a.md');

  const openHtml = markdownToHtml('<DETAILS OPEN>\n<SUMMARY>Terbuka</SUMMARY>\nIsi\n</DETAILS>');
  expect(openHtml).toContain('<details open>');
  expect(openHtml).toContain('<summary>Terbuka</summary>');

  const unsafe = markdownToHtml('<details onclick="alert(1)"><summary style="color:red">X</summary><script>bad()</script></details>');
  expect(unsafe).not.toContain('<details onclick');
  expect(unsafe).not.toContain('<summary style');
  expect(unsafe).not.toContain('<script>');
  expect(unsafe).toContain('&lt;details onclick=&quot;alert(1)&quot;&gt;');
  expect(unsafe).toContain('&lt;script&gt;bad()&lt;/script&gt;');
});

test('createMarkdownView allowlists details, summary, and open in DOMPurify', () => {
  interface SanitizeOptions {
    ALLOWED_TAGS?: string[];
    ALLOWED_ATTR?: string[];
    ALLOW_DATA_ATTR?: boolean;
  }
  let seenOptions: SanitizeOptions | undefined;
  const DOMPurify = {
    sanitize(_html: string, options?: SanitizeOptions) {
      seenOptions = options;
      return { nodeType: 11, childNodes: [] };
    },
  };
  return withDOM(() => {
    const view = createMarkdownView();
    view.update('<details open><summary>Info</summary>\n\nIsi\n\n</details>');
    expect(seenOptions?.ALLOWED_TAGS).toContain('details');
    expect(seenOptions?.ALLOWED_TAGS).toContain('summary');
    expect(seenOptions?.ALLOWED_ATTR).toContain('open');
    expect(seenOptions?.ALLOW_DATA_ATTR).toBe(false);
  }, { purifier: DOMPurify });
});
