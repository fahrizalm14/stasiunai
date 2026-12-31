import { expect, test } from 'bun:test';
import type { LogEntry } from '../../src/core/log/logger.js';
import { createContextSettings } from '../../src/ui/context-setting.js';
import { withDOM } from './dom-fixture.js';

const entry = {
  time: '2026-12-30T01:00:00.000Z', level: 'info', area: 'turn', event: 'turn-context', agent: 'codex', contextMode: 'off',
  sentTotal: 12, sentInstructions: 0, sentContext: 0, sentExtensions: 8, sentSession: 0, inputTokens: 345, outputTokens: 6,
} as LogEntry;

test('context settings shows prior logs without a context switch', () => withDOM(async root => {
  const settings = createContextSettings({ readLog: async () => [entry] });
  root.append(settings.el);
  await settings.sync(true);
  expect(settings.el.textContent).toContain('Ringkasan tanpa status kerja');
  expect(settings.el.textContent).toContain('345');
  expect(settings.el.querySelector('.ui-switch')).toBeNull();

  await settings.sync(false);
  expect(settings.el.hidden).toBe(true);
}));
