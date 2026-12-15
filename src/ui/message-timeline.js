import { createMarkdownView } from './markdown.js';

const kindLabels = {
  tool: 'Alat',
  command: 'Perintah',
  file: 'File',
  plan: 'Rencana',
  thinking: 'Berpikir',
};
const stateLabels = { running: 'Berjalan', error: 'Gagal', done: 'Selesai' };

function createStepRow(onOpen, handlers = {}) {
  const el = document.createElement('details');
  el.className = 'step-item';

  const summary = document.createElement('summary');
  const kind = document.createElement('span');
  kind.className = 'step-kind';
  const title = document.createElement('span');
  title.className = 'step-title';
  const status = document.createElement('span');
  status.className = 'step-status';
  const openLink = document.createElement('button');
  openLink.type = 'button';
  openLink.className = 'step-open';
  openLink.textContent = 'Buka di panel';
  openLink.hidden = true;
  summary.append(kind, title, openLink, status);
  el.append(summary);

  let step;
  let artifactPath = '';
  openLink.addEventListener('click', event => {
    // Inside <summary>: keep the click from toggling the step row.
    event.preventDefault();
    event.stopPropagation();
    if (artifactPath) handlers.onOpenArtifact?.(artifactPath);
  });
  let detail;
  function syncDetail() {
    if (!el.open || !step?.detail) {
      detail?.remove();
      detail = undefined;
      return;
    }
    if (!detail) {
      detail = document.createElement('pre');
      detail.className = 'step-detail';
      detail.tabIndex = 0;
      detail.setAttribute('aria-label', 'Keluaran langkah');
      el.append(detail);
    }
    if (detail.textContent !== step.detail) detail.textContent = step.detail;
  }

  summary.addEventListener('click', event => {
    if (!step?.detail) event.preventDefault();
  });
  el.addEventListener('toggle', () => {
    if (el.open) onOpen(el);
    syncDetail();
  });

  return {
    el,
    /** @param {import('./state.js').AgentStep} next */
    update(next) {
      if (next === step) return;
      step = next;
      const state = Object.hasOwn(stateLabels, step.state) ? step.state : 'done';
      el.dataset.state = state;
      kind.textContent = Object.hasOwn(kindLabels, step.kind) ? kindLabels[step.kind] : 'Langkah';
      title.textContent = step.title;
      status.textContent = stateLabels[state];
      artifactPath = step.kind === 'file' ? handlers.artifactForStep?.(step) ?? '' : '';
      openLink.hidden = !artifactPath || !handlers.onOpenArtifact;
      openLink.setAttribute('aria-label', `Buka ${artifactPath.split('/').pop() || 'artefak'} di panel`);
      summary.setAttribute('aria-disabled', String(!step.detail));
      summary.tabIndex = step.detail ? 0 : -1;
      if (!step.detail && el.open) el.open = false;
      syncDetail();
    },
  };
}

function createStepGroup(handlers) {
  const el = document.createElement('details');
  el.className = 'step-group';

  const summary = document.createElement('summary');
  const label = document.createElement('span');
  label.className = 'step-group-label';
  const preview = document.createElement('span');
  preview.className = 'step-group-preview';
  summary.append(label, preview);
  el.append(summary);

  const list = document.createElement('div');
  list.className = 'step-group-list';
  list.tabIndex = 0;
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', 'Daftar langkah agen');
  el.append(list);

  const rows = new Map();
  let steps = [];
  let openedRow;
  let openedBefore = false;

  function selectRow(row) {
    if (openedRow && openedRow !== row) openedRow.open = false;
    openedRow = row;
  }

  function syncRows() {
    steps.forEach((step, index) => {
      let row = rows.get(step.id);
      if (!row) {
        row = createStepRow(selectRow, handlers);
        rows.set(step.id, row);
      }
      row.update(step);
      const current = list.children[index];
      if (current !== row.el) list.insertBefore(row.el, current ?? null);
    });
    while (list.children.length > steps.length) {
      list.children[steps.length].remove();
    }
    if (rows.size > steps.length) {
      const ids = new Set(steps.map(step => step.id));
      for (const [id, row] of rows) {
        if (ids.has(id)) continue;
        if (openedRow === row.el) openedRow = undefined;
        rows.delete(id);
      }
    }
  }

  el.addEventListener('toggle', () => {
    if (!el.open) return;
    syncRows();
    if (!openedBefore && steps.length === 1 && steps[0].detail) {
      const first = rows.get(steps[0].id).el;
      first.open = true;
      selectRow(first);
    }
    openedBefore = true;
  });

  return {
    el,
    /** @param {import('./state.js').AgentStep[]} next */
    update(next) {
      if (next.length === steps.length && next.every((step, i) => step === steps[i])) return;
      steps = next;
      const running = steps.filter(step => step.state === 'running');
      const failed = steps.filter(step => step.state === 'error').length;
      const status = [`${steps.length} langkah`];
      if (running.length) status.push(`${running.length} berjalan`);
      if (failed) status.push(`${failed} gagal`);
      label.textContent = status.join(' · ');
      preview.textContent = (running.at(-1) ?? steps.at(-1)).title;
      if (el.open) syncRows();
    },
  };
}

/** @param {{ artifactForStep?: (step: object) => string, onOpenArtifact?: (path: string) => void }} [handlers] */
export function createMessageTimeline(handlers = {}) {
  const el = document.createElement('div');
  el.className = 'message-timeline';
  const textViews = new Map();
  const stepGroups = new Map();

  /** @param {string} text @param {import('./state.js').AgentStep[]} steps */
  function update(text, steps) {
    const keys = new Set();
    const nodes = [];
    let offset = 0;
    let precedingStep = null;
    let groupSteps = [];

    function flushGroup() {
      if (!groupSteps.length) return;
      const id = groupSteps[0].id;
      let group = stepGroups.get(id);
      if (!group) {
        group = createStepGroup(handlers);
        stepGroups.set(id, group);
      }
      group.update(groupSteps);
      keys.add(id);
      nodes.push(group.el);
      groupSteps = [];
    }

    function addText(end) {
      const segment = text.slice(offset, end);
      offset = end;
      if (!segment.trim()) return;
      flushGroup();
      let view = textViews.get(precedingStep);
      if (!view) {
        view = createMarkdownView();
        textViews.set(precedingStep, view);
      }
      view.update(segment);
      nodes.push(view.host);
    }

    for (const step of steps) {
      const end = Number.isSafeInteger(step.textOffset)
        ? Math.max(offset, Math.min(text.length, step.textOffset))
        : offset;
      addText(end);
      groupSteps.push(step);
      precedingStep = step.id;
    }
    addText(text.length);
    flushGroup();

    nodes.forEach((node, index) => {
      const current = el.children[index];
      if (current !== node) el.insertBefore(node, current ?? null);
    });
    const active = new Set(nodes);
    for (const [id, group] of stepGroups) {
      if (keys.has(id)) continue;
      group.el.remove();
      stepGroups.delete(id);
    }
    for (const [id, view] of textViews) {
      if (active.has(view.host)) continue;
      view.host.remove();
      textViews.delete(id);
    }
  }

  return { el, update };
}
