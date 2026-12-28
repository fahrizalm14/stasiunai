// Pairing, PIN and locked screens of the phone client, drawn with the desktop gate card.
import { PIN_LENGTH } from '../core/remote/types.js';
import { createBrandMarkSvg } from './icon.js';
import { createUiButton, createUiElement, createUiInput, createUiTextarea } from './primitives.js';

export type RemoteAuthScreen = 'pair' | 'pin' | 'locked';

export interface RemoteAuthView {
  screen: RemoteAuthScreen;
  hostName: string;
  busy: boolean;
  /** A pairing request already waits for approval on the Mac. */
  waiting: boolean;
  /** The page was opened from a scanned QR code. */
  hasQr: boolean;
  pinRemaining?: number | undefined;
  notice?: { text: string; tone: 'info' | 'error' } | null;
}

export interface RemoteAuthHandlers {
  onRequestPairing: (deviceName: string) => void;
  onPairFromText: (value: string, deviceName: string) => void;
  onSubmitPin: (pin: string) => void;
  onForgetDevice: () => void;
  onRetryLocked: () => void;
}

export function defaultDeviceName(userAgent = navigator.userAgent): string {
  if (/iPhone/i.test(userAgent)) return 'iPhone';
  if (/iPad/i.test(userAgent)) return 'iPad';
  if (/Android/i.test(userAgent)) return 'HP Android';
  return 'Browser Remote';
}

function field(label: string, control: HTMLElement, input: HTMLElement, id: string): HTMLElement {
  const wrap = createUiElement('div', 'remote-gate-field');
  const labelEl = document.createElement('label');
  labelEl.className = 'form-label';
  labelEl.htmlFor = id;
  labelEl.textContent = label;
  input.id = id;
  wrap.append(labelEl, control);
  return wrap;
}

function primary(label: string, disabled: boolean): HTMLButtonElement {
  const btn = createUiButton({ label, variant: 'primary', className: 'btn-primary', type: 'submit' });
  btn.disabled = disabled;
  return btn;
}

function form(onSubmit: () => void, ...children: HTMLElement[]): HTMLFormElement {
  const el = document.createElement('form');
  el.className = 'remote-gate-form';
  el.noValidate = true;
  el.append(...children);
  el.addEventListener('submit', event => {
    event.preventDefault();
    onSubmit();
  });
  return el;
}

/** Draw one auth screen into `root`, replacing what was there. */
export function renderRemoteAuth(root: HTMLElement, view: RemoteAuthView, handlers: RemoteAuthHandlers): void {
  const typedName = root.querySelector<HTMLInputElement>('#remote-device-name')?.value;
  const screen = createUiElement('main', 'gate-screen is-remote-client');
  const card = createUiElement('section', 'gate-card');
  const logo = createUiElement('div', 'gate-logo');
  logo.append(createBrandMarkSvg(48));
  const title = createUiElement('h1', 'gate-title', 'StasiunAI');
  const desc = createUiElement('p', 'gate-desc');
  card.append(logo, title, desc);

  if (view.notice) {
    const isError = view.notice.tone === 'error';
    const notice = createUiElement('p', isError ? 'gate-status' : 'gate-status is-info', view.notice.text);
    notice.setAttribute('role', isError ? 'alert' : 'status');
    card.append(notice);
  }

  let focusEl: HTMLElement | null = null;

  if (view.screen === 'pair') {
    desc.textContent = `Hubungkan perangkat ini ke ${view.hostName}. Mac harus menyetujui, lalu Anda memasukkan PIN.`;
    const name = createUiInput({ type: 'text', ariaLabel: 'Nama perangkat ini' });
    name.input.value = typedName ?? defaultDeviceName();
    name.input.maxLength = 60;
    const nameField = field('Nama perangkat ini', name.el, name.input, 'remote-device-name');
    const deviceName = () => name.input.value.trim() || defaultDeviceName();
    if (view.hasQr) {
      card.append(form(() => handlers.onRequestPairing(deviceName()), nameField,
        primary(view.waiting ? 'Menunggu persetujuan di Mac…' : 'Minta pairing ke Mac', view.busy || view.waiting)));
    } else {
      const link = createUiTextarea('ui-textarea');
      link.rows = 3;
      link.placeholder = 'Tempel link pairing atau JSON QR dari Pengaturan → Remote di Mac';
      card.append(form(() => handlers.onPairFromText(link.value, deviceName()), nameField,
        field('Link pairing', link, link, 'remote-pair-link'), primary('Pasangkan perangkat', view.busy)));
    }
  } else if (view.screen === 'pin') {
    desc.textContent = view.pinRemaining !== undefined
      ? `Masukkan PIN ${PIN_LENGTH} digit ${view.hostName}. Sisa percobaan: ${view.pinRemaining}.`
      : `Masukkan PIN ${PIN_LENGTH} digit ${view.hostName} untuk membuka sesi.`;
    const pin = createUiInput({ type: 'password', placeholder: `${PIN_LENGTH} digit angka`, ariaLabel: `PIN ${PIN_LENGTH} digit` });
    pin.input.inputMode = 'numeric';
    pin.input.maxLength = PIN_LENGTH;
    pin.input.autocomplete = 'one-time-code';
    pin.input.classList.add('remote-gate-pin');
    focusEl = pin.input;
    const forget = createUiButton({
      label: 'Hapus pairing perangkat ini', variant: 'ghost', type: 'button', onClick: () => handlers.onForgetDevice(),
    });
    card.append(form(() => handlers.onSubmitPin(pin.input.value.trim()),
      field('PIN', pin.el, pin.input, 'remote-pin'), primary(view.busy ? 'Memeriksa…' : 'Masuk', view.busy)), forget);
  } else {
    title.textContent = 'Perangkat terkunci';
    desc.textContent = 'PIN salah 3 kali berturut-turut. Buka kunci perangkat ini dari Pengaturan → Remote di Mac.';
    card.append(form(() => handlers.onRetryLocked(), primary('Coba lagi setelah dibuka', false)));
  }

  screen.append(card);
  root.replaceChildren(screen);
  if (focusEl) window.setTimeout(() => focusEl?.focus(), 30);
}
