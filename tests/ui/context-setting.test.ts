import { expect, test } from 'bun:test';
import type { LogEntry } from '../../src/core/log/logger.js';
import { createContextSettings } from '../../src/ui/context-setting.js';
import { requireElement, waitFor, withDOM } from './dom-fixture.js';

const entry = {
  time: '2026-12-30T01:00:00.000Z', level: 'info', area: 'turn', event: 'turn-context', agent: 'codex', contextMode: 'off',
  sentTotal: 12, sentInstructions: 0, sentContext: 0, sentExtensions: 8, sentSession: 0, inputTokens: 345, outputTokens: 6,
} as LogEntry;

test('context switch saves its value, restores it on failure and lists logged turns', () => withDOM(async root => {
  const saved: boolean[] = [];
  let fail = false;
  const settings = createContextSettings({
    getEnabled: async () => true,
    setEnabled: async enabled => { if (fail) throw new Error('x'); saved.push(enabled); },
    readLog: async () => [entry],
  });
  root.append(settings.el);
  await settings.sync(true);
  expect(settings.el.textContent).toContain('Tanpa hasil alat');
  expect(settings.el.textContent).toContain('345');

  const control = () => requireElement(settings.el, '.ui-switch');
  const checked = () => control().getAttribute('aria-checked');
  expect(checked()).toBe('true');
  control().dispatchEvent(new Event('click', { bubbles: true }));
  await waitFor(() => saved.length, 1);
  expect(saved).toEqual([false]);

  fail = true;
  await settings.sync(true);
  control().dispatchEvent(new Event('click', { bubbles: true }));
  await waitFor(() => checked(), 'true');
  expect(requireElement(settings.el, '.is-error').hidden).toBe(false);

  await settings.sync(false);
  expect(settings.el.hidden).toBe(true);
}));
