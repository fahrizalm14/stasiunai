import { describe, expect, test } from 'bun:test';
import { clearSelectedRow, replaceBranch } from '../../src/ui/editor-tree-branch.js';
import { withDOM } from './dom-fixture.js';

function row(path: string, depth: number) {
  const el = document.createElement('div');
  el.className = 'editor-tree-row';
  el.dataset.path = path;
  el.dataset.depth = String(depth);
  el.textContent = path;
  return el;
}

describe('editor tree branch redraw', () => {
  test('replaces only the folder and its descendants', async () => {
    await withDOM(async root => {
      const first = row('a', 0);
      const last = row('b', 0);
      root.append(first, row('a/x', 1), row('a/x/y', 2), last);
      const found = replaceBranch(document, root as unknown as HTMLElement, 'a', (frag, depth) => {
        frag.append(row('a', depth), row('a/z', depth + 1));
      });
      expect(found).toBe(true);
      expect(Array.from(root.children).map(el => el.textContent)).toEqual(['a', 'a/z', 'b']);
      expect(root.children[2]).toBe(last as unknown as typeof root.children[number]);
      expect(replaceBranch(document, root as unknown as HTMLElement, 'missing', () => {})).toBe(false);
    });
  });

  test('clears the previous selection', async () => {
    await withDOM(async root => {
      const selected = row('a', 0);
      selected.className = 'editor-tree-row is-selected';
      root.append(selected);
      clearSelectedRow(root as unknown as HTMLElement);
      expect(selected.className).toBe('editor-tree-row');
    });
  });
});
