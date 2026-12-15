import { describe, expect, test } from 'bun:test';
import { waitFor, withDOM } from './dom-fixture.js';
import { createRightPanel } from '../../src/ui/right-panel.js';
import { renderDiffLines } from '../../src/ui/panel-changes.js';

function makeLocalStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
}

function makeFakePanelPlatform({ files = {}, gitStatus = '', gitDiff = '', hasHead = true, gitError = '' } = {}) {
  return {
    kind: 'fake',
    proc: {
      async run(cmd, args) {
        if (cmd === '/usr/bin/git' && args.includes('status')) {
          return { stdout: gitStatus, stderr: gitError, code: gitError ? 128 : 0, signal: null, truncated: false };
        }
        if (args.includes('--verify') && !hasHead) return { stdout: '', stderr: '', code: 1 };
        if (cmd === '/usr/bin/git' && args.includes('diff')) {
          return { stdout: gitDiff, stderr: '', code: 0, signal: null, truncated: false };
        }
        return { stdout: '', stderr: '', code: 0, signal: null, truncated: false };
      },
    },
    fs: {
      async home() { return '/Users/dev'; },
      async readText(path) {
        if (!(path in files)) throw new Error(`ENOENT: ${path}`);
        return files[path];
      },
      async writeText(path, content) { files[path] = content; },
      async mkdirp() {},
      async list() { return []; },
      async trash() {},
    },
    pty: {
      spawn() {
        throw Object.assign(new Error('ENOSYS: node-pty tidak tersedia.'), { code: 'ENOSYS' });
      },
    },
    app: {
      async openPath() {},
    },
  };
}

describe('ui/right-panel', () => {
  test('opens/closes panel, toggles sidebar rail class, persists state, and switches tabs', async () => {
    const storage = makeLocalStorage();
    await withDOM(async (root) => {
      const shell = document.createElement('div');
      shell.className = 'app-shell';
      root.appendChild(shell);

      const platform = makeFakePanelPlatform();
      const panel = createRightPanel({ shell, getPlatform: () => platform });
      shell.append(panel.toggleBtn, panel.resizer, panel.el);

      expect(panel.isOpen()).toBe(false);
      expect(panel.el.hidden).toBe(true);
      expect(panel.toggleBtn.title).toContain('⌘.');
      expect(shell.className).not.toContain('is-panel-open');

      // Open via toggle button
      panel.toggleBtn.dispatchEvent(new Event('click'));
      expect(panel.isOpen()).toBe(true);
      expect(panel.el.hidden).toBe(false);
      expect(shell.className).toContain('is-panel-open');
      expect(storage.getItem('stasiunai:panel-open')).toBe('1');

      // Switch tab to Rencana
      const planTabBtn = panel.el.querySelectorAll('.panel-tab-btn').find((b) => b.dataset.tab === 'plan');
      planTabBtn.dispatchEvent(new Event('click'));
      expect(panel.getTab()).toBe('plan');
      expect(storage.getItem('stasiunai:panel-tab')).toBe('plan');

      // Close panel -> sidebar rail class removed
      panel.toggle();
      expect(panel.isOpen()).toBe(false);
      expect(shell.className).not.toContain('is-panel-open');
      expect(storage.getItem('stasiunai:panel-open')).toBe('0');
    }, { localStorage: storage });
  });

  test('renders diff strictly via textContent without innerHTML injection', async () => {
    await withDOM(async (root) => {
      const container = document.createElement('div');
      root.appendChild(container);

      const xssPayload = '<img src=x onerror="alert(1)">';
      renderDiffLines(container, [
        { type: 'add', oldLine: null, newLine: 1, text: xssPayload },
      ]);

      const codeEl = container.querySelector('.diff-code');
      expect(codeEl.textContent).toBe(xssPayload);
      expect(codeEl.children.length).toBe(0);
    });
  });

  test('renders HTML and SVG artifacts in iframe with exact sandbox="allow-scripts"', async () => {
    const storage = makeLocalStorage();
    await withDOM(async (root) => {
      const shell = document.createElement('div');
      shell.className = 'app-shell';
      root.appendChild(shell);

      const platform = makeFakePanelPlatform({
        files: {
          '/Users/dev/proj/demo.html': '<h1>Halo</h1><script>console.log(1)</script>',
          '/Users/dev/proj/icon.svg': '<svg><circle r="5"/></svg>',
        },
      });
      const panel = createRightPanel({ shell, getPlatform: () => platform });
      shell.append(panel.resizer, panel.el);

      panel.setOpen(true);
      panel.setTab('artifacts');
      panel.setConversation({
        id: 'conv-1',
        cwd: '/Users/dev/proj',
        sessions: {},
        messages: [{
          role: 'assistant',
          steps: [
            { id: 's1', kind: 'file', title: 'Write', detail: 'demo.html', state: 'done' },
            { id: 's2', kind: 'file', title: 'Write', detail: 'icon.svg', state: 'done' },
          ],
        }],
      });

      await Bun.sleep(20);
      const artifactBtns = panel.el.querySelectorAll('.artifact-row-btn');
      expect(artifactBtns.length).toBe(2);

      // Click HTML artifact
      artifactBtns[0].dispatchEvent(new Event('click'));
      await Bun.sleep(20);
      const htmlIframe = panel.el.querySelector('.artifact-iframe');
      expect(htmlIframe).not.toBeNull();
      expect(htmlIframe.getAttribute('sandbox')).toBe('allow-scripts');
      expect(htmlIframe.srcdoc).toContain('<h1>Halo</h1>');

      // Click SVG artifact -> also sandboxed iframe, never injected directly into DOM
      artifactBtns[1].dispatchEvent(new Event('click'));
      await Bun.sleep(20);
      const svgIframe = panel.el.querySelector('.artifact-iframe');
      expect(svgIframe).not.toBeNull();
      expect(svgIframe.getAttribute('sandbox')).toBe('allow-scripts');
      expect(svgIframe.srcdoc).toContain('<svg>');
    }, { localStorage: storage });
  });

  test('renders plan checklist items and handles ENOSYS terminal gracefully', async () => {
    const storage = makeLocalStorage();
    await withDOM(async (root) => {
      const shell = document.createElement('div');
      shell.className = 'app-shell';
      root.appendChild(shell);

      const platform = makeFakePanelPlatform();
      const fakeXterm = async () => ({
        Terminal: class {
          loadAddon() {}
          open() {}
          write() {}
          onData() {}
        },
        FitAddon: class {
          fit() {}
        },
      });

      const panel = createRightPanel({ shell, getPlatform: () => platform, loadXtermImpl: fakeXterm });
      shell.append(panel.resizer, panel.el);
      panel.setOpen(true);
      panel.setTab('plan');

      panel.setConversation({
        id: 'conv-2',
        cwd: '/Users/dev/proj',
        sessions: {},
        messages: [{
          role: 'assistant',
          steps: [
            { id: 'p1', kind: 'plan', title: 'Rencana awal', detail: 'Langkah lama', state: 'done' },
            {
              id: 'p2',
              kind: 'plan',
              title: 'Rencana aktif',
              detail: JSON.stringify([
                { text: 'Baca kode', status: 'done' },
                { text: 'Tulis tes', status: 'running' },
                { text: 'Verifikasi', status: 'pending' },
              ]),
              state: 'running',
            },
          ],
        }],
      });

      const items = panel.el.querySelectorAll('.plan-item');
      expect(items.length).toBe(3);
      expect(items[0].className).toContain('is-done');
      expect(items[1].className).toContain('is-running');
      expect(items[2].className).toContain('is-pending');
      expect(panel.el.querySelector('.plan-history-summary').textContent).toBe('Rencana sebelumnya (1)');

      // Terminal tab with ENOSYS PTY shows clear message instead of crashing
      panel.setTab('terminal');
      await Bun.sleep(20);
      const termStatus = panel.el.querySelector('.term-status');
      expect(termStatus.hidden).toBe(false);
      expect(termStatus.textContent).toContain('Terminal tidak tersedia di mode ini (butuh app desktop atau node-pty).');
      expect(termStatus.querySelector('button').textContent).toBe('Coba lagi');
    }, { localStorage: storage });
  });
});


function setupPanel(root, platform, loadXtermImpl) {
  const shell = document.createElement('div');
  root.appendChild(shell);
  const panel = createRightPanel({ shell, getPlatform: () => platform, loadXtermImpl });
  shell.append(panel.toggleBtn, panel.resizer, panel.el);
  panel.setConversation({ id: 'test', cwd: '/Users/dev/proj', sessions: {}, messages: [] });
  return panel;
}

const terminalUnavailable = 'Terminal tidak tersedia di mode ini (butuh app desktop atau node-pty).';

test('opens and closes the right panel with Cmd+. and Ctrl+., and updates its tooltip', () => withDOM(async root => {
  const panel = setupPanel(root, makeFakePanelPlatform());
  for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: '.' }, modifier);
    const next = !panel.isOpen();
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(panel.isOpen()).toBe(next);
    expect(panel.toggleBtn.title).toBe(`${next ? 'Tutup' : 'Buka'} panel kanan (⌘.)`);
  }
  await panel.refreshChanges();
}, { localStorage: makeLocalStorage() }));

test('shows additions in an unborn repo and disables both destructive staged-file controls', () => withDOM(async root => {
  const platform = makeFakePanelPlatform({
    files: { '/Users/dev/proj/notes.md': 'versi kerja\n' },
    gitStatus: 'AM notes.md\0',
    hasHead: false,
  });
  const panel = setupPanel(root, platform);
  panel.setOpen(true);
  await waitFor(() => root.querySelector('.diff-code')?.textContent, 'versi kerja');
  root.querySelector('.change-row-btn').dispatchEvent(new Event('click'));
  await waitFor(() => root.querySelector('.diff-code')?.textContent, 'versi kerja');
  expect(root.querySelector('.diff-line-add').querySelector('.diff-sign').textContent).toBe('+');
  const discard = root.querySelector('.change-discard-btn');
  expect(discard.disabled).toBe(true);
  expect(discard.title).toBe('Belum ada commit; batalkan tidak tersedia');
  expect(root.querySelector('.panel-btn-ghost').disabled).toBe(true);
  discard.dispatchEvent(new Event('click'));
  expect(root.querySelector('.panel-confirm-dialog').open).toBeUndefined();
}, { localStorage: makeLocalStorage() }));

test('shows Git errors as text in the panel', () => withDOM(async root => {
  const message = 'fatal: <b>dubious ownership</b>';
  const panel = setupPanel(root, makeFakePanelPlatform({ gitError: message }));
  panel.setOpen(true);
  await waitFor(() => panel.el.querySelector('.panel-status-msg')?.textContent, message);
  expect(panel.el.querySelector('.panel-status-msg').children).toHaveLength(0);
}, { localStorage: makeLocalStorage() }));

test('bulk discard confirmation names the file count and the Trash count', () => withDOM(async root => {
  const panel = setupPanel(root, makeFakePanelPlatform({ gitStatus: ' M a.txt\0?? b.txt\0?? c.txt\0' }));
  panel.setOpen(true);
  await waitFor(() => panel.el.querySelector('.panel-toolbar-title').textContent, 'Perubahan (3)');
  panel.el.querySelector('.panel-btn-ghost').dispatchEvent(new Event('click'));
  const dialog = root.querySelector('.panel-confirm-dialog');
  expect(dialog.open).toBe(true);
  expect(dialog.querySelector('.panel-confirm-desc').textContent).toBe('Perubahan pada 3 file akan dibatalkan. 2 file akan dipindah ke Sampah.');
  expect(dialog.querySelector('.btn-primary').textContent).toBe('Batalkan 3 perubahan');
  expect(document.activeElement.textContent).toBe('Batal');
}, { localStorage: makeLocalStorage() }));

test('rejects unsafe local preview inputs and opens the allowed URL in a restricted frame', () => withDOM(async root => {
  const panel = setupPanel(root, makeFakePanelPlatform());
  panel.setOpen(true);
  panel.setTab('artifacts');
  const bar = panel.el.querySelector('.artifact-url-bar');
  const input = bar.querySelector('input');
  for (const value of ['http://localhost.evil.com:3000', 'https://127.0.0.1:3000', 'http://127.0.0.1@evil.com', 'javascript:alert(1)']) {
    input.value = value;
    bar.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(panel.el.querySelector('.artifact-iframe')).toBeNull();
  }
  input.value = 'http://127.0.0.1:3000/demo';
  bar.dispatchEvent(new Event('submit', { cancelable: true }));
  const frame = panel.el.querySelector('.artifact-iframe');
  expect(frame.src).toBe('http://127.0.0.1:3000/demo');
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
  expect(frame.referrerPolicy).toBe('no-referrer');
  await Bun.sleep(0);
}, { localStorage: makeLocalStorage() }));

test('reports fast nonzero PTY exit and asynchronous errors, and retries without leaving finished tabs', () => withDOM(async root => {
  const platform = makeFakePanelPlatform();
  const writes = [];
  let attempts = 0;
  platform.pty.spawn = () => {
    const attempt = ++attempts;
    return {
      onData(listener) { if (attempt === 3) queueMicrotask(() => listener('<test>')); },
      onExit(listener) { if (attempt === 1) queueMicrotask(() => listener({ exitCode: 1 })); },
      onError(listener) { if (attempt === 2) queueMicrotask(() => listener(new Error('ENOSYS'))); },
      async kill() {},
    };
  };
  const panel = setupPanel(root, platform, async () => ({
    Terminal: class {
      open() {}
      write(text) { writes.push(text); }
      onData() {}
    },
    FitAddon: class { fit() {} },
  }));
  panel.setOpen(true);
  panel.setTab('terminal');
  const status = panel.el.querySelector('.term-status');
  for (let attempt = 1; attempt <= 2; attempt++) {
    await waitFor(() => status.querySelector('span')?.textContent, terminalUnavailable);
    expect(attempts).toBe(attempt);
    expect(panel.el.querySelector('.term-tab-btn')).toBeNull();
    status.querySelector('button').dispatchEvent(new Event('click'));
  }
  await waitFor(() => panel.el.querySelector('.term-tab-btn')?.textContent, 'proj');
  expect(writes).toEqual(['<test>']);
  expect(status.hidden).toBe(true);
}, { localStorage: makeLocalStorage() }));
