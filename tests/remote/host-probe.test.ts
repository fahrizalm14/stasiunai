import { expect, test } from 'bun:test';
import { probeRemoteHost } from '../../src/core/remote/host-probe.js';
import { renderInstallGate, renderRemoteWaiting } from '../../src/ui/gate.js';
import { withDOM } from '../ui/dom-fixture.js';

const origin = 'https://mac.example';
const health = () => Response.json({ ok: true, service: 'stasiunai-remote', hostId: 'h', hostName: 'Mac' });
const probe = (answers: Array<() => Response | Promise<Response>>, timeoutMs = 1_000) => {
  let calls = 0;
  return probeRemoteHost(origin, {
    timeoutMs, attempts: 3, retryDelayMs: 0,
    fetchFn: async () => answers[Math.min(calls++, answers.length - 1)]!(),
  }).then(result => ({ result, calls }));
};

test('a failed first request and a tunnel error are retried until the Mac answers', async () => {
  const { result, calls } = await probe([() => { throw new TypeError('offline'); }, () => new Response('', { status: 502 }), health]);
  expect(result).toEqual({ status: 'found', host: { hostId: 'h', hostName: 'Mac' } });
  expect(calls).toBe(3);
});

test('a silent Mac is unreachable, not a missing Remote host', async () => {
  const result = await probeRemoteHost(origin, {
    timeoutMs: 5, attempts: 2, retryDelayMs: 0,
    fetchFn: (_url, init) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  expect(result).toEqual({ status: 'unreachable' });
});

test('another web server is absent without a retry', async () => {
  for (const answer of [() => new Response('<html>'), () => new Response('', { status: 404 }), () => Response.json(null)]) {
    expect(await probe([answer])).toEqual({ result: { status: 'absent' }, calls: 1 });
  }
});

test('the phone screens never mention Claude desktop and offer a retry', async () => {
  await withDOM(async root => {
    const target = root as unknown as HTMLElement;
    renderInstallGate(target, { installState: 'unavailable', onInstall: async () => {}, onOpen: async () => {} });
    expect(root.textContent).not.toContain('Claude');
    renderRemoteWaiting(target);
    expect(root.querySelector('button')).toBeNull();
    let retries = 0;
    renderRemoteWaiting(target, () => { retries++; });
    root.querySelector('button')!.dispatchEvent(new Event('click'));
    expect(retries).toBe(1);
  });
});
