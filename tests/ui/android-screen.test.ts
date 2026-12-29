import { expect, test } from 'bun:test';
import { createAndroidScreen } from '../../src/ui/android-screen.js';
import { TINYDROID_SCREEN } from '../../src/core/tinydroid.js';
import { waitFor, withDOM } from './dom-fixture.js';

test('an emulator is tapped, swiped and typed into in device pixels', () => withDOM(async root => {
  const calls: string[] = [];
  const screen = createAndroidScreen({ report: error => { throw error; }, pause: 10_000 });
  root.append(screen.el);
  const source = { capture: async () => 'iVBORw0KGgo=', run: () => async (...args: string[]) => {
    if (args.includes('wm')) return 'Physical size: 720x1280';
    calls.push(args.slice(2).join(' '));
    return '';
  } };
  screen.show(source, { id: 'avd:Pixel', serial: 'emulator-5554' });
  const view = screen.el.querySelector('.android-screen-view') as HTMLElement;
  const image = view.querySelector('img') as HTMLImageElement;
  await waitFor(() => Boolean(image.src), true);
  image.getBoundingClientRect = () => ({ left: 10, top: 20, width: 360, height: 640 }) as DOMRect;
  const send = (type: string, init: object) => view.dispatchEvent(Object.assign(new Event(type), init));
  const pointer = (type: string, clientX: number, clientY: number) => send(type, { button: 0, pointerId: 1, clientX, clientY });
  pointer('pointerdown', 110, 120); pointer('pointerup', 110, 120);
  pointer('pointerdown', 110, 420); pointer('pointerup', 110, 120);
  for (const key of ['h', 'i', 'Shift', 'Enter']) send('keydown', { key });
  send('keydown', { key: 'c', metaKey: true });
  await waitFor(() => calls.length, 4);
  expect(calls[0]).toBe('tap 200 200');
  expect(calls[1]).toStartWith('swipe 200 800 200 200 ');
  expect(calls.slice(2)).toEqual(["text 'hi'", 'keyevent 66']);
  screen.show(source, { id: 'avd:Pixel', serial: 'emulator-5554' });
  expect(screen.el.querySelector('.android-screen-view')).toBe(view);
  screen.show(source, { id: 'tinydroid', serial: 'localhost:18455' });
  expect(screen.el.querySelector('iframe')?.getAttribute('src') ?? (screen.el.querySelector('iframe') as HTMLIFrameElement).src).toBe(TINYDROID_SCREEN);
  screen.show(null, null);
  expect(screen.el.hidden).toBe(true);
  expect(screen.el.children).toHaveLength(0);
}));
