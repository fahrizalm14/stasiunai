// Input and screen reading for one Android device over adb. Text on the screen is untrusted data.

export interface ScreenElement {
  label: string;
  type: string;
  x: number;
  y: number;
  clickable: boolean;
  editable: boolean;
}

export type DeviceKey = 'back' | 'home' | 'enter' | 'delete' | 'recents';

/** Runs `adb -s <serial> <args>` and returns its output. */
export type DeviceRun = (...args: string[]) => Promise<string>;

const KEYS: Record<DeviceKey, string> = { back: '4', home: '3', enter: '66', delete: '67', recents: '187' };
const MAX_ELEMENTS = 300;
const MAX_TEXT = 1000;

/** `adb shell` joins its arguments into one line for the device's shell, so free text must be quoted. */
export const quoteForDevice = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

function point(...values: number[]) {
  if (values.some(value => !Number.isFinite(value) || value < 0 || value > 20_000)) throw new Error('Titik di layar tidak valid.');
  return values.map(value => String(Math.round(value)));
}

/** adb reports some refusals with exit code 0 and a line of text. */
async function input(run: DeviceRun, ...args: string[]) {
  const output = await run('shell', 'input', ...args);
  if (/error|exception|denied|not allowed|refus|debuggable/i.test(output)) {
    throw new Error('Perangkat menolak masukan ini. ' + output.replace(/\s+/g, ' ').slice(0, 200));
  }
}

export const tap = (run: DeviceRun, x: number, y: number) => input(run, 'tap', ...point(x, y));

export const swipe = (run: DeviceRun, from: { x: number; y: number }, to: { x: number; y: number }, ms = 300) =>
  input(run, 'swipe', ...point(from.x, from.y, to.x, to.y), String(Math.min(5000, Math.max(50, Math.round(ms) || 300))));

export const pressKey = (run: DeviceRun, key: DeviceKey) => {
  if (!Object.hasOwn(KEYS, key)) throw new Error('Tombol tidak dikenal.');
  return input(run, 'keyevent', KEYS[key]);
};

/** `input text` only knows printable ASCII, and turns `%s` into a space. */
export async function typeText(run: DeviceRun, text: string) {
  if (!text || text.length > MAX_TEXT) throw new Error(`Teks harus 1 sampai ${MAX_TEXT} karakter.`);
  if (!/^[\x20-\x7e\n]+$/.test(text)) throw new Error('adb hanya bisa mengetik huruf, angka, dan simbol ASCII.');
  for (const [index, line] of text.split('\n').entries()) {
    if (index) await pressKey(run, 'enter');
    // A slow device loses letters of a long text, so it goes in short parts. A literal "%s" is cut in two, so that it stays what it is.
    for (const part of (line.match(/.{1,8}/g) ?? []).flatMap(piece => piece.split(/(?<=%)(?=s)/))) {
      await input(run, 'text', quoteForDevice(part.replaceAll(' ', '%s')));
    }
  }
}

export async function screenSize(run: DeviceRun) {
  const output = await run('shell', 'wm', 'size');
  const match = /Override size: (\d+)x(\d+)/.exec(output) ?? /Physical size: (\d+)x(\d+)/.exec(output);
  if (!match) throw new Error('Ukuran layar tidak terbaca.');
  return { width: Number(match[1]), height: Number(match[2]) };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(value: string) {
  return value.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w+));/gi, (all, dec?: string, hex?: string, name?: string) => {
    if (name) return ENTITIES[name] ?? all;
    const code = dec ? Number(dec) : parseInt(hex ?? '', 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** Elements worth naming to an agent: those with a label, and those that can be tapped or typed in. */
export function parseScreen(xml: string): ScreenElement[] {
  const elements: ScreenElement[] = [];
  for (const [, source] of xml.matchAll(/<node\s([^>]*)>/g)) {
    const attributes = new Map([...source.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, decode(value)]));
    const get = (key: string) => attributes.get(key) ?? '';
    const bounds = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(get('bounds'))?.slice(1).map(Number);
    if (!bounds) continue;
    const [left, top, right, bottom] = bounds;
    const type = get('class').split('.').pop() || 'View';
    const editable = /EditText$/.test(type);
    const clickable = get('clickable') === 'true';
    const secret = get('password') === 'true';
    const label = [secret ? '(password)' : get('text'), get('content-desc')].filter(Boolean).join(' | ') || get('resource-id');
    if (right <= left || bottom <= top || !(clickable || editable || get('text') || get('content-desc'))) continue;
    elements.push({ label, type, clickable, editable, x: Math.max(0, Math.round((left + right) / 2)), y: Math.max(0, Math.round((top + bottom) / 2)) });
    if (elements.length >= MAX_ELEMENTS) break;
  }
  return elements;
}

export async function readScreen(run: DeviceRun) {
  const output = await run('exec-out', 'uiautomator', 'dump', '/dev/tty');
  const start = output.indexOf('<hierarchy');
  if (start < 0) {
    const reason = output.replace(/\s+/g, ' ').slice(0, 200);
    throw new Error('Isi layar tidak bisa dibaca.' + (reason ? ' ' + reason : ''));
  }
  return parseScreen(output.slice(start));
}
