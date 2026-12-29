import { expect, test } from 'bun:test';
import type { QuitGuard } from '../../src/platform/tauri.js';
import { bindPreventSleep, bindQuitGuard, quitGuard } from '../../src/ui/quit-guard.js';

const idle = { runningCount: 0, hasBackgroundWork: false, queuedCount: 0, hasDirtyFiles: false };

test('quitting asks only when work would be lost, and lists each reason', () => {
  expect(quitGuard(idle)).toBeNull();
  expect(quitGuard({ ...idle, runningCount: 2, hasDirtyFiles: true })?.message)
    .toBe('2 agen masih bekerja dan akan dihentikan.\nPerubahan file yang belum disimpan akan hilang.');
  expect(quitGuard({ ...idle, hasBackgroundWork: true })?.message).toContain('latar belakang');
  expect(quitGuard({ ...idle, queuedCount: 1 })?.message).toContain('antrean');
});

test('the host hears about a change once and again after a failed report', async () => {
  let notify = () => {};
  let running = 0;
  let fail = false;
  const sent: (QuitGuard | null)[] = [];
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
  try {
    bindQuitGuard(listener => { notify = listener; }, () => quitGuard({ ...idle, runningCount: running }), async guard => {
      sent.push(guard);
      if (fail) throw new Error('offline');
    });
  } finally { globalThis.setInterval = realInterval; }
  expect(sent).toEqual([null]);
  notify();
  expect(sent).toHaveLength(1);
  running = 1;
  fail = true;
  notify();
  await Bun.sleep(0);
  fail = false;
  notify();
  notify();
  expect(sent).toHaveLength(3);
  expect(sent[2]?.quit).toBe('Keluar');
});

test('prevent sleep reports transitions once and retries after a failed report', async () => {
  let notify = () => {};
  let active = false;
  let fail = false;
  const sent: boolean[] = [];
  bindPreventSleep(listener => { notify = listener; }, () => active, async value => {
    sent.push(value);
    if (fail) throw new Error('offline');
  });
  expect(sent).toEqual([false]);
  notify();
  expect(sent).toEqual([false]);
  active = true;
  fail = true;
  notify();
  await Bun.sleep(0);
  fail = false;
  notify();
  notify();
  expect(sent).toEqual([false, true, true]);
  active = false;
  notify();
  expect(sent).toEqual([false, true, true, false]);
});
