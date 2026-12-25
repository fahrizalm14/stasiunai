import { createIcon } from './icons.js';
import { appProjectFolder } from '../core/cli-skills.js';

/** Pseudo location for the Plugin page that lists Global and every project together. */
export const ALL = '*';

export function destinations(projects, folder, selected, home) {
  const paths = new Map();
  paths.set('', 'Global · Semua proyek');
  for (const project of projects ?? []) {
    if (project.path?.startsWith('/') && project.path !== home && project.path !== '/') {
      paths.set(project.path, 'Proyek · ' + project.name);
    }
  }
  for (const path of [folder, selected]) {
    if (path?.startsWith('/') && path !== home && path !== '/' && !paths.has(path)) {
      paths.set(path, 'Folder · ' + path.split('/').at(-1));
    }
  }
  return paths;
}

/** @param {Map<string, string>} paths @param {string} root */
function caption(paths, root) {
  if (root === ALL) return 'Semua lokasi';
  return root ? (paths.get(root) ?? root.split('/').at(-1)).replace(/^(Proyek|Folder) · /, '') : 'Global';
}

/** @param {any} data @param {string} root */
export function storagePath(data, root) {
  // Project entries are stored under ~/.stasiunai/projects/<id>, never inside the repo.
  return '~/' + (root ? appProjectFolder(root) : '.stasiunai') + '/'
    + (data.kind === 'MCP' ? 'mcp.json' : data.kind === 'Skills' ? 'skills/' : '');
}

/**
 * Location dropdown shared by the Plugin page and the Skill/MCP form.
 * Browsing a library changes only its storage destination, never the chat's cwd.
 * Without `change` the trigger is a read-only label.
 * @param {any} data
 * @param {any} group
 * @param {((root: string) => Promise<boolean>) | null} change
 * @param {(opts: any) => any} openMenu
 * @param {(root: string) => void} [onChange]
 * @param {{ allowAll?: boolean }} [opts] offer the "Semua lokasi" view (Plugin page only)
 */
export function locationMenu(data, group, change, openMenu, onChange, { allowAll = false } = {}) {
  const paths = data.paths ?? new Map(data.scopes.map(g => [g.root || '', g.scope]));
  let active = allowAll && data.all ? ALL : group?.root || '';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ext-location-trigger';
  trigger.setAttribute('aria-haspopup', 'menu');

  function paint() {
    if (active !== ALL && !paths.has(active)) paths.set(active, 'Folder · ' + active.split('/').at(-1));
    const text = document.createElement('span');
    text.textContent = caption(paths, active);
    trigger.replaceChildren(createIcon(active === ALL ? 'layers' : active ? 'folder' : 'globe', { size: 14 }), text);
    if (change) trigger.append(createIcon('chevron-down', { size: 13 }));
    trigger.title = active === ALL ? 'Global dan semua proyek' : active || 'Global · Semua proyek';
    trigger.setAttribute('aria-label', 'Lokasi: ' + caption(paths, active));
  }

  async function choose(root) {
    if (root === active) return;
    trigger.disabled = true;
    try {
      if (await change(root)) {
        active = root;
        if (trigger.isConnected) paint();
        onChange?.(root);
      }
    } finally { trigger.disabled = false; }
  }

  paint();
  if (!change) {
    trigger.disabled = true;
    trigger.classList.add('is-static');
    return trigger;
  }
  trigger.onclick = () => {
    const entry = root => ({
      label: caption(paths, root), icon: root ? 'folder' : 'globe', role: 'menuitemradio',
      checked: root === active, description: root || undefined, onSelect: () => choose(root),
    });
    const roots = [...paths.keys()].filter(r => r && r !== ALL);
    const projects = roots.filter(r => paths.get(r)?.startsWith('Proyek'));
    const folders = roots.filter(r => !paths.get(r)?.startsWith('Proyek'));
    /** @type {any[]} */
    const items = allowAll ? [{
      label: 'Semua lokasi', icon: 'layers', role: 'menuitemradio', checked: active === ALL,
      description: 'Global dan semua proyek', onSelect: () => choose(ALL),
    }, { separator: true }, entry('')] : [entry('')];
    if (projects.length) items.push({ sectionLabel: 'Proyek' }, ...projects.map(entry));
    if (folders.length) items.push({ sectionLabel: 'Folder' }, ...folders.map(entry));
    if (data.pickFolder) items.push({ separator: true }, {
      label: 'Pilih folder…', icon: 'folder-open',
      onSelect: () => data.pickFolder(active === ALL ? data.folder : active || data.folder, choose),
    });
    openMenu({ anchor: trigger, align: 'right', items });
  };
  return trigger;
}

/**
 * Form row: "Simpan di" label, location dropdown and the resulting storage path.
 * @param {any} data
 * @param {any} group
 * @param {((root: string) => Promise<boolean>) | null} change
 * @param {(opts: any) => any} openMenu
 */
export function locationField(data, group, change, openMenu) {
  const field = document.createElement('div');
  field.className = 'ext-location-field';
  const label = document.createElement('span');
  label.className = 'form-label';
  label.textContent = 'Simpan di';
  const path = document.createElement('code');
  path.className = 'ext-location-path';
  path.textContent = storagePath(data, group?.root || '');
  const trigger = locationMenu(data, group, change, openMenu, root => { path.textContent = storagePath(data, root); });
  const row = document.createElement('div');
  row.className = 'ext-location-row';
  row.append(label, trigger);
  field.append(row, path);
  return field;
}
