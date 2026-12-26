// Build a fixture-only WKWebView app and launch it through macOS LaunchServices.
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const folder = await realpath(await mkdtemp(join(tmpdir(), 'stasiun-tauri-contract-')));
const home = join(folder, 'home');
const assets = join(folder, 'assets');
const bundle = join(folder, 'StasiunAI Contract.app');
const macOS = join(bundle, 'Contents', 'MacOS');
await Promise.all([mkdir(macOS, { recursive: true }), mkdir(home), mkdir(assets)]);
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
await Promise.all([
  writeFile(join(home, 'browser-fixture-url'), server.url.href),
  writeFile(join(home, '.zshrc'), 'export PATH="/usr/bin:/bin:/usr/sbin:/sbin:$HOME/finder-path-marker"\n'),
]);
console.log(`Tauri contract folder: ${folder}`);

try {
  const target = join(root, 'src-tauri', 'target');
  const build = Bun.spawn(['cargo', 'build', '--offline', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--features', 'contract-test'], {
    cwd: root,
    env: { ...process.env, CARGO_TARGET_DIR: target, TAURI_CONFIG: JSON.stringify({ build: { frontendDist: assets } }) },
    stdout: 'inherit', stderr: 'inherit',
  });
  if (await build.exited !== 0) throw new Error('Contract app build failed');

  const executable = join(macOS, 'stasiunai');
  await copyFile(join(target, 'debug', 'stasiunai'), executable);
  await chmod(executable, 0o755);
  await writeFile(join(bundle, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>stasiunai</string>
<key>CFBundleIdentifier</key><string>app.stasiunai.contract-test</string>
<key>CFBundleName</key><string>StasiunAI Contract</string>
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
  const report = join(home, 'contract-results.json');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const content = await readFile(report, 'utf8').catch(() => '');
    if (content) {
      const results: Record<string, string> = JSON.parse(content);
      console.log(results);
      process.exitCode = Number(Object.values(results).some(value => value !== 'pass'));
      break;
    }
    await Bun.sleep(250);
  }
  if (!(await Bun.file(report).exists())) throw new Error(`Fixture timed out: ${report}`);
} finally {
  server.stop(true);
}
