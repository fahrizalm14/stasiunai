import { expect, test } from 'bun:test';
import { DIFF_MAX_LINE_CHARS, DIFF_PAGE_LINES, renderDiffLines } from '../../src/ui/diff-lines.js';
import { requireAll, requireElement, withDOM } from './dom-fixture.js';

const lines = (count: number) => Array.from({ length: count }, (_, i) => ({
  type: 'add' as const, oldLine: null, newLine: i + 1, text: `baris ${i + 1}`,
}));

test('a long diff is drawn one page at a time', async () => {
  await withDOM(async root => {
    renderDiffLines(root, lines(DIFF_PAGE_LINES * 2 + 5));
    expect(requireAll(root, '.diff-line').length).toBe(DIFF_PAGE_LINES);
    const more = () => requireElement(root, '.diff-more');
    expect(more().textContent).toContain(String(DIFF_PAGE_LINES + 5));
    more().dispatchEvent(new Event('click'));
    expect(requireAll(root, '.diff-line').length).toBe(DIFF_PAGE_LINES * 2);
    more().dispatchEvent(new Event('click'));
    expect(requireAll(root, '.diff-line').length).toBe(DIFF_PAGE_LINES * 2 + 5);
    expect(root.querySelector('.diff-more')).toBeNull();
  });
});

test('a short diff has no button and a very long line is clipped', async () => {
  await withDOM(async root => {
    renderDiffLines(root, [{ type: 'add', oldLine: null, newLine: 1, text: 'x'.repeat(DIFF_MAX_LINE_CHARS + 300) }]);
    expect(root.querySelector('.diff-more')).toBeNull();
    const code = requireElement(root, '.diff-code').textContent;
    expect(code.length).toBeLessThan(DIFF_MAX_LINE_CHARS + 80);
    expect(code).toContain('300');
  });
});
