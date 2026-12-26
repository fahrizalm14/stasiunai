// Multi-agent model selector popover with side reasoning submenu.

import { onLocaleChange, t } from '../core/i18n/index.js';
import type { QuotaSnapshot } from '../core/quota.js';
import { AGENTS, EFFORTS, installCommandsFor } from './agents.js';
import type { ModelInfo } from './agents.js';
import { createAgentIcon, createIcon } from './icons.js';
import type { createPopover } from './popover.js';
import { getFocusableMenuButtons } from './popover.js';
import { createQuotaBar, describeModelQuota, getAgentFiveHourWindow } from './quota-popover.js';
import { createSpinner } from './spinner.js';
import { selectedModel } from './state.js';
import type { AgentId, AppState, Conversation, EffortLevel } from './state.js';

type Popover = ReturnType<typeof createPopover>;

export interface ModelMenuOptions {
  anchor: HTMLElement;
  state: AppState;
  conv: Conversation;
  onSelectModel: (agent: AgentId, modelId: string, effort: EffortLevel) => void;
  onRequestModels?: (agent: AgentId, options?: { refresh?: boolean }) => void;
  getQuota?: () => QuotaSnapshot | null;
  onOpenQuota?: (anchor: HTMLElement) => void;
}

export interface ModelMenuRecord {
  refresh: (state: AppState, conv: Conversation) => void;
}

interface ModelRowMeta {
  agentId: AgentId;
  model: ModelInfo;
}

/** Return Indonesian label for an effort ID. */
export function getEffortLabel(effortId: EffortLevel): string {
  return EFFORTS.find((e) => e.id === effortId)?.label || '';
}

/** Resolve the effort to apply when selecting a model. */
export function resolveModelEffort(model: ModelInfo, currentEffort: EffortLevel): EffortLevel {
  if (!model.efforts?.length) return currentEffort;
  if (model.efforts.includes(currentEffort)) return currentEffort;
  if (model.efforts.includes('medium')) return 'medium';
  return model.efforts[0];
}

/** Open the multi-agent model menu popover anchored to the composer model pill. */
export function openModelMenu(popover: Popover, opts: ModelMenuOptions): ModelMenuRecord | null {
  const { anchor, onSelectModel, onRequestModels, getQuota, onOpenQuota } = opts;
  let currentState = opts.state;
  let currentConv = opts.conv;

  // Trigger lazy loading for any agent whose catalog is not loaded yet.
  if (onRequestModels) {
    for (const agent of AGENTS) {
      if (!currentState.modelsByAgent[agent.id]?.length && !currentState.loadingModels[agent.id]) {
        onRequestModels(agent.id);
      }
    }
  }

  const menuBody = document.createElement('div');
  menuBody.className = 'model-menu-body';

  let submenuEl: HTMLElement | null = null;
  let submenuRow: HTMLElement | null = null;
  let hoverArmed = false;
  // Metadata for model rows, read by the ArrowRight keyboard shortcut.
  const rowMeta = new WeakMap<HTMLElement, ModelRowMeta>();

  function onDocumentPointerMove(event: PointerEvent) {
    if (event?.pointerType === 'touch') return;
    hoverArmed = true;
  }

  function onPanelScroll() {
    closeSubmenu(false);
  }

  function closeSubmenu(returnFocus = false) {
    if (!submenuEl) return;
    popover.unregisterExtraPanel(submenuEl);
    submenuEl.remove();
    submenuEl = null;
    const row = submenuRow;
    submenuRow = null;
    if (row) {
      row.setAttribute('aria-expanded', 'false');
      if (returnFocus && row.isConnected) row.focus();
    }
  }

  /** Open the side reasoning submenu beside a model row. */
  function openSubmenu(rowEl: HTMLElement, agentId: AgentId, model: ModelInfo, focusFirst = false) {
    if (!rowEl || !rowEl.isConnected || !menuBody.contains(rowEl) || !popover.isOpen(anchor)) {
      closeSubmenu(false);
      return;
    }
    if (!model.efforts?.length) {
      closeSubmenu(false);
      return;
    }
    if (submenuRow === rowEl && submenuEl) {
      if (focusFirst) getFocusableMenuButtons(submenuEl)[0]?.focus();
      return;
    }
    closeSubmenu(false);

    const sub = document.createElement('div');
    sub.className = 'popover-menu popover-submenu';
    sub.setAttribute('role', 'menu');
    sub.setAttribute('aria-label', t('extra.dynamic.0', { model: model.label || model.id }));

    const title = document.createElement('div');
    title.className = 'popover-title';
    title.textContent = 'Reasoning';
    sub.appendChild(title);

    const chosen = selectedModel(currentState, currentConv);
    const isModelActive = currentConv.activeAgent === agentId && chosen?.id === model.id;

    for (const effort of EFFORTS) {
      const supported = model.efforts.includes(effort.id);
      const isChecked = isModelActive && currentConv.activeEffort === effort.id && supported;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = ['popover-item', isChecked ? 'is-checked' : '', !supported ? 'is-disabled' : '']
        .filter(Boolean).join(' ');
      btn.setAttribute('role', 'menuitemradio');
      btn.setAttribute('aria-checked', String(isChecked));
      btn.dataset.effort = effort.id;
      if (!supported) {
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
        btn.dataset.disabled = 'true';
        btn.title = t('extra.dynamic.1', { effort: effort.label });
      }

      const labelEl = document.createElement('span');
      labelEl.className = 'popover-item-label';
      labelEl.textContent = effort.label;
      btn.appendChild(labelEl);

      if (!supported) {
        const note = document.createElement('span');
        note.className = 'popover-item-badge';
        note.textContent = 'Tidak didukung';
        btn.appendChild(note);
      } else if (isChecked) {
        btn.appendChild(createIcon('check', { size: 14, className: 'popover-check' }));
      }

      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (!supported) return;
        closeSubmenu(false);
        popover.close(true);
        onSelectModel(agentId, model.id, effort.id);
      });
      sub.appendChild(btn);
    }

    popover.mountPoint.appendChild(sub);
    popover.registerExtraPanel(sub);
    submenuEl = sub;
    submenuRow = rowEl;
    rowEl.setAttribute('aria-expanded', 'true');

    // Position beside row (right side, or left if it does not fit), top-aligned and clamped to viewport
    const panelRect = popover.panel.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const subWidth = sub.offsetWidth || 196;
    const subHeight = sub.offsetHeight || 180;
    const gap = 6;
    const margin = 8;
    const rRight = rowRect.right ?? 420;
    const rLeft = rowRect.left ?? Math.max(margin, rRight - 280);
    const rTop = rowRect.top ?? (rowRect.bottom ? rowRect.bottom - 34 : 100);
    const panelWrapsRow = panelRect.right >= rRight && panelRect.right - rRight <= 24
      && panelRect.left <= rLeft && rLeft - panelRect.left <= 24;
    const rightEdge = panelWrapsRow ? panelRect.right : rRight;
    const leftEdge = panelWrapsRow ? panelRect.left : rLeft;

    const openRight = rightEdge + gap + subWidth <= vw - margin;
    const rawLeft = openRight ? rightEdge + gap : leftEdge - subWidth - gap;
    const maxLeft = Math.max(margin, vw - subWidth - margin);
    const maxTop = Math.max(margin, vh - subHeight - margin);
    sub.style.transformOrigin = openRight ? 'left top' : 'right top';
    sub.style.left = `${Math.max(margin, Math.min(rawLeft, maxLeft))}px`;
    sub.style.top = `${Math.max(margin, Math.min(rTop, maxTop))}px`;

    if (focusFirst) {
      getFocusableMenuButtons(sub)[0]?.focus();
    }
  }

  /** Build the grouped model list content. */
  function renderContent() {
    closeSubmenu(false);
    hoverArmed = false;
    const frag = document.createDocumentFragment();

    const heading = document.createElement('div');
    heading.className = 'popover-title';
    heading.textContent = 'Model';
    frag.appendChild(heading);

    const activeChosen = selectedModel(currentState, currentConv);

    AGENTS.forEach((agent, agentIndex) => {
      if (agentIndex > 0) {
        const sep = document.createElement('div');
        sep.className = 'popover-divider';
        sep.setAttribute('role', 'separator');
        frag.appendChild(sep);
      }

      const sectionHeader = document.createElement('div');
      sectionHeader.className = 'model-section-header';

      const sectionTop = document.createElement('div');
      sectionTop.className = 'model-section-top';

      const sectionLabel = document.createElement('div');
      sectionLabel.className = 'popover-section-label';
      sectionLabel.textContent = agent.label;
      sectionTop.appendChild(sectionLabel);

      const quotaSnap = getQuota?.() ?? null;
      const agentQuota = quotaSnap?.data?.[agent.id] ?? null;
      const agyModelId = currentConv.activeAgent === 'agy' ? (activeChosen?.id || currentConv.activeModel)
        : currentState.defaultModels?.agy || '';
      const info = getAgentFiveHourWindow(agentQuota, agent.id, agyModelId);

      const quotaMeta = document.createElement('span');
      quotaMeta.className = 'model-quota-text';
      quotaMeta.textContent = quotaSnap ? describeModelQuota(quotaSnap, agent.id, agyModelId) : t('extra.localization.4');
      sectionTop.appendChild(quotaMeta);
      sectionHeader.appendChild(sectionTop);

      if (info?.window) {
        sectionHeader.appendChild(createQuotaBar(info.window, {
          thin: true,
          label: t('extra.dynamic.2', { agent: agent.label }),
        }));
      }
      frag.appendChild(sectionHeader);

      const models = currentState.modelsByAgent[agent.id] || [];
      const loading = Boolean(currentState.loadingModels[agent.id]);
      const hasError = Boolean(currentState.modelErrors[agent.id]);
      const missing = Boolean(currentState.missingClis[agent.id]);
      const custom = currentConv.activeAgent === agent.id && activeChosen && !models.includes(activeChosen)
        ? activeChosen : null;
      const list = custom ? [custom, ...models] : models;

      if (loading && !list.length) {
        const status = document.createElement('div');
        status.className = 'popover-status is-loading';
        const labelSpan = document.createElement('span');
        labelSpan.textContent = t('extra.localization.17');
        status.append(createSpinner({ size: 13 }), labelSpan);
        frag.appendChild(status);
      } else if (missing && !list.length) {
        const missingWrap = document.createElement('div');
        missingWrap.className = 'popover-status is-error';
        missingWrap.textContent = t('cli.missing.short');
        frag.appendChild(missingWrap);
        const hint = document.createElement('div');
        hint.className = 'popover-status';
        hint.textContent = t('cli.missing.hint');
        frag.appendChild(hint);
        // Commands are shown as text only; the app never runs them.
        for (const command of installCommandsFor(agent.id)) {
          const code = document.createElement('code');
          code.className = 'popover-install-command';
          code.textContent = command;
          frag.appendChild(code);
        }
        if (onRequestModels) {
          const recheckBtn = document.createElement('button');
          recheckBtn.type = 'button';
          recheckBtn.className = 'popover-item popover-retry-item';
          recheckBtn.setAttribute('role', 'menuitem');
          recheckBtn.textContent = t('cli.missing.recheck');
          recheckBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            onRequestModels(agent.id, { refresh: true });
          });
          frag.appendChild(recheckBtn);
        }
      } else if (hasError && !list.length) {
        const errWrap = document.createElement('div');
        errWrap.className = 'popover-status is-error';
        errWrap.textContent = t('extra.localization.18');
        frag.appendChild(errWrap);
        if (onRequestModels) {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'popover-item popover-retry-item';
          retryBtn.setAttribute('role', 'menuitem');
          retryBtn.textContent = t('model.retry_catalog', { agent: agent.label });
          retryBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            onRequestModels(agent.id);
          });
          frag.appendChild(retryBtn);
        }
      } else if (!list.length) {
        const empty = document.createElement('div');
        empty.className = 'popover-status';
        empty.textContent = t('extra.localization.19');
        frag.appendChild(empty);
      } else {
        // A failed reload keeps the previous list, so say that it may be outdated.
        if (hasError) {
          const stale = document.createElement('div');
          stale.className = 'popover-status is-error';
          stale.textContent = t('extra.localization.18');
          frag.appendChild(stale);
        }
        for (const model of list) {
          const isActive = currentConv.activeAgent === agent.id && activeChosen?.id === model.id;
          const hasEfforts = Boolean(model.efforts?.length);
          const displayEffort = hasEfforts
            ? getEffortLabel(isActive ? currentConv.activeEffort : resolveModelEffort(model, currentConv.activeEffort))
            : 'Bawaan';

          const row = document.createElement('button');
          row.type = 'button';
          row.className = isActive ? 'popover-item model-menu-item is-checked' : 'popover-item model-menu-item';
          row.setAttribute('role', 'menuitemradio');
          row.setAttribute('aria-checked', String(isActive));
          row.dataset.agent = agent.id;
          row.dataset.model = model.id;
          if (hasEfforts) {
            row.setAttribute('aria-haspopup', 'menu');
            row.setAttribute('aria-expanded', 'false');
          }

          row.appendChild(createAgentIcon(agent.id, 15));

          const info = document.createElement('span');
          info.className = 'model-item-main';
          const nameEl = document.createElement('span');
          nameEl.className = 'model-item-name';
          nameEl.textContent = model.label || model.id;
          info.appendChild(nameEl);

          if (displayEffort) {
            const effEl = document.createElement('span');
            effEl.className = 'model-item-effort';
            effEl.textContent = displayEffort;
            info.appendChild(effEl);
          }
          row.appendChild(info);

          const trail = document.createElement('span');
          trail.className = 'model-item-trail';
          if (isActive) {
            trail.appendChild(createIcon('check', { size: 14, className: 'popover-check' }));
          }
          if (hasEfforts) {
            const chevBtn = document.createElement('span');
            chevBtn.className = 'model-item-chevron';
            chevBtn.appendChild(createIcon('chevron-right', { size: 14 }));
            chevBtn.addEventListener('click', (event) => {
              event.stopPropagation();
              openSubmenu(row, agent.id, model, true);
            });
            trail.appendChild(chevBtn);
          }
          row.appendChild(trail);

          const handleRowHover = (event: PointerEvent) => {
            if (event?.pointerType === 'touch' || !hoverArmed) return;
            if (hasEfforts) openSubmenu(row, agent.id, model, false);
            else closeSubmenu(false);
          };
          row.addEventListener('pointerenter', handleRowHover);
          row.addEventListener('pointermove', (event) => {
            if (event?.pointerType === 'touch' || !row.isConnected || !menuBody.contains(row)) return;
            hoverArmed = true;
            handleRowHover(event);
          });

          row.addEventListener('click', (event) => {
            event.stopPropagation();
            const effort = resolveModelEffort(model, currentConv.activeEffort);
            closeSubmenu(false);
            popover.close(true);
            onSelectModel(agent.id, model.id, effort);
          });

          rowMeta.set(row, { agentId: agent.id, model });
          frag.appendChild(row);
        }
      }
    });

    if (activeChosen && !activeChosen.efforts?.length) {
      const note = document.createElement('div');
      note.className = 'popover-status';
      note.textContent = t('extra.localization.20');
      frag.appendChild(note);
    }

    const footerSep = document.createElement('div');
    footerSep.className = 'popover-divider';
    footerSep.setAttribute('role', 'separator');
    frag.appendChild(footerSep);

    if (onRequestModels) {
      const busy = AGENTS.some(agent => currentState.loadingModels[agent.id]);
      const reloadRow = document.createElement('button');
      reloadRow.type = 'button';
      reloadRow.className = busy ? 'popover-item model-reload-item is-disabled' : 'popover-item model-reload-item';
      reloadRow.setAttribute('role', 'menuitem');
      if (busy) {
        reloadRow.disabled = true;
        reloadRow.setAttribute('aria-disabled', 'true');
        reloadRow.dataset.disabled = 'true';
      }
      const reloadLabel = document.createElement('span');
      reloadLabel.className = 'popover-item-label';
      reloadLabel.textContent = t('model.reload');
      reloadRow.append(busy ? createSpinner({ size: 15 }) : createIcon('refresh', { size: 15, className: 'popover-item-icon' }), reloadLabel);
      reloadRow.addEventListener('click', (event) => {
        event.stopPropagation();
        closeSubmenu(false);
        for (const agent of AGENTS) onRequestModels(agent.id, { refresh: true });
      });
      frag.appendChild(reloadRow);
    }

    const quotaRow = document.createElement('button');
    quotaRow.type = 'button';
    quotaRow.className = onOpenQuota ? 'popover-item' : 'popover-item is-disabled';
    quotaRow.setAttribute('role', 'menuitem');
    if (!onOpenQuota) {
      quotaRow.disabled = true;
      quotaRow.setAttribute('aria-disabled', 'true');
      quotaRow.dataset.disabled = 'true';
    }
    quotaRow.appendChild(createIcon('gauge', { size: 15, className: 'popover-item-icon' }));
    const quotaLabel = document.createElement('span');
    quotaLabel.className = 'popover-item-label';
    quotaLabel.textContent = t('model.view_quota');
    quotaRow.appendChild(quotaLabel);
    if (onOpenQuota) {
      quotaRow.addEventListener('click', (event) => {
        event.stopPropagation();
        closeSubmenu(false);
        popover.close(false);
        onOpenQuota(anchor);
      });
    }
    frag.appendChild(quotaRow);

    menuBody.replaceChildren(frag);
  }

  renderContent();

  function handleKeyDown(event: KeyboardEvent): boolean {
    const active = document.activeElement as HTMLElement | null;
    const inSub = Boolean(submenuEl && active && submenuEl.contains(active));

    if (inSub && submenuEl) {
      if (event.key === 'Escape' || event.key === 'ArrowLeft') {
        event.preventDefault();
        closeSubmenu(true);
        return true;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const buttons = getFocusableMenuButtons(submenuEl);
        if (!buttons.length) return true;
        event.preventDefault();
        const idx = buttons.indexOf(active as HTMLButtonElement);
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        buttons[(idx + delta + buttons.length) % buttons.length].focus();
        return true;
      }
      return false;
    }

    const meta = active ? rowMeta.get(active) : undefined;
    if (event.key === 'ArrowRight' && active && meta) {
      const { agentId, model } = meta;
      if (model.efforts?.length) {
        event.preventDefault();
        openSubmenu(active, agentId, model, true);
        return true;
      }
    }
    return false;
  }

  const ownerDocument = document;
  let stopTranslation: (() => boolean) | undefined;
  const opened = popover.openCustom({
    anchor,
    content: menuBody,
    className: 'popover-model-menu',
    role: 'menu',
    label: t('extra.localization.21'),
    align: 'right',
    preferAbove: true,
    minWidth: 290,
    estimatedHeight: 340,
    onClose: () => {
      stopTranslation?.();
      document.removeEventListener('pointermove', onDocumentPointerMove, true);
      popover.panel.removeEventListener('scroll', onPanelScroll);
      closeSubmenu(false);
    },
    onKeyDown: handleKeyDown,
  });

  if (!opened) return null;
  stopTranslation = onLocaleChange(() => {
    if (globalThis.document !== ownerDocument) {
      stopTranslation?.();
      return;
    }
    renderContent();
    popover.panel.setAttribute('aria-label', t('extra.localization.21'));
  });

  document.addEventListener('pointermove', onDocumentPointerMove, true);
  popover.panel.addEventListener('scroll', onPanelScroll);

  return {
    refresh(nextState, nextConv) {
      if (!popover.isOpen(anchor)) return;
      currentState = nextState;
      currentConv = nextConv;
      renderContent();
      popover.reposition({ anchor, align: 'right', preferAbove: true, minWidth: 290 });
    },
  };
}
