import { t } from '../../core/i18n/index.js';
import type { Loose } from '../../core/untrusted.js';
import { createIcon } from '../icons.js';
import { createUiButton } from '../primitives.js';

export type PermissionRequest = { tool: string; args: Loose } | { origins: string[] };

export function renderPermission(notice: HTMLElement, server: string, request: PermissionRequest, finish: (accepted: boolean) => void) {
  const heading = document.createElement('p');
  const title = document.createElement('span');
  title.textContent = 'tool' in request ? t('apps.ask_tool') : t('apps.ask_network');
  heading.append(createIcon('shield', { size: 16 }), title);

  const details = document.createElement('div');
  details.className = 'mcp-app-request';
  const connector = document.createElement('span');
  connector.textContent = server;
  const target = document.createElement('code');
  target.textContent = 'tool' in request ? request.tool : request.origins.join('\n');
  details.append(connector, target);
  if ('tool' in request && Object.keys(request.args).length) {
    const params = document.createElement('code');
    const json = JSON.stringify(request.args, null, 2);
    params.textContent = json.length > 400 ? json.slice(0, 400) + '…' : json;
    details.append(params);
  }

  const actions = document.createElement('div');
  actions.className = 'mcp-app-actions';
  actions.append(
    createUiButton({ label: 'tool' in request ? t('apps.reject') : t('apps.no_network'), variant: 'secondary', size: 'sm', onClick: () => finish(false) }),
    createUiButton({ label: t('apps.allow'), variant: 'primary', size: 'sm', onClick: () => finish(true) }),
  );
  notice.replaceChildren(heading, details, actions);
}
