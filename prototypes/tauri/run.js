// Open the built .app through LaunchServices (as Finder does) and wait for its report.
// bun prototypes/tauri/run.js --suite=isolation|cli|stream [--path=login] [--csp=loose] [--agents=claude]
import { mkdir, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { attackPage } from './ui/attack.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const app = fileURLToPath(new URL('./build/StasiunAI Gate.app', import.meta.url));
// A stand-in home keeps ~/.stasiunai untouched; only the CLI install folders are linked.
// Each combination of options gets its own home, so runs can go side by side.
const args = process.argv.slice(2);
const suite = args.find(arg => arg.startsWith('--suite='))?.slice(8);
const tag = args.join('').replace(/[^a-z0-9]+/gi, '-') || '-ui';
const home = `${root}.stasiunai-test/tauri-home${tag}`;
await mkdir(`${home}/reports`, { recursive: true });
await mkdir(`${home}/eval`, { recursive: true });
await mkdir(`${home}/.codex`, { recursive: true });
// The app reads Codex's model list and sessions itself. Credentials are deliberately left out.
const linked = ['.local', '.bun', '.codex/models_cache.json', '.codex/config.toml', '.codex/sessions', '.codex/session_index.jsonl'];
for (const name of linked) await symlink(`${homedir()}/${name}`, `${home}/${name}`).catch(() => {});

const server = Bun.serve({
  hostname: 'localhost', port: 0,
  fetch(request) {
    const url = new URL(request.url);
    const html = body => new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    if (url.pathname === '/attack') return html(attackPage(url.searchParams.get('label'), url.searchParams.get('key')));
    if (url.pathname === '/to-app') return html('<script>location.href = "tauri://localhost/index.html"</script>');
    return html('<h1>localhost jalan</h1>');
  },
});
const report = `${home}/reports/${suite}.json`;
if (suite) await rm(report, { force: true });
const opened = Bun.spawn(['/usr/bin/open', '-n', ...(suite ? ['-W'] : []), app, '--args',
  // By hand, children need the terminal's PATH (`gh`, `node`); suites choose it themselves.
  `--home=${home}`, `--port=${server.port}`, ...(suite ? [] : ['--path=login']), ...args], {
  stderr: 'inherit',
  // `open` hands its environment to the app. An app started from Finder never sees the terminal's PATH.
  // The stand-in home sits inside this repository; without a ceiling git would report it as the chat's repo.
  env: {
    HOME: homedir(), USER: process.env.USER ?? '', TMPDIR: process.env.TMPDIR ?? '/tmp',
    GIT_CEILING_DIRECTORIES: `${root}.stasiunai-test`,
  },
});
const limit = setTimeout(() => {
  console.error('Batas 100 detik terlewati, aplikasi uji dihentikan.');
  Bun.spawnSync(['/usr/bin/pkill', '-f', `stasiunai-gate --home=${home} `]);
}, 100_000);
await opened.exited;
clearTimeout(limit);
if (suite) console.log(await Bun.file(report).text().catch(() => 'Laporan tidak dibuat.'));
server.stop(true);
