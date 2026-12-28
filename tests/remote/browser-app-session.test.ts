import { expect, test } from 'bun:test';
import { mountRemoteBrowserApp } from '../../src/ui/remote-browser-app.js';
import { deviceStorageKey, sessionStorageKey } from '../../src/ui/remote-browser-storage.js';
import { requireMatch, withDOM, type TestElement } from '../ui/dom-fixture.js';

/** A few event loop turns, enough for the fake responses to be read. */
const settle = async () => { for (let i = 0; i < 5; i++) await Bun.sleep(0); };

function fakeStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

class FakeSocket extends EventTarget {
  close(): void {}
}

interface Phone {
  root: TestElement;
  sockets: FakeSocket[];
  /** Answer of the Mac to every request from now on. */
  refuse: (status: number, code: string) => void;
  /** Everything that could start a reconnect: network back, page visible, and any timer left behind. */
  wake: () => Promise<void>;
}

async function withPhone(task: (phone: Phone) => Promise<void>): Promise<void> {
  const origin = 'https://mac.example';
  const sockets: FakeSocket[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  let refusal: { status: number; code: string } | null = null;
  const setTimer = (run: () => void) => { timers.set(nextTimer, run); return nextTimer++; };
  const clearTimer = (id: number) => { timers.delete(id); };
  const fakeWindow = Object.assign(new EventTarget(), {
    location: { origin, hash: '', pathname: '/', search: '', href: `${origin}/` },
    localStorage: fakeStorage({ [deviceStorageKey(origin)]: JSON.stringify({ deviceId: 'hp', deviceToken: 'd' }) }),
    sessionStorage: fakeStorage({ [sessionStorageKey(origin)]: 's' }),
    setTimeout: setTimer, clearTimeout: clearTimer,
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
  });
  const fetchFake = async (input: string) => {
    if (refusal) return Response.json({ code: refusal.code, message: 'Ditolak.' }, { status: refusal.status });
    if (String(input).endsWith('/remote/ws-ticket')) return Response.json({ ticket: 't' });
    return Response.json({
      host: { name: 'Mac' },
      workspace: { projects: [], conversations: [], cliStatus: {}, settings: { defaultAgent: 'claude', defaultCwd: '/tmp', hostName: 'Mac' } },
    });
  };
  await withDOM(async root => {
    Object.assign(document, { visibilityState: 'visible', body: document.createElement('div') });
    mountRemoteBrowserApp(root);
    await settle();
    expect(sockets).toHaveLength(1);
    sockets[0]!.dispatchEvent(new Event('open'));
    await task({
      root, sockets,
      refuse: (status, code) => { refusal = { status, code }; },
      async wake() {
        refusal = null;
        // Timers first: running them after the events would also fire the new attempt's own timeout.
        const left = [...timers.values()];
        timers.clear();
        for (const run of left) run();
        await settle();
        fakeWindow.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
        await settle();
      },
    });
  }, {
    window: fakeWindow, fetch: fetchFake,
    WebSocket: class extends FakeSocket { constructor() { super(); sockets.push(this); } },
  });
}

test('pressing disconnect ends the connection for good', () => withPhone(async phone => {
  requireMatch(phone.root, 'button', el => el.getAttribute('aria-label') === 'Putuskan koneksi').dispatchEvent(new Event('click'));
  await settle();
  await phone.wake();
  expect(phone.sockets).toHaveLength(1);
}));

for (const [name, status, code] of [['locked', 423, 'DEVICE_LOCKED'], ['revoked', 403, 'DEVICE_REVOKED']] as const) {
  test(`a ${name} device does not reconnect after the Mac closes its session`, () => withPhone(async phone => {
    phone.refuse(status, code);
    phone.sockets[0]!.dispatchEvent(new CloseEvent('close', { code: 4001 }));
    await settle();
    await phone.wake();
    expect(phone.sockets).toHaveLength(1);
  }));
}

test('an ordinary drop does reconnect, so the checks above mean something', () => withPhone(async phone => {
  phone.sockets[0]!.dispatchEvent(new CloseEvent('close', { code: 1006 }));
  await phone.wake();
  expect(phone.sockets.length).toBeGreaterThan(1);
}));
