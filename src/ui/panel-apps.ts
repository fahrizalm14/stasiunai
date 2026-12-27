// Aplikasi tab: MCP shortcuts, their input form, and one slot for an interactive view. Opening the tab
// never runs a tool; only the run button does.
import { t } from '../core/i18n/index.js';
import { inputFields, readInput } from '../core/mcp/tool-input.js';
import type { AppShortcut, Candidates, OpenedTool, PreparedTool } from '../core/mcp/shortcuts.js';
import type { Loose } from '../core/untrusted.js';
import type { AppDock, AppView } from './mcp-app/view.js';
import { createInputForm } from './mcp-app/input-form.js';
import { createUiButton } from './primitives.js';

export interface AppsTabDeps {
  /** Folder whose shortcuts are listed. */
  folder: () => string;
  list: () => Promise<AppShortcut[]>;
  candidates: () => Promise<Candidates>;
  add: (shortcut: AppShortcut) => Promise<void>;
  remove: (id: string) => Promise<void>;
  prepare: (shortcut: AppShortcut) => Promise<PreparedTool>;
  run: (prepared: PreparedTool, args: Loose) => Promise<OpenedTool>;
  createView: (opened: OpenedTool) => AppView;
  /** Open the panel on this tab. */
  show: () => void;
  onCountChange: (count: number) => void;
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
};
const reason = (error: unknown) => (error instanceof Error && error.message ? error.message : t('apps.failed'));

export type AppsTab = ReturnType<typeof createAppsTab>;

export function createAppsTab(view: HTMLElement, deps: AppsTabDeps) {
  view.classList.add('panel-tab-view');
  const root = make('div', 'panel-apps');
  const listPage = make('div', 'panel-apps-list');
  const formPage = make('div', 'panel-apps-form');
  const viewPage = make('div', 'panel-apps-view');
  root.append(listPage, formPage, viewPage);
  view.append(root);

  const rows = make('ul', 'panel-apps-rows');
  const empty = make('p', 'panel-apps-note', t('apps.empty'));
  const found = make('div', 'panel-apps-list');
  const status = make('p', 'mcp-app-error');
  status.setAttribute('role', 'alert');
  const addButton = createUiButton({ label: t('apps.add'), icon: 'plus', variant: 'ghost', size: 'sm', onClick: () => void choose() });
  const head = make('div', 'panel-apps-head');
  head.append(make('h3', '', t('apps.shortcuts')), addButton);
  listPage.append(head, status, rows, empty, found);

  const viewTitle = make('h3');
  const backButton = createUiButton({ label: t('apps.back'), icon: 'chevron-left', variant: 'ghost', size: 'sm', onClick: () => leaveView(true) });
  const viewHead = make('div', 'panel-apps-head');
  viewHead.append(backButton, viewTitle);
  const slot = make('div', 'panel-apps-slot');
  viewPage.append(viewHead, slot);

  /** The chat view that borrowed the slot, or the shortcut view that lives in it. */
  let guest: (() => void) | null = null;
  let own: AppView | null = null;
  let opener: string | null = null;
  // A newer action, or closing the tab, makes a slower one drop its result.
  let action = 0;
  let folder = deps.folder();

  function show(page: HTMLElement) {
    for (const item of [listPage, formPage, viewPage]) item.hidden = item !== page;
  }
  function problem(error: unknown | null) {
    status.hidden = error === null;
    status.textContent = error === null ? '' : reason(error);
  }
  function clearSlot() {
    const leave = guest;
    guest = null;
    leave?.();
    own?.close();
    own = null;
    slot.replaceChildren();
  }
  function leaveView(focus: boolean) {
    action++;
    clearSlot();
    show(listPage);
    if (!focus) return;
    const row = [...rows.querySelectorAll<HTMLButtonElement>('.panel-apps-open')].find(item => item.dataset.id === opener);
    (row ?? addButton).focus();
  }

  async function refresh() {
    let items: AppShortcut[] = [];
    try { items = await deps.list(); } catch (error) { problem(error); }
    deps.onCountChange(items.length);
    empty.hidden = items.length > 0;
    rows.hidden = !items.length;
    rows.replaceChildren(...items.map(item => {
      const row = make('li', 'panel-apps-row');
      const open = make('button', 'panel-apps-open');
      open.type = 'button';
      open.dataset.id = item.id;
      open.append(make('span', '', item.title), make('span', '', item.server));
      open.addEventListener('click', () => void start(item));
      const remove = createUiButton({
        variant: 'icon', size: 'sm', icon: 'trash', ariaLabel: t('apps.remove', { name: item.title }), title: t('apps.remove', { name: item.title }),
        onClick: () => void deps.remove(item.id).then(refresh).then(() => addButton.focus(), problem),
      });
      row.append(open, remove);
      return row;
    }));
  }

  async function choose() {
    const mine = ++action;
    problem(null);
    addButton.disabled = true;
    found.replaceChildren(make('p', 'panel-apps-note', t('apps.loading')));
    try {
      const { connectors, tools, errors } = await deps.candidates();
      if (mine !== action) return;
      const notes = errors.map(text => make('p', 'mcp-app-error', text));
      if (!tools.length) notes.push(make('p', 'panel-apps-note', connectors ? t('apps.no_candidates') : t('apps.no_connectors')));
      const options = make('ul', 'panel-apps-rows');
      options.append(...tools.map(tool => {
        const row = make('li', 'panel-apps-row');
        const pick = make('button', 'panel-apps-open');
        pick.type = 'button';
        pick.append(make('span', '', tool.title), make('span', '', tool.server));
        pick.addEventListener('click', () => void deps.add(tool).then(async () => {
          row.remove();
          if (!options.children.length) options.remove();
          await refresh();
          addButton.focus();
        }).catch(problem));
        row.append(pick);
        return row;
      }));
      found.replaceChildren(...notes, ...(tools.length ? [options] : []));
      options.querySelector<HTMLButtonElement>('.panel-apps-open')?.focus();
    } catch (error) {
      if (mine === action) { found.replaceChildren(); problem(error); }
    } finally { addButton.disabled = false; }
  }

  async function start(shortcut: AppShortcut) {
    const mine = ++action;
    opener = shortcut.id;
    problem(null);
    found.replaceChildren();
    try {
      const prepared = await deps.prepare(shortcut);
      const fields = inputFields(prepared.tool.inputSchema);
      if (mine !== action) return;
      const form = createInputForm(fields, {
        title: shortcut.title, note: t('apps.run_note', { server: shortcut.server }),
        onBack: () => leaveView(true),
        async onRun(answers) {
          const opened = await deps.run(prepared, readInput(prepared.tool.inputSchema, answers));
          // The user left while the tool was running; its result is dropped.
          if (mine !== action) return;
          clearSlot();
          own = deps.createView(opened);
          viewTitle.textContent = shortcut.title;
          slot.append(own.el);
          show(viewPage);
          backButton.focus();
        },
      });
      formPage.replaceChildren(form.el);
      show(formPage);
      form.focus();
    } catch (error) { if (mine === action) problem(error); }
  }

  const dock: AppDock = {
    attach({ title, leave }) {
      action++;
      clearSlot();
      guest = leave;
      viewTitle.textContent = title;
      show(viewPage);
      deps.show();
      return slot;
    },
    detach(leave) {
      if (guest !== leave) return;
      guest = null;
      show(listPage);
    },
  };

  problem(null);
  show(listPage);
  return {
    dock,
    onShow: () => void refresh(),
    /** Another chat is active. A view opened from a shortcut stays only while the folder is the same. */
    onConversationChange() {
      if (folder !== deps.folder()) {
        folder = deps.folder();
        found.replaceChildren();
        leaveView(false);
      }
      void refresh();
    },
    /** The user closed the tab: views end or return to their chat. */
    onClose: () => leaveView(false),
  };
}
