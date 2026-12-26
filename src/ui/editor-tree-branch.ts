// Redraws one folder of the flat editor tree: its row and the rows below it, leaving the rest alone.

/**
 * Replace the folder row at `relPath` and every deeper row after it with what `build` produces.
 * Returns false when the folder has no row, so the caller can redraw the whole tree.
 */
export function replaceBranch(doc: Document, list: HTMLElement, relPath: string, build: (frag: DocumentFragment, depth: number) => void): boolean {
  const rows = Array.from(list.children) as HTMLElement[];
  const start = rows.findIndex(row => row.dataset.path === relPath);
  if (start < 0) return false;
  const depth = Number(rows[start].dataset.depth);
  let end = start + 1;
  while (end < rows.length && Number(rows[end].dataset.depth) > depth) end += 1;

  const frag = doc.createDocumentFragment();
  build(frag, depth);
  const before = rows[start];
  for (const node of Array.from(frag.children) as HTMLElement[]) list.insertBefore(node, before);
  for (const row of rows.slice(start, end)) row.remove();
  return true;
}

/** Take the selection mark off the previously selected row; the new row is built with it. */
export function clearSelectedRow(list: HTMLElement): void {
  const row = list.querySelector<HTMLElement>('.is-selected');
  if (!row) return;
  row.classList.remove('is-selected');
  if (!row.className.includes('is-active')) row.querySelector('.editor-tree-btn')?.setAttribute('aria-selected', 'false');
}
