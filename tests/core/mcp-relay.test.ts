import { afterEach, expect, test } from 'bun:test';
import { createRelay, type Relay } from '../../src/core/mcp/relay.js';
import type { ProcessHandle } from '../../src/platform/contract.js';
import { mockExecResult, mockPlatform, mockProcessHandle, must } from '../platform/mock.js';

interface Listener {
  output: (data: string) => void;
  /** Ends the process and removes its socket, like nc. */
  exit: () => void;
  written: string[];
}

const relays: Relay[] = [];
afterEach(() => { for (const relay of relays.splice(0)) relay.close(); });

/** `works` decides per spawn whether nc can bind its socket; otherwise it reports the error and exits. */
function setup(works: (spawn: number) => boolean, error = 'nc: Operation not permitted\n') {
  const listeners: Listener[] = [];
  let bound: Listener | null = null;
  function spawn(): ProcessHandle {
    let stdout = (_: string) => {};
    let stderr = (_: string) => {};
    let exited = () => {};
    const written: string[] = [];
    const listener: Listener = {
      written,
      output: data => stdout(data),
      exit() { if (bound === listener) bound = null; exited(); },
    };
    listeners.push(listener);
    if (works(listeners.length)) bound = listener;
    else queueMicrotask(() => { if (error) stderr(error); listener.exit(); });
    return mockProcessHandle({
      onOutput(channel, receive) { if (channel === 'stdout') stdout = receive; else stderr = receive; },
      onExit(receive) { exited = () => receive(1, null); },
      async write(data) { written.push(data); },
      async kill() { listener.exit(); },
    });
  }
  const platform = mockPlatform({
    proc: {
      async run(command) {
        if (command === '/bin/rm') bound = null;
        return mockExecResult({ code: command === '/bin/test' && !bound ? 1 : 0 });
      },
      spawn,
    },
  });
  const counts: number[] = [];
  const relay = createRelay(platform, '/tmp/run', 'uji', {
    info: async () => ({}), request: async () => ({}), connections: count => { counts.push(count); },
  });
  relays.push(relay);
  return { relay, listeners, counts };
}
const failure = (work: Promise<unknown>) => work.then(() => 'resolved', (error: Error) => error.message);
const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n';

test('a listener that cannot bind rejects at once with the reason and is not respawned', async () => {
  const { relay, listeners } = setup(() => false);
  const started = Date.now();
  expect(await failure(relay.ready())).toBe('Penghubung MCP tidak bisa disiapkan: nc: Operation not permitted');
  expect(Date.now() - started).toBeLessThan(1000);
  await Bun.sleep(400);
  expect(listeners).toHaveLength(1);
});

test('a listener without error output still gives a clear message', async () => {
  const { relay } = setup(() => false, '');
  expect(await failure(relay.ready())).toBe('Penghubung MCP tidak bisa disiapkan.');
});

test('ready works again after a failed attempt', async () => {
  const { relay, listeners } = setup(spawn => spawn > 1);
  expect(await failure(relay.ready())).toContain('tidak bisa disiapkan');
  expect(await failure(relay.ready())).toBe('resolved');
  expect(listeners).toHaveLength(2);
});

test('a connected agent gets answers while a new listener takes the next one', async () => {
  const { relay, listeners, counts } = setup(() => true);
  await relay.ready();
  const first = must(listeners[0]);
  first.output(ping);
  expect(await failure(relay.ready())).toBe('resolved');
  await Bun.sleep(0);
  expect(listeners).toHaveLength(2);
  expect(JSON.parse(must(first.written[0]))).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  first.exit();
  expect(counts).toEqual([1, 0]);
  await Bun.sleep(50);
  expect(listeners).toHaveLength(2);
});

test('a listener lost without an agent is replaced', async () => {
  const { relay, listeners } = setup(() => true);
  await relay.ready();
  must(listeners[0]).exit();
  await Bun.sleep(50);
  expect(listeners).toHaveLength(2);
});

test('background replacements stop after a few failures', async () => {
  const { relay, listeners } = setup(spawn => spawn === 1);
  await relay.ready();
  must(listeners[0]).output(ping);
  // One direct replacement and three retries after 0, 250 and 500 ms.
  await Bun.sleep(1800);
  expect(listeners).toHaveLength(5);
});

test('closing cancels a pending replacement', async () => {
  const { relay, listeners } = setup(() => true);
  await relay.ready();
  must(listeners[0]).exit();
  relay.close();
  await Bun.sleep(50);
  expect(listeners).toHaveLength(1);
  expect(await failure(relay.ready())).toBe('Sesi MCP ditutup.');
});
