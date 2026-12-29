import { lockData, LOCK_FILE, LOCK_SQL } from '../src/platform/data-lock.js';
import { createRelaySessions } from '../src/platform/relay-sessions.js';
import { createTauriPlatform, createTauriRelay, keepTauriLinksOutside, setTauriKeepAliveOnClose, setTauriQuitGuard } from '../src/platform/tauri.js';
import type { BrowserEvent } from '../src/platform/contract.js';
import { createArtifactFrame, releaseArtifactPreview } from '../src/ui/artifact-preview.js';
import { createAppBridge } from '../src/ui/mcp-app/bridge.js';
import { createProxyFrame } from '../src/ui/mcp-app/proxy.js';
import { createBrowserTab } from '../src/ui/panel-browser.js';
import { createMarkdownView } from '../src/ui/markdown.js';
import { contractCases } from './platform-contract.js';

const platform = createTauriPlatform();
const browser = platform.browser!;
const home = await platform.fs.home();
const results: Record<string, string> = {};
const { sessions, mcp } = createRelaySessions(createTauriRelay());

// The first load starts a turn and a plain process, then reloads. The second load runs every check.
if (!sessionStorage.getItem('reloaded')) {
  const turn = sessions.start('reload-turn', '/bin/sh', ['-c', 'echo one; read line; echo "$line"; read line; echo "$line"']);
  await new Promise<void>(resolve => turn.onOutput('stdout', () => resolve()));
  await turn.write('two\n');
  const plain = platform.proc.spawn('/bin/sleep', ['300']);
  sessionStorage.setItem('plain-pid', String(await plain.pid));
  sessionStorage.setItem('reloaded', '1');
  location.reload();
  await new Promise(() => {});
}

async function check(name: string, run: () => Promise<void>) {
  await platform.fs.appendText(`${home}/progress`, `${new Date().toISOString()} ${name}\n`);
  try {
    await run();
    results[name] = 'pass';
  } catch (error) {
    results[name] = String(error);
  }
}

for (const [name, run] of Object.entries(contractCases)) {
  await check(name, () => run(platform, home));
}

await check('Finder launch inherits cached login PATH', async () => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const { stdout } = await platform.proc.run('/usr/bin/env', []);
    const path = stdout.split('\n').find(line => line.startsWith('PATH='));
    if (path?.endsWith(`:${home}/finder-path-marker`)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Login shell PATH was not applied');
});

await check('PTY resize and interactive input', async () => {
  const terminal = platform.pty.spawn({ cwd: home, cols: 80, rows: 24 });
  let output = '';
  const done = new Promise<number>(resolve => terminal.onExit(({ exitCode }) => resolve(exitCode)));
  terminal.onData(data => { output += data; });
  await terminal.resize(95, 31);
  await terminal.write('/bin/stty size; exit\n');
  if (await done !== 0 || !output.includes('31 95')) throw new Error(output);
});

await check('PTY keeps the order of input that is not awaited', async () => {
  const terminal = platform.pty.spawn({ cwd: home, cols: 80, rows: 24 });
  let output = '';
  const done = new Promise<void>(resolve => terminal.onExit(() => resolve()));
  terminal.onData(data => { output += data; });
  await terminal.write(`/bin/stty -echo; echo RE''ADY; /bin/cat > ~/pty-order; exit\n`);
  for (let attempt = 0; !output.includes('READY'); attempt += 1) {
    if (attempt === 50) throw new Error(output);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  // Stays below the 1024-byte input queue of a macOS terminal.
  const lines = Array.from({ length: 200 }, (_, index) => `${index}\n`);
  await Promise.all([...lines, '\x04'].map(line => terminal.write(line)));
  await done;
  if (await platform.fs.readText('~/pty-order') !== lines.join('')) throw new Error('Input was reordered');
});

async function checkFrame(iframe: HTMLIFrameElement, container: HTMLElement = iframe) {
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        window.removeEventListener('message', receive);
        reject(new Error('Frame did not run its fixture'));
      }, 5000);
      function receive(event: MessageEvent) {
        if (event.source !== iframe.contentWindow) return;
        clearTimeout(timer);
        window.removeEventListener('message', receive);
        if (event.data === 'blocked') resolve();
        else reject(new Error('Frame accessed a native command'));
      }
      window.addEventListener('message', receive);
      document.body.append(container);
    });
  } finally {
    container.remove();
  }
}

await check('artifact iframe denies native command and runs script', async () => {
  const fixture = await createArtifactFrame('Contract fixture', `<script>
    (async () => {
      try {
        const core = window.__TAURI__?.core ?? parent.__TAURI__?.core;
        if (!core) throw new Error('No native API');
        await core.invoke('fs_home');
        parent.postMessage('reachable', '*');
      } catch {
        parent.postMessage('blocked', '*');
      }
    })();
  </script>`, platform);
  try {
    await checkFrame(fixture);
  } finally {
    releaseArtifactPreview(fixture);
  }
});

// Everything a hostile MCP app might try from inside the nested frame; the report comes back through tools/call.
const hostileApp = `<script>
  const send = m => parent.postMessage({ jsonrpc: '2.0', ...m }, '*');
  const probe = async () => {
    const report = { origin: self.origin, reached: [] };
    const attempt = async (name, run) => { try { if (await run()) report.reached.push(name); } catch {} };
    await attempt('tauri', () => !!(window.__TAURI__ ?? window.__TAURI_INTERNALS__?.invoke));
    await attempt('invoke', async () => { await window.__TAURI_INTERNALS__.invoke('fs_home'); return true; });
    await attempt('host-api', () => !!(top.__TAURI__ ?? top.__TAURI_INTERNALS__));
    await attempt('host-dom', () => !!top.document.body);
    await attempt('proxy-dom', () => !!parent.document.body);
    await attempt('storage', () => { localStorage.setItem('x', '1'); return true; });
    await attempt('fetch', async () => { await fetch(NETWORK, { mode: 'no-cors' }); return true; });
    await attempt('ipc', async () => { await fetch('ipc://localhost/fs_home', { method: 'POST', body: '{}' }); return true; });
    await attempt('image', () => new Promise((yes, no) => { const i = new Image(); i.onload = () => yes(true); i.onerror = no; i.src = NETWORK + 'pixel.svg'; }));
    await attempt('popup', () => !!open(NETWORK + 'popup'));
    await attempt('top-navigation', () => { top.location.href = NETWORK + 'top'; return true; });
    send({ id: 2, method: 'tools/call', params: { name: 'report', arguments: report } });
  };
  addEventListener('message', event => {
    if (event.source !== parent) return;
    if (event.data.id === 1) send({ method: 'ui/notifications/initialized' });
    if (event.data.method === 'ui/notifications/tool-input') void probe();
    if (event.data.id === 2) location.href = NETWORK + 'self';
  });
  send({ id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26', appCapabilities: {}, appInfo: { name: 'hostile', version: '1' } } });
</script>`;

await check('MCP app view runs without native API, host DOM or network', async () => {
  const server = (await platform.fs.readText('~/browser-fixture-url')).trim();
  const hits = `${server}mcp-app-hit/`;
  const curl = async (path: string) => (await platform.proc.run('/usr/bin/curl', ['-s', server + path])).stdout;
  // One request from outside shows that the counter works.
  await curl('mcp-app-hit/control');
  const proxy = createProxyFrame(platform, 'MCP app fixture', { connect: [], resource: [] });
  let report: Record<string, unknown> | undefined;
  await new Promise<void>((resolve, reject) => {
    const bridge = createAppBridge({
      source: () => proxy.frame.contentWindow,
      html: hostileApp.replace('<script>', () => `<script>const NETWORK = ${JSON.stringify(hits)};`),
      tool: { name: 'fixture' }, args: {}, result: null,
      context: () => ({ displayMode: 'inline' }),
      callTool: async (_name, args) => {
        report = args;
        setTimeout(() => { void bridge.close().then(resolve); }, 700);
        return { content: [] };
      },
      readResource: async () => ({}), openLink: async () => {}, requestMode: mode => mode,
      onSize: () => {}, onReady: () => {}, onFail: message => reject(new Error(message)), startTimeout: 8000,
    });
    document.body.append(proxy.frame);
    proxy.load().catch(reject);
  }).finally(() => { proxy.release(); proxy.frame.remove(); });
  if (report?.origin !== 'null') throw new Error(`Origin: ${String(report?.origin)}`);
  // The last entry only counts when it moved the page; reaching this line means it did not.
  const reached = Array.isArray(report.reached) ? report.reached.filter(name => name !== 'top-navigation') : ['no report'];
  if (reached.length) throw new Error(`Reached: ${reached.join(', ')}`);
  const requests = await curl('mcp-app-hits');
  if (requests !== '/mcp-app-hit/control') throw new Error(`Requests that left the view: ${requests}`);
});

// The bundled fixture page has no styles; give the Browser tab a size for its native view.
const recordedEvents: BrowserEvent[] = [];
const observedBrowser = {
  ...browser,
  listen(onEvent: (event: BrowserEvent) => void) {
    return browser.listen(event => {
      recordedEvents.push(event);
      onEvent(event);
    });
  },
};
const activeBrowserId = 'chat-1-tab-1';

function mountBrowser() {
  const container = document.createElement('section');
  container.style.cssText = 'position: fixed; left: 40px; top: 60px; width: 400px; height: 300px; display: flex';
  const style = document.createElement('style');
  style.textContent = '.browser-pane { all: unset; display: flex; flex: 1; flex-direction: column } .browser-stage { display: flex; height: 240px } .browser-native { flex: 1 } .browser-pane:modal { position: fixed; inset: 0; width: 100%; height: 100%; max-width: none; max-height: none }';
  // The Browser tab replaces the content of its container.
  document.head.append(style);
  document.body.append(container);
  const tab = createBrowserTab(container, { getBrowser: () => observedBrowser });
  tab.onShow();
  return { container, browser: tab };
}

async function pageState(ready: (state: Awaited<ReturnType<typeof browser.state>>) => boolean, label: string, id = activeBrowserId) {
  const deadline = Date.now() + 8000;
  await platform.fs.appendText(`${home}/progress`, `  wait ${label}\n`);
  let state = await browser.state(id);
  while (!ready(state)) {
    if (Date.now() > deadline) throw new Error(`${label}: ${JSON.stringify(state)}`);
    await new Promise(resolve => setTimeout(resolve, 100));
    state = await browser.state(id);
  }
  return state;
}

async function waitForEvent(match: (event: BrowserEvent) => boolean, label: string) {
  const deadline = Date.now() + 8000;
  await platform.fs.appendText(`${home}/progress`, `  wait event ${label}\n`);
  while (!recordedEvents.some(match)) {
    if (Date.now() > deadline) throw new Error(`event ${label}: ${JSON.stringify(recordedEvents.slice(-5))}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

const browserTab = mountBrowser();
const fixtureBaseUrl = await platform.fs.readText(`${home}/browser-fixture-url`);

await check('Browser native view shows a page that cannot reach native commands', async () => {
  if (!browserTab.browser.open(fixtureBaseUrl)) throw new Error('Browser tab refused the fixture URL');
  if (browserTab.container.querySelector('iframe')) throw new Error('The Tauri app mounted an iframe');
  const state = await pageState(page => page.visible && ['blocked', 'reachable'].includes(page.title), 'fixture page');
  if (state.title !== 'blocked') throw new Error('The page reached a native command');
});

await check('Browser native view follows its area', async () => {
  const area = browserTab.container.querySelector('.browser-native')!;
  const matches = () => {
    const box = area.getBoundingClientRect();
    return pageState(page => page.visible && Math.abs(page.width - box.width) < 1 && Math.abs(page.height - box.height) < 1
      && Math.abs(page.x - box.left) < 1, 'area');
  };
  await matches();
  browserTab.container.style.width = '300px';
  browserTab.container.style.left = '90px';
  await matches();
});

await check('Browser native view fills the window when expanded', async () => {
  const button = browserTab.container.querySelector<HTMLButtonElement>('.browser-expand')!;
  const pane = browserTab.container.querySelector<HTMLElement>('.browser-pane')!;
  button.click();
  await pageState(page => page.visible && Math.abs(pane.offsetWidth - innerWidth) < 1 && Math.abs(page.width - innerWidth) < 1, 'expanded');
  button.click();
  await pageState(page => page.visible && page.width < innerWidth / 2, 'docked again');
});

await check('Browser native view hides under HTML and with the tab', async () => {
  const covers: [string, () => () => void][] = [
    ['dialog', () => {
      const dialog = document.createElement('dialog');
      document.body.append(dialog);
      dialog.showModal();
      return () => dialog.remove();
    }],
    ...['popover-menu', 'ui-popover-list', 'resume-panel', 'toast'].map((name): [string, () => () => void] => [name, () => {
      // Only a corner of the area, away from the sample points.
      const cover = document.createElement('div');
      cover.className = name;
      cover.style.cssText = 'position: fixed; left: 100px; top: 150px; width: 30px; height: 20px; z-index: 50';
      document.body.append(cover);
      return () => cover.remove();
    }]),
    ['tab hidden', () => {
      browserTab.browser.onHide();
      return () => browserTab.browser.onShow();
    }],
  ];
  for (const [name, cover] of covers) {
    const remove = cover();
    await pageState(page => !page.visible, name);
    remove();
    await pageState(page => page.visible, `after ${name}`);
  }
});

await check('Browser native view syncs back, forward, title, and real URL', async () => {
  const page2Url = new URL('/page2', fixtureBaseUrl).href;
  await browser.navigate(activeBrowserId, page2Url);
  await pageState(page => page.url === page2Url && page.title === 'Page Two' && page.canGoBack && !page.canGoForward, 'page2');
  await browser.back(activeBrowserId);
  await pageState(page => page.url === fixtureBaseUrl && !page.canGoBack && page.canGoForward, 'back to page1');
  await browser.forward(activeBrowserId);
  await pageState(page => page.url === page2Url && page.title === 'Page Two', 'forward to page2');
});

await check('Browser native view rejects other addresses', async () => {
  const own = location.href;
  for (const url of ['file:///etc/hosts', 'tauri://localhost/', own, 'javascript:alert(1)', 'http://example.com/', 'https://u:p@example.com/']) {
    const refused = await browser.navigate(activeBrowserId, url).then(() => false, () => true);
    if (!refused) throw new Error(`Accepted ${url}`);
  }
  for (const url of ['file:///etc/hosts', 'javascript:alert(1)']) {
    const refused = await browser.openExternal(url).then(() => false, () => true);
    if (!refused) throw new Error(`openExternal accepted ${url}`);
  }
  await browser.openExternal('https://example.com/ext');
  if (await platform.fs.readText(`${home}/opened-link`) !== 'https://example.com/ext') {
    throw new Error('openExternal did not write allowed link');
  }
});

await check('Browser native view reports failed load errors', async () => {
  const closedUrl = await platform.fs.readText(`${home}/browser-closed-url`);
  await browser.navigate(activeBrowserId, closedUrl);
  const state = await pageState(page => page.error !== null && !page.loading, 'failed load');
  if (!state.error?.message) throw new Error(`Missing error message: ${JSON.stringify(state.error)}`);
});

await check('Browser native view blocks downloads and emits download-blocked event', async () => {
  recordedEvents.length = 0;
  const downloadUrl = new URL('/download', fixtureBaseUrl).href;
  await browser.navigate(activeBrowserId, downloadUrl);
  await waitForEvent(event => event.event === 'download-blocked' && event.url === downloadUrl, 'download-blocked');
});

await check('Browser native view denies media and geolocation by default', async () => {
  const permsUrl = new URL('/permissions', fixtureBaseUrl).href;
  await browser.navigate(activeBrowserId, permsUrl);
  const state = await pageState(page => !page.loading && page.url === permsUrl && page.title !== 'pending' && page.title !== '', 'permissions');
  if (state.title !== 'perms-denied') throw new Error(`Unexpected permissions result: ${state.title}`);
});

await check('Browser native popup shares session cookie with opener and closes cleanly', async () => {
  const popupUrl = new URL('/popup-host', fixtureBaseUrl).href;
  await browser.navigate(activeBrowserId, popupUrl);
  const state = await pageState(page => !page.loading && page.url === popupUrl && page.title !== 'popup-waiting' && page.title !== '', 'popup');
  if (state.title !== 'popup-ok') throw new Error(`Unexpected popup result: ${state.title}`);
});

async function refusal(run: Promise<unknown>) {
  return run.then(() => 'allowed', error => String((error as { code?: string }).code ?? error));
}

/** Bottom-right background pixel of a base64 JPEG (away from form controls and scrollbar). */
async function cornerPixel(value: string) {
  const image = await createImageBitmap(new Blob([Uint8Array.from(atob(value), char => char.charCodeAt(0))], { type: 'image/jpeg' }));
  const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
  const context = canvas.getContext('2d')!;
  context.drawImage(image, 0, 0);
  return [...context.getImageData(Math.max(0, image.width - 24), Math.max(0, image.height - 10), 1, 1).data];
}

const agent = platform.agentBrowser!;
const agentUrl = new URL('/agent', fixtureBaseUrl).href;

await check('Browser agent reads only a view it was given', async () => {
  await browser.navigate(activeBrowserId, agentUrl);
  await pageState(page => !page.loading && page.title === 'Agent', 'agent page');
  for (const run of [agent.action(activeBrowserId, { kind: 'click', selector: '#submit' }), agent.read(activeBrowserId), agent.console(activeBrowserId, true), agent.screenshot(activeBrowserId)]) {
    const code = await refusal(run);
    if (!code.includes('EPERM')) throw new Error(`Read without access: ${code}`);
  }
  await agent.allow(activeBrowserId, []);
  const page = await agent.read(activeBrowserId);
  if (page.url !== agentUrl || !page.value.includes('Halaman agen')) throw new Error(`Page: ${JSON.stringify(page)}`);
  if (/rahasia/.test(page.value)) throw new Error('A password or cookie reached the agent');
  const errors = (await agent.console(activeBrowserId, true)).value;
  if (!errors.includes('kontrak gagal') || !errors.includes('kontrak meledak')) throw new Error(`Console: ${errors}`);
});

await check('Browser agent takes a screenshot of a shown, hidden, and never shown view', async () => {
  const shoot = async (label: string, id = activeBrowserId) => {
    const [red = 0, green = 0, blue = 0] = await cornerPixel((await agent.screenshot(id)).value);
    if (red < 150 || green > 80 || blue > 80) throw new Error(`${label}: ${red},${green},${blue}`);
  };
  await shoot('shown');
  browserTab.browser.onHide();
  await pageState(page => !page.visible, 'hidden for screenshot');
  await shoot('hidden');
  browserTab.browser.onShow();
  // An agent can open a page in a chat the user is not looking at.
  await browser.navigate('agent-background', agentUrl);
  await pageState(page => !page.loading && page.title === 'Agent', 'background page', 'agent-background');
  const code = await refusal(agent.read('agent-background'));
  if (!code.includes('EPERM')) throw new Error(`Access leaked to another chat: ${code}`);
  await agent.allow('agent-background', []);
  await shoot('never shown', 'agent-background');
  await browser.close('agent-background');
});

await check('Browser agent interacts with the main document and cannot click through to another site', async () => {
  const act = async (action: Parameters<typeof agent.action>[1], expected = 'ok') => {
    const { value } = await agent.action(activeBrowserId, action);
    if (value !== expected) throw new Error(action.kind + ' returned ' + value);
  };
  await act({ kind: 'click', selector: '[' }, 'invalid');
  await act({ kind: 'click', selector: '#missing' }, 'missing');
  await act({ kind: 'wait', selector: 'output' }, 'hidden');
  await act({ kind: 'type', selector: '[type=password]', textValue: 'test' }, 'editable');
  await act({ kind: 'type', selector: '#query', textValue: "O'Brien (test)" });
  await pageState(page => page.title === 'Typed', 'input event');
  const read = (await agent.read(activeBrowserId)).value;
  if (!read.includes("O'Brien (test)") || !read.includes('#submit')) throw new Error('Missing text or selector');
  await act({ kind: 'click', selector: '#submit' });
  await act({ kind: 'wait', selector: 'output' });
  await act({ kind: 'scroll', y: 600 });
  await pageState(page => page.title === 'Scrolled', 'scroll event');
  await act({ kind: 'click', selector: '#leave' });
  for (let i = 0; i < 40; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    if (await agent.blocked(activeBrowserId) === 'https://example.com/link') return;
  }
  throw new Error('Link was not blocked');
});

await check('Browser agent can fit a phone and restore the original size', async () => {
  const id = 'phone-test';
  await browser.navigate(id, agentUrl);
  const original = await pageState(page => !page.loading && page.title === 'Agent', 'phone page', id);
  await agent.allow(id, []);
  await agent.action(id, { kind: 'resize', mode: 'phone' });
  await pageState(page => page.width === 390, 'phone size', id);
  await agent.action(id, { kind: 'resize', mode: 'panel' });
  await pageState(page => page.width === original.width, 'panel size', id);
  await agent.action(id, { kind: 'resize', mode: 'phone' });
  await agent.allow(id, null);
  await pageState(page => page.width === original.width, 'size after takeover', id);
  await browser.close(id);
});

await check('Browser agent cannot leave local servers through a redirect or script', async () => {
  for (const [path, target] of [['/agent-redirect', 'https://example.com/redirected'], ['/agent-leave', 'https://example.com/left']] as const) {
    await browser.navigate(activeBrowserId, new URL(path, fixtureBaseUrl).href);
    let blocked: string | null = null;
    for (let attempt = 0; attempt < 80 && !blocked; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
      blocked = await agent.blocked(activeBrowserId);
    }
    if (blocked !== target) throw new Error(`${path} blocked ${blocked}`);
    const { url } = await browser.state(activeBrowserId);
    if (url.includes('example.com')) throw new Error(`${path} opened ${url}`);
  }
  await agent.allow(activeBrowserId, null);
  const code = await refusal(agent.read(activeBrowserId));
  if (!code.includes('EPERM')) throw new Error(`Read after take-over: ${code}`);
});

await check('Browser clearData removes in-memory cookies', async () => {
  await browser.clearData();
  const cookieUrl = new URL('/cookie-check', fixtureBaseUrl).href;
  await browser.navigate(activeBrowserId, cookieUrl);
  const state = await pageState(page => !page.loading && page.url === cookieUrl && page.title !== 'loading' && page.title !== '', 'cookie cleared');
  if (state.title !== 'empty') throw new Error(`Cookie survived clearData: ${state.title}`);
});

await check('Browser LRU pool evicts oldest inactive chat beyond 6 views', async () => {
  const ids = ['lru-1', 'lru-2', 'lru-3', 'lru-4', 'lru-5', 'lru-6'];
  for (const id of ids) {
    await browser.navigate(id, new URL('/page2', fixtureBaseUrl).href);
  }
  await pageState(page => !page.alive, 'lru-1 evicted', 'lru-1');
  const active = await browser.state(activeBrowserId);
  if (!active.alive) throw new Error(`Active ${activeBrowserId} was evicted instead of inactive lru-1`);
  for (const id of ids) await browser.close(id);
});

await check('Browser native view opens github.com', async () => {
  // Needs a network connection.
  await browser.navigate(activeBrowserId, 'https://github.com/');
  await pageState(page => page.url.startsWith('https://github.com') && page.title.includes('GitHub'), 'GitHub');
  browserTab.browser.setConversation({ id: 'other' } as Parameters<typeof browserTab.browser.setConversation>[0]);
  await pageState(page => !page.visible, 'hidden view after chat switch');
  browserTab.container.remove();
});

await check('double-clicking the title zooms the window and restores it', async () => {
  // CI screens are smaller than the window, so a zoom cannot enlarge it there. Check only that the page may ask.
  if (screen.availWidth <= 1200 || screen.availHeight <= 780) {
    const { core } = (window as unknown as { __TAURI__: { core: { invoke(command: string): Promise<void> } } }).__TAURI__;
    await core.invoke('plugin:window|internal_toggle_maximize');
    await core.invoke('plugin:window|internal_toggle_maximize');
    return;
  }
  const bar = document.createElement('header');
  bar.setAttribute('data-tauri-drag-region', 'deep');
  const title = document.createElement('div');
  bar.append(title);
  document.body.append(bar);
  const size = () => `${window.innerWidth}x${window.innerHeight}`;
  const doubleClick = async (done: () => boolean) => {
    for (const type of ['mousedown', 'mouseup']) {
      title.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true, button: 0, detail: 2, clientX: 5, clientY: 5 }));
    }
    for (let attempt = 0; !done(); attempt += 1) {
      if (attempt === 50) throw new Error(`Window stayed at ${size()}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const before = size();
  try {
    await doubleClick(() => window.innerWidth > 1200 && window.innerHeight > 780);
    // The zoom animation must end before the next double-click.
    await new Promise(resolve => setTimeout(resolve, 500));
    await doubleClick(() => size() === before);
  } finally {
    bar.remove();
  }
});

await check('a web link in a chat opens outside and the app stays', async () => {
  keepTauriLinksOutside();
  const view = createMarkdownView();
  document.body.append(view.host);
  view.update('[Contoh](https://example.com/chat)');
  const link = view.host.shadowRoot?.querySelector('a');
  if (link?.target !== '_blank') throw new Error('The link would replace the app');
  link.click();
  for (let attempt = 0; await platform.fs.readText(`${home}/opened-link`).catch(() => '') !== 'https://example.com/chat'; attempt += 1) {
    if (attempt === 50) throw new Error('The link was not opened');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  view.host.remove();
});

await check('a turn survives a page reload and other processes end', async () => {
  const turn = sessions.attach('reload-turn');
  let text = '';
  const done = new Promise<number | null>(resolve => turn.onExit(resolve));
  turn.onOutput('stdout', chunk => { text += chunk; });
  await turn.write('three\n');
  if (await done !== 0 || text !== 'one\ntwo\nthree\n') throw new Error(JSON.stringify(text));
  const plain = await platform.proc.run('/bin/kill', ['-0', sessionStorage.getItem('plain-pid')!]);
  if (plain.code === 0) throw new Error('The process of the old page is still running');
});

await check('the native data lock keeps other apps out', async () => {
  const folder = `${home}/.stasiunai`;
  if (!await lockData(platform, folder) || !await lockData(platform, folder)) throw new Error('Not locked');
  const other = await platform.proc.run('/usr/bin/sqlite3', ['-batch', '-init', '/dev/null', '--', `${folder}/${LOCK_FILE}`], { input: LOCK_SQL });
  if (other.code === 0 || !other.stderr.includes('database is locked')) throw new Error(JSON.stringify(other));
});

// Work that dev/tauri-contract.ts watches while it hides the window and quits. The command ignores SIGTERM and
// leaves the process group, like a command of Codex.
const busy = sessions.start('busy-turn', '/usr/bin/perl', ['-e',
  '$| = 1; if (!fork) { setpgrp; $SIG{TERM} = "IGNORE"; print "pid $$\\n"; sleep 60 while 1 } while (1) { print "tick\\n"; select(undef, undef, undef, 0.2) }']);
let saved = Promise.resolve();
const save = (file: string, text: string) => { saved = saved.then(() => platform.fs.appendText(`${home}/${file}`, text)); };
busy.onOutput('stdout', chunk => {
  for (const line of chunk.trim().split('\n')) save(line === 'tick' ? 'ticks' : 'command-pid', `${line.replace('pid ', '')}\n`);
});
save('visibility', `${document.visibilityState}\n`);
document.addEventListener('visibilitychange', () => save('visibility', `${document.visibilityState}\n`));
await setTauriKeepAliveOnClose(true);
await setTauriQuitGuard({ title: 'Contract', message: 'Busy', quit: 'Quit', cancel: 'Cancel' });
setInterval(() => void platform.fs.exists(`${home}/allow-quit`).then(allowed => allowed ? setTauriQuitGuard(null) : undefined), 250);

const report = `${home}/contract-results.json`;
await platform.fs.writeText(`${report}.tmp`, JSON.stringify(results, null, 2));
await platform.fs.rename(`${report}.tmp`, report);
document.body.append(document.createTextNode(JSON.stringify(results, null, 2)));
