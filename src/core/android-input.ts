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
const MAX_ELEMENTS = 120;
const MAX_TEXT = 1000;
const SYSTEM_UI_PACKAGE = 'com.android.systemui';
const normalizeLabel = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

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

interface ParsedBounds { left: number; top: number; right: number; bottom: number }
interface OpenNode { labelKey: string; bounds: ParsedBounds | null; systemUi: boolean }

const contains = (outer: ParsedBounds, inner: ParsedBounds) =>
  outer.left <= inner.left && outer.top <= inner.top && outer.right >= inner.right && outer.bottom >= inner.bottom;

const near = (a: ScreenElement, b: ScreenElement) => Math.abs(a.x - b.x) <= 8 && Math.abs(a.y - b.y) <= 8;

const elementRank = (el: ScreenElement) => (el.editable ? 2 : el.clickable ? 1 : 0);

/** Elements worth naming to an agent: skip SystemUI chrome, empty containers, and duplicate text. */
export function parseScreen(xml: string): ScreenElement[] {
  const elements: ScreenElement[] = [];
  const stack: OpenNode[] = [];
  const keys: string[] = [];
  for (const match of xml.matchAll(/<(\/)?node(?:\s([^>]*?))?(\/)?>/g)) {
    const [, closing, source = '', selfClosing] = match;
    if (closing) { stack.pop(); continue; }
    const attributes = new Map([...source.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, decode(value)]));
    const get = (key: string) => attributes.get(key) ?? '';
    const boundsRaw = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(get('bounds'))?.slice(1).map(Number);
    const bounds: ParsedBounds | null = boundsRaw
      ? { left: boundsRaw[0], top: boundsRaw[1], right: boundsRaw[2], bottom: boundsRaw[3] }
      : null;
    const type = get('class').split('.').pop() || 'View';
    const editable = /EditText$/.test(type);
    const clickable = get('clickable') === 'true';
    const secret = get('password') === 'true';
    const text = secret ? '(password)' : get('text').trim();
    const desc = get('content-desc').trim();
    const textParts: string[] = [];
    if (text) textParts.push(text);
    if (desc && normalizeLabel(desc) !== normalizeLabel(text)) textParts.push(desc);
    const label = textParts.join(' | ') || get('resource-id').trim();
    const labelKey = normalizeLabel(label);
    const isSystemUi = get('package') === SYSTEM_UI_PACKAGE || stack.some(node => node.systemUi);
    const visible = bounds !== null && bounds.right > bounds.left && bounds.bottom > bounds.top;
    const meaningful = !isSystemUi && visible && (editable || Boolean(label));
    if (meaningful && bounds) {
      const candidate: ScreenElement = {
        label, type, clickable, editable,
        x: Math.max(0, Math.round((bounds.left + bounds.right) / 2)),
        y: Math.max(0, Math.round((bounds.top + bounds.bottom) / 2)),
      };
      const ancestorDup = Boolean(labelKey) && stack.some(node => node.bounds && node.labelKey === labelKey && contains(node.bounds, bounds));
      const sameSpotIndex = labelKey
        ? elements.findIndex((existing, i) => keys[i] === labelKey && near(existing, candidate))
        : -1;
      if (!ancestorDup) {
        if (sameSpotIndex >= 0) {
          if (elementRank(candidate) > elementRank(elements[sameSpotIndex])) {
            elements[sameSpotIndex] = candidate;
          }
        } else if (elements.length < MAX_ELEMENTS) {
          elements.push(candidate);
          keys.push(labelKey);
        }
      }
    }
    if (!selfClosing) stack.push({ labelKey: meaningful ? labelKey : '', bounds: meaningful ? bounds : null, systemUi: isSystemUi });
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
