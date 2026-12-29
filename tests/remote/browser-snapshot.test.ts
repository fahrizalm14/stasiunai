import { expect, test } from 'bun:test';
import { createAgentBrowserControls } from '../../src/ui/agent-browser.js';
import { createBrowserTab } from '../../src/ui/panel-browser.js';
import { createRemoteBrowserSnapshotView, type BrowserSnapshotResult } from '../../src/ui/remote-browser-snapshot.js';
import { requireElement, requireMatch, withDOM, type TestElement } from '../ui/dom-fixture.js';

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const JPEG_BASE64 = btoa(String.fromCharCode(...JPEG_BYTES));

test('renders browser snapshot, handles empty state, enforces 2s cooldown, and cleans up on close', async () => {
  const revoked: string[] = [];
  const cleared: number[] = [];
  const timeouts = new Map<number, () => void>();
  let nextTimer = 1;
  let nextUrl = 1;
  let calls = 0;
  let reply: BrowserSnapshotResult = {
    blob: new Blob([JPEG_BYTES], { type: 'image/jpeg' }),
    title: 'Halaman Lokal',
    takenAt: new Date('2026-12-30T08:15:30').getTime(),
  };

  await withDOM(async () => {
    const view = createRemoteBrowserSnapshotView(async () => {
      calls++;
      return reply;
    });
    const dialog = view.el as unknown as TestElement & { open: boolean; showModal: () => void; close: () => void };
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')); };

    view.open('conv-1');
    await Bun.sleep(0);

    expect(calls).toBe(1);
    expect(dialog.open).toBe(true);
    expect(requireElement(dialog, 'h2').textContent).toBe('Halaman Lokal');
    const img = requireElement<HTMLImageElement>(dialog, '.remote-browser-image');
    expect(img.src).toBe('blob:snap-1');
    expect(requireElement(dialog, '.remote-browser-caption').textContent).toContain('Halaman Lokal');

    const refreshBtn = requireMatch<HTMLButtonElement>(dialog, 'button', el => el.textContent === 'Perbarui');
    expect(refreshBtn.disabled).toBe(true);
    refreshBtn.dispatchEvent(new Event('click'));
    await Bun.sleep(0);
    expect(calls).toBe(1);

    // Fire the 2s cooldown timer and verify an empty page error clears the previous image.
    const [timerId, callback] = [...timeouts.entries()][0]!;
    timeouts.delete(timerId);
    callback();
    expect(refreshBtn.disabled).toBe(false);

    reply = { error: 'Belum ada halaman yang dibuka di chat ini.' };
    refreshBtn.dispatchEvent(new Event('click'));
    await Bun.sleep(0);
    expect(calls).toBe(2);
    expect(revoked).toEqual(['blob:snap-1']);
    expect(requireElement(dialog, '.remote-browser-body').textContent).toBe('Belum ada halaman yang dibuka di chat ini.');

    view.close();
    expect(dialog.open).toBe(false);
    expect(cleared.length).toBeGreaterThan(0);
  }, {
    URL: {
      createObjectURL: () => `blob:snap-${nextUrl++}`,
      revokeObjectURL: (url: string) => { revoked.push(url); },
    },
    window: Object.assign(new EventTarget(), {
      setTimeout: (fn: () => void) => {
        const id = nextTimer++;
        timeouts.set(id, fn);
        return id;
      },
      clearTimeout: (id: number) => {
        cleared.push(id);
        timeouts.delete(id);
      },
    }),
  });
});

test('browserPage is read-only and never creates a history entry for an unseen chat', async () => {
  await withDOM(() => {
    const container = document.createElement('div');
    const tab = createBrowserTab(container);
    const unseen = { id: 'unseen' };
    expect(tab.browserPage(unseen)).toBeNull();
    expect(tab.browserPage(unseen)).toBeNull();
  }, {
    window: Object.assign(new EventTarget(), {
      location: { href: 'http://127.0.0.1/' },
      matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    }),
  });
});

test('agentBrowser.snapshot passes byAgent=false and returns decoded JPEG bytes or null', async () => {
  const calls: Array<{ id: string; byAgent: boolean | undefined }> = [];
  let page: { id: string; alive: boolean; title: string; url: string } | null = {
    id: 'chat-1', alive: true, title: 'App Dev', url: 'http://localhost:5173',
  };
  let fail = false;

  await withDOM(async () => {
    const controls = createAgentBrowserControls({
      getPlatform: () => ({
        agentBrowser: {
          screenshot: async (id: string, byAgent?: boolean) => {
            calls.push({ id, byAgent });
            if (fail) throw new Error('ENOENT');
            return { url: 'http://localhost:5173', value: JPEG_BASE64 };
          },
        },
      }) as never,
      getPanel: () => ({
        agentPage: () => ({ id: 'chat-1', url: () => null, navigate: async () => {} }),
        browserPage: () => page,
        showBrowser: () => {},
      }),
      getActiveConversation: () => null,
      toast: () => {},
    });

    const conv = { title: 'Test' };
    const snap = await controls.snapshot(conv);
    expect(calls).toEqual([{ id: 'chat-1', byAgent: false }]);
    expect(snap?.title).toBe('App Dev');
    expect(snap?.bytes).toEqual(JPEG_BYTES);

    fail = true;
    expect(await controls.snapshot(conv)).toBeNull();

    page = null;
    expect(await controls.snapshot(conv)).toBeNull();
  });
});
