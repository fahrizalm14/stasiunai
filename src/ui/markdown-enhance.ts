// Interaction for sanitized Markdown: copy buttons, code folding, table copy, and callout icons.
// These run on the DOM that DOMPurify returned, so nothing here parses agent text as HTML.

import { t } from '../core/i18n/index.js';
import { enableCopy } from './clipboard.js';
import { createIcon } from './icons.js';

const CALLOUT_ICONS = { note: 'info', tip: 'sparkle', important: 'alert-circle', warning: 'alert-triangle', caution: 'shield' };

/** Text of every cell, header row first, in the table's own column order. */
export function tableToRows(table: { rows: Iterable<{ cells: Iterable<{ textContent: string | null }> }> }): string[][] {
  const rows = [...table.rows].map(row => [...row.cells].map(cell => String(cell.textContent ?? '')));
  const width = Math.max(0, ...rows.map(row => row.length));
  return rows.map(row => Array.from({ length: width }, (_, index) => row[index] ?? ''));
}

/**
 * Tab-separated text, one line per row. A cell holding a tab, a line break, or a double quote is wrapped in
 * double quotes with inner quotes doubled, which Excel, Numbers, and Google Sheets read back as one cell.
 * Surrounding spaces are trimmed; other text is kept as written.
 */
export function rowsToTsv(rows: string[][]) {
  return rows.map(row => row.map(cell => {
    const value = cell.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
    return /[\t\n"]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  }).join('\t')).join('\n');
}

/** Give each code block its copy button (copies the code only, never the line numbers). */
export function enhanceCodeCopy(root: ParentNode) {
  for (const button of root.querySelectorAll<HTMLButtonElement>('.copy-btn')) {
    const block = button.closest?.('.code-block');
    const code = block?.querySelector('code');
    button.replaceChildren(
      createIcon('copy', { size: 15, className: 'copy-icon-idle' }),
      createIcon('check', { size: 15, className: 'copy-icon-success' }),
      createIcon('x', { size: 15, className: 'copy-icon-error' }),
    );
    enableCopy(button, () => code?.textContent || '', result => {
      button.dataset.result = result ?? '';
      button.title = result === 'success' ? 'Tersalin' : result === 'error' ? 'Gagal menyalin' : 'Salin kode';
      button.setAttribute('aria-label', button.title);
    });
  }
}

/**
 * Fold/unfold buttons. `folded` holds the indexes of folded blocks and outlives re-renders, so a block the
 * reader folded stays folded while the answer keeps streaming.
 * `first` is the index of the root's first block when only the tail of a document is enhanced.
 */
export function enhanceCodeFolding(root: ParentNode, folded: Set<number>, first: number = 0) {
  [...root.querySelectorAll('.code-block')].forEach((block, position) => {
    const index = first + position;
    const button = block.querySelector('.fold-btn');
    if (!button) return;
    const apply = (isFolded: boolean) => {
      block.classList.toggle('is-folded', isFolded);
      button.setAttribute('aria-expanded', String(!isFolded));
      button.textContent = t(isFolded ? 'markdown.unfold' : 'markdown.fold');
      button.setAttribute('aria-label', t(isFolded ? 'markdown.unfold_code' : 'markdown.fold_code'));
    };
    apply(folded.has(index));
    button.addEventListener('click', () => {
      const next = !folded.has(index);
      if (next) folded.add(index);
      else folded.delete(index);
      apply(next);
    });
  });
}

/** Copy-table buttons: TSV of the table next to it, with a result both sighted and screen reader users get. */
export function enhanceTables(root: ParentNode) {
  for (const block of root.querySelectorAll('.table-block')) {
    const button = block.querySelector<HTMLButtonElement>('.table-copy-btn');
    const table = block.querySelector('table');
    if (!button || !table) continue;
    const idle = t('markdown.copy_table');
    const status = document.createElement('span');
    status.className = 'sr-only';
    status.setAttribute('role', 'status');
    button.after?.(status);
    button.setAttribute('aria-label', t('markdown.copy_table_aria'));
    enableCopy(button, () => rowsToTsv(tableToRows(table)), result => {
      button.dataset.result = result ?? '';
      button.textContent = result === 'success' ? t('markdown.copied') : result === 'error' ? t('markdown.copy_failed') : idle;
      status.textContent = result === 'success' ? t('markdown.table_copied') : result === 'error' ? t('markdown.copy_failed') : '';
    });
  }
}

/** Label and icon are conveyed by text and shape, so a callout never depends on its color alone. */
export function enhanceCallouts(root: ParentNode) {
  for (const callout of root.querySelectorAll('.callout')) {
    const kind = (Object.keys(CALLOUT_ICONS) as (keyof typeof CALLOUT_ICONS)[]).find(name => String(callout.className).split(/\s+/).includes(`callout-${name}`));
    const slot = callout.querySelector('.callout-icon');
    if (!kind || !slot) continue;
    callout.setAttribute('role', 'note');
    slot.setAttribute('aria-hidden', 'true');
    slot.replaceChildren(createIcon(CALLOUT_ICONS[kind], { size: 15 }));
  }
}
