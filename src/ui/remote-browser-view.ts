// Safe DOM rendering primitives for the mobile Remote browser UI.
// Renders all CLI, host, and conversation content via textContent (never raw innerHTML).
import {
  getFinalAssistantText,
  type RemoteApprovalSnapshot,
  type RemoteChecklistItem,
  type RemoteConversationSnapshot,
  type RemoteMessageSnapshot,
  type RemoteStepSnapshot,
} from '../core/remote/conversation-snapshot.js';
import type { HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import { createIcon } from './icons.js';
import { createUiButton } from './primitives.js';

export function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function stepStateLabel(state: string): string {
  if (state === 'done' || state === 'completed') return 'Selesai';
  if (state === 'error' || state === 'failed') return 'Gagal';
  if (state === 'stopped') return 'Berhenti';
  return 'Berjalan';
}

function stepTone(state: string): 'ok' | 'danger' | 'warn' | 'muted' {
  if (state === 'done' || state === 'completed') return 'ok';
  if (state === 'error' || state === 'failed') return 'danger';
  if (state === 'stopped') return 'warn';
  return 'muted';
}

function agentDisplayName(agent?: string): string {
  if (agent === 'claude') return 'Claude Code';
  if (agent === 'codex') return 'Codex';
  if (agent === 'agy') return 'Antigravity';
  return agent || 'Agen';
}

function renderChecklist(items: RemoteChecklistItem[]): HTMLElement {
  const card = makeEl('div', 'rb-checklist');
  const head = makeEl('div', 'rb-checklist-head');
  const doneCount = items.filter(i => i.status === 'done').length;
  head.append(
    createIcon('list-checks', { size: 14 }),
    makeEl('span', 'rb-checklist-title', 'Daftar rencana'),
    makeEl('span', 'rb-checklist-count', `${doneCount}/${items.length}`),
  );
  const list = makeEl('ul', 'rb-checklist-list');
  for (const item of items) {
    const li = makeEl('li', `rb-checklist-item is-${item.status}`);
    const mark = item.status === 'done' ? '✓' : item.status === 'in_progress' ? '•' : '○';
    li.append(makeEl('span', 'rb-checklist-mark', mark), makeEl('span', 'rb-checklist-text', item.text));
    list.append(li);
  }
  card.append(head, list);
  return card;
}

function renderStepRow(step: RemoteStepSnapshot): HTMLElement {
  const row = makeEl('div', `rb-step is-${stepTone(step.state)}`);
  row.dataset.stepId = step.id;
  const top = makeEl('div', 'rb-step-top');
  const iconName = step.kind === 'thinking'
    ? 'sparkle'
    : step.state === 'error' || step.state === 'failed'
      ? 'alert-circle'
      : step.state === 'done' || step.state === 'completed'
        ? 'check-circle'
        : 'terminal';
  top.append(
    createIcon(iconName, { size: 13 }),
    makeEl('span', 'rb-step-title', step.title || step.kind),
    makeEl('span', 'rb-step-state', stepStateLabel(step.state)),
  );
  row.append(top);
  if (step.file) row.append(makeEl('div', 'rb-step-file', step.file));
  if (step.detail) row.append(makeEl('pre', 'rb-step-detail', step.detail));
  return row;
}

function renderWorkBlock(
  msg: RemoteMessageSnapshot,
  openState: Map<string, boolean>,
): HTMLElement | null {
  const steps = msg.steps ?? [];
  if (steps.length === 0) return null;
  const details = makeEl('details', 'rb-work-block');
  details.dataset.messageId = msg.id;
  const isRunning = msg.status === 'streaming';
  const storedOpen = openState.get(msg.id);
  details.open = storedOpen !== undefined ? storedOpen : isRunning;
  details.addEventListener('toggle', () => {
    openState.set(msg.id, details.open);
  });

  const summary = makeEl('summary', 'rb-work-summary');
  const runningCount = steps.filter(s => s.state === 'running' || s.state === 'in_progress').length;
  const summaryLabel = runningCount > 0
    ? `${steps.length} langkah · ${runningCount} berjalan`
    : `${steps.length} langkah selesai`;
  summary.append(
    createIcon('layers', { size: 14 }),
    makeEl('span', 'rb-work-label', summaryLabel),
    createIcon('chevron-down', { size: 14 }),
  );
  const body = makeEl('div', 'rb-work-body');
  for (const step of steps) {
    body.append(renderStepRow(step));
  }
  details.append(summary, body);
  return details;
}

function renderApprovalCard(
  approval: RemoteApprovalSnapshot,
  busy: boolean,
  onDecision: (approvalId: string, allow: boolean) => void,
): HTMLElement {
  const card = makeEl('div', 'rb-approval');
  card.dataset.approvalId = approval.id;
  const head = makeEl('div', 'rb-approval-head');
  head.append(
    createIcon('shield', { size: 15 }),
    makeEl('span', 'rb-approval-title', `Persetujuan diperlukan: ${approval.tool}`),
  );
  card.append(head);
  if (approval.path) card.append(makeEl('code', 'rb-approval-path', approval.path));
  if (approval.detail) card.append(makeEl('pre', 'rb-approval-detail', approval.detail));

  const actions = makeEl('div', 'rb-approval-actions');
  const denyBtn = createUiButton({
    label: 'Tolak',
    size: 'sm',
    variant: 'ghost',
    onClick: () => onDecision(approval.id, false),
  });
  const approveBtn = createUiButton({
    label: 'Setujui',
    size: 'sm',
    variant: 'primary',
    onClick: () => onDecision(approval.id, true),
  });
  denyBtn.disabled = busy;
  approveBtn.disabled = busy;
  actions.append(denyBtn, approveBtn);
  card.append(actions);
  return card;
}

export function renderConversationMessages(
  container: HTMLElement,
  snapshot: RemoteConversationSnapshot | null,
  opts: {
    workBlockOpen: Map<string, boolean>;
    pendingApprovals: Set<string>;
    onApprovalDecision: (approvalId: string, allow: boolean) => void;
  },
): void {
  if (!snapshot) {
    container.replaceChildren(
      makeEl('div', 'rb-empty', 'Pilih percakapan dari menu di kiri atas untuk mulai memantau atau mengirim pesan.'),
    );
    return;
  }
  if (snapshot.messages.length === 0) {
    container.replaceChildren(
      makeEl('div', 'rb-empty', 'Belum ada pesan dalam percakapan ini. Kirim instruksi pertama dari kolom di bawah.'),
    );
    return;
  }

  const nodes: HTMLElement[] = [];
  for (const msg of snapshot.messages) {
    if (msg.role === 'divider') {
      nodes.push(makeEl('div', 'rb-divider', msg.text || 'Sesi berlanjut'));
      continue;
    }
    if (msg.role === 'user') {
      const bubble = makeEl('article', 'rb-msg rb-msg-user');
      bubble.dataset.messageId = msg.id;
      bubble.append(makeEl('div', 'rb-msg-text', msg.text));
      nodes.push(bubble);
      continue;
    }

    const article = makeEl('article', 'rb-msg rb-msg-assistant');
    article.dataset.messageId = msg.id;
    const meta = makeEl('div', 'rb-msg-meta');
    meta.append(makeEl('span', 'rb-agent-pill', agentDisplayName(msg.agent)));
    if (msg.model) meta.append(makeEl('span', 'rb-model-text', msg.model));
    if (msg.status === 'streaming') meta.append(makeEl('span', 'remote-status-chip is-warn', 'Berjalan'));
    else if (msg.status === 'stopped') meta.append(makeEl('span', 'remote-status-chip is-warn', 'Dihentikan'));
    else if (msg.status === 'error') meta.append(makeEl('span', 'remote-status-chip is-danger', 'Gagal'));
    article.append(meta);

    const workBlock = renderWorkBlock(msg, opts.workBlockOpen);
    if (workBlock) article.append(workBlock);

    if (msg.checklist && msg.checklist.length > 0) {
      article.append(renderChecklist(msg.checklist));
    }

    const finalText = getFinalAssistantText(msg);
    if (finalText) {
      article.append(makeEl('div', 'rb-msg-text rb-final-answer', finalText));
    } else if (msg.status === 'streaming' && !workBlock) {
      article.append(makeEl('div', 'rb-thinking', 'Menunggu respons agen…'));
    }

    if (msg.notes && msg.notes.length > 0) {
      for (const note of msg.notes) {
        article.append(makeEl('div', 'rb-msg-note', note));
      }
    }

    if (msg.error?.message) {
      article.append(makeEl('div', 'rb-msg-error', msg.error.message));
    }

    if (msg.approvals && msg.approvals.length > 0) {
      for (const approval of msg.approvals) {
        article.append(
          renderApprovalCard(
            approval,
            opts.pendingApprovals.has(approval.id),
            opts.onApprovalDecision,
          ),
        );
      }
    }
    nodes.push(article);
  }
  container.replaceChildren(...nodes);
}

/**
 * Scroll-snap modal <dialog> navigation drawer adapted for mobile browsers.
 * Supports swipe-to-open/close, light-dismiss outside the sheet, and Escape slide-out.
 */
export function createRemoteDrawer(opts: {
  onSelectConversation: (id: string) => void;
  onRefresh: () => void;
  onDisconnect: () => void;
}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'rb-drawer';
  dialog.setAttribute('aria-label', 'Navigasi StasiunAI Remote');

  const scroller = makeEl('div', 'rb-drawer-scroller');
  const sheet = makeEl('aside', 'rb-drawer-sheet');
  const sentinel = makeEl('div', 'rb-drawer-outside');
  scroller.append(sheet, sentinel);
  dialog.append(scroller);

  let isOpen = false;
  let closingViaEscape = false;

  const closeImmediately = () => {
    if (dialog.open) dialog.close();
    isOpen = false;
    closingViaEscape = false;
  };

  const close = () => {
    if (!dialog.open) return;
    if (typeof scroller.scrollTo === 'function') {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      scroller.scrollTo({ left: scroller.scrollWidth, behavior: reduced ? 'auto' : 'smooth' });
      // Fallback close timer if scroll-snap observer doesn't fire (e.g., reduced motion or desktop layout).
      setTimeout(() => {
        if (dialog.open && scroller.scrollLeft >= sheet.offsetWidth * 0.7) {
          closeImmediately();
        }
      }, reduced ? 40 : 320);
    } else {
      closeImmediately();
    }
  };

  const open = () => {
    if (dialog.open) return;
    closingViaEscape = false;
    dialog.showModal();
    isOpen = true;
    // Double-rAF fallback for browsers without CSS scroll-initial-target.
    requestAnimationFrame(() => {
      scroller.scrollLeft = 0;
      requestAnimationFrame(() => {
        scroller.scrollTo?.({ left: 0, behavior: 'auto' });
      });
    });
  };

  // JS backdrop fallback for browsers without scroll-driven animations.
  const hasScrollTimeline = typeof CSS !== 'undefined' && CSS.supports?.('animation-timeline', 'scroll()');
  scroller.addEventListener('scroll', () => {
    const width = sheet.offsetWidth || 1;
    const progress = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / width));
    if (!hasScrollTimeline) {
      dialog.style.setProperty('--rb-drawer-backdrop', String(progress * 0.45));
    }
    if (isOpen && scroller.scrollLeft >= width * 0.96) {
      closeImmediately();
    }
  }, { passive: true });

  sentinel.addEventListener('click', () => close());
  dialog.addEventListener('cancel', (event) => {
    if (closingViaEscape) return;
    event.preventDefault();
    closingViaEscape = true;
    close();
  });

  function render(state: {
    hostName: string;
    workspace: HostWorkspaceSnapshot | null;
    activeConversationId: string | null;
    wsStatus: 'connected' | 'reconnecting' | 'disconnected';
  }): void {
    const header = makeEl('div', 'rb-drawer-header');
    const titleWrap = makeEl('div', 'rb-drawer-host');
    titleWrap.append(
      createIcon('monitor', { size: 16 }),
      makeEl('span', 'rb-drawer-host-name', state.hostName || 'Mac Remote'),
    );
    const closeBtn = createUiButton({
      label: '',
      icon: 'x',
      size: 'sm',
      variant: 'ghost',
      ariaLabel: 'Tutup menu',
      onClick: close,
    });
    header.append(titleWrap, closeBtn);

    const statusLabel = state.wsStatus === 'connected'
      ? 'Terhubung langsung'
      : state.wsStatus === 'reconnecting'
        ? 'Menyambung ulang…'
        : 'Terputus';
    const statusTone = state.wsStatus === 'connected' ? 'ok' : state.wsStatus === 'reconnecting' ? 'warn' : 'muted';
    const statusRow = makeEl('div', 'rb-drawer-status');
    statusRow.append(makeEl('span', `remote-status-chip is-${statusTone}`, statusLabel));

    const convSection = makeEl('section', 'rb-drawer-section');
    convSection.append(makeEl('h2', 'rb-drawer-heading', 'Percakapan'));
    const convs = state.workspace?.conversations ?? [];
    if (convs.length === 0) {
      convSection.append(makeEl('p', 'rb-drawer-empty', 'Belum ada percakapan tersedia.'));
    } else {
      const list = makeEl('div', 'rb-drawer-list');
      for (const conv of convs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `rb-drawer-item ${conv.id === state.activeConversationId ? 'is-active' : ''}`.trim();
        btn.append(createIcon('message', { size: 14 }), makeEl('span', 'rb-drawer-item-title', conv.title || 'Percakapan'));
        btn.addEventListener('click', () => {
          opts.onSelectConversation(conv.id);
          close();
        });
        list.append(btn);
      }
      convSection.append(list);
    }

    const cliSection = makeEl('section', 'rb-drawer-section');
    cliSection.append(makeEl('h2', 'rb-drawer-heading', 'Status CLI di Host'));
    const cliStatus = state.workspace?.cliStatus ?? {};
    const cliList = makeEl('div', 'rb-drawer-cli-list');
    for (const agent of ['claude', 'codex', 'agy'] as const) {
      const info = cliStatus[agent];
      const row = makeEl('div', 'rb-drawer-cli-row');
      row.append(
        makeEl('span', '', agentDisplayName(agent)),
        makeEl('span', `remote-status-chip ${info?.installed ? 'is-ok' : 'is-muted'}`, info?.installed ? 'Siap' : 'Tidak ada'),
      );
      cliList.append(row);
    }
    cliSection.append(cliList);

    const footer = makeEl('div', 'rb-drawer-footer');
    footer.append(
      createUiButton({
        label: 'Segarkan',
        icon: 'refresh',
        size: 'sm',
        variant: 'ghost',
        onClick: () => {
          opts.onRefresh();
          close();
        },
      }),
      createUiButton({
        label: 'Putuskan (PIN ulang)',
        icon: 'lock',
        size: 'sm',
        variant: 'ghost',
        onClick: () => {
          close();
          opts.onDisconnect();
        },
      }),
    );

    sheet.replaceChildren(header, statusRow, convSection, cliSection, footer);
  }

  return { el: dialog, open, close, render };
}
