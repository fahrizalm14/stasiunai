import { createUiButton } from './primitives.js';
import { createIcon } from './icons.js';
import { appProjectFolder } from '../core/cli-skills.js';
import type { PopoverMenuItem } from './popover.js';
import type { Project } from './state.js';

/** Pseudo location for the Plugin page that lists Global and every project together. */
export const ALL = '*';

export interface LocationScopeGroup {
  scope: string;
  root?: string;
}

export interface LocationData {
  all?: boolean;
  projectRoots?: ReadonlySet<string>;
  folder?: string;
  kind?: string;
  paths?: Map<string, string>;
  scopes: LocationScopeGroup[];
  pickFolder?: (initial: string, onPick: (root: string) => Promise<void> | void) => void;
}

export type LocationOpenMenu = (opts: {
  anchor: HTMLElement;
  align?: 'left' | 'right';
  items: PopoverMenuItem[];
  className?: string;
}) => unknown;

export function destinations(
  projects: Pick<Project, 'name' | 'path' | 'internalPath'>[] | null | undefined,
  folder: string | null | undefined,
  selected: string | null | undefined,
  home: string | null | undefined,
): Map<string, string> {
  const paths = new Map<string, string>();
  paths.set('', 'Global · Semua proyek');
  for (const project of projects ?? []) {
    const location = project.internalPath || project.path;
    if (location?.startsWith('/') && location !== home && location !== '/') {
      paths.set(location, 'Proyek · ' + project.name);
    }
  }
  for (const path of [folder, selected]) {
    if (path?.startsWith('/') && path !== home && path !== '/' && !paths.has(path)) {
      paths.set(path, 'Folder · ' + (path.split('/').at(-1) ?? path));
    }
  }
  return paths;
}

function caption(paths: Map<string, string>, root: string): string {
  if (root === ALL) return 'Semua lokasi';
  return root ? (paths.get(root) ?? root.split('/').at(-1) ?? root).replace(/^(Proyek|Folder) · /, '') : 'Global';
}

export function storagePath(data: { kind?: string; projectRoots?: ReadonlySet<string> }, root: string): string {
  // Project entries are stored under ~/.stasiunai/projects/<id>, never inside the repo.
  const base = data.projectRoots?.has(root) ? root : '~/' + (root ? appProjectFolder(root) : '.stasiunai');
  return base + '/'
    + (data.kind === 'MCP' ? 'mcp.json' : data.kind === 'Skills' ? 'skills/' : '');
}

/**
 * Location dropdown shared by the Plugin page and the Skill/MCP form.
 * Browsing a library changes only its storage destination, never the chat's cwd.
 * Without `change` the trigger is a read-only label.
 * @param opts offer the "Semua lokasi" view (Plugin page only)
 */
export function locationMenu(
  data: LocationData,
  group: LocationScopeGroup | null | undefined,
  change: ((root: string) => Promise<boolean>) | null,
  openMenu: LocationOpenMenu,
  onChange?: (root: string) => void,
  { allowAll = false }: { allowAll?: boolean } = {},
): HTMLButtonElement {
  const paths = data.paths ?? new Map<string, string>(data.scopes.map(g => [g.root || '', g.scope]));
  let active = allowAll && data.all ? ALL : group?.root || '';
  const trigger = createUiButton({ variant: 'custom', className: 'ext-location-trigger' });
  trigger.setAttribute('aria-haspopup', 'menu');

  function paint(): void {
    if (active !== ALL && !paths.has(active)) paths.set(active, 'Folder · ' + (active.split('/').at(-1) ?? active));
    const text = document.createElement('span');
    text.textContent = caption(paths, active);
    trigger.replaceChildren(createIcon(active === ALL ? 'layers' : active ? 'folder' : 'globe', { size: 14 }), text);
    if (change) trigger.append(createIcon('chevron-down', { size: 13 }));
    trigger.title = active === ALL ? 'Global dan semua proyek' : active || 'Global · Semua proyek';
    trigger.setAttribute('aria-label', 'Lokasi: ' + caption(paths, active));
  }

  async function choose(root: string): Promise<void> {
    if (root === active || !change) return;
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
    const entry = (root: string): PopoverMenuItem => ({
      label: caption(paths, root), icon: root ? 'folder' : 'globe', role: 'menuitemradio',
      checked: root === active, description: root || undefined, onSelect: () => choose(root),
    });
    const roots = [...paths.keys()].filter(r => r && r !== ALL);
    const projects = roots.filter(r => paths.get(r)?.startsWith('Proyek'));
    const folders = roots.filter(r => !paths.get(r)?.startsWith('Proyek'));
    const items: PopoverMenuItem[] = allowAll ? [{
      label: 'Semua lokasi', icon: 'layers', role: 'menuitemradio', checked: active === ALL,
      description: 'Global dan semua proyek', onSelect: () => choose(ALL),
    }, { separator: true }, entry('')] : [entry('')];
    if (projects.length) items.push({ sectionLabel: 'Proyek' }, ...projects.map(entry));
    if (folders.length) items.push({ sectionLabel: 'Folder' }, ...folders.map(entry));
    if (data.pickFolder) {
      const pickFolder = data.pickFolder;
      items.push({ separator: true }, {
        label: 'Pilih folder…', icon: 'folder-open',
        onSelect: () => pickFolder(active === ALL ? (data.folder ?? '') : active || (data.folder ?? ''), choose),
      });
    }
    openMenu({ anchor: trigger, align: 'right', items, className: 'popover-location-menu' });
  };
  return trigger;
}

/**
 * Form row: "Simpan di" label, location dropdown and the resulting storage path.
 */
export function locationField(
  data: LocationData,
  group: LocationScopeGroup | null | undefined,
  change: ((root: string) => Promise<boolean>) | null,
  openMenu: LocationOpenMenu,
): HTMLDivElement {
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
