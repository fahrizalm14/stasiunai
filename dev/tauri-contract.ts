// Launch the WKWebView contract fixture or the app UI in a temporary macOS bundle.
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const manual = Bun.argv.includes('--manual');
const folder = await realpath(await mkdtemp(join(tmpdir(), 'stasiun-tauri-contract-')));
const home = join(folder, 'home');
const assets = join(folder, 'assets');
const name = manual ? 'StasiunAI Manual Test' : 'StasiunAI Contract';
const bundle = join(folder, `${name}.app`);
const macOS = join(bundle, 'Contents', 'MacOS');
await Promise.all([mkdir(macOS, { recursive: true }), mkdir(home), mkdir(assets)]);
const server = manual ? null : await startFixture();

async function startFixture() {
  const built = await Bun.build({
    entrypoints: [join(root, 'tests/platform-contract-tauri.ts')],
    target: 'browser',
    outdir: assets,
  });
  if (!built.success) throw new AggregateError(built.logs);
  await writeFile(join(assets, 'platform-contract.html'), '<!doctype html><html><head><meta charset="utf-8"><script type="module" src="./platform-contract-tauri.js"></script></head><body></body></html>');

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response(`<script>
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
      </script>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    },
  });
  await writeFile(join(home, 'browser-fixture-url'), server.url.href);
  return server;
}

await writeFile(join(home, '.zshrc'), 'export PATH="/usr/bin:/bin:/usr/sbin:/sbin:$HOME/finder-path-marker"\n');
console.log(`Tauri contract folder: ${folder}`);

try {
  const target = join(root, 'src-tauri', 'target');
  const args = ['cargo', 'build', '--locked', '--manifest-path', 'src-tauri/Cargo.toml'];
  const env = { ...process.env, CARGO_TARGET_DIR: target };
  if (!manual) {
    args.push('--features', 'contract-test');
    Object.assign(env, { TAURI_CONFIG: JSON.stringify({ build: { frontendDist: assets } }) });
  }
  const build = Bun.spawn(args, { cwd: root, env, stdout: 'inherit', stderr: 'inherit' });
  if (await build.exited !== 0) throw new Error('Contract app build failed');

  const executable = join(macOS, 'stasiunai');
  await copyFile(join(target, 'debug', 'stasiunai'), executable);
  await chmod(executable, 0o755);
  await writeFile(join(bundle, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>stasiunai</string>
<key>CFBundleIdentifier</key><string>app.stasiunai.${manual ? 'manual-test' : 'contract-test'}</string>
<key>CFBundleName</key><string>${name}</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`);
  const opened = Bun.spawn([
    '/usr/bin/open', '-n',
    '--env', `HOME=${home}`,
    '--env', 'SHELL=/bin/zsh',
    '--env', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
    '--env', `STASIUN_TAURI_TEST_HOME=${home}`,
    bundle,
  ], {
    stderr: 'inherit',
    stdout: 'inherit',
  });
  if (await opened.exited !== 0) throw new Error('LaunchServices could not open the fixture app');
  if (manual) console.log(`App opened with mock home: ${home}`);
  else await readFixtureReport();
} finally {
  server?.stop(true);
}


async function readFixtureReport() {
  const report = join(home, 'contract-results.json');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const content = await readFile(report, 'utf8').catch(() => '');
    if (content) {
      const results: Record<string, string> = JSON.parse(content);
      console.log(results);
      process.exitCode = Number(Object.values(results).some(value => value !== 'pass'));
      return;
    }
    await Bun.sleep(250);
  }
  throw new Error(`Fixture timed out: ${report}`);
}
