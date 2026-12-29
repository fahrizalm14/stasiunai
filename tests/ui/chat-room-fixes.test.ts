import { expect, test } from 'bun:test';
import { codexAppItemInfo, codexStepInfo, sanitizeStepInfo } from '../../src/core/step-info.js';
import type { StepInfo } from '../../src/core/types.js';
import { isUnreadableDetail, createStepGroup } from '../../src/ui/step-group.js';
import { changedFiles } from '../../src/ui/step-summary.js';
import { resolveLocalLink, type LocalLinkDeps } from '../../src/ui/local-link.js';
import { createMarkdownView } from '../../src/ui/markdown.js';
import type { AgentStep } from '../../src/ui/state.js';
import { childElements, requireAll, withDOM, type TestElement } from './dom-fixture.js';

const at = <T>(items: readonly T[], index: number): T => {
  const item = items.at(index);
  if (item === undefined) throw new Error(`Expected item at index ${index}`);
  return item;
};

const shadowChildren = (shadow: ShadowRoot): TestElement[] => Array.from(shadow.children) as TestElement[];

const requireShadow = (host: HTMLElement): ShadowRoot => {
  const shadow = host.shadowRoot;
  if (!shadow) throw new Error('Expected shadowRoot');
  return shadow;
};

const DIFF_A = '@@ -1,2 +1,3 @@\n a\n-b\n+B\n+c\n';
const DIFF_B = '@@ -1 +1,2 @@\n x\n+y\n';

test('Codex app-server fileChange items carry path, op and per-file counts', () => {
  const info = codexAppItemInfo({ type: 'fileChange', changes: [
    { path: '/r/a.js', kind: { type: 'update', move_path: null }, diff: DIFF_A },
    { path: '/r/b.js', kind: { type: 'add' }, diff: 'raw content\n  indented line\n' },
  ] });
  expect(info).toMatchObject({ op: 'edit', path: '/r/a.js', added: 2, removed: 1 });
  expect(info?.files).toEqual([
    { path: '/r/a.js', op: 'edit', added: 2, removed: 1, diffRange: [0, 5] },
    { path: '/r/b.js', op: 'create' },
  ]);
  expect(codexAppItemInfo({ type: 'commandExecution', command: 'ls src' })).toEqual({ op: 'command', command: 'ls src' });
  expect(codexAppItemInfo({ type: 'reasoning' })).toBeUndefined();
});

test('multi-file patches keep per-file +/- through sanitize and summaries', () => {
  const info = sanitizeStepInfo(codexStepInfo({ type: 'file_change', changes: [
    { path: '/r/a.js', kind: 'update', diff: DIFF_A }, { path: '/r/b.js', kind: 'update', diff: DIFF_B },
  ] }));
  expect(info?.files).toEqual([
    { path: '/r/a.js', op: 'edit', added: 2, removed: 1, diffRange: [0, 5] },
    { path: '/r/b.js', op: 'edit', added: 1, removed: 0, diffRange: [5, 8] },
  ]);
  const files = changedFiles([{ id: '1', kind: 'file', title: 'x', detail: '', state: 'done', info }]);
  expect(files.map(file => [file.added, file.removed])).toEqual([[2, 1], [1, 0]]);
});

test('image reads and binary output are not shown as text detail', () => {
  const step = (detail: string, info: StepInfo): AgentStep => ({ id: '1', kind: 'file', title: 'Baca', detail, state: 'done', info });
  expect(isUnreadableDetail(step('[{"type":"image","source":{"type":"base64"}}]', { op: 'read', path: '/r/a.txt' }))).toBe(true);
  expect(isUnreadableDetail(step('anything', { op: 'read', path: '/r/logo.PNG' }))).toBe(true);
  expect(isUnreadableDetail(step('PNG\u0000\u0001', { op: 'read', path: '/r/blob' }))).toBe(true);
  expect(isUnreadableDetail(step('const a = 1;', { op: 'read', path: '/r/a.js' }))).toBe(false);

  return withDOM(() => {
    const group = createStepGroup({});
    group.update([step('iVBORw0KGgoAAAANSUhEUg', { op: 'read', path: '/r/shot.png' })]);
    const row = group.reveal('1');
    if (!row) throw new Error('Expected revealed row 1');
    expect(row.children[0].getAttribute('aria-disabled')).toBe('true');
  });
});

test('local links resolve to workspace paths and reject other schemes', () => {
  expect(resolveLocalLink('file:///r/src/a%20b.js#L12-L20', '/r'))
    .toEqual({ absPath: '/r/src/a b.js', relPath: 'src/a b.js', line: 12 });
  expect(resolveLocalLink('src/x.js', '/r/')).toEqual({ absPath: '/r/src/x.js', relPath: 'src/x.js', line: null });
  expect(resolveLocalLink('/other/y.md', '/r')).toEqual({ absPath: '/other/y.md', relPath: '', line: null });
  expect(resolveLocalLink('../../../etc/passwd', '/r')).toBeNull();
  expect(resolveLocalLink('javascript:alert(1)', '/r')).toBeNull();
  expect(resolveLocalLink('mailto:a@b.c', '/r')).toBeNull();
});

test('local Markdown links become keyboard-reachable links only with an opener', () => {
  // The fake DOM cannot parse HTML, so the sanitizer returns the link node the renderer would produce.
  const DOMPurify = {
    sanitize() {
      const fragment = document.createDocumentFragment();
      Object.defineProperty(fragment, 'nodeType', { value: 11 });
      const link = document.createElement('span');
      link.className = 'md-link-local';
      link.setAttribute('title', 'file:///r/a.js');
      link.textContent = 'a.js';
      fragment.append(link);
      Object.defineProperty(fragment, 'childNodes', { value: [link] });
      return fragment;
    },
  };
  return withDOM(() => {
    const opened: string[] = [];
    const view = createMarkdownView({ onOpenLink: href => opened.push(href) });
    view.update('Lihat [a.js](file:///r/a.js)');
    const shadow = requireShadow(view.host);
    const link = (shadow.querySelector('.md-link-local')
      ?? at(childElements(at(shadowChildren(shadow), 1)), 0)) as HTMLElement;
    expect(link.getAttribute('role')).toBe('link');
    expect(link.tabIndex).toBe(0);
    link.dispatchEvent(new Event('click'));
    expect(opened).toEqual(['file:///r/a.js']);

    const plain = createMarkdownView();
    plain.update('Lihat [a.js](file:///r/a.js)');
    expect(requireShadow(plain.host).querySelector('.md-link-local')?.getAttribute('role')).toBeNull();
  }, { purifier: DOMPurify });
});

test('command output colour follows the file a command prints or searches', async () => {
  const { outputMode, renderCodeOutput } = await import('../../src/ui/code-output.js');
  expect(outputMode('cd /r && sed -n 1,40p src/ui/step-views.js')).toEqual({ language: 'javascript', search: false });
  expect(outputMode('cat styles/a.css | head -20')).toEqual({ language: 'css', search: false });
  expect(outputMode('grep -rn "todoCard" src | head -20')).toEqual({ language: '', search: true });
  expect(outputMode('sed -n 1,5p a.js; cat b.py')).toBeNull();
  expect(outputMode('bun test tests/a.test.js')).toBeNull();
  expect(outputMode('ls src')).toBeNull();

  const calls: Array<[string, string]> = [];
  const hljs = {
    getLanguage: (language: string) => ['javascript', 'css'].includes(language),
    highlight(text: string, { language }: { language: string }) {
      calls.push([language, text]);
      return { value: text };
    },
  };
  const DOMPurify = {
    sanitize(html: string) {
      const fragment = document.createDocumentFragment();
      const span = document.createElement('span');
      span.textContent = html;
      fragment.append(span);
      return fragment;
    },
  };
  await withDOM(() => {
    const el = document.createElement('pre');
    const text = 'src/a.js:3:import x;\nstyles/b.css-4-.a { color: red; }\nnot a match';
    renderCodeOutput(el, text, { language: '', search: true });
    expect(el.textContent).toBe(text);
    expect(calls).toEqual([['javascript', 'import x;'], ['css', '.a { color: red; }']]);
    expect(requireAll(el, '.step-code-gutter').map(node => node.textContent)).toEqual(['src/a.js:3:', 'styles/b.css-4-']);

    calls.length = 0;
    const read = document.createElement('pre');
    renderCodeOutput(read, '     1→const a = 1;\n     2→export { a };', { language: 'javascript', search: false });
    expect(read.textContent).toBe('     1→const a = 1;\n     2→export { a };');
    expect(calls.map(call => call[1])).toEqual(['const a = 1;', 'export { a };']);
  }, { highlighter: hljs, purifier: DOMPurify });
});

test('inline code naming a file becomes a link; identifiers and code blocks do not', () => {
  const DOMPurify = {
    sanitize() {
      const fragment = document.createDocumentFragment();
      const make = (text: string) => {
        const code = document.createElement('code');
        code.textContent = text;
        fragment.append(code);
        return code;
      };
      ['src/ui/code-output.js', 'README.md', 'tests/a.test.js:12', 'info.path', 'bun test'].forEach(make);
      Object.defineProperty(fragment, 'nodeType', { value: 11 });
      Object.defineProperty(fragment, 'childNodes', { value: [...fragment.children] });
      return fragment;
    },
  };
  return withDOM(() => {
    const opened: string[] = [];
    const view = createMarkdownView({ onOpenLink: href => opened.push(href) });
    view.update('x');
    const codes = childElements(at(shadowChildren(requireShadow(view.host)), 1));
    expect(codes.map(code => code.getAttribute('role'))).toEqual(['link', 'link', 'link', null, null]);
    codes[2].dispatchEvent(new Event('click'));
    expect(opened).toEqual(['tests/a.test.js#L12']);
  }, { purifier: DOMPurify });
});

test('opening a local link checks the file first and explains failures', async () => {
  const { openLocalLink } = await import('../../src/ui/local-link.js');
  const log: Array<[string, string]> = [];
  const deps: LocalLinkDeps = {
    cwd: '/r',
    exists: async rel => ['src/a.js', 'docs/x.md'].includes(rel),
    isCredential: rel => rel.endsWith('.env'),
    isPreviewable: path => path.endsWith('.md'),
    openPreview: async path => { log.push(['preview', path]); return true; },
    openEditor: async rel => { log.push(['editor', rel]); return true; },
    toast: message => log.push(['toast', message]),
  };
  expect(await openLocalLink('src/a.js:3', deps)).toBe(true);
  expect(await openLocalLink('file:///r/src/a.js#L3', deps)).toBe(true);
  expect(await openLocalLink('docs/x.md', deps)).toBe(true);
  expect(await openLocalLink('src/missing.js', deps)).toBe(false);
  expect(await openLocalLink('.env', deps)).toBe(false);
  expect(await openLocalLink('/elsewhere/b.js', deps)).toBe(false);
  expect(log).toEqual([
    ['editor', 'src/a.js'],
    ['editor', 'src/a.js'],
    ['preview', '/r/docs/x.md'],
    ['toast', 'src/missing.js tidak ditemukan di folder proyek.'],
    ['toast', '.env tidak dibuka karena berisi kredensial.'],
    ['toast', 'b.js berada di luar folder proyek, jadi tidak bisa dibuka di sini.'],
  ]);
});

test('chat links to a local server open in the panel and other sites open outside', async () => {
  const { openWebLink } = await import('../../src/ui/local-link.js');
  const opened: string[] = [];
  const deps = { openInPanel: (url: string) => opened.push(`panel ${url}`), openOutside: (url: string) => opened.push(`outside ${url}`) };
  for (const href of ['http://localhost:5173/a', 'http://0.0.0.0:3000', 'http://example.com/', 'https://github.com/a/b/pull/1']) {
    expect(openWebLink(href, deps)).toBe(true);
  }
  expect(opened).toEqual(['panel http://localhost:5173/a', 'panel http://localhost:3000/',
    'outside http://example.com/', 'outside https://github.com/a/b/pull/1']);
  expect(openWebLink('src/a.js', deps)).toBe(false);
  expect(openWebLink('javascript:alert(1)', deps)).toBe(false);
});
