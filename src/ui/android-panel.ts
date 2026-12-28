import { createAndroid, type AndroidDevice } from '../core/android.js';
import { detectExpo } from '../core/dev-server/detect.js';
import type { Platform } from '../platform/contract.js';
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
}

export function createAndroidPanel(opts: Options) {
  const el = document.createElement('div');
  el.className = 'android-panel';
  const shortcut = createUiButton({ variant: 'custom', ariaLabel: 'Perangkat Android',
    title: 'Perangkat Android', className: 'topbar-panel-btn android-shortcut', onClick: opts.show });
  shortcut.appendChild(createIcon('smartphone', { size: 16 }));
  shortcut.hidden = true;
  let visible = false;
  let platform: Platform | null = null;
  type Android = ReturnType<typeof createAndroid>;
  let android: Android | undefined;
  let scan: ReturnType<Android['scan']> | undefined;
  let snapshot: Awaited<typeof scan>;
  let timer: ReturnType<typeof setInterval> | undefined;
  let folder = '', project = '', confirm = '', previous = '';
  let busy = false;
  let detected = false;
  const selected = () => androidSetting(opts.project(), 'device');
  const report = (e: unknown) => opts.toast(e instanceof Error ? e.message : 'Gagal mengakses Android.');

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

  function card(d: AndroidDevice, chosen: boolean) {
    const row = document.createElement('section');
    row.className = 'android-device';
    const title = document.createElement('strong');
    title.textContent = d.name;
    row.append(title);
    note(row, [d.emulator ? 'Emulator' : 'USB', d.serial, d.version && 'Android ' + d.version, d.status].filter(Boolean).join(' · '));
    const pick = button(chosen ? 'Terpilih' : 'Pilih', () => {
      saveAndroidSetting(project, 'device', chosen ? '' : d.id);
      confirm = '';
      draw();
    });
    pick.setAttribute('aria-pressed', String(chosen));
    row.append(pick);
    if (d.status === 'Mati' && snapshot?.canStart) {
      if (confirm === d.id) {
        note(row, 'Menyalakan emulator kedua memakai banyak RAM dan bisa memperlambat komputer.');
        row.append(button('Tetap nyalakan', () => start(d)), button('Batal', () => { confirm = ''; draw(); }));
      } else row.append(button('Nyalakan', () => start(d)));
    }
    if (d.emulator && d.serial) row.append(button('Hentikan', () => void act(() => android!.stop(d.serial))));
    if (chosen && d.status === 'Tersambung') {
      row.append(button('Jalankan', opts.run),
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
    const key = JSON.stringify([!!platform, project, id, snapshot, busy, confirm]);
    if (previous === key) return;
    previous = key;
    el.replaceChildren();
    if (!project || !platform) return note(el, 'Buka folder proyek lokal untuk menggunakan perangkat Android.');
    if (!snapshot) return note(el, 'Mencari perangkat Android…');
    for (const warning of snapshot.warnings) note(el, warning);
    if (!snapshot.devices.length && !snapshot.warnings.length) note(el, 'Belum ada emulator atau HP yang tersambung lewat USB.');
    if (id && !snapshot.devices.some(d => d.id === id)) {
      note(el, 'Perangkat pilihan tidak ditemukan.');
      el.append(button('Lupakan pilihan', () => { saveAndroidSetting(project, 'device', ''); draw(); }));
    }
    for (const d of snapshot.devices) el.append(card(d, d.id === id));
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
      android = next ? createAndroid(next) : undefined;
      snapshot = scan = undefined;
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
      const d = devices.find(item => item.id === id);
      if (!d || d.status !== 'Tersambung') {
        opts.show();
        opts.toast(warnings[0] || 'Nyalakan atau sambungkan perangkat pilihan lalu tekan Jalankan.');
        return;
      }
      await android!.openExpo(d.serial, port);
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
    onHide() { visible = false; confirm = ''; clearInterval(timer); },
  };
}
