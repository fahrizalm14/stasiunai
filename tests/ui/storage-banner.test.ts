import { expect, test } from 'bun:test';
import type { RecoveryBackup } from '../../src/core/store/open-app-store.js';
import type { Platform } from '../../src/platform/contract.js';
import { createStorageBanner } from '../../src/ui/storage-banner.js';
import { requireAll, requireElement, waitFor, withDOM } from './dom-fixture.js';

test('the restore dialog selects the latest backup and restores the date the user picks', () => withDOM(async root => {
  const backups: RecoveryBackup[] = [
    { file: 'backups/auto/daily-2000000000000.db', timestamp: 2000000000000, identity: 'new' },
    { file: 'backups/auto/pre-migration-v3-1000000000000.db', timestamp: 1000000000000, identity: 'old' },
  ];
  let restored: RecoveryBackup | null = null;
  const persistence = {
    storageIssue: () => ({ message: 'rusak', code: 'EDBCORRUPT', folder: '/data', backups }),
    recover: async (_platform: Platform, approved: RecoveryBackup) => { restored = approved; },
  } as unknown as Parameters<typeof createStorageBanner>[1];
  const saves = { status: () => ({ pending: false, full: false, retrying: false }) } as unknown as
    Parameters<typeof createStorageBanner>[2];
  const banner = createStorageBanner(root, persistence, saves, () => ({} as Platform), () => {});
  root.append(banner.el);
  banner.render('', false);

  const press = (element: EventTarget) => element.dispatchEvent(new Event('click'));
  // The fake DOM does not route events to `onclick` properties.
  const click = (element: unknown) => (element as { onclick(): void }).onclick();
  click(requireAll(banner.el, 'button').find(button => button.textContent?.includes('Pulihkan'))!);
  const dialog = requireElement(root, '.panel-confirm-dialog');
  const description = () => requireElement(dialog, '.dialog-body').textContent ?? '';
  expect(description()).toContain('2033');
  expect(description()).toContain('Hanya database');

  const select = requireElement(dialog, '.storage-backup-select');
  press(requireElement(select, '.ui-select-trigger'));
  const options = requireAll(select, '.ui-option');
  expect(options.length).toBe(2);
  expect(options[1].textContent).toContain('2001');
  press(options[1]);
  expect(description()).toContain('2001');

  click(requireElement(dialog, '.btn-primary'));
  await waitFor(() => restored?.identity, 'old');
}));
