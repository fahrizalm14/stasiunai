import { lockData, LOCK_FILE, LOCK_SQL } from '../src/platform/data-lock.js';
import { createRelaySessions } from '../src/platform/relay-sessions.js';
import { createTauriPlatform, createTauriRelay, keepTauriLinksOutside, setTauriQuitGuard, tauriBrowser } from '../src/platform/tauri.js';
import { createArtifactFrame, releaseArtifactPreview } from '../src/ui/artifact-preview.js';
import { createBrowserTab } from '../src/ui/panel-browser.js';
import { createMarkdownView } from '../src/ui/markdown.js';
import { contractCases } from './platform-contract.js';

const platform = createTauriPlatform();
const home = await platform.fs.home();
const results: Record<string, string> = {};
const sessions = createRelaySessions(createTauriRelay());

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

// The bundled fixture page has no styles; give the Browser tab a size for its native view.
function mountBrowser() {
  const container = document.createElement('section');
  container.style.cssText = 'position: fixed; left: 40px; top: 60px; width: 400px; height: 300px; display: flex';
  const style = document.createElement('style');
  style.textContent = '.browser-pane { all: unset; display: flex; flex: 1; flex-direction: column } .browser-stage { display: flex; height: 240px } .browser-native { flex: 1 } .browser-pane:modal { position: fixed; inset: 0; width: 100%; height: 100%; max-width: none; max-height: none }';
  // The Browser tab replaces the content of its container.
  document.head.append(style);
  document.body.append(container);
  return { container, browser: createBrowserTab(container) };
}

async function pageState(ready: (state: Awaited<ReturnType<typeof tauriBrowser.state>>) => boolean, label: string) {
  const deadline = Date.now() + 8000;
  await platform.fs.appendText(`${home}/progress`, `  wait ${label}\n`);
  let state = await tauriBrowser.state();
  while (!ready(state)) {
    if (Date.now() > deadline) throw new Error(`${label}: ${JSON.stringify(state)}`);
    await new Promise(resolve => setTimeout(resolve, 100));
    state = await tauriBrowser.state();
  }
  return state;
}

const browserTab = mountBrowser();

await check('Browser native view shows a page that cannot reach native commands', async () => {
  const url = await platform.fs.readText(`${home}/browser-fixture-url`);
  if (!browserTab.browser.open(url)) throw new Error('Browser tab refused the fixture URL');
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

await check('Browser native view rejects other addresses', async () => {
  const own = location.href;
  for (const url of ['file:///etc/hosts', 'tauri://localhost/', own, 'javascript:alert(1)', 'http://example.com/', 'https://u:p@example.com/']) {
    const refused = await tauriBrowser.navigate(url).then(() => false, () => true);
    if (!refused) throw new Error(`Accepted ${url}`);
  }
});

await check('Browser native view opens github.com', async () => {
  // Needs a network connection.
  await tauriBrowser.navigate('https://github.com/');
  await pageState(page => page.url.startsWith('https://github.com') && page.title.includes('GitHub'), 'GitHub');
  browserTab.browser.setConversation({ id: 'other' } as Parameters<typeof browserTab.browser.setConversation>[0]);
  await pageState(page => !page.url && !page.visible, 'closed view');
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
await setTauriQuitGuard({ title: 'Contract', message: 'Busy', quit: 'Quit', cancel: 'Cancel' });
setInterval(() => void platform.fs.exists(`${home}/allow-quit`).then(allowed => allowed ? setTauriQuitGuard(null) : undefined), 250);

const report = `${home}/contract-results.json`;
await platform.fs.writeText(`${report}.tmp`, JSON.stringify(results, null, 2));
await platform.fs.rename(`${report}.tmp`, report);
document.body.append(document.createTextNode(JSON.stringify(results, null, 2)));
