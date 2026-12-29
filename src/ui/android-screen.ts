// The screen of the chosen device in the panel. TinyDroid brings its own page; an emulator is shown
// through screenshots, with taps, swipes and keys sent back over adb.
import { pressKey, screenSize, swipe, tap, typeText, type DeviceKey, type DeviceRun } from '../core/android-input.js';
import { TINYDROID_ID, TINYDROID_SCREEN } from '../core/tinydroid.js';
import { createUiButton } from './primitives.js';

interface Source {
  capture(serial: string): Promise<string>;
  run(serial: string): DeviceRun;
}

interface Options {
  report(error: unknown): void;
  /** Milliseconds between the end of one picture and the start of the next. */
  pause?: number;
}

const KEYS: Record<string, DeviceKey> = { Enter: 'enter', Backspace: 'delete', Escape: 'back' };
/** The page of TinyDroid cuts off its phone below this width, so it keeps this size and is scaled as a whole. */
const PAGE = { width: 360, height: 720 };
const BUTTONS: [string, DeviceKey][] = [['Kembali', 'back'], ['Beranda', 'home'], ['Aplikasi terakhir', 'recents']];

export function createAndroidScreen({ report, pause = 300 }: Options) {
  const el = document.createElement('div');
  el.className = 'android-screen';
  el.hidden = true;
  let shown = '';
  let stop = () => {};

  function showTinyDroid() {
    const view = document.createElement('div');
    view.className = 'android-screen-view';
    const frame = document.createElement('iframe');
    frame.title = 'Layar TinyDroid';
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    frame.src = TINYDROID_SCREEN;
    frame.style.width = PAGE.width + 'px';
    frame.style.height = PAGE.height + 'px';
    view.append(frame);
    el.append(view);
    const fit = () => {
      const scale = Math.min(1, (el.clientWidth || PAGE.width) / PAGE.width, window.innerHeight * 0.8 / PAGE.height);
      frame.style.transform = `scale(${scale})`;
      view.style.width = PAGE.width * scale + 'px';
      view.style.height = PAGE.height * scale + 'px';
    };
    fit();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    observer.observe(document.documentElement);
    stop = () => observer.disconnect();
  }

  function showEmulator(source: Source, serial: string) {
    const run = source.run(serial);
    let ended = false, size: { width: number; height: number } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined, typing: ReturnType<typeof setTimeout> | undefined;
    let text = '', failed = false, loading = false, again = false;
    let queue = Promise.resolve();
    let from: { x: number; y: number; at: number } | null = null;

    const view = document.createElement('div');
    view.className = 'android-screen-view';
    view.tabIndex = 0;
    view.setAttribute('role', 'application');
    view.setAttribute('aria-label', 'Layar emulator. Klik untuk mengetuk, tarik untuk menggeser, ketik untuk mengisi kolom.');
    const image = document.createElement('img');
    image.alt = '';
    image.draggable = false;
    const status = document.createElement('p');
    status.textContent = 'Memuat layar…';
    view.append(image);

    async function load() {
      if (loading) { again = true; return; }
      loading = true;
      clearTimeout(timer);
      try {
        const data = await source.capture(serial);
        // Read with every picture, because the size changes when the device rotates.
        const natural = await screenSize(run);
        if (ended) return;
        image.src = 'data:image/png;base64,' + data;
        size = natural;
        status.hidden = true;
        failed = false;
      } catch (error) {
        if (ended) return;
        status.hidden = false;
        status.textContent = 'Layar belum bisa dimuat. Mencoba lagi…';
        if (!failed) report(error);
        failed = true;
      } finally {
        loading = false;
        if (!ended) timer = setTimeout(() => void load(), again ? 0 : failed ? 3000 : pause);
        again = false;
      }
    }

    /** One input after the other, so that text arrives in the order it was typed. */
    function send(action: () => Promise<void>) {
      queue = queue.then(async () => {
        if (ended) return;
        try { await action(); } catch (error) { if (!ended) report(error); }
        if (!ended) void load();
      });
    }

    function flush() {
      clearTimeout(typing);
      const value = text;
      text = '';
      if (value) send(() => typeText(run, value));
    }

    function position(event: PointerEvent) {
      const box = image.getBoundingClientRect();
      if (!size || !box.width || !box.height) return null;
      // `wm size` stays upright, the picture does not.
      const turned = (image.naturalWidth > image.naturalHeight) !== (size.width > size.height);
      const [width, height] = turned ? [size.height, size.width] : [size.width, size.height];
      const clamp = (value: number, max: number) => Math.min(max - 1, Math.max(0, value));
      return { x: clamp((event.clientX - box.left) / box.width * width, width), y: clamp((event.clientY - box.top) / box.height * height, height) };
    }

    view.addEventListener('pointerdown', event => {
      if (event.button) return;
      const start = position(event);
      from = start && { ...start, at: Date.now() };
      view.setPointerCapture?.(event.pointerId);
    });
    view.addEventListener('pointerup', event => {
      const start = from, end = position(event);
      from = null;
      if (!start || !end || !size) return;
      flush();
      const time = Date.now() - start.at;
      const moved = Math.hypot(end.x - start.x, end.y - start.y) > size.width * 0.02;
      // A long press is a swipe that stays in place.
      if (moved || time > 500) send(() => swipe(run, start, moved ? end : start, time));
      else send(() => tap(run, end.x, end.y));
    });
    view.addEventListener('pointercancel', () => { from = null; });
    view.addEventListener('keydown', event => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      const key = Object.hasOwn(KEYS, event.key) ? KEYS[event.key] : undefined;
      if (!key && event.key.length !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      if (key) {
        flush();
        send(() => pressKey(run, key));
        return;
      }
      text += event.key;
      clearTimeout(typing);
      typing = setTimeout(flush, 150);
    });

    const keys = document.createElement('div');
    keys.className = 'android-screen-keys';
    for (const [label, key] of BUTTONS) {
      keys.append(createUiButton({ label, size: 'sm', onClick: () => { flush(); send(() => pressKey(run, key)); } }));
    }
    el.append(status, view, keys);
    stop = () => { ended = true; clearTimeout(timer); clearTimeout(typing); };
    void load();
  }

  /** Shows a device, or nothing. The same device stays as it is, so a redraw of the panel does not reload it. */
  function show(source: Source | null, device: { id: string; serial: string } | null) {
    const next = source && device?.serial ? device.id + ' ' + device.serial : '';
    if (next === shown) return;
    shown = next;
    stop();
    stop = () => {};
    el.replaceChildren();
    el.hidden = !next;
    if (!next || !source || !device) return;
    if (device.id === TINYDROID_ID) showTinyDroid();
    else showEmulator(source, device.serial);
  }

  return { el, show };
}
