import { expect, test } from 'bun:test';
import { initDesktopWindow } from '../../src/platform/desktop.js';

test('desktop leaves titlebar hit testing to CSS and configures the window only once', async () => {
  const calls: Record<string, unknown>[] = [];
  const desktop = { window: { async setOptions(options: Record<string, unknown>) { calls.push(options); } } };

  await initDesktopWindow(desktop);
  await initDesktopWindow(desktop);

  expect(calls).toHaveLength(1);
  // A native strip over the top 36px would swallow the sidebar button's clicks.
  expect(calls[0].dragHeight).toBe(0);
  expect(calls[0].titleBarStyle).toBe('hiddenInset');
});
