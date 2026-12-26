import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNodePlatform } from '../../src/platform/node.js';
import type { RunOptions } from '../../src/platform/contract.js';
import type { createGridEditor } from '../../src/ui/documents/grid-editor.js';
import { createDocumentTabs } from '../../src/ui/documents/document-tabs.js';
import { createCodeEditorWindow } from '../../src/ui/code-editor-window.js';
import { SAMPLE_CSV } from '../fixtures/documents/generate.js';
import { inTemp } from '../temp.js';
import { requireElement, waitFor, withDOM } from './dom-fixture.js';

type GridEditor = ReturnType<typeof createGridEditor>;

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

function gridEditorOf(tab: { doc: { editor: unknown } }): GridEditor {
  return must(tab.doc.editor, 'document editor') as GridEditor;
}

function tabsFor(root: string, platform = createNodePlatform()) {
  const changes: string[] = [];
  const tabs = createDocumentTabs({ getPlatform: () => platform, getCwd: () => root, onChange: tab => changes.push(tab.relPath) });
  return { tabs, changes };
}

describe('ui/document-tabs', () => {
  test('CSV: edit with filter active → undo → redo → save writes the right row in source order', () => withDOM(() => inTemp(async root => {
    await writeFile(join(root, 'data.csv'), SAMPLE_CSV);
    const { tabs, changes } = tabsFor(root);
    const tab = must(await tabs.open('data.csv'), 'data.csv tab');
    const editor = gridEditorOf(tab);
    const grid = editor.model;
    grid.setSort({ column: 0, direction: 'desc' });
    grid.setFilter('surabaya');
    grid.setCell(grid.viewRows()[0], 2, 'catatan baru');
    expect(editor.isDirty()).toBe(true);
    editor.undo();
    expect(editor.isDirty()).toBe(false);
    editor.redo();
    expect(changes.length).toBeGreaterThan(0);
    expect(await tabs.save(tab)).toEqual({ ok: true, conflict: false });
    expect(editor.isDirty()).toBe(false);
    const saved = await readFile(join(root, 'data.csv'), 'utf8');
    expect(saved).toBe(SAMPLE_CSV.replace('Ändrë,Surabaya,,25', 'Ändrë,Surabaya,catatan baru,25'));
  })));

  test('external change: clean tab reloads, dirty tab gets a conflict and keeps its edits', () => withDOM(() => inTemp(async root => {
    await writeFile(join(root, 'a.csv'), 'x,y\n1,2\n');
    const { tabs } = tabsFor(root);
    const tab = must(await tabs.open('a.csv'), 'a.csv tab');
    await writeFile(join(root, 'a.csv'), 'x,y\n3,4\n');
    expect(await tabs.checkExternal(tab)).toBe('reloaded');
    expect(gridEditorOf(tab).model.cell(1, 0)).toBe('3');

    gridEditorOf(tab).model.setCell(1, 0, 'lokal');
    await writeFile(join(root, 'a.csv'), 'x,y\n5,6\n');
    expect(await tabs.checkExternal(tab)).toBe('conflict');
    expect(tab.conflict).toBe(true);
    expect(await tabs.save(tab)).toEqual({ ok: false, conflict: true });
    expect(gridEditorOf(tab).model.cell(1, 0)).toBe('lokal');
    expect(await readFile(join(root, 'a.csv'), 'utf8')).toBe('x,y\n5,6\n');
    expect(await tabs.save(tab, { force: true })).toEqual({ ok: true, conflict: false });
    expect(await readFile(join(root, 'a.csv'), 'utf8')).toBe('x,y\nlokal,4\n');
  })));

  test('failed save keeps the edits dirty; blocked save explains why', () => withDOM(() => inTemp(async root => {
    await writeFile(join(root, 'a.csv'), 'x\n1\n');
    const base = createNodePlatform();
    let failWrites = true;
    const platform = { ...base, proc: { ...base.proc, run: (cmd: string, args: string[], opts?: RunOptions) => (opts?.input && failWrites ? Promise.resolve({ stdout: '', stderr: 'izin ditolak', code: 1, signal: null, truncated: false }) : base.proc.run(cmd, args, opts)) } };
    const { tabs } = tabsFor(root, platform);
    const tab = must(await tabs.open('a.csv'), 'a.csv tab');
    gridEditorOf(tab).model.setCell(1, 0, '2');
    await expect(tabs.save(tab)).rejects.toThrow('izin ditolak');
    expect(gridEditorOf(tab).isDirty()).toBe(true);
    failWrites = false;
    expect((await tabs.save(tab)).ok).toBe(true);

    must(tab.doc.editor, 'document editor').saveBlockedReason = () => 'Tidak aman disimpan.';
    await expect(tabs.save(tab)).rejects.toThrow('Tidak aman disimpan.');
  })));

  test('corrupt or oversized documents open as a readable problem instead of an editor', () => withDOM(() => inTemp(async root => {
    await writeFile(join(root, 'rusak.docx'), 'bukan zip');
    const { tabs } = tabsFor(root);
    const tab = must(await tabs.open('rusak.docx'), 'rusak.docx tab');
    expect(tab.doc.editor).toBeNull();
    expect(tab.doc.problem).toMatch(/rusak/);
  })));
});

describe('ui/code-editor-window documents', () => {
  test('a .csv opens the grid editor while a .js file still opens the text editor', () => withDOM(root => inTemp(async dir => {
    await writeFile(join(dir, 'data.csv'), 'a,b\n1,2\n');
    await writeFile(join(dir, 'app.js'), 'export const a = 1;\n');
    const shell = document.createElement('div');
    root.append(shell);
    const editor = createCodeEditorWindow({ shell, getPlatform: () => createNodePlatform(), loadCoreImpl: () => Promise.reject(new Error('offline')) });
    editor.setConversation({ cwd: dir });
    editor.setOpen(true);
    expect(await editor.openFile('data.csv')).toBe(true);
    const docHost = requireElement(editor.el, '.editor-doc-host');
    await waitFor(() => docHost.hidden, false);
    expect(docHost.querySelector('.doc-grid-editor')).not.toBeNull();
    expect(requireElement(editor.el, '.editor-workspace').hidden).toBe(true);
    const undo = requireElement<HTMLButtonElement>(editor.el, '.editor-doc-btn');
    expect(undo.hidden).toBe(false);
    expect(undo.disabled).toBe(true);

    expect(await editor.openFile('app.js')).toBe(true);
    expect(docHost.hidden).toBe(true);
    expect(requireElement(editor.el, '.editor-workspace').hidden).toBe(false);
    expect(undo.hidden).toBe(true);
    editor.destroy();
  })));
});
