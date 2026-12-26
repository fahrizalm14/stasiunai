import { describe, expect, test } from 'bun:test';
import type { GitStatusEntry } from '../../src/core/git.js';
import { CHANGE_PAGE_FILES, createChangeList } from '../../src/ui/panel-changes-list.js';
import { requireElement, withDOM } from './dom-fixture.js';

const entries = (count: number) => Array.from({ length: count }, (_, i) => ({ path: `src/file-${i}.ts`, kind: 'modified' }) as GitStatusEntry);
const state = { selectedPath: 'src/file-0.ts', editable: true, hasHead: true, busy: false };

describe('changes file list', () => {
  test('draws long lists in pages, searches all files, and keeps rows on selection', async () => {
    await withDOM(async root => {
      const list = document.createElement('ul');
      root.append(list);
      const changes = createChangeList(list, { onSelect: () => {}, onDiscard: () => {} });
      changes.render(entries(CHANGE_PAGE_FILES + 30), state);
      const rows = () => list.querySelectorAll('.change-row');
      expect(rows().length).toBe(CHANGE_PAGE_FILES);
      expect(requireElement(root, '.change-list-tools').hidden).toBe(false);

      const first = rows()[0];
      changes.select('src/file-1.ts');
      expect(rows()[0]).toBe(first);
      expect(first.className).toBe('change-row');
      expect(rows()[1].className).toContain('is-selected');

      requireElement(list, '.ui-btn').dispatchEvent(new Event('click'));
      expect(rows().length).toBe(CHANGE_PAGE_FILES + 30);
      expect(list.querySelector('.change-list-more')).toBeNull();

      const input = requireElement<HTMLInputElement & import('./dom-fixture.js').TestElement>(root, '.ui-input');
      input.value = 'file-529';
      input.dispatchEvent(new Event('input'));
      expect(rows().length).toBe(1);
    });
  });

  test('keeps short lists as before and reaches a selected file on a later page', async () => {
    await withDOM(async root => {
      const list = document.createElement('ul');
      root.append(list);
      const changes = createChangeList(list, { onSelect: () => {}, onDiscard: () => {} });
      changes.render(entries(3), state);
      expect(list.querySelectorAll('.change-row').length).toBe(3);
      expect(requireElement(root, '.change-list-tools').hidden).toBe(true);
      changes.render(entries(CHANGE_PAGE_FILES * 2), { ...state, selectedPath: `src/file-${CHANGE_PAGE_FILES}.ts` });
      expect(list.querySelectorAll('.change-row').length).toBe(CHANGE_PAGE_FILES * 2);
    });
  });
});
