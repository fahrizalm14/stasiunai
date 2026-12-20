import { createIcon } from './icons.js';
import { appProjectFolder } from '../core/cli-skills.js';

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
 */
export function locationMenu(data, group, change, openMenu, onChange) {
  const paths = data.paths ?? new Map(data.scopes.map(g => [g.root || '', g.scope]));
  let active = group?.root || '';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ext-location-trigger';
  trigger.setAttribute('aria-haspopup', 'menu');

  function paint() {
    if (!paths.has(active)) paths.set(active, 'Folder · ' + active.split('/').at(-1));
    const text = document.createElement('span');
    text.textContent = caption(paths, active);
    trigger.replaceChildren(createIcon(active ? 'folder' : 'globe', { size: 14 }), text);
    if (change) trigger.append(createIcon('chevron-down', { size: 13 }));
    trigger.title = active || 'Global · Semua proyek';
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
    const roots = [...paths.keys()].filter(Boolean);
    const projects = roots.filter(r => paths.get(r)?.startsWith('Proyek'));
    const folders = roots.filter(r => !paths.get(r)?.startsWith('Proyek'));
    const items = [entry('')];
    if (projects.length) items.push({ sectionLabel: 'Proyek' }, ...projects.map(entry));
    if (folders.length) items.push({ sectionLabel: 'Folder' }, ...folders.map(entry));
    if (data.pickFolder) items.push({ separator: true }, {
      label: 'Pilih folder…', icon: 'folder-open',
      onSelect: () => data.pickFolder(active || data.folder, choose),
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
