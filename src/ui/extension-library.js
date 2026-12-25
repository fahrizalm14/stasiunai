import { ALL, locationMenu } from './extension-location.js';
import { createIcon } from './icons.js';

export function el(tag, text = '', cls = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
export function button(label, run, cls = 'btn-secondary') {
  const node = el('button', label, cls);
  node.type = 'button';
  node.onclick = run;
  return node;
}
export function input(parent, title, value = '', type = 'text') {
  const label = el('label', '', 'form-field');
  label.append(el('span', title, 'form-label'));
  const field = el(type === 'area' ? 'textarea' : 'input', '', 'form-input');
  if (type === 'area') {
    field.classList.add('form-input-mono');
    field.rows = 14;
  } else field.type = type;
  field.value = value;
  label.append(field);
  parent.append(label);
  return field;
}

function iconButton(icon, title, action) {
  const node = button('', action, 'panel-icon-btn');
  node.title = title;
  node.setAttribute('aria-label', title);
  node.append(createIcon(icon, { size: 16 }));
  return node;
}

const PREVIEW = 5;

/** Loading placeholder that mirrors the Plugin page layout so nothing jumps when data arrives. */
export function librarySkeleton() {
  const body = el('div', '', 'ext-library ext-skeleton');
  body.setAttribute('aria-busy', 'true');
  const bone = cls => el('span', '', 'skeleton-line ' + cls);
  const heading = el('div', '', 'ext-headline');
  heading.append(bone('ext-bone-title'));
  const bar = el('div', '', 'ext-toolbar');
  bar.append(bone('ext-bone-search'), bone('ext-bone-tabs'), bone('ext-bone-button'));
  const section = el('div', '', 'ext-section');
  section.append(bone('ext-bone-label'));
  for (let n = 0; n < PREVIEW; n++) {
    const row = el('div', '', 'ext-bone-row');
    const copy = el('span', '', 'ext-copy');
    copy.append(bone('ext-bone-name'), bone('ext-bone-meta'));
    row.append(bone('ext-bone-icon'), copy);
    section.append(row);
  }
  body.append(el('span', 'Memuat plugin…', 'sr-only'), heading, bar, section);
  return body;
}

/**
 * Library-wide status: the default every chat starts with (a chat can still override it from its own menu).
 * @param {any} item
 */
export function statusBadge(item) {
  const [label, title, state] = item.kind === 'MCP' && !item.trusted
    ? ['Belum diizinkan', 'Aktifkan untuk mengizinkan koneksi ke server ini', 'pending']
    : item.enabled ? ['Aktif', 'Aktif untuk semua chat baru', 'on'] : ['Nonaktif', 'Tidak dimuat di chat baru', 'off'];
  const badge = el('span', label, 'ext-badge ext-status');
  badge.dataset.state = state;
  badge.title = title;
  return badge;
}

function pluginRow(item, handlers, render) {
  const builtin = item.scope === 'Bawaan';
  const skill = item.kind === 'Skills';
  const row = el('div', '', 'ext-card');
  const edit = () => handlers.edit(item.kind, item);
  const open = button('', edit, 'ext-entry');
  const copy = el('span', '', 'ext-copy');
  const name = el('span', '', 'ext-name');
  name.append(el('strong', item.name));
  if (!builtin) name.append(statusBadge(item));
  const meta = el('span', '', 'ext-meta');
  if (builtin) meta.append(el('span', 'Bawaan', 'ext-badge'));
  const type = builtin ? '' : skill ? 'Skill' : 'Konektor MCP';
  const parts = [type, item.description || item.target].filter(Boolean);
  if (parts.length) meta.append(el('span', parts.join(' · ')));
  copy.append(name, meta);
  open.append(createIcon(builtin ? 'sparkle' : skill ? 'layers' : 'globe', { size: 20 }), copy);
  const more = iconButton('more-horizontal', 'Opsi ' + item.name, () => {
    /** @type {any[]} */
    const items = [
      { label: builtin ? 'Lihat' : 'Edit', icon: builtin ? 'file' : 'pencil', onSelect: edit },
      { label: item.enabled ? 'Nonaktifkan' : 'Aktifkan', icon: 'check', onSelect: async () => {
        const toggle = handlers.makeToggle(item);
        toggle.checked = !item.enabled;
        await toggle.onchange();
        render();
      } },
    ];
    if (!skill && handlers.info) items.unshift({ label: 'Info dan alat', icon: 'info', onSelect: () => handlers.info(item) });
    if (skill) items.push({ label: 'Duplikat', icon: 'copy', onSelect: () => handlers.edit('Skills', null, {
      name: item.name + '-salinan', text: item.text.replace(/^name:.*$/m, 'name: ' + item.name + '-salinan'),
    }) });
    if (!builtin) items.push({ separator: true }, { label: 'Hapus', icon: 'trash', danger: true, onSelect: () => handlers.remove(item) });
    handlers.openMenu({ anchor: more, align: 'right', items });
  });
  more.setAttribute('aria-haspopup', 'menu');
  row.append(open, more);
  return row;
}

/**
 * Sections shown on the Plugin page: [key, heading, item predicate, optional path].
 * The "Semua lokasi" view lists Global first, then one section per project or folder.
 */
function sectionsFor(data, group) {
  const bundled = ['Bawaan', 'Bawaan StasiunAI', i => i.scope === 'Bawaan'];
  if (!data.all) {
    const groups = [[group.scope, 'Plugin Anda', i => i.scope === group.scope]];
    if (group.root) groups.push(['Global', 'Global', i => i.scope === 'Global']);
    return [...groups, bundled];
  }
  const paths = data.paths ?? new Map();
  const roots = data.scopes.map(g => g.root).filter(r => r && r !== ALL);
  return [
    ['', 'Global', i => i.scope === 'Global'],
    ...roots.map(r => [r, (paths.get(r) ?? r).replace(/^(Proyek|Folder) · /, ''), i => i.scope !== 'Bawaan' && i.root === r, r]),
    bundled,
  ];
}

export function libraryPage(page, data, group, handlers) {
  const body = el('div', '', 'ext-library');
  const heading = el('header', '', 'ext-headline');
  const title = el('h1', 'Plugin', 'gate-title');
  title.tabIndex = -1;
  heading.append(title, iconButton('x', 'Kembali ke chat', handlers.close));
  const bar = el('div', '', 'ext-toolbar');
  const field = el('label', '', 'ext-search');
  const search = el('input');
  search.type = 'search';
  search.placeholder = 'Cari';
  search.setAttribute('aria-label', 'Cari plugin');
  field.append(createIcon('search', { size: 15 }), search);
  const tabs = el('div', '', 'ext-tabs');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Jenis plugin');
  let filter = '';
  const expanded = new Set();
  const filters = [['', 'Semua'], ['MCP', 'Konektor'], ['Skills', 'Skills']];
  for (const [key, label] of filters) {
    tabs.append(button(label, () => { filter = key; render(); }, 'theme-segment-btn'));
  }
  const location = locationMenu(data, group, handlers.switchScope, handlers.openMenu, undefined, { allowAll: true });
  const add = button('', () => handlers.openMenu({ anchor: add, align: 'right', items: [
    { label: 'Konektor MCP', icon: 'globe', disabled: !group.mcp, onSelect: () => handlers.edit('MCP') },
    { label: 'Buat skill', icon: 'layers', onSelect: () => handlers.edit('Skills') },
    { label: 'Buat skill dengan AI', icon: 'sparkle', onSelect: handlers.start },
  ] }), 'btn-primary ext-add');
  add.setAttribute('aria-haspopup', 'menu');
  add.append(el('span', 'Tambahkan'), createIcon('chevron-down', { size: 14 }));
  bar.append(field, tabs, location, add);
  const sections = el('div', '', 'ext-sections');
  body.append(heading, bar, sections);
  page.replaceChildren(body);
  if (data.errors.length) body.append(el('p', data.errors.join('\n'), 'form-error'));

  function render() {
    filters.forEach(([key], index) => tabs.children[index].setAttribute('aria-pressed', String(key === filter)));
    sections.replaceChildren();
    const query = search.value.toLowerCase().trim();
    const groups = sectionsFor(data, group);
    for (const [scope, label, owns, path] of groups) {
      const items = data.items.filter(i => owns(i) && (!filter || i.kind === filter) &&
        [i.name, i.description, i.target].some(value => value?.toLowerCase().includes(query)));
      if (!items.length) continue;
      const section = el('section', '', 'ext-section');
      const head = el('div', '', 'ext-section-head');
      const title = el('h2');
      title.append(el('span', label));
      if (path) title.append(el('span', path, 'ext-section-path'));
      head.append(title);
      const all = expanded.has(scope) || query;
      if (items.length > PREVIEW && !query) {
        const more = button('', () => {
          if (expanded.has(scope)) expanded.delete(scope); else expanded.add(scope);
          render();
        }, 'ext-show-all');
        more.append(el('span', all ? 'Tampilkan lebih sedikit' : 'Tampilkan semua'),
          createIcon(all ? 'chevron-down' : 'chevron-right', { size: 14 }));
        head.append(more);
      }
      section.append(head);
      for (const item of all ? items : items.slice(0, PREVIEW)) section.append(pluginRow(item, handlers, render));
      sections.append(section);
    }
    if (!sections.children.length) {
      const type = filter === 'MCP' ? 'konektor' : filter ? 'skill' : 'plugin';
      sections.append(el('p', query ? 'Tidak ada hasil yang cocok.' :
        'Belum ada ' + type + ' di lokasi ini. Pilih Tambahkan untuk memulai.', 'ext-empty'));
    }
  }
  search.oninput = render;
  render();
  page.scrollTop = 0;
  title.focus();
}
