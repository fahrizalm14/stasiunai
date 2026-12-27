// Interactive views of one chat message. A view is created once per step and stays in place while the answer
// streams, because re-inserting an iframe would reload it.
import { t } from '../../core/i18n/index.js';
import type { AppSnapshot } from '../../core/types.js';
import type { AgentStep } from '../state.js';
import type { AppView } from './view.js';

export interface ChatAppHandlers {
  /** Null when views are not available, for example before the platform is ready. */
  createAppView?: (app: AppSnapshot) => AppView | null;
}

export function createChatViews(handlers: ChatAppHandlers) {
  const el = document.createElement('div');
  el.className = 'mcp-app-list';
  el.hidden = true;
  const views = new Map<string | number, AppView | null>();

  function errorCard(app: AppSnapshot): HTMLElement {
    const card = document.createElement('p');
    card.className = 'mcp-app-error';
    card.textContent = `${app.title}: ${app.error ?? t('apps.failed')}`;
    return card;
  }

  return {
    el,
    update(steps: AgentStep[]) {
      for (const step of steps) {
        const { app } = step;
        const key = step.id;
        if (!app || views.has(key)) continue;
        const view = app.error ? null : handlers.createAppView?.(app) ?? null;
        if (!view && !app.error) continue;
        views.set(key, view);
        el.append(view?.el ?? errorCard(app));
      }
      el.hidden = !views.size;
    },
    close() {
      for (const view of views.values()) view?.close();
      views.clear();
    },
  };
}
