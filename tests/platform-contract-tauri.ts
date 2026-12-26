import { createTauriPlatform } from '../src/platform/tauri.js';
import { createArtifactFrame, releaseArtifactPreview } from '../src/ui/artifact-preview.js';
import { createBrowserTab } from '../src/ui/panel-browser.js';
import { contractCases } from './platform-contract.js';

const platform = createTauriPlatform();
const home = await platform.fs.home();
const results: Record<string, string> = {};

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

const report = `${home}/contract-results.json`;
await platform.fs.writeText(`${report}.tmp`, JSON.stringify(results, null, 2));
await platform.fs.rename(`${report}.tmp`, report);
document.body.append(document.createTextNode(JSON.stringify(results, null, 2)));
