// Read-only Browser snapshot modal for the paired phone client.
import { createUiButton, createUiElement } from './primitives.js';

export type BrowserSnapshotResult =
  | { blob: Blob; title: string; takenAt: number }
  | { error: string };

const COOLDOWN_MS = 2_000;
const EMPTY_MESSAGE = 'Belum ada halaman yang dibuka di chat ini.';

function formatTimestamp(takenAt: number): string {
  try {
    return new Date(takenAt).toLocaleString('id-ID', {
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      day: 'numeric', month: 'short',
    });
  } catch {
    return '';
  }
}

export function createRemoteBrowserSnapshotView(load: (conversationId: string) => Promise<BrowserSnapshotResult>) {
  const el = createUiElement('dialog', 'remote-artifact remote-browser-modal');
  const header = createUiElement('header', 'remote-diff-header');
  const title = createUiElement('h2');
  title.id = 'remote-browser-title';
  title.textContent = 'Browser chat';
  el.setAttribute('aria-labelledby', title.id);

  const actions = createUiElement('div', 'remote-browser-actions');
  const refreshBtn = createUiButton({ label: 'Perbarui', size: 'sm', icon: 'refresh', onClick: () => void fetchSnapshot() });
  const closeBtn = createUiButton({ label: 'Tutup', size: 'sm', icon: 'x', onClick: close });
  actions.append(refreshBtn, closeBtn);
  header.append(title, actions);

  const body = createUiElement('div', 'remote-artifact-body remote-browser-body');
  el.append(header, body);

  let currentConvId = '';
  let generation = 0;
  let imageUrl: string | undefined;
  let cooldownTimer: number | undefined;
  let loading = false;
  let coolingDown = false;

  function syncRefreshState(): void {
    refreshBtn.disabled = loading || coolingDown || !currentConvId;
  }

  function clearCooldown(): void {
    if (cooldownTimer !== undefined) {
      window.clearTimeout(cooldownTimer);
      cooldownTimer = undefined;
    }
    coolingDown = false;
  }

  function revokeImage(): void {
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = undefined;
  }

  function cleanup(): void {
    generation++;
    loading = false;
    currentConvId = '';
    clearCooldown();
    revokeImage();
    body.replaceChildren();
    syncRefreshState();
  }

  function close(): void {
    cleanup();
    if (el.open) el.close();
  }

  el.addEventListener('close', () => {
    if (!el.open) cleanup();
  });

  function startCooldown(): void {
    clearCooldown();
    coolingDown = true;
    syncRefreshState();
    cooldownTimer = window.setTimeout(() => {
      cooldownTimer = undefined;
      coolingDown = false;
      syncRefreshState();
    }, COOLDOWN_MS);
  }

  async function fetchSnapshot(): Promise<void> {
    if (!currentConvId || loading || coolingDown) return;
    const convId = currentConvId;
    const request = ++generation;
    loading = true;
    syncRefreshState();
    if (!imageUrl) body.textContent = 'Memuat tampilan Browser…';
    try {
      const result = await load(convId);
      if (request !== generation || !el.open) return;
      if ('error' in result) {
        revokeImage();
        title.textContent = 'Browser chat';
        body.textContent = result.error || EMPTY_MESSAGE;
        return;
      }
      revokeImage();
      const pageTitle = result.title || 'Browser chat';
      title.textContent = pageTitle;
      const img = createUiElement('img', 'remote-browser-image');
      img.alt = pageTitle;
      imageUrl = URL.createObjectURL(new Blob([result.blob], { type: 'image/jpeg' }));
      img.src = imageUrl;
      const timeText = formatTimestamp(result.takenAt);
      const caption = createUiElement(
        'p',
        'remote-browser-caption',
        timeText ? `${pageTitle} · Diambil ${timeText}` : pageTitle,
      );
      body.replaceChildren(img, caption);
    } catch {
      if (request === generation && el.open) {
        revokeImage();
        title.textContent = 'Browser chat';
        body.textContent = EMPTY_MESSAGE;
      }
    } finally {
      if (request === generation) {
        loading = false;
        startCooldown();
      }
    }
  }

  function open(conversationId: string): void {
    if (!conversationId) return;
    currentConvId = conversationId;
    title.textContent = 'Browser chat';
    revokeImage();
    clearCooldown();
    body.replaceChildren();
    if (!el.open) el.showModal();
    void fetchSnapshot();
  }

  return { el, open, close };
}
