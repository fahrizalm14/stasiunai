import { lockData, LOCK_FILE, LOCK_SQL } from '../src/platform/data-lock.js';
import { createRelaySessions } from '../src/platform/relay-sessions.js';
import { createTauriPlatform, createTauriRelay, keepTauriLinksOutside, setTauriQuitGuard } from '../src/platform/tauri.js';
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

await check('Browser iframe denies native command', async () => {
  const url = await platform.fs.readText(`${home}/browser-fixture-url`);
  const container = document.createElement('section');
  const browser = createBrowserTab(container);
  if (!browser.open(url)) throw new Error('Browser tab refused the fixture URL');
  const iframe = container.querySelector('iframe');
  if (!iframe) throw new Error('Browser tab did not mount an iframe');
  await checkFrame(iframe, container);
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
