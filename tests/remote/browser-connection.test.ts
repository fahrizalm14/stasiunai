import { afterEach, describe, expect, test } from 'bun:test';
import { createRemoteClient } from '../../src/core/remote/client.js';
import {
  createRemoteConnection, OFFLINE_GRACE_MS, SILENCE_LIMIT_MS, type RemoteConnection,
} from '../../src/ui/remote-browser-connection.js';

const realWebSocket = globalThis.WebSocket;
afterEach(() => { globalThis.WebSocket = realWebSocket; });

/** Lets pending promises settle without waiting for real time. */
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function fakeClock() {
  let now = 1_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    setTimer(run: () => void, ms: number) {
      timers.set(nextId, { at: now + ms, run });
      return nextId++;
    },
    clearTimer(id: unknown) { timers.delete(id as number); },
    pending: () => timers.size,
    /** Time passes while the phone is frozen: no timer runs. */
    freeze(ms: number) { now += ms; },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].run();
        await settle();
      }
      now = end;
    },
  };
}

class FakeSocket extends EventTarget {
  closed = false;
  open() { this.dispatchEvent(new Event('open')); }
  receive(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
  /** The close event arrives; `close()` alone does not raise it, like a socket on a dead network. */
  dropped(code = 1006) { this.dispatchEvent(new CloseEvent('close', { code })); }
  close() { this.closed = true; }
}

/** The real client and connection module over a fake network, clock and page. */
function fixture() {
  const clock = fakeClock();
  const page = new EventTarget();
  const network = new EventTarget();
  const sockets: FakeSocket[] = [];
  const statuses: RemoteConnection[] = [];
  const events: unknown[] = [];
  const requests: string[] = [];
  const net = { visible: true, ticket: async (): Promise<Response> => Response.json({ ticket: 't' }) };
  let sessionClosed = 0;
  globalThis.WebSocket = class extends FakeSocket {
    constructor() { super(); sockets.push(this); }
  } as unknown as typeof WebSocket;
  const client = createRemoteClient({
    hostUrl: 'https://mac.example',
    fetchImpl: (async (url: string) => { requests.push(url); return net.ticket(); }) as unknown as typeof fetch,
  });
  const live = createRemoteConnection({
    open: async hooks => (await client.connectBrowserWebSocket(hooks)).ok,
    close: () => client.disconnectWebSocket(),
    onStatus: status => statuses.push(status),
    onEvent: event => events.push(event),
    onSessionClosed: () => { sessionClosed += 1; },
    onVisible: () => {},
    environment: { ...clock, isVisible: () => net.visible, page, network },
  });
  return {
    clock, live, sockets, statuses, events, requests, net,
    sessionClosed: () => sessionClosed,
    openSockets: () => sockets.filter(socket => !socket.closed).length,
    async show(visible: boolean) {
      net.visible = visible;
      page.dispatchEvent(new Event('visibilitychange'));
      await settle();
    },
    async networkBack() { network.dispatchEvent(new Event('online')); await settle(); },
    async online() {
      live.start();
      await settle();
      sockets.at(-1)!.open();
      sockets.at(-1)!.receive({ type: 'heartbeat' });
    },
  };
}

describe('Phone connection', () => {
  test('heartbeats keep the socket and leave event order alone', async () => {
    const f = fixture();
    await f.online();
    const event = (seq: number) => ({ turnId: 't1', seq, at: seq, payload: { n: seq } });
    f.sockets[0]!.receive(event(1));
    for (let i = 0; i < 10; i++) {
      await f.clock.advance(20_000);
      f.sockets[0]!.receive({ type: 'heartbeat' });
    }
    f.sockets[0]!.receive(event(1));
    f.sockets[0]!.receive(event(2));
    expect(f.events).toEqual([event(1), event(2)]);
    expect(f.sockets).toHaveLength(1);
    expect(f.statuses).toEqual(['online']);
  });

  test('a silent socket is replaced, but only once this Mac has sent a heartbeat', async () => {
    const f = fixture();
    await f.online();
    await f.clock.advance(SILENCE_LIMIT_MS - 1);
    expect(f.sockets).toHaveLength(1);
    await f.clock.advance(1);
    expect(f.sockets).toHaveLength(2);
    expect(f.sockets[0]!.closed).toBe(true);

    const old = fixture();
    old.live.start();
    await settle();
    old.sockets[0]!.open();
    old.sockets[0]!.receive({ type: 'ready' });
    await old.clock.advance(600_000);
    expect(old.sockets).toHaveLength(1);
    expect(old.statuses).toEqual(['online']);
  });

  test('a visible page replaces a stale socket at once and keeps a fresh one', async () => {
    const f = fixture();
    await f.online();
    await f.show(false);
    f.clock.freeze(20_000);
    await f.show(true);
    expect(f.sockets).toHaveLength(1);
    await f.show(false);
    f.clock.freeze(10_000);
    await f.show(true);
    expect(f.sockets).toHaveLength(2);
    expect(f.openSockets()).toBe(1);
  });

  test('a hidden page does not reconnect on its own', async () => {
    const f = fixture();
    await f.online();
    await f.show(false);
    await f.clock.advance(300_000);
    expect(f.sockets).toHaveLength(1);
  });

  test('the network coming back skips the retry delay', async () => {
    const f = fixture();
    await f.online();
    f.net.ticket = async () => { throw new TypeError('offline'); };
    f.sockets[0]!.dropped();
    await f.clock.advance(60_000);
    expect(f.statuses).toEqual(['online', 'reconnecting', 'offline']);
    f.net.ticket = async () => Response.json({ ticket: 't' });
    await f.networkBack();
    expect(f.sockets).toHaveLength(2);
    f.sockets[1]!.open();
    expect(f.statuses.at(-1)).toBe('online');
    await f.clock.advance(20_000);
    expect(f.sockets).toHaveLength(2);
  });

  test('a late close of the old socket does not touch the new one', async () => {
    const f = fixture();
    await f.online();
    await f.clock.advance(SILENCE_LIMIT_MS);
    f.sockets[1]!.open();
    const before = [...f.statuses];
    f.sockets[0]!.dropped();
    f.sockets[0]!.receive({ type: 'ready' });
    await f.clock.advance(20_000);
    expect(f.statuses).toEqual(before);
    expect(f.events).toEqual([]);
    expect(f.sockets).toHaveLength(2);
  });

  test('overlapping attempts end with one socket', async () => {
    const f = fixture();
    await f.online();
    const waiting: ((res: Response) => void)[] = [];
    f.net.ticket = () => new Promise(resolve => waiting.push(resolve));
    f.sockets[0]!.dropped();
    await f.clock.advance(1_000);
    await f.networkBack();
    expect(waiting).toHaveLength(1);
    f.clock.freeze(6_000);
    await f.networkBack();
    expect(waiting).toHaveLength(2);
    for (const resolve of waiting) resolve(Response.json({ ticket: 't' }));
    await settle();
    expect(f.sockets).toHaveLength(2);
  });

  test('a short drop never shows offline; a long one does after the grace period', async () => {
    const f = fixture();
    await f.online();
    f.sockets[0]!.dropped();
    await f.clock.advance(1_000);
    f.sockets[1]!.open();
    await f.clock.advance(20_000);
    expect(f.statuses).toEqual(['online', 'reconnecting', 'online']);
    f.sockets[1]!.dropped();
    await f.clock.advance(OFFLINE_GRACE_MS - 1);
    expect(f.statuses.at(-1)).toBe('reconnecting');
    await f.clock.advance(1);
    expect(f.statuses.at(-1)).toBe('offline');
  });

  test('stopping removes every timer and listener, even with a ticket on its way', async () => {
    const f = fixture();
    await f.online();
    let answer!: (res: Response) => void;
    f.net.ticket = () => new Promise(resolve => { answer = resolve; });
    f.sockets[0]!.dropped();
    await f.clock.advance(1_000);
    f.live.stop();
    answer(Response.json({ ticket: 't' }));
    await settle();
    const asked = f.requests.length;
    expect(f.clock.pending()).toBe(0);
    await f.networkBack();
    await f.show(true);
    await f.clock.advance(120_000);
    expect(f.sockets).toHaveLength(1);
    expect(f.requests).toHaveLength(asked);
  });

  test('a session closed by the Mac is reported and can be stopped before any retry', async () => {
    const f = fixture();
    await f.online();
    f.sockets[0]!.dropped(4001);
    expect(f.sessionClosed()).toBe(1);
    f.live.stop();
    await f.clock.advance(120_000);
    expect(f.sockets).toHaveLength(1);
  });
});
