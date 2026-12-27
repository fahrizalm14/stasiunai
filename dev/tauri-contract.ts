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
  const host = await Bun.build({ entrypoints: [join(root, 'session-host.html')], target: 'browser', outdir: assets });
  if (!host.success) throw new AggregateError(host.logs);
  await writeFile(join(assets, 'platform-contract.html'), '<!doctype html><html><head><meta charset="utf-8"><script type="module" src="./platform-contract-tauri.js"></script></head><body></body></html>');

  const appHits: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.startsWith('/mcp-app-hit/')) {
        appHits.push(path);
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', { headers: { 'Content-Type': 'image/svg+xml', 'Access-Control-Allow-Origin': '*' } });
      }
      if (path === '/mcp-app-hits') return new Response(appHits.join(' '));
      const html = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      if (path === '/page2') {
        return html('<title>Page Two</title><h1>Two</h1>');
      }
      if (path === '/download') {
        return new Response('hello download', {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="test.txt"',
          },
        });
      }
      if (path === '/permissions') {
        return html(`<title>pending</title><script>
          (async () => {
            let mediaDenied = false;
            try {
              if (!navigator.mediaDevices?.getUserMedia) mediaDenied = true;
              else {
                await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
              }
            } catch {
              mediaDenied = true;
            }
            const geoDenied = await new Promise(resolve => {
              if (!navigator.geolocation?.getCurrentPosition) { resolve(true); return; }
              navigator.geolocation.getCurrentPosition(
                () => resolve(false),
                err => resolve(err && err.code === 1),
              );
            });
            document.title = mediaDenied && geoDenied ? 'perms-denied' : ('perms:' + mediaDenied + ':' + geoDenied);
          })();
        </script>`);
      }
      if (path === '/popup-host') {
        return html(`<title>popup-waiting</title><script>
          document.cookie = 'stasiun=ok; path=/; SameSite=Lax';
          window.__popupReport = function(cookie) {
            document.title = cookie.includes('stasiun=ok') ? 'popup-ok' : ('popup-bad:' + cookie);
          };
          const child = window.open('/popup-child', 'contract-popup', 'width=420,height=320');
          if (!child) document.title = 'popup-blocked';
        </script>`);
      }
      if (path === '/popup-child') {
        return html(`<title>popup-child</title><script>
          try {
            if (window.opener && typeof window.opener.__popupReport === 'function') {
              window.opener.__popupReport(document.cookie || '');
            }
          } finally {
            window.close();
          }
        </script>`);
      }
      if (path === '/cookie-check') {
        return html('<title>loading</title><script>document.title = document.cookie || "empty";</script>');
      }
      if (path === '/agent') {
        return html(`<title>Agent</title><style>html { background: rgb(200, 30, 30) }</style><h1>Halaman agen</h1>
          <input id="query" oninput="document.title='Typed'">
          <button id="submit" onclick="document.querySelector('output').hidden=false">Klik</button>
          <output hidden>Selesai</output><a id="leave" href="https://example.com/link">Keluar</a>
          <div style="height:1800px"></div><script>onscroll=()=>document.title='Scrolled'</script>
          <input type="password" name="kunci" value="rahasia-kontrak">
          <script>
            document.cookie = 'agent-cookie=rahasia-cookie; path=/';
            console.error('kontrak %s', 'gagal');
            setTimeout(() => { throw new Error('kontrak meledak'); });
          </script>`);
      }
      if (path === '/agent-redirect') return Response.redirect('https://example.com/redirected', 302);
      if (path === '/agent-leave') return html('<title>Leaving</title><script>location.href = "https://example.com/left";</script>');
      // The title is the only thing the contract page can read from the native view.
      return html(`<title>loading</title><script>
        (async () => {
          try {
            const core = window.__TAURI__?.core ?? window.__TAURI_INTERNALS__;
            if (!core) throw new Error('No native API');
            await core.invoke('fs_home');
            document.title = 'reachable';
          } catch {
            document.title = 'blocked';
          }
        })();
      </script>`);
    },
  });
  await writeFile(join(home, 'browser-fixture-url'), server.url.href);
  const closed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
  const closedUrl = closed.url.href;
  await closed.stop(true);
  await writeFile(join(home, 'browser-closed-url'), closedUrl);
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
  await launch();
  if (manual) console.log(`App opened with mock home: ${home}`);
  else {
    const results = await readFixtureReport();
    Object.assign(results, await checkLifecycle());
    console.log(results);
    process.exitCode = Number(Object.values(results).some(value => value !== 'pass'));
  }
} finally {
  server?.stop(true);
}

async function launch() {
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
}

async function readFixtureReport() {
  const report = join(home, 'contract-results.json');
  // The GitHub check needs the network, and a busy machine is several times slower.
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const content = await readFile(report, 'utf8').catch(() => '');
    if (content) {
      return JSON.parse(content) as Record<string, string>;
    }
    await Bun.sleep(250);
  }
  const last = (await readFile(join(home, 'progress'), 'utf8').catch(() => '')).trim().split('\n').at(-1);
  throw new Error(`Fixture timed out: ${report}. Last check started: ${last}`);
}

/** Hide the window, start the app again, and quit, while a turn started by the fixture page keeps working. */
async function checkLifecycle() {
  const results: Record<string, string> = {};
  const lines = async (file: string) => (await readFile(join(home, file), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const request = (name: string) => writeFile(join(home, `request-${name}`), '');
  async function until(ready: () => unknown, label: string) {
    const deadline = Date.now() + 10_000;
    while (!await ready()) {
      if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
      await Bun.sleep(100);
    }
  }
  async function check(name: string, run: () => Promise<void>) {
    try { await run(); results[name] = 'pass'; } catch (error) { results[name] = String(error); }
  }
  await until(async () => (await lines('command-pid')).length && (await lines('ticks')).length, 'fixture turn');
  const app = Number((await lines('.stasiunai/app-instance.lock'))[0]);
  const command = Number((await lines('command-pid'))[0]);
  const visibility = async () => (await lines('visibility')).at(-1);

  await check('closing the window hides it and the turn keeps running', async () => {
    await request('close');
    await until(async () => await visibility() === 'hidden', 'hidden window');
    // Long enough to notice timers or pages that macOS slows down in the background.
    const before = (await lines('ticks')).length;
    await Bun.sleep(20_000);
    const ticks = (await lines('ticks')).length - before;
    if (ticks < 70) throw new Error(`Only ${ticks} of about 100 ticks arrived while hidden`);
  });
  await check('starting the app again shows the first copy', async () => {
    await launch();
    await until(async () => await visibility() === 'visible', 'visible window');
    if (Number((await lines('.stasiunai/app-instance.lock'))[0]) !== app || !alive(app)) throw new Error('Another copy took over');
  });
  await check('quitting asks while work is active, and cancel keeps it', async () => {
    await request('quit');
    await Bun.sleep(3_000);
    if (!alive(app)) throw new Error('Quit without asking');
    await request('dismiss');
    const before = (await lines('ticks')).length;
    await until(async () => (await lines('ticks')).length > before + 5, 'turn after cancel');
  });
  await check('quitting stops every descendant process', async () => {
    await writeFile(join(home, 'allow-quit'), '');
    await Bun.sleep(1_000);
    await request('quit');
    await until(() => !alive(app), 'app exit');
    await until(() => !alive(command), 'command exit');
  });
  // Leave nothing behind when a check failed.
  for (const pid of [app, command]) if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
  return results;
}
