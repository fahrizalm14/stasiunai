import { panelLabel } from './panel-language.js';
import { t } from '../core/i18n/index.js';
// Plan tab: displays latest agent plan step (checklist or Markdown) and collapsible previous plans.

import { createIcon } from './icons.js';
import { createMarkdownView } from './markdown.js';
import { createSpinner } from './spinner.js';

/**
 * Normalize a plan item's status to done | running | pending.
 * @param {any} item
 * @returns {'done'|'running'|'pending'}
 */
function normalizeItemStatus(item) {
  if (!item || typeof item !== 'object') return 'pending';
  if (item.completed === true || item.done === true || item.checked === true) return 'done';
  const raw = String(item.status ?? item.state ?? '').toLowerCase();
  if (/done|complete|finish|checked/.test(raw)) return 'done';
  if (/running|progress|active|current/.test(raw)) return 'running';
  return 'pending';
}

/**
 * Extract checklist items from a plan step detail if it is an array (or JSON-encoded array/object).
 * Returns null if the detail should be rendered as Markdown text instead.
 * @param {any} detail
 * @returns {Array<{ text: string, status: 'done'|'running'|'pending' }> | null}
 */
export function parsePlanItems(detail) {
  let parsed = detail;
  if (typeof detail === 'string') {
    const trimmed = detail.trim();
    if (!trimmed) return null;
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  let list = null;
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (parsed && typeof parsed === 'object') {
    for (const key of ['items', 'todos', 'steps', 'plan']) {
      if (Array.isArray(parsed[key])) {
        list = parsed[key];
        break;
      }
    }
  }
  if (!list || list.length === 0) return null;

  return list.map((entry) => {
    if (typeof entry === 'string') {
      return { text: entry, status: /** @type {const} */ ('pending') };
    }
    const text = String(
      entry?.text ?? entry?.content ?? entry?.title ?? entry?.step ?? entry?.description ?? '',
    ).trim() || JSON.stringify(entry);
    return { text, status: normalizeItemStatus(entry) };
  });
}

/**
 * Build a checklist DOM list for parsed plan items.
 * @param {Array<{ text: string, status: 'done'|'running'|'pending' }>} items
 * @param {boolean} [isLive]
 */
function renderChecklist(items, isLive = false) {
  const ul = document.createElement('ul');
  ul.className = 'plan-checklist';
  ul.setAttribute('role', 'list');

  for (const item of items) {
    const li = document.createElement('li');
    li.className = `plan-item is-${item.status}`;

    const iconSlot = document.createElement('span');
    iconSlot.className = 'plan-item-icon';
    if (item.status === 'done') {
      iconSlot.appendChild(createIcon('check-circle', { size: 14 }));
    } else if (item.status === 'running' && isLive) {
      iconSlot.appendChild(createSpinner({ size: 13 }));
    } else {
      iconSlot.appendChild(createIcon('circle', { size: 14 }));
    }

    const label = document.createElement('span');
    label.className = 'plan-item-text';
    label.textContent = item.text;

    li.append(iconSlot, label);
    ul.appendChild(li);
  }
  return ul;
}

/**
 * Render a single plan step either as a checklist or sanitized Markdown.
 * @param {import('./state.js').AgentStep} step
 * @param {boolean} [isLive]
 */
function renderPlanBody(step, isLive = false) {
  const todos = step.info?.op === 'todo' ? step.info.todos : null;
  if (todos?.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'panel-empty';
    panelLabel(empty, 'textContent', 'panel.static.0');
    return empty;
  }
  const items = parsePlanItems(todos) ?? parsePlanItems(step.detail);
  if (items) return renderChecklist(items, isLive);

  const md = createMarkdownView();
  const text = typeof step.detail === 'string' && step.detail.trim()
    ? step.detail
    : String(step.title || '');
  md.update(text);
  return md.host;
}

/**
 * Collect all `kind: 'plan'` steps from a conversation with their live state.
 * @param {import('./state.js').Conversation | null} conv
 */
function collectPlanEntries(conv) {
  /** @type {Array<{ step: import('./state.js').AgentStep, live: boolean }>} */
  const entries = [];
  for (const msg of conv?.messages || []) {
    const msgLive = msg.status === 'streaming';
    const msgTerminal = msg.status === 'done' || msg.status === 'error' || msg.status === 'stopped' || msg.status === 'superseded';
    for (const step of msg.steps || []) {
      if (step?.kind !== 'plan') continue;
      const live = msgLive || (!msgTerminal && conv?.running !== false && step.state === 'running');
      entries.push({ step, live });
    }
  }
  return entries;
}

/**
 * Collect all `kind: 'plan'` steps from a conversation in chronological order.
 * @param {import('./state.js').Conversation | null} conv
 */
export function collectPlanSteps(conv) {
  return collectPlanEntries(conv).map((entry) => entry.step);
}

/**
 * Create the Rencana (Plan) tab view.
 * @param {HTMLElement} container
 */
export function createPlanTab(container) {
  container.className = 'panel-tab-view panel-plan';

  const body = document.createElement('div');
  body.className = 'panel-plan-body';
  container.replaceChildren(body);

  let lastSignature = '';

  /** @param {import('./state.js').Conversation | null} conv */
  function render(conv) {
    const entries = collectPlanEntries(conv);
    const sig = `${conv?.id || ''}|${entries.map(({ step: p, live }) => `${p.id}:${p.state}:${live}:${p.title}:${typeof p.detail === 'string' ? p.detail : JSON.stringify(p.detail)}:${JSON.stringify(p.info?.todos ?? '')}`).join('||')}`;
    if (sig === lastSignature) return;
    lastSignature = sig;

    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'panel-empty';
      panelLabel(empty, 'textContent', 'panel.static.1');
      body.replaceChildren(empty);
      return;
    }

    const latest = entries[entries.length - 1];
    const previous = entries.slice(0, -1).reverse();

    const frag = document.createDocumentFragment();

    const currentCard = document.createElement('section');
    currentCard.className = 'plan-current';

    const header = document.createElement('div');
    header.className = 'plan-header';

    const titleEl = document.createElement('span');
    titleEl.className = 'plan-title';
    if (latest.step.title && latest.step.title !== 'Rencana') titleEl.textContent = latest.step.title;
    else panelLabel(titleEl, 'textContent', 'ui.extra.26');

    header.appendChild(titleEl);
    if (latest.live && latest.step.state === 'running') {
      const live = document.createElement('span');
      live.className = 'plan-live-badge';
      live.append(createSpinner({ size: 11 }), Object.assign(document.createElement('span'), { textContent: 'Berjalan' }));
      header.appendChild(live);
    }

    currentCard.append(header, renderPlanBody(latest.step, latest.live));
    frag.appendChild(currentCard);

    if (previous.length > 0) {
      const details = document.createElement('details');
      details.className = 'plan-history';

      const summary = document.createElement('summary');
      summary.className = 'plan-history-summary';
      panelLabel(summary, 'textContent', 'plan.previous', { count: previous.length });
      details.appendChild(summary);

      const list = document.createElement('div');
      list.className = 'plan-history-list';
      for (const { step: oldPlan } of previous) {
        const card = document.createElement('div');
        card.className = 'plan-history-card';
        if (oldPlan.title && oldPlan.title !== 'Rencana') {
          const oldTitle = document.createElement('div');
          oldTitle.className = 'plan-history-title';
          oldTitle.textContent = oldPlan.title;
          card.appendChild(oldTitle);
        }
        card.appendChild(renderPlanBody(oldPlan, false));
        list.appendChild(card);
      }
      details.appendChild(list);
      frag.appendChild(details);
    }

    body.replaceChildren(frag);
  }

  return { render };
}
