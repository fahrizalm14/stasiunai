import { expect, test } from 'bun:test';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createNodePlatform } from '../../src/platform/node.js';
import { createCodeEditorManager } from '../../src/ui/code-editor-manager.js';
import { createDocumentOpener } from '../../src/ui/documents/document-opener.js';
import { createAccessDialog } from '../../src/ui/editor-dialogs.js';
import { createRightPanel } from '../../src/ui/right-panel.js';
import { inTemp } from '../temp.js';
import { requireAll, requireElement, requireItem, waitFor, withDOM } from './dom-fixture.js';
import type { TestElement } from './dom-fixture.js';
import { openArtifact } from '../../src/ui/artifact-preview.js';
import { agentStep, chatMessage, conversationFixture } from './partial-fixtures.js';

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

const FIXTURES = fileURLToPath(new URL('../fixtures/documents/', import.meta.url));
const NAMES = ['sample.csv', 'sample.tsv', 'sample.xlsx', 'sample.xls', 'sample.docx', 'sample.pptx', 'sample.pdf'];

/** Right panel and editor wired like src/app.js, on real files in a temporary home folder. */
async function setup(root: TestElement, dir: string, { recorded = true } = {}) {
  const home = await realpath(dir);
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const output = `${home}/.stasiunai/artifacts/chat-1/output`;
  const cwd = `${home}/proj`;
  await mkdir(output, { recursive: true });
  await mkdir(cwd);
  for (const name of NAMES) await copyFile(FIXTURES + name, `${output}/${name}`);
  const conv = conversationFixture({ id: 'chat-1', cwd, messages: [{
    id: 'm1', role: 'assistant', status: 'done', managedArtifacts: true,
    text: NAMES.map(name => `Artefak: ${output}/${name}`).join('\n'),
    steps: recorded ? NAMES.map(name => ({ kind: 'file', output: true, detail: `${output}/${name}` })) : [],
  }] });
  const shell = document.createElement('div');
  root.append(shell);
  const dialogHost = document.createElement('div');
  root.append(dialogHost);
  const opener = createDocumentOpener({
    getPlatform: () => platform, getConversation: () => conv,
    openFile: (relPath, folder) => editor.openFile(relPath, folder), askAccess: createAccessDialog(dialogHost),
  });
  const editor = createCodeEditorManager({ shell, isGrantedFolder: opener.isGranted, getPlatform: () => platform, loadCoreImpl: () => Promise.reject(new Error('offline')) });
  const opened: string[] = [];
  const panel = createRightPanel({
    shell, getPlatform: () => platform,
    onOpenDocument: path => { opened.push(path); return opener.open(path); },
  });
  shell.append(panel.el);
  panel.setConversation(conv);
  panel.setOpen(true);
  panel.setTab('artifacts');
  const rows = () => requireAll(panel.el, '.artifact-row-btn');
  const row = (name: string) => rows().find(item => requireElement(item, '.artifact-row-name').textContent === name);
  const click = (name: string) => requireItem(rows(), item => requireElement(item, '.artifact-row-name').textContent === name, name).dispatchEvent(new Event('click'));
  await waitFor(() => rows().length, NAMES.length);
  return { home, platform, output, cwd, conv, editor, panel, opened, rows, row, click, dialogHost,
    text: () => requireElement(panel.el, '.artifact-preview-body').textContent };
}

test('every document format is listed in Artefak with its own label', () => withDOM(root => inTemp(async dir => {
  const { rows, editor } = await setup(root, dir);
  expect(rows().map(item => requireElement(item, '.artifact-row-tag').textContent))
    .toEqual(['CSV', 'TSV', 'XLSX', 'XLS', 'DOCX', 'PPTX', 'PDF']);
  editor.destroy();
})));

test('documents reported before their format was supported appear in the old chat', () => withDOM(root => inTemp(async dir => {
  const { rows, editor } = await setup(root, dir, { recorded: false });
  expect(rows()).toHaveLength(NAMES.length);
  editor.destroy();
})));

test('one click opens a chat output file in its editor, in front of the project window', () => withDOM(root => inTemp(async dir => {
  const { output, cwd, editor, click, text } = await setup(root, dir);
  click('sample.csv');
  await waitFor(() => text().includes('terbuka di Editor'), true);
  const win = must(editor.getWindow(output), `editor window for ${output}`);
  expect(win.isOpen()).toBe(true);
  expect(win.el.querySelector('.doc-grid-editor')).not.toBeNull();
  expect(win.el.textContent).toContain('File chat');
  editor.setOpen(true, cwd);
  expect(win.el.className.includes('is-front')).toBe(false);
  click('sample.tsv');
  await waitFor(() => win.tabCount(), 2);
  expect(win.el.className.includes('is-front')).toBe(true);
  expect(must(editor.getWindow(cwd), `editor window for ${cwd}`).el.className.includes('is-front')).toBe(false);
  editor.destroy();
})));

test('a finished turn refreshes the open file without opening the editor again', () => withDOM(root => inTemp(async dir => {
  const { output, conv, editor, panel, opened, click, text } = await setup(root, dir);
  click('sample.csv');
  await waitFor(() => text().includes('terbuka di Editor'), true);
  const win = must(editor.getWindow(output), `editor window for ${output}`);
  await writeFile(`${output}/sample.csv`, 'kolom\nREVISI-1\n');
  panel.onTurnDone(conv);
  await editor.onTurnDone(conv);
  expect(requireElement(win.el, '.doc-grid-editor').textContent).toContain('REVISI-1');
  expect(opened).toHaveLength(1);

  // A closed window is not refreshed by turns, so opening the file again must read it from disk.
  win.setOpen(false);
  await writeFile(`${output}/sample.csv`, 'kolom\nREVISI-2\n');
  await editor.onTurnDone(conv);
  click('sample.csv');
  await waitFor(() => win.isOpen() && requireElement(win.el, '.doc-grid-editor').textContent.includes('REVISI-2'), true);
  editor.destroy();
})));

test('a document link in the chat opens the editor without opening the panel', () => withDOM(root => inTemp(async dir => {
  const { output, editor, panel } = await setup(root, dir);
  panel.setOpen(false);
  expect(await panel.openArtifact(`${output}/sample.csv`)).toBe(true);
  expect(panel.isOpen()).toBe(false);
  expect(must(editor.getWindow(output), `editor window for ${output}`).isOpen()).toBe(true);
  editor.destroy();
})));

test('a document outside the chat folders opens only after the user allows its folder', () => withDOM(root => inTemp(async dir => {
  const { home, conv, editor, panel, rows, row, click, text, dialogHost } = await setup(root, dir);
  const folder = `${home}/Downloads`;
  await mkdir(folder);
  await writeFile(`${folder}/lain.csv`, 'isi,aman\n');
  await copyFile(FIXTURES + 'sample.tsv', `${folder}/dua.tsv`);
  await writeFile(`${folder}/catatan.txt`, 'x');
  conv.messages.push(chatMessage({ id: 'm2', role: 'assistant', status: 'done', managedArtifacts: true, steps: [],
    text: `Artefak: ${folder}/lain.csv\nArtefak: ${folder}/dua.tsv\nArtefak: ${folder}/catatan.txt` }));
  panel.updateTurn({ conversation: conv, artifactsChanged: true });
  await waitFor(() => rows().length, NAMES.length + 2);
  expect(row('catatan.txt')).toBeUndefined();
  const dialog = requireElement<HTMLDialogElement>(dialogHost, 'dialog');
  const [cancel, allow] = requireAll(dialog, 'button');

  click('lain.csv');
  await waitFor(() => dialog.open, true);
  expect(dialog.textContent).toContain(folder);
  expect(editor.windowCount()).toBe(0);
  cancel.dispatchEvent(new Event('click'));
  await waitFor(() => text().includes('belum diizinkan'), true);
  expect(editor.windowCount()).toBe(0);

  click('lain.csv');
  await waitFor(() => dialog.open, true);
  allow.dispatchEvent(new Event('click'));
  await waitFor(() => text().includes('terbuka di Editor'), true);
  const win = must(editor.getWindow(folder), `editor window for ${folder}`);
  expect(requireElement(win.el, '.doc-grid-editor').textContent).toContain('aman');

  // The same folder is not asked about twice, and finished turns refresh its files.
  click('dua.tsv');
  await waitFor(() => win.tabCount(), 2);
  expect(dialog.open).toBe(false);
  click('lain.csv');
  await writeFile(`${folder}/lain.csv`, 'isi,baru\n');
  await editor.onTurnDone(conv);
  await waitFor(() => requireElement(win.el, '.doc-grid-editor').textContent.includes('baru'), true);
  editor.destroy();
})));

test('a delivered JSON file is previewed as text and an archive offers Finder', () => withDOM(root => inTemp(async dir => {
  const { output, conv, panel, platform, editor, rows, click, text } = await setup(root, dir);
  await writeFile(`${output}/data.json`, '{"a":1}');
  await writeFile(`${output}/src.zip`, 'PK');
  await writeFile(`${output}/run.sh`, 'echo hi');
  must(conv.messages[0]?.steps, 'steps').push(...['data.json', 'src.zip', 'run.sh']
    .map(name => agentStep({ id: name, kind: 'file', output: true, detail: `${output}/${name}` })));
  await panel.onTurnDone(conv);
  await waitFor(() => rows().length, NAMES.length + 3);
  expect(rows().slice(-3).map(item => requireElement(item, '.artifact-row-tag').textContent)).toEqual(['JSON', 'ZIP', 'SH']);
  click('data.json');
  await waitFor(() => text().includes('{"a":1}'), true);
  const opened: string[][] = [];
  const run = platform.proc.run.bind(platform.proc);
  platform.proc.run = async (command, args = [], options) => {
    if (command !== '/usr/bin/open') return run(command, args, options);
    opened.push([...args]);
    return { code: 0, stdout: '', stderr: '', signal: null, truncated: false };
  };
  click('src.zip');
  await waitFor(() => text().includes('Tampilkan di Finder'), true);
  requireElement(panel.el, '.artifact-open-app').dispatchEvent(new Event('click'));
  await waitFor(() => opened.length, 1);
  await openArtifact(platform, `${output}/run.sh`, { home: dir }, false);
  expect(opened).toEqual([['-R', `${output}/src.zip`], ['-t', `${output}/run.sh`]]);
  editor.destroy();
})));
