// Composer popover that switches skills or MCP servers on and off for the current chat.
import { createIcon } from './icons.js';
import { el, button } from './extension-library.js';

export interface ChatMenuItem {
  name: string;
  label?: string;
  scope?: string;
  description?: string;
  target?: string;
  enabled?: boolean;
}

export interface ChatMenuData<T extends ChatMenuItem = ChatMenuItem> {
  conv: { remote?: boolean; activePermission?: string };
  items: T[];
  errors: string[];
}

export interface ChatMenuHandlers<T extends ChatMenuItem = ChatMenuItem> {
  close: () => void;
  manage: () => void;
  makeToggle: (item: T) => HTMLButtonElement;
  info: (item: T) => void;
}

/**
 * Composer popover that switches skills or MCP servers on and off for the current chat.
 * Returns the search input to focus.
 */
export function renderChatMenu<T extends ChatMenuItem>(
  target: HTMLElement,
  data: ChatMenuData<T>,
  kind: 'Skills' | 'MCP',
  handlers: ChatMenuHandlers<T>,
): HTMLInputElement {
  const mcp = kind === 'MCP';
  const head = el('div', '', 'ext-menu-head');
  const titles = el('div', '', 'ext-menu-titles');
  titles.append(el('h2', mcp ? 'Konektor MCP' : 'Skills', 'ext-menu-title'), el('span', 'Pilihan untuk chat ini', 'ext-menu-sub'));
  const close = button('', handlers.close, 'panel-icon-btn');
  close.setAttribute('aria-label', 'Tutup');
  close.title = 'Tutup';
  close.append(createIcon('x', { size: 14 }));
  head.append(titles, close);

  const notice = mcpNotice(data.conv, mcp);
  const field = el('label', '', 'ext-search ext-menu-search');
  const search = el('input');
  search.type = 'search';
  search.placeholder = mcp ? 'Cari konektor' : 'Cari skill';
  search.setAttribute('aria-label', 'Cari ' + kind);
  field.append(createIcon('search', { size: 14 }), search);

  const list = el('div', '', 'ext-menu-list');
  list.setAttribute('role', 'list');
  const footer = el('div', '', 'ext-menu-foot');
  const manage = button('', handlers.manage, 'ext-menu-manage');
  manage.append(createIcon('settings', { size: 14 }), el('span', 'Kelola plugin'));
  footer.append(manage);

  target.replaceChildren(head, ...(notice ? [notice] : []), field, list);
  if (data.errors.length) target.append(el('p', data.errors.join('\n'), 'ext-menu-error'));
  target.append(footer);

  function render() {
    list.replaceChildren();
    const query = search.value.toLowerCase().trim();
    for (const item of data.items) {
      if (!item.name.toLowerCase().includes(query)) continue;
      const card = el('div', '', 'ext-card ext-menu-row');
      card.setAttribute('role', 'listitem');
      const icon = createIcon(item.scope === 'Bawaan' ? 'sparkle' : mcp ? 'globe' : 'layers', { size: 16 });
      const copy = el('div', '', 'ext-menu-copy');
      const name = el('div', '', 'ext-menu-name');
      name.append(el('strong', item.name), el('span', item.scope, 'ext-badge'));
      const desc = el('span', item.description || item.target || '', 'ext-menu-desc');
      desc.title = desc.textContent;
      copy.append(name, desc);
      card.append(icon, copy);
      if (mcp) {
        const info = button('', () => handlers.info(item), 'panel-icon-btn ext-menu-info');
        info.setAttribute('aria-label', 'Info ' + item.name);
        info.title = 'Info dan daftar alat';
        info.append(createIcon('info', { size: 14 }));
        card.append(info);
      }
      const toggle = handlers.makeToggle(item);
      toggle.classList.add('ext-switch');
      card.append(toggle);
      list.append(card);
    }
    if (!list.children.length) {
      list.append(el('p', query ? 'Tidak ada hasil yang cocok.'
        : mcp ? 'Belum ada konektor MCP. Tambahkan lewat Kelola plugin.' : 'Belum ada skill.', 'ext-menu-empty'));
    }
  }
  search.oninput = render;
  render();
  return search;
}

/** Explain why MCP servers will not load for the current chat mode. */
function mcpNotice(conv: ChatMenuData['conv'], mcp: boolean) {
  if (!mcp) return null;
  let text = '';
  if (conv.remote) text = 'MCP tidak dimuat dalam mode ini.';
  else if (conv.activePermission === 'read' || conv.activePermission === 'read-only') {
    text = 'Di mode Plan, MCP dimuat setelah Anda mengizinkannya.';
  }
  if (!text) return null;
  const note = el('p', '', 'ext-menu-notice');
  note.append(createIcon('info', { size: 14 }), el('span', text));
  return note;
}

/** Autocomplete list for `/skill` or `$skill` mentions. */
export function renderSkillSuggestions(
  menu: HTMLElement,
  items: ChatMenuItem[],
  prefix: string,
  pick: (name: string) => void,
): boolean {
  menu.replaceChildren();
  const names = new Set<string>();
  for (const item of [...items].reverse()) {
    if (names.has(item.name) || !item.name.startsWith(prefix)) continue;
    names.add(item.name);
    if (!item.enabled) continue;
    const row = button('', () => pick(item.name), 'popover-item has-desc ext-suggest');
    const text = el('span', '', 'popover-item-text');
    text.append(el('span', item.label ?? item.name, 'popover-item-label'), el('span', item.description || item.scope, 'popover-item-desc'));
    row.append(createIcon(item.scope === 'Bawaan' ? 'sparkle' : 'layers', { size: 14 }), text);
    if (item.scope) row.append(el('span', item.scope, 'ext-badge'));
    menu.append(row);
  }
  menu.classList.toggle('is-suggest', true);
  return menu.children.length > 0;
}
