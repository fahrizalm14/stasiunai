// Reference numbers: run the Markdown bench in the installed Chrome with a throwaway profile.
// bun prototypes/tauri/chrome.js   (run build.js first, it fills dist/)
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const built = await Bun.build({ entrypoints: [`${here}ui/bench-page.js`], target: 'browser' });
const script = await built.outputs[0].text();
const html = (await Bun.file(`${here}dist/index.html`).text()).replace(/(<script type="module"[^>]* src=")[^"]+/, '$1./bench-page.js');
const profile = await mkdtemp(`${tmpdir()}/stasiunai-chrome-`);
const { promise, resolve } = Promise.withResolvers();
const server = Bun.serve({
  hostname: 'localhost', port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/result') { resolve(await request.text()); return new Response('ok'); }
    if (pathname === '/') return new Response(html, { headers: { 'Content-Type': 'text/html' } });
    if (pathname === '/bench-page.js') return new Response(script, { headers: { 'Content-Type': 'text/javascript' } });
    const file = Bun.file(`${here}dist${pathname}`);
    return await file.exists() ? new Response(file) : new Response('', { status: 404 });
  },
});
const chrome = Bun.spawn(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--window-size=1200,780', `--app=http://localhost:${server.port}/`],
{ stdout: 'ignore', stderr: 'ignore' });
console.log(await Promise.race([promise, Bun.sleep(60_000).then(() => 'Chrome tidak melapor dalam 60 detik.')]));
chrome.kill();
await chrome.exited;
server.stop(true);
await rm(profile, { recursive: true, force: true });
