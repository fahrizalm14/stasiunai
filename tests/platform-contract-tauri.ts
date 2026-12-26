import { createTauriPlatform, putTauriPreview, removeTauriPreview } from '../src/platform/tauri.js';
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

async function checkFrame(url: string, sandbox: string) {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', sandbox);
  iframe.src = url;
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
      document.body.append(iframe);
    });
  } finally {
    iframe.remove();
  }
}

await check('artifact iframe denies native command and runs script', async () => {
  const fixture = await putTauriPreview(`<script>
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
  </script>`);
  try {
    await checkFrame(fixture, 'allow-scripts');
  } finally {
    await removeTauriPreview(fixture);
  }
});

await check('Browser iframe denies native command', async () => {
  const url = await platform.fs.readText(`${home}/browser-fixture-url`);
  await checkFrame(url, 'allow-scripts allow-same-origin');
});

const report = `${home}/contract-results.json`;
await platform.fs.writeText(`${report}.tmp`, JSON.stringify(results, null, 2));
await platform.fs.rename(`${report}.tmp`, report);
document.body.append(document.createTextNode(JSON.stringify(results, null, 2)));
