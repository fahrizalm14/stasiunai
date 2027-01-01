import { createUiButton, createUiElement as el, createUiTextarea } from './primitives.js';
import { panelLabel, refreshPanelLabels } from './panel-language.js';
// Inline composer prompts for pending questions and blocked permissions.

import { canRevokeChatNetwork, setChatNetwork } from './chat-network.js';
import { commandGrantKey } from '../core/command-grant.js';
import { getLocale, t } from '../core/i18n/index.js';
import { createNetworkPermissionForm } from './network-permission-form.js';
import { createIcon } from './icons.js';
import { formatCompactTokens } from './context-meter.js';
import { modeSwitchTokens } from './mode-switch.js';
import { easeHeight } from './motion.js';
import type { ChatMessage, Conversation } from './state.js';
import type { QuestionItem } from '../core/questions.js';
import type { RetryFields } from './turn-outcome.js';

/** A prompt above the composer, with the message that owns it. */
export interface TurnPrompt {
  kind: 'approval' | 'blocked' | 'network' | 'mcp' | 'question';
  message: ChatMessage;
}

/** Callbacks the dock calls. Each returns the outcome the dock reads, or nothing. */
export interface TurnDockHandlers {
  onAnswerQuestion?: (messageId: string, answer: string) => Promise<boolean> | boolean;
  onDismissQuestion?: (messageId: string) => void;
  onRecoverPermission?: (messageId: string, action: string, scope?: 'turn' | 'chat', options?: { compact?: boolean }) => Promise<string | void> | void;
  onDenyNetwork?: (messageId: string) => Promise<boolean>;
  onRecoverNetwork?: (messageId: string, scope?: 'chat') => Promise<boolean>;
  onDenyMcp?: (messageId: string) => Promise<boolean>;
  onRecoverMcp?: (messageId: string, scope?: 'chat') => Promise<boolean>;
  onRetry?: (messageId: string) => void;
  onAnswerApproval?: (messageId: string, approvalId: string, allow: boolean) => boolean;
  /** Allow a command outside the sandbox and similar ones for the rest of this chat. */
  onAllowSimilar?: (messageId: string, approvalId: string) => boolean;
}

// Answer sent to the agent for a skipped step, so the turn continues instead of stalling.
const SKIPPED_ANSWER = 'Dilewati';


/**
 * Find the active pending question or latest blocked turn to surface above the composer.
 */
export function activeTurnPrompt(conv: Conversation | null, deniedNetwork?: { has(value: unknown): boolean }): TurnPrompt | null {
  if (!conv?.messages?.length) return null;
  // A running turn waits on its permission answer, so this comes before any other prompt.
  const waiting = conv.messages.findLast(msg => msg.role === 'assistant' && msg.approvals?.length);
  if (waiting) return { kind: 'approval', message: waiting };
  const lastAssistant = conv.messages.findLast(msg => msg.role === 'assistant');
  // Without an assistant message there is no block, issue, or question to show.
  if (!lastAssistant) return null;
  if (!conv.running && lastAssistant.blocked?.state === 'blocked'
    && lastAssistant.blocked.actions?.includes('change-permission')) {
    return { kind: 'blocked', message: lastAssistant };
  }
  const networkIssue = !conv.running && lastAssistant.status !== 'superseded'
    && !deniedNetwork?.has(lastAssistant) ? lastAssistant.networkIssue : null;
  if (networkIssue?.canRetry) return { kind: 'network', message: lastAssistant };
  const mcpIssue = !conv.running && lastAssistant.status !== 'superseded' && lastAssistant.mcpIssue?.canRetry
    && !deniedNetwork?.has(lastAssistant) ? lastAssistant.mcpIssue : null;
  // An offer the model did not ask for sits under the answer instead, see message-node.
  if (mcpIssue && !mcpIssue.auto) return { kind: 'mcp', message: lastAssistant };
  const pendingQuestion = conv.messages.findLast(msg => msg.role === 'assistant' && msg.question?.status === 'pending');
  if (pendingQuestion) return { kind: 'question', message: pendingQuestion };
  if (!conv.running && lastAssistant.blocked?.state === 'blocked') {
    return { kind: 'blocked', message: lastAssistant };
  }
  if (networkIssue) return { kind: 'network', message: lastAssistant };
  return null;
}

export function createTurnDock(handlers: TurnDockHandlers) {
  const dock = el('section', 'turn-dock');
  dock.hidden = true;
  let lastKey: string | null = null;
  let confirmingId = '';
  const desktopGrants = new WeakSet<ChatMessage>();
  const deniedNetwork = new WeakSet<ChatMessage>();
  let currentConv: Conversation | null = null;
  const resize = (change: () => void) => easeHeight(dock.closest?.('.composer-surface') as HTMLElement | null | undefined, change);

  const networkPill = el('button', 'composer-pill pill-network');
  networkPill.type = 'button';
  networkPill.hidden = true;
  const networkLabel = el('span', 'pill-label');
  networkPill.append(createIcon('globe', { size: 14, className: 'pill-icon' }),
    networkLabel, createIcon('x', { size: 12, className: 'pill-icon' }));
  networkPill.addEventListener('click', () => {
    if (!currentConv) return;
    setChatNetwork(currentConv, null);
    render(currentConv);
  });

  /** Interactive permission request of a running turn: allow or deny each action the CLI asks for. */
  function renderApproval(message: ChatMessage) {
    dock.dataset.kind = 'approval';
    dock.setAttribute('aria-label', t('ui.extra.0'));
    const pending = message.approvals ?? [];
    const header = el('div', 'turn-dock-header');
    const titleWrap = el('div', 'turn-dock-title-wrap');
    titleWrap.append(el('span', 'turn-dock-title', t('ui.extra.0')));
    if (pending.length > 1) titleWrap.append(el('span', 'turn-dock-step', t('followup.dynamic.0', { count: pending.length })));
    header.append(titleWrap);
    const children: HTMLElement[] = [header];

    for (const request of pending) {
      let text = t('followup.dynamic.1', { tool: request.tool });
      if (request.path) text = t('followup.dynamic.2', { action: t(request.write ? 'dock.dynamic.write' : 'dock.dynamic.read'), path: request.path, tool: request.tool });
      if (request.path && request.detail && request.detail !== request.path) text += '\n' + request.detail;
      else if (!request.path && request.detail) text = request.tool === 'Bash'
        ? t('followup.dynamic.3', { detail: request.detail })
        : [text, request.detail].join('\n');
      children.push(el('p', 'turn-dock-prompt', text));
      if (request.sandboxExit) children.push(el('p', 'turn-dock-status', t('dock.sandbox_exit.warning')));
      const actions = el('div', 'turn-dock-actions');
      const allowBtn = createUiButton({ variant: 'primary', size: 'sm', className: 'turn-dock-btn-primary',
        label: t(request.sandboxExit ? 'dock.sandbox_exit.allow_once' : 'ui.extra.1') });
      allowBtn.type = 'button';
      const denyBtn = createUiButton({ variant: 'secondary', size: 'sm', className: 'turn-dock-btn-ghost', label: t('ui.extra.2') });
      denyBtn.type = 'button';
      const similarBtn = handlers.onAllowSimilar && commandGrantKey(request.sandboxExit)
        ? createUiButton({ variant: 'secondary', size: 'sm', className: 'turn-dock-btn-ghost', label: t('dock.sandbox_exit.allow_similar') })
        : null;
      if (similarBtn) similarBtn.type = 'button';
      const answer = (allow: boolean, similar = false) => {
        if (allowBtn.disabled) return;
        allowBtn.disabled = true;
        if (similarBtn) similarBtn.disabled = true;
        denyBtn.disabled = true;
        // An accepted answer drops the request from the message; a refused one means the turn already ended.
        if (similar) handlers.onAllowSimilar?.(message.id, request.id);
        else handlers.onAnswerApproval?.(message.id, request.id, allow);
        lastKey = null;
        render(currentConv);
      };
      allowBtn.addEventListener('click', () => answer(true));
      denyBtn.addEventListener('click', () => answer(false));
      similarBtn?.addEventListener('click', () => answer(true, true));
      actions.append(allowBtn, ...(similarBtn ? [similarBtn] : []), denyBtn);
      children.push(actions);
    }
    dock.replaceChildren(...children);
  }

  function renderQuestion(message: ChatMessage) {
    const question = message.question;
    if (!question) return;
    const steps: QuestionItem[] = Array.isArray(question.items) && question.items.length > 1
      ? question.items
      : [{ prompt: question.prompt, options: question.options ?? [], multi: Boolean(question.multi) }];
    const totalSteps = steps.length;
    const stepStates = steps.map(() => ({ selected: new Set(), typed: '', skipped: false }));
    let stepIndex = 0;
    let busy = false;

    dock.dataset.kind = 'question';
    dock.setAttribute('aria-label', t('ui.extra.3'));

    const status = el('p', 'turn-dock-status');
    status.setAttribute('role', 'status');
    status.hidden = true;

    function formatStepAnswer(index: number) {
      const step = steps[index];
      const st = stepStates[index];
      const typed = st.typed.trim();
      if (!st.selected.size) return typed || (st.skipped ? SKIPPED_ANSWER : '');
      const chosen = (step.options ?? []).filter(opt => st.selected.has(opt)).join(', ');
      return typed ? `${chosen} — ${typed}` : chosen;
    }

    function buildFinalAnswer() {
      if (totalSteps === 1) return formatStepAnswer(0);
      return steps.map((step, i) => `${i + 1}. ${step.prompt}: ${formatStepAnswer(i)}`).join('\n');
    }

    async function submitAll() {
      const finalAnswer = buildFinalAnswer();
      if (busy || !finalAnswer.trim()) return;
      busy = true;
      dock.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>('button, textarea').forEach(node => { node.disabled = true; });
      status.textContent = t('ui.extra.4');
      status.hidden = false;
      try {
        const accepted = await handlers.onAnswerQuestion?.(message.id, finalAnswer);
        status.textContent = accepted === false ? t('ui.extra.5') : '';
        status.hidden = !status.textContent;
        if (accepted === false && message.question?.status === 'pending' && dock.contains(status)) {
          busy = false;
          status.textContent = t('ui.extra.6');
          renderStep();
        }
      } catch {
        status.textContent = t('ui.extra.6');
        status.hidden = false;
        busy = false;
        if (dock.contains(status)) renderStep();
      }
    }

    function goToStep(offset: number) {
      stepIndex += offset;
      resize(() => renderStep(true));
    }

    function renderStep(focus = false) {
      const step = steps[stepIndex];
      const st = stepStates[stepIndex];
      const isMulti = Boolean(step.multi);
      const isLast = stepIndex === totalSteps - 1;

      const header = el('div', 'turn-dock-header');
      const titleWrap = el('div', 'turn-dock-title-wrap');
      const heading = el('span', 'turn-dock-title');
      panelLabel(heading, 'textContent', 'ui.extra.3');
      titleWrap.append(heading);
      if (totalSteps > 1) titleWrap.append(el('span', 'turn-dock-step', `${stepIndex + 1} / ${totalSteps}`));
      if (isMulti) {
        const badge = el('span', 'turn-dock-badge');
        panelLabel(badge, 'textContent', 'ui.extra.7');
        titleWrap.append(badge);
      }
      // Skip answers only this step. On the last step the answers are sent, unless every step was
      // skipped: then nothing new reaches the agent, so the question just closes.
      const skipStep = () => {
        if (busy) return;
        st.selected.clear();
        st.typed = '';
        st.skipped = true;
        if (isLast) {
          const allSkipped = stepStates.every(state => !state.selected.size && !state.typed.trim());
          if (allSkipped) handlers.onDismissQuestion?.(message.id);
          else void submitAll();
        } else goToStep(1);
      };
      const dismiss = createUiButton({ variant: 'ghost', size: 'sm', className: 'turn-dock-dismiss' });
      panelLabel(dismiss, 'textContent', 'ui.extra.8');
      dismiss.type = 'button';
      dismiss.disabled = busy;
      dismiss.addEventListener('click', skipStep);
      header.append(titleWrap, dismiss);

      const prompt = el('p', 'turn-dock-prompt', step.prompt);
      const input = createUiTextarea('turn-dock-input');
      input.rows = 1;
      input.value = st.typed;
      input.disabled = busy;
      panelLabel(input, 'placeholder', step.options?.length
        ? (isMulti ? 'ui.extra.9' : 'ui.extra.10') : 'ui.extra.11');
      panelLabel(input, 'aria-label', 'ui.extra.12');

      const primaryBtn = createUiButton({ variant: 'primary', size: 'sm', className: 'turn-dock-btn-primary turn-dock-submit', label: isLast ? t('ui.extra.13') : t('ui.extra.14') });
      primaryBtn.type = 'submit';

      const syncPrimary = () => {
        const ans = formatStepAnswer(stepIndex);
        if (isLast && isMulti && st.selected.size > 1) {
          panelLabel(primaryBtn, 'textContent', 'dock.send_selected', { count: st.selected.size });
        } else {
          panelLabel(primaryBtn, 'textContent', isLast ? 'ui.extra.13' : 'ui.extra.14');
        }
        primaryBtn.disabled = busy || !ans;
      };

      const optionButtons: HTMLButtonElement[] = [];
      const children: HTMLElement[] = [header, prompt];
      if (step.options?.length) {
        const list = el('div', 'turn-dock-options');
        list.dataset.selection = isMulti ? 'multiple' : 'single';
        step.options.forEach(option => {
          const row = createUiButton({ variant: 'ghost', size: 'sm', className: 'turn-dock-option' });
          row.disabled = busy;
          const active = st.selected.has(option);
          row.classList.toggle('is-selected', active);
          row.setAttribute('aria-pressed', active ? 'true' : 'false');
          row.append(
            el('span', 'turn-dock-option-text', option),
            createIcon('check', { size: 11, className: 'turn-dock-option-check' }),
          );
          row.addEventListener('click', () => {
            if (busy) return;
            st.skipped = false;
            if (isMulti) {
              if (st.selected.has(option)) st.selected.delete(option);
              else st.selected.add(option);
            } else {
              const wasSelected = st.selected.has(option);
              st.selected.clear();
              if (!wasSelected) st.selected.add(option);
              if (st.selected.size && input.value) {
                input.value = '';
                st.typed = '';
                if (input.style) input.style.height = 'auto';
              }
            }
            optionButtons.forEach((btn, i) => {
              const isSel = st.selected.has(step.options[i]);
              btn.classList.toggle('is-selected', isSel);
              btn.setAttribute('aria-pressed', isSel ? 'true' : 'false');
            });
            syncPrimary();
          });
          optionButtons.push(row);
          list.append(row);
        });
        children.push(list);
      }

      const advance = () => {
        if (busy || !formatStepAnswer(stepIndex)) return;
        if (isLast) {
          void submitAll();
        } else goToStep(1);
      };

      const form = el('form', 'turn-dock-form');
      const inputWrap = el('div', 'ui-input-wrap turn-dock-input-wrap');
      input.addEventListener('input', () => {
        st.typed = input.value;
        if (input.value.trim()) st.skipped = false;
        if (!isMulti && input.value.trim() && st.selected.size) {
          st.selected.clear();
          optionButtons.forEach(btn => {
            btn.classList.remove('is-selected');
            btn.setAttribute('aria-pressed', 'false');
          });
        }
        if (input.style) {
          input.style.height = 'auto';
          input.style.height = `${Math.min(input.scrollHeight || 28, 120)}px`;
        }
        syncPrimary();
      });
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          advance();
        }
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        advance();
      });
      inputWrap.append(input);

      const footer = el('div', 'turn-dock-footer');
      if (totalSteps > 1 && stepIndex > 0) {
        const prevBtn = createUiButton({ variant: 'secondary', size: 'sm', className: 'turn-dock-btn-ghost turn-dock-prev' });
        panelLabel(prevBtn, 'textContent', 'ui.extra.15');
        prevBtn.type = 'button';
        prevBtn.disabled = busy;
        prevBtn.addEventListener('click', () => goToStep(-1));
        footer.append(prevBtn);
      }
      footer.append(primaryBtn);
      form.append(inputWrap, footer);
      syncPrimary();
      children.push(form, status);
      dock.replaceChildren(...children);
      if (focus) (optionButtons[0] ?? input).focus();
    }

    renderStep();
  }

  function renderNetwork(message: ChatMessage) {
    dock.dataset.kind = 'network';
    dock.setAttribute('aria-label', t('ui.extra.16'));
    const title = el('div', 'turn-dock-title', t('ui.extra.16'));
    if (!message.networkIssue?.canRetry) {
      dock.replaceChildren(title, el('p', 'turn-dock-prompt', t('ui.extra.17')));
      return;
    }
    const retry: Partial<RetryFields> = message.retryContext ?? {};
    const { agent, permission } = retry;
    const webOnly = agent && (agent !== 'codex' || permission === 'read' || permission === 'read-only');
    const { form } = createNetworkPermissionForm({
      detail: [agent, retry.cwd].filter(Boolean).join(' · ')
        + '\n' + t(webOnly ? 'composer.network.web_detail' : 'composer.network.detail'),
      onConfirm: () => handlers.onRecoverNetwork?.(message.id),
      onConfirmChat: () => handlers.onRecoverNetwork?.(message.id, 'chat'),
      async onDeny() {
        if (handlers.onDenyNetwork && !await handlers.onDenyNetwork(message.id)) return false;
        deniedNetwork.add(message);
        render(currentConv);
      },
    });
    dock.replaceChildren(title, form);
  }

  /** Plan asked for MCP: same choices as the network grant, retrying with the enabled servers loaded. */
  function renderMcp(message: ChatMessage) {
    dock.dataset.kind = 'mcp';
    dock.setAttribute('aria-label', t('composer.mcp.title'));
    const title = el('div', 'turn-dock-title', t('composer.mcp.title'));
    const { agent, cwd }: Partial<RetryFields> = message.retryContext ?? {};
    const { form } = createNetworkPermissionForm({
      aria: t('composer.mcp.form_aria'),
      detail: [agent, cwd].filter(Boolean).join(' · ') + '\n' + t('composer.mcp.detail'),
      onConfirm: () => handlers.onRecoverMcp?.(message.id),
      onConfirmChat: () => handlers.onRecoverMcp?.(message.id, 'chat'),
      async onDeny() {
        if (handlers.onDenyMcp && !await handlers.onDenyMcp(message.id)) return false;
        deniedNetwork.add(message);
        render(currentConv);
      },
    });
    dock.replaceChildren(title, form);
  }

  function renderBlocked(message: ChatMessage) {
    const blocked = message.blocked;
    if (!blocked) return;
    const confirming = confirmingId === message.id;
    dock.dataset.kind = 'blocked';
    dock.setAttribute('aria-label', t('ui.extra.18'));

    const header = el('div', 'turn-dock-header');
    const titleWrap = el('div', 'turn-dock-title-wrap');
    titleWrap.append(el('span', 'turn-dock-title', t('ui.extra.18')));
    header.append(titleWrap);

    const text = el('p', 'turn-dock-prompt', blocked.message);
    /** @type {HTMLElement[]} */
    const children: HTMLElement[] = [header, text];
    const actions = el('div', 'turn-dock-actions');

    if (blocked.actions?.includes('change-permission')) {
      // Only Plan can be escalated, and it escalates to Auto.
      const targetPerm = 'edit';
      const permLabel = 'Auto';
      if (confirming) {
        children.push(el('p', 'turn-dock-subtext',
          t('followup.dynamic.4', { permission: permLabel, folder: blocked.folder || t('dock.dynamic.folder') })));
        // "Untuk giliran ini" leaves the chat's permission alone; "Untuk chat ini" keeps it for later messages too.
        const confirmBtn = createUiButton({ variant: 'primary', size: 'sm', className: 'turn-dock-btn-primary', label: t('ui.extra.19') });
        confirmBtn.type = 'button';
        const chatBtn = createUiButton({ variant: 'secondary', size: 'sm', className: 'turn-dock-btn-ghost', label: t('ui.extra.20') });
        chatBtn.type = 'button';
        const submitScope = (scope: 'turn' | 'chat', ...options: [{ compact?: boolean }?]) => {
          for (const node of Array.from(actions.children) as HTMLButtonElement[]) node.disabled = true;
          confirmingId = '';
          void handlers.onRecoverPermission?.(message.id, targetPerm, scope, ...options);
        };
        confirmBtn.addEventListener('click', () => submitScope('turn'));
        chatBtn.addEventListener('click', () => submitScope('chat'));
        const cancelBtn = createUiButton({ variant: 'secondary', size: 'sm', className: 'turn-dock-btn-ghost', label: t('ui.extra.21') });
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
          confirmingId = '';
          lastKey = null;
          render(currentConv);
        });
        actions.append(confirmBtn, chatBtn);
        const tokens = modeSwitchTokens(currentConv, blocked.permission, targetPerm);
        if (tokens) {
          children.push(el('p', 'turn-dock-subtext', t('mode_switch.cost', { count: formatCompactTokens(tokens) })));
          const compactBtn = createUiButton({ variant: 'secondary', size: 'sm', className: 'turn-dock-btn-ghost', label: t('mode_switch.compact_run') });
          compactBtn.type = 'button';
          compactBtn.addEventListener('click', () => submitScope('turn', { compact: true }));
          actions.append(compactBtn);
        }
        actions.append(cancelBtn);
      } else {
        const allowBtn = createUiButton({ variant: 'primary', size: 'sm', className: 'turn-dock-btn-primary', label: t('followup.dynamic.5', { permission: permLabel }) });
        allowBtn.type = 'button';
        allowBtn.addEventListener('click', () => {
          confirmingId = message.id;
          lastKey = null;
          render(currentConv);
        });
        actions.append(allowBtn);
      }
    }

    if (blocked.actions?.includes('manage-desktop')) {
      const manageBtn = createUiButton({ variant: 'primary', size: 'sm', className: 'turn-dock-btn-primary', label: t('ui.extra.22') });
      manageBtn.type = 'button';
      manageBtn.addEventListener('click', async () => {
        if (manageBtn.disabled) return;
        manageBtn.disabled = true;
        const state = await handlers.onRecoverPermission?.(message.id, 'manage-desktop');
        if (state === 'granted') desktopGrants.add(message);
        else desktopGrants.delete(message);
        lastKey = null;
        render(currentConv);
      });
      actions.append(manageBtn);
      if (desktopGrants.has(message)) {
        const retryBtn = createUiButton({ variant: 'secondary', size: 'sm', className: 'turn-dock-btn-ghost', label: t('ui.extra.23') });
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', () => handlers.onRetry?.(message.id));
        actions.append(retryBtn);
      }
    }

    if (actions.children.length) children.push(actions);
    dock.replaceChildren(...children);
  }

  function render(conv: Conversation | null) {
    const sameChat = currentConv === conv;
    currentConv = conv;
    const active = activeTurnPrompt(conv, deniedNetwork);
    networkPill.hidden = !conv || !canRevokeChatNetwork(conv);
    if (!networkPill.hidden) {
      networkLabel.textContent = t('composer.network.active_label');
      networkPill.title = t('composer.network.revoke_chat');
      networkPill.setAttribute('aria-label', `${networkLabel.textContent}. ${networkPill.title}`);
    }
    const promptKey = !active ? 'none'
      : active.kind === 'approval'
        ? JSON.stringify(['a', active.message.id, (active.message.approvals ?? []).map(request => [request.id, request.tool, request.path ?? '', request.detail ?? '', Boolean(request.sandboxExit)])])
      : active.kind === 'question'
        ? JSON.stringify(['q', active.message.id, active.message.question?.status, active.message.question?.prompt, active.message.question?.options])
        : active.kind === 'network' ? JSON.stringify(['n', active.message.id, active.message.networkIssue])
        : active.kind === 'mcp' ? JSON.stringify(['m', active.message.id, active.message.mcpIssue])
        : JSON.stringify(['b', active.message.id, active.message.blocked, confirmingId === active.message.id, desktopGrants.has(active.message)]);
    const key = JSON.stringify([conv?.id, promptKey, active?.kind === 'question' ? '' : getLocale()]);
    if (key === lastKey) {
      if (active?.kind === 'question') {
        dock.setAttribute('aria-label', t('ui.extra.3'));
        refreshPanelLabels(dock);
      }
      return;
    }
    lastKey = key;
    if (sameChat) resize(() => show(active));
    else show(active);
  }

  function show(active: TurnPrompt | null) {
    dock.hidden = !active;
    if (!active) {
      confirmingId = '';
      dock.replaceChildren();
    } else if (active.kind === 'approval') renderApproval(active.message);
    else if (active.kind === 'question') renderQuestion(active.message);
    else if (active.kind === 'network') renderNetwork(active.message);
    else if (active.kind === 'mcp') renderMcp(active.message);
    else renderBlocked(active.message);
  }

  return { el: dock, networkPill, render };
}
