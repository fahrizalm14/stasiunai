import { expect, test } from 'bun:test';
import { parseScreen, pressKey, readScreen, screenSize, swipe, tap, typeText, type DeviceKey } from '../../src/core/android-input.js';

function recorder(output = '') {
  const calls: string[][] = [];
  return { calls, run: async (...args: string[]) => { calls.push(args); return output; } };
}

test('typed text is quoted for the device shell and keeps spaces, quotes and "%s"', async () => {
  const { calls, run } = recorder();
  await typeText(run, "it's 5%s; rm -rf /\nok");
  expect(calls.map(args => args.slice(2))).toEqual([
    ['text', "'it'\\''s%s5%'"], ['text', "'s'"], ['text', "';%srm%s-rf'"], ['text', "'%s/'"], ['keyevent', '66'], ['text', "'ok'"],
  ]);
  await expect(typeText(run, 'é')).rejects.toThrow('ASCII');
  await expect(typeText(run, '')).rejects.toThrow('karakter');
  expect(calls).toHaveLength(6);
});

test('invalid positions and keys never reach the device', async () => {
  const { calls, run } = recorder();
  await expect((async () => tap(run, NaN, 1))()).rejects.toThrow('Titik');
  await expect((async () => tap(run, -1, 1))()).rejects.toThrow('Titik');
  await expect((async () => pressKey(run, 'toString' as DeviceKey))()).rejects.toThrow('Tombol');
  expect(calls).toHaveLength(0);
  await tap(run, 10.4, 20.6);
  await swipe(run, { x: 1, y: 2 }, { x: 3, y: 4 }, NaN);
  expect(calls).toEqual([['shell', 'input', 'tap', '10', '21'], ['shell', 'input', 'swipe', '1', '2', '3', '4', '300']]);
});

test('the screen is read as labelled elements without password contents', async () => {
  const xml = 'noise<?xml version="1.0"?><hierarchy rotation="0">'
    + '<node text="" class="android.widget.FrameLayout" clickable="false" password="false" bounds="[0,0][100,200]">'
    + '<node text="A &amp; &#66;" class="android.widget.Button" clickable="true" password="false" bounds="[10,20][30,40]" />'
    + '<node text="hunter2" class="android.widget.EditText" clickable="true" password="true" bounds="[0,50][100,70]" />'
    + '<node text="hidden" class="android.widget.TextView" clickable="false" password="false" bounds="[0,0][0,0]" /></node></hierarchy>';
  expect(await readScreen(recorder(xml).run)).toEqual([
    { label: 'A & B', type: 'Button', clickable: true, editable: false, x: 20, y: 30 },
    { label: '(password)', type: 'EditText', clickable: true, editable: true, x: 50, y: 60 },
  ]);
  expect(parseScreen('')).toEqual([]);
  await expect(readScreen(recorder('ERROR: no idle').run)).rejects.toThrow('no idle');
  expect(await screenSize(recorder('Physical size: 1080x1920\nOverride size: 720x1280').run)).toEqual({ width: 720, height: 1280 });
});
