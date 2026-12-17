import { expect, test } from 'bun:test';
import { markdownToHtml } from '../../src/ui/markdown-renderer.js';

test('fenced code blocks render an icon-only copy button with a label', () => {
  const html = markdownToHtml('```sh\nbun test\n```');
  expect(html).toContain('<button type="button" class="copy-btn" aria-label="Salin kode" title="Salin kode"></button>');
  expect(html).not.toContain('>Salin<');
  expect(html).toContain('<span>sh</span>');
});
