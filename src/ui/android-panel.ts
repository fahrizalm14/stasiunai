import type { AndroidDevice } from '../core/android.js';
import { createAndroidTargets, isVirtual, type AndroidTargets } from '../core/android-targets.js';
import { detectExpo } from '../core/dev-server/detect.js';
import { TINYDROID_ID } from '../core/tinydroid.js';
import type { Platform } from '../platform/contract.js';
import { createAndroidScreen } from './android-screen.js';
import { androidSetting, saveAndroidSetting } from './android-settings.js';
import { createIcon } from './icons.js';
import { createUiButton } from './primitives.js';

interface Options {
  getPlatform(): Platform | null;
  folder(): string;
  project(): string;
  chat(): object;
  show(): void;
  run(): void;
  attach(file: File): Promise<void>;
  draft(text: string): boolean;
  toast(text: string): void;
  /** "Agent uses this device", shown above the screen. */
  agentBar?: HTMLElement;
}

/** What StasiunAI is doing for a device, or why that failed. */
interface Work { id: string; text: string; failed: boolean; retry: () => void }

export function createAndroidPanel(opts: Options) {
  const el = document.createElement('div');
  el.className = 'android-panel';
  const list = document.createElement('div');
  list.className = 'android-list';
  const shortcut = createUiButton({ variant: 'custom', ariaLabel: 'Perangkat Android',
    title: 'Perangkat Android', className: 'topbar-panel-btn android-shortcut', onClick: opts.show });
  shortcut.appendChild(createIcon('smartphone', { size: 16 }));
  shortcut.hidden = true;
  let visible = false;
  let platform: Platform | null = null;
  let android: AndroidTargets | undefined;
  let scan: ReturnType<AndroidTargets['scan']> | undefined;
  let snapshot: Awaited<typeof scan>;
  let timer: ReturnType<typeof setInterval> | undefined;
  let folder = '', project = '', confirm = '', previous = '';
  let busy = false;
  let detected = false;
  let hideScreen = false;
  let work: Work | null = null;
  let starting: Promise<boolean> | undefined;
  const selected = () => androidSetting(opts.project(), 'device');
  const report = (e: unknown) => opts.toast(e instanceof Error ? e.message : 'Gagal mengakses Android.');
  const screen = createAndroidScreen({ report });
  el.append(list, ...(opts.agentBar ? [opts.agentBar] : []), screen.el);

  function refresh() {
    if (!android) throw new Error('Platform belum siap.');
    if (!scan) {
      const current = android;
      scan = current.scan().then(result => {
        if (current === android) { snapshot = result; draw(); }
        return result;
      }).finally(() => { if (current === android) scan = undefined; });
    }
    return scan;
  }

  function poll() {
    if (visible && platform && project && !busy) void refresh().catch(report);
  }

  async function act(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    draw();
    try { await action(); }
    catch (err) { report(err); }
    finally { busy = false; draw(); poll(); }
  }

  function button(label: string, click: () => void) {
    const btn = createUiButton({ label, size: 'sm', onClick: click });
    btn.disabled = busy;
    return btn;
  }

  function note(parent: HTMLElement, text: string) {
    const p = document.createElement('p');
    p.textContent = text;
    parent.append(p);
  }

  function start(d: AndroidDevice) {
    void act(async () => {
      const current = project;
      const { devices } = await refresh();
      if (project !== current || !devices.some(item => item.id === d.id && item.status === 'Mati')) return;
      if (confirm !== d.id && devices.some(item => item.emulator && item.status !== 'Mati')) {
        confirm = d.id;
        return;
      }
      confirm = '';
      android?.start(d.name, () => opts.toast('Emulator gagal dinyalakan.'));
    });
  }

  /** Runs a slow step with its progress in the card. Resolves to false when it failed; the card then offers a retry. */
  async function follow(id: string, retry: () => void, action: (progress: (text: string) => void) => Promise<void>) {
    const current: Work = { id, text: '', failed: false, retry };
    work = current;
    try {
      await action(text => { current.text = text; draw(); });
      if (work === current) work = null;
      return true;
    } catch (err) {
      current.failed = true;
      current.text = err instanceof Error ? err.message : 'Gagal mengakses Android.';
      if (!visible) opts.toast(current.text);
      return false;
    } finally { draw(); poll(); }
  }

  /** One start at a time: the button and "Jalankan" may ask for it together. */
  function startTiny(retry: () => void) {
    const current = android!;
    return starting ??= follow(TINYDROID_ID, retry, async progress => {
      progress('Menyiapkan TinyDroid…');
      await current.startTiny(progress);
    }).finally(() => { starting = undefined; });
  }

  function tinyActions(row: HTMLElement, d: AndroidDevice) {
    if (snapshot?.tiny === 'unavailable') return note(row, 'TinyDroid memerlukan Docker Desktop. Pasang Docker Desktop untuk memakainya.');
    if (d.status === 'Mati') {
      note(row, 'Android ringan untuk Expo Go. Pemakaian pertama mengunduh TinyDroid.');
      const retry = () => void startTiny(retry);
      row.append(button('Nyalakan', retry));
    } else row.append(button('Hentikan', () => void act(() => android!.stopTiny())));
  }

  function card(d: AndroidDevice, chosen: boolean) {
    const row = document.createElement('section');
    row.className = 'android-device';
    const title = document.createElement('strong');
    title.textContent = d.name;
    row.append(title);
    note(row, [d.id === TINYDROID_ID ? 'Docker' : d.emulator ? 'Emulator' : 'USB', d.serial, d.version && 'Android ' + d.version, d.status].filter(Boolean).join(' · '));
    const pick = button(chosen ? 'Terpilih' : 'Pilih', () => {
      saveAndroidSetting(project, 'device', chosen ? '' : d.id);
      confirm = '';
      draw();
    });
    pick.setAttribute('aria-pressed', String(chosen));
    row.append(pick);
    const working = work?.id === d.id ? work : null;
    if (working?.text) {
      note(row, working.text);
      row.lastElementChild?.setAttribute('role', working.failed ? 'alert' : 'status');
      if (!working.failed) return row;
      row.append(button('Coba lagi', working.retry));
    }
    if (d.id === TINYDROID_ID) tinyActions(row, d);
    else if (d.status === 'Mati' && snapshot?.canStart) {
      if (confirm === d.id) {
        note(row, 'Menyalakan emulator kedua memakai banyak RAM dan bisa memperlambat komputer.');
        row.append(button('Tetap nyalakan', () => start(d)), button('Batal', () => { confirm = ''; draw(); }));
      } else row.append(button('Nyalakan', () => start(d)));
    }
    if (d.emulator && d.serial) row.append(button('Hentikan', () => void act(() => android!.stop(d.serial))));
    const usable = d.status === 'Tersambung';
    // "Jalankan" also starts TinyDroid, so nothing has to be prepared by hand.
    if (chosen && (usable || (d.id === TINYDROID_ID && snapshot?.tiny !== 'unavailable'))) row.append(button('Jalankan', opts.run));
    if (chosen && usable) {
      if (isVirtual(d)) row.append(button(hideScreen ? 'Tampilkan layar' : 'Sembunyikan layar', () => { hideScreen = !hideScreen; draw(); }));
      row.append(
        button('Screenshot ke chat', () => void act(async () => {
          const chat = opts.chat();
          const file = await android!.screenshot(d.serial);
          if (chat === opts.chat()) await opts.attach(file);
        })),
        button('Kirim log error ke agen', () => void act(async () => {
          const chat = opts.chat();
          const logs = await android!.logs(d.serial);
          if (chat === opts.chat()) opts.toast(opts.draft(logs) ? 'Periksa log di draf sebelum mengirim.' : 'Draf tidak tersedia.');
        })));
    }
    return row;
  }

  function draw() {
    if (!visible) return;
    const id = selected();
    const target = snapshot?.devices.find(d => d.id === id && d.status === 'Tersambung' && isVirtual(d));
    const current = android;
    screen.show(current && target && project && !hideScreen
      ? { capture: serial => current.screen(serial), run: serial => current.forDevice(serial) } : null, target ?? null);
    const key = JSON.stringify([!!platform, project, id, snapshot, busy, confirm, hideScreen, work]);
    if (previous === key) return;
    previous = key;
    list.replaceChildren();
    if (!project || !platform) return note(list, 'Buka folder proyek lokal untuk menggunakan perangkat Android.');
    if (!snapshot) return note(list, 'Mencari perangkat Android…');
    for (const warning of snapshot.warnings) note(list, warning);
    if (snapshot.devices.length < 2 && !snapshot.warnings.length) note(list, 'Belum ada emulator atau HP yang tersambung lewat USB.');
    if (id && !snapshot.devices.some(d => d.id === id)) {
      note(list, 'Perangkat pilihan tidak ditemukan.');
      list.append(button('Lupakan pilihan', () => { saveAndroidSetting(project, 'device', ''); draw(); }));
    }
    for (const d of snapshot.devices) list.append(card(d, d.id === id));
  }

  function updateShortcut() {
    const mode = androidSetting(project, 'shortcut');
    shortcut.hidden = !project || !platform || (mode ? mode !== 'show' : !detected);
  }
  window.addEventListener('android-settings', updateShortcut);

  function render() {
    const next = opts.getPlatform();
    if (folder === opts.folder() && project === opts.project() && platform === next) return;
    if (platform !== next) {
      platform = next;
      android = next ? createAndroidTargets(next) : undefined;
      snapshot = scan = starting = undefined;
      work = null;
    }
    project = opts.project();
    folder = opts.folder();
    confirm = previous = '';
    detected = false;
    updateShortcut();
    const root = folder;
    if (next && root) void detectExpo(next, root).then(value => {
      if (folder === root && platform === next) { detected = value; updateShortcut(); }
    }).catch(() => {});
    draw();
    poll();
  }

  async function openExpo(port: number) {
    const id = selected();
    if (!id) return;
    const root = opts.folder();
    try {
      const { devices, warnings } = await refresh();
      if (root !== opts.folder() || selected() !== id) return;
      let d = devices.find(item => item.id === id);
      const retry = () => void openExpo(port);
      if (d?.id === TINYDROID_ID && d.status !== 'Tersambung') {
        opts.show();
        if (!await startTiny(retry)) return;
        // A scan that began earlier does not know the new device yet.
        await scan;
        d = (await refresh()).devices.find(item => item.id === id);
        if (root !== opts.folder() || selected() !== id) return;
      }
      if (!d || d.status !== 'Tersambung') {
        opts.show();
        opts.toast(warnings[0] || 'Nyalakan atau sambungkan perangkat pilihan lalu tekan Jalankan.');
        return;
      }
      const current = android!, device = d;
      await follow(id, retry, progress => current.openExpo(device, port, root, progress));
    } catch (err) { report(err); }
  }

  return { el, shortcut, render, openExpo,
    onShow() {
      if (visible) return;
      visible = true;
      render();
      draw();
      poll();
      timer = setInterval(poll, 4000);
    },
    onHide() {
      visible = false;
      confirm = '';
      clearInterval(timer);
      screen.show(null, null);
    },
  };
}
