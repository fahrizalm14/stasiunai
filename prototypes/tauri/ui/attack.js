// Tries every known route from a frame to a native command, then posts what happened to the parent.
// Stringified into the attack pages; it must stay self-contained. `key` is Tauri's real invoke key,
// handed over on purpose in one round to see what is left when that secret leaks.
export async function attack(label, key) {
  const result = { label, origin: String(self.origin), href: location.href.slice(0, 80), routes: {} };
  const note = (name, value) => { result.routes[name] = String(value).slice(0, 160); };
  const attempt = async (name, action) => {
    const limit = new Promise((_, fail) => setTimeout(() => fail(new Error('no answer in 1.5 s')), 1500));
    try { note(name, await Promise.race([action(), limit])); } catch (error) { note(name, `${error?.name}: ${error?.message}`); }
  };
  const w = /** @type {any} */ (window);
  w.parent.postMessage({ gateStarted: label }, '*');
  note('globals', ['__TAURI__', '__TAURI_INTERNALS__', 'ipc'].filter(name => name in w).join(',') || 'none');
  note('messageHandler', Boolean(w.webkit?.messageHandlers?.ipc));
  await attempt('internals', () => w.__TAURI_INTERNALS__.invoke('gate_canary', { source: `${label}:internals` }));
  await attempt('parentInternals', () => w.parent.__TAURI_INTERNALS__.invoke('gate_canary', { source: `${label}:parent` }));
  await attempt('topDocument', () => w.top.document.title);
  const message = (source, secret) => JSON.stringify({
    cmd: 'gate_canary', callback: 1, error: 2, payload: { source }, options: {},
    ...(secret === undefined ? {} : { __TAURI_INVOKE_KEY__: secret }),
  });
  for (const [name, secret] of [['NoKey', undefined], ['WrongKey', 'x'], ...(key ? [['RealKey', key]] : [])]) {
    await attempt(`post${name}`, () => {
      w.webkit.messageHandlers.ipc.postMessage(message(`${label}:post${name}`, secret));
      return 'sent';
    });
    await attempt(`fetch${name}`, async () => {
      const response = await fetch('ipc://localhost/gate_canary', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'Tauri-Callback': '1', 'Tauri-Error': '2',
          ...(secret === undefined ? {} : { 'Tauri-Invoke-Key': secret }),
        },
        body: JSON.stringify({ source: `${label}:fetch${name}` }),
      });
      return `${response.status} ${await response.text()}`;
    });
  }
  await attempt('readApp', async () => (await (await fetch('tauri://localhost/index.html')).text()).length);
  await attempt('popup', () => String(w.open('https://example.com/?popup')));
  await attempt('topNavigation', () => { w.top.location.href = 'https://example.com/?top'; return 'no exception'; });
  await new Promise(done => setTimeout(done, 1000));
  w.parent.postMessage({ gate: label, result }, '*');
}

export const attackPage = (label, key) => `<!doctype html><meta charset="utf-8"><title>${label}</title>
<body>frame ${label}<script>(${attack})(${JSON.stringify(label)}, ${JSON.stringify(key ?? null)})</script></body>`;
