// User-driven element picker controller for the native Browser panel.
import { t } from '../core/i18n/index.js';
import { maskSecrets } from '../core/untrusted-text.js';
import type { AgentBrowserApi } from '../platform/agent-browser.js';

interface PickPayload {
  cancelled?: boolean;
  url?: string;
  title?: string;
  tag?: string;
  label?: string;
  text?: string;
  selector?: string;
}

const clean = (value: unknown, max: number) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Format an untrusted element payload into a concise prompt snippet for the chat composer. */
export function formatPickedElement(raw: string): string | null {
  let payload: PickPayload;
  try {
    payload = JSON.parse(raw) as PickPayload;
  } catch {
    return null;
  }
  if (!payload || payload.cancelled) return null;
  const hidden = t('dev_server.prompt.hidden');
  const safe = (value: unknown, max: number) => maskSecrets(clean(value, max), hidden);
  const url = safe(payload.url, 300) || '-';
  const tag = safe(payload.tag, 40) || 'element';
  const label = safe(payload.label, 140);
  const selector = safe(payload.selector, 240);
  const text = safe(payload.text, 220);

  const lines = [
    t('panel.browser.pick_prompt', { url }),
    t('panel.browser.pick_prompt_note'),
    `- Tag: <${tag}>`,
  ];
  if (label) lines.push(`- Label: ${label}`);
  if (selector) lines.push(`- Selector: ${selector}`);
  if (text && text !== label) lines.push(`- Text: ${text}`);
  return lines.join('\n');
}

export interface BrowserPickerOptions {
  getApi: () => AgentBrowserApi | null;
  onPicked: (snippet: string) => void;
  onStateChange: (active: boolean) => void;
  pollMs?: number;
}

export function createBrowserPicker({ getApi, onPicked, onStateChange, pollMs = 200 }: BrowserPickerOptions) {
  let activeTabId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let polling = false;
  let generation = 0;

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function finish() {
    generation += 1;
    clearTimer();
    polling = false;
    if (!activeTabId) return;
    activeTabId = null;
    onStateChange(false);
  }

  function cancel() {
    const id = activeTabId;
    finish();
    if (id) void getApi()?.pickCancel?.(id).catch(() => {});
  }

  function schedulePoll(id: string, gen: number) {
    clearTimer();
    timer = setTimeout(() => {
      void poll(id, gen);
    }, pollMs);
  }

  async function poll(id: string, gen: number) {
    if (gen !== generation || activeTabId !== id || polling) return;
    const api = getApi();
    if (!api?.pickPoll) {
      finish();
      return;
    }
    polling = true;
    try {
      const answer = await api.pickPoll(id);
      if (gen !== generation || activeTabId !== id) return;
      if (answer.value) {
        const snippet = formatPickedElement(answer.value);
        finish();
        if (snippet) onPicked(snippet);
        return;
      }
    } catch {
      if (gen === generation) finish();
      return;
    } finally {
      polling = false;
    }
    if (gen === generation && activeTabId === id) schedulePoll(id, gen);
  }

  async function toggle(tabId: string) {
    if (activeTabId === tabId) {
      cancel();
      return;
    }
    if (activeTabId) cancel();
    const api = getApi();
    if (!api?.pickStart || !api.pickPoll) return;
    const gen = ++generation;
    activeTabId = tabId;
    onStateChange(true);
    try {
      await api.pickStart(tabId);
      if (gen !== generation || activeTabId !== tabId) return;
      schedulePoll(tabId, gen);
    } catch {
      if (gen === generation) finish();
    }
  }

  return {
    isActive: () => activeTabId !== null,
    activeTabId: () => activeTabId,
    toggle,
    cancel,
  };
}
