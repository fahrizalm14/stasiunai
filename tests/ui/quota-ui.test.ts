import { expect, test } from 'bun:test';
import { createComposer } from '../../src/ui/composer.js';
import { openModelMenu } from '../../src/ui/model-menu.js';
import { createPopover } from '../../src/ui/popover.js';
import { openQuotaPopover } from '../../src/ui/quota-popover.js';
import { createSidebar } from '../../src/ui/sidebar.js';
import { createStore, type AppState } from '../../src/ui/state.js';
import type { QuotaSnapshot } from '../../src/core/quota.js';
import { requireElement, withDOM } from './dom-fixture.js';
import { conversationFixture, partial, type DeepPartial } from './partial-fixtures.js';

const NOW = Date.parse('2026-12-15T05:00:00.000Z');

function sampleQuotaSnapshot(overrides: DeepPartial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    data: {
      claude: {
        agent: 'claude',
        updatedAt: new Date(NOW - 3 * 60_000).toISOString(),
        groups: [
          {
            label: 'Claude',
            windows: [
              { kind: '5h', remaining: 0.85, resetsAt: new Date(NOW + 2 * 3600_000).toISOString(), status: 'allowed' },
              { kind: 'week', remaining: 0.15, resetsAt: new Date(NOW + 48 * 3600_000).toISOString(), status: 'allowed' },
            ],
          },
        ],
      },
      codex: {
        agent: 'codex',
        updatedAt: new Date(NOW - 10 * 60_000).toISOString(),
        groups: [
          {
            label: 'Codex',
            windows: [
              { kind: '5h', remaining: 0, resetsAt: new Date(NOW + 3600_000).toISOString(), status: 'blocked' },
              { kind: 'week', remaining: 0.8, resetsAt: new Date(NOW + 72 * 3600_000).toISOString(), status: 'allowed' },
            ],
          },
        ],
      },
      agy: {
        agent: 'agy',
        updatedAt: new Date(NOW - 60_000).toISOString(),
        groups: [
          {
            label: 'Gemini',
            windows: [
              { kind: '5h', remaining: 0.69, resetsAt: new Date(NOW + 3600_000).toISOString(), status: 'allowed' },
              { kind: 'week', remaining: 0.25, resetsAt: new Date(NOW + 96 * 3600_000).toISOString(), status: 'allowed' },
            ],
          },
          {
            label: 'Claude & GPT',
            windows: [
              { kind: '5h', remaining: 0.12, resetsAt: null, status: 'allowed' },
              { kind: 'week', remaining: 0.31, resetsAt: null, status: 'allowed' },
            ],
          },
        ],
      },
      ...(overrides.data ?? {}),
    },
    loading: { claude: false, codex: false, agy: false, ...(overrides.loading ?? {}) },
    exhausted: { claude: false, codex: false, agy: false, ...(overrides.exhausted ?? {}) },
  } as QuotaSnapshot;
}

test('quota popover renders all 3 agents, warning bar below 20%, danger bar at 0%, and refresh action', () => withDOM((root) => {
  const anchor = document.createElement('button');
  root.append(anchor);
  const popover = createPopover(root);
  let refreshed = 0;

  openQuotaPopover(popover, {
    anchor,
    getSnapshot: () => sampleQuotaSnapshot(),
    onRefresh: () => { refreshed += 1; },
    now: () => NOW,
  });

  const sections = root.querySelectorAll('.quota-agent-section');
  expect(sections).toHaveLength(3);
  expect(sections.map((el) => el.dataset.agent)).toEqual(['claude', 'codex', 'agy']);
  expect(popover.panel.textContent).toContain('Claude Code');
  expect(popover.panel.textContent).toContain('Codex');
  expect(popover.panel.textContent).toContain('Antigravity');
  expect(popover.panel.textContent).toContain('Gemini');
  expect(popover.panel.textContent).toContain('Claude & GPT');
  expect(popover.panel.textContent).toContain('diperbarui 3 mnt lalu');

  const bars = root.querySelectorAll('.quota-bar');
  expect(bars.length).toBeGreaterThanOrEqual(8);
  expect(bars.every((bar) => bar.getAttribute('role') === 'meter')).toBe(true);

  const warningBars = bars.filter((bar) => bar.className.includes('is-warning'));
  expect(warningBars.length).toBe(2); // Claude 15% + Agy Claude & GPT 12%
  expect(warningBars.map((b) => b.getAttribute('aria-valuenow'))).toEqual(['15', '12']);

  const dangerBars = bars.filter((bar) => bar.className.includes('is-danger'));
  expect(dangerBars.length).toBe(1); // Codex 0% blocked
  expect(dangerBars[0].getAttribute('aria-valuenow')).toBe('0');

  const refreshBtn = requireElement(root, '.quota-refresh-btn');
  refreshBtn.dispatchEvent(new Event('click'));
  expect(refreshed).toBe(1);
}));

test('quota popover shows "Kuota belum diketahui" when data is null', () => withDOM((root) => {
  const anchor = document.createElement('button');
  root.append(anchor);
  const popover = createPopover(root);

  openQuotaPopover(popover, {
    anchor,
    getSnapshot: () => ({
      data: { claude: null, codex: null, agy: null },
      loading: { claude: false, codex: false, agy: false },
      exhausted: { claude: false, codex: false, agy: false },
    }),
    now: () => NOW,
  });

  const empties = root.querySelectorAll('.quota-empty');
  expect(empties).toHaveLength(3);
  expect(empties.every((el) => el.textContent === 'Kuota belum diketahui')).toBe(true);
}));

test('model menu renders 5h thin quota bar, selects matching Antigravity group, and falls back when empty', () => withDOM((root) => {
  const anchor = document.createElement('button');
  root.append(anchor);
  const popover = createPopover(root);

  const state = partial<AppState>({
    modelsByAgent: {
      claude: [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }],
      codex: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['medium'] }],
      agy: [
        { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon', efforts: ['medium'] },
        { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', efforts: [] },
      ],
    },
    loadingModels: { claude: false, codex: false, agy: false },
    modelErrors: { claude: false, codex: false, agy: false },
    missingClis: { claude: false, codex: false, agy: false },
  });
  const conv = conversationFixture({ activeAgent: 'agy', activeModel: 'claude-sonnet-4-5', activeEffort: 'medium' });

  openModelMenu(popover, {
    anchor,
    state,
    conv,
    getQuota: () => sampleQuotaSnapshot({ data: { codex: null } }),
    onSelectModel: () => {},
  });

  const quotaTexts = root.querySelectorAll('.model-quota-text').map((el) => el.textContent);
  // The compact summary shows the lowest window (weekly 15%) instead of always the 5-hour one.
  expect(quotaTexts[0]).toContain('sisa 15%');
  expect(quotaTexts[1]).toBe('Kuota belum diketahui');
  // Active Antigravity model is Claude Sonnet 4.5 -> uses Claude & GPT group (12% remaining)
  expect(quotaTexts[2]).toBe('sisa 12%');

  const thinBars = root.querySelectorAll('.quota-bar');
  expect(thinBars).toHaveLength(2);
  expect(thinBars[1].className).toContain('is-thin');
  expect(thinBars[1].className).toContain('is-warning');
}));

test('composer model pill shows "Kuota habis" badge when agent limit is rejected/blocked', () => withDOM((root) => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const conv = store.getActiveConversation();
  conv.activeAgent = 'claude';
  conv.activeModel = 'sonnet';

  let exhausted = false;
  const composerEl = document.createElement('div');
  root.append(composerEl);
  const composer = createComposer(composerEl, {
    onSend: () => true,
    onStop: () => {},
    getQuota: () => ({
      data: { claude: null, codex: null, agy: null },
      loading: { claude: false, codex: false, agy: false },
      exhausted: { claude: exhausted, codex: false, agy: false },
    }),
  });

  composer.render(store.state, conv);
  const badge = requireElement(composerEl, '.pill-quota-badge');
  expect(badge.hidden).toBe(true);

  exhausted = true;
  composer.render(store.state, conv);
  expect(badge.hidden).toBe(false);
  expect(badge.textContent).toBe('Kuota habis');
}));

test('sidebar footer includes Kuota button next to Pengaturan and invokes onOpenQuota', () => withDOM((root) => {
  const sidebarEl = document.createElement('aside');
  root.append(sidebarEl);
  const opened: { anchor: HTMLElement | null } = { anchor: null };

  const sidebar = createSidebar(sidebarEl, {
    onNewChat: () => {},
    onSelectConversation: () => {},
    onRenameConversation: () => {},
    onTogglePin: () => {},
    onArchiveConversation: () => {},
    onNewProject: () => {},
    onEditProject: () => {},
    onArchiveProject: () => {},
    onOpenMenu: () => {},
    onOpenSettings: () => {},
    onOpenQuota: (anchor) => { opened.anchor = anchor; },
  });

  const store = createStore();
  sidebar.render(store.state);

  const quotaBtn = requireElement(sidebarEl, '.btn-quota');
  expect(quotaBtn).not.toBeNull();
  expect(quotaBtn.getAttribute('aria-label')).toBe('Kuota: Kuota belum diketahui');
  expect(sidebarEl.querySelector('.btn-theme')).toBeNull();
  expect(sidebarEl.querySelector('.btn-memory')).toBeNull();
  expect(requireElement(quotaBtn, '.quota-text').textContent).toBe('–');
  quotaBtn.dispatchEvent(new Event('click'));
  expect(opened.anchor).toBe(quotaBtn);
}));
