import { createUiSwitch } from './primitives.js';
import { ALL, destinations, locationField } from './extension-location.js';
import { catalog, httpServer, mcpServerOf, parseSkill, type CatalogScope, type McpItem } from '../core/extensions.js';
import { endConnector } from '../core/mcp/connectors.js';
import { mcpHubFor } from '../core/mcp/turn.js';
import { removePackage, type InstallTarget } from '../core/mcpb/install.js';
import { readSkillBlock } from '../core/chat-actions.js';
import { isBuiltinSkill } from '../core/builtin-skills.js';
import { lineDiff } from '../core/step-info.js';
import { setButtonBusy } from './spinner.js';
import { createPopover } from './popover.js';
import { createIcon } from './icons.js';
import { t } from '../core/i18n/index.js';

import { el, button, input, libraryPage, librarySkeleton } from './extension-library.js';
import type { ExtensionLibraryItem } from './extension-library.js';
import { renderChatMenu, renderSkillSuggestions } from './extension-chat-menu.js';
import { loadTools, openMcpInfo, renderTools, showCachedTools, toolsKey } from './extension-tools.js';
import { editPackage, reviewPackageFile } from './extension-packages.js';
import type { Platform } from '../platform/contract.js';
import type { Conversation, Project } from './state.js';
import type { PopoverMenuItem } from './popover.js';

// Store repo and extension catalog items share dynamic runtime shapes across SQLite/fake/tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ExtensionRepo = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ExtensionCatalogGroup = any;

interface McpAuthValues {
  bearer?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}

type ExtensionKind = 'MCP' | 'Skills';

interface ExtensionItem extends ExtensionLibraryItem {
  name: string;
  kind: ExtensionKind;
  scope: string;
  root?: string;
  base?: string;
  text?: string;
  target?: string;
  authKey: string;
  keyBase?: string;
  auth?: McpAuthValues;
  enabled: boolean;
  trusted?: boolean;
  toggle: (enabled: boolean, conversationId: string | null) => Promise<void>;
}

interface ExtensionData {
  [key: string]: unknown;
  platform: Platform;
  repo: ExtensionRepo;
  conv: Conversation;
  paths: Map<string, string>;
  projectRoots?: ReadonlySet<string>;
  kind: ExtensionKind | '';
  pickFolder: (initial: string, onPick: (root: string) => Promise<void> | void) => void;
  folder: string;
  group: ExtensionCatalogGroup;
  items: ExtensionItem[];
  scopes: ExtensionCatalogGroup[];
  errors: string[];
  all?: boolean;
}

interface SkillDraft {
  name?: string;
  description?: string;
  text?: string;
  review?: boolean;
}

export interface ExtensionsContext {
  platform: Platform | null;
  repo: ExtensionRepo;
  folder: string;
  conv: Conversation;
  projects: Project[];
}

export interface MountExtensionsOptions {
  main: HTMLElement;
  sidebar: HTMLElement;
  composer: HTMLElement;
  context: () => ExtensionsContext;
  start: (root: string) => Promise<Conversation | null | undefined>;
  closeDrawer: () => void;
  notify: (message: string) => void;
  persist: (conv: Conversation) => Promise<unknown>;
  pickFolder: (initial: string, onPick: (root: string) => Promise<void> | void) => void;
  pickPackage?: (initial: string, onPick: (file: string) => Promise<void>) => void;
  popover?: ReturnType<typeof createPopover>;
  rightPanel?: { isOpen(): boolean; setOpen(open: boolean, persist?: boolean): void };
  onPageChange?: (open: boolean) => void;
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '');
}

function asMcpAuth(value: unknown): McpAuthValues {
  if (!value || typeof value !== 'object') return {};
  const record = value as Record<string, unknown>;
  const strRecord = (raw: unknown): Record<string, string> | undefined => {
    if (!raw || typeof raw !== 'object') return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  };
  return {
    bearer: typeof record.bearer === 'string' ? record.bearer : undefined,
    headers: strRecord(record.headers),
    query: strRecord(record.query),
  };
}

export function skillCard() {
  const node = el('section', '', 'memory-card ext-card');
  node.hidden = true;
  return { node, update(text: string) {
    const block = readSkillBlock(text);
    node.hidden = true;
    if (!block) return text;
    try {
      const skill = parseSkill(block.body);
      node.replaceChildren(el('strong', skill.name, 'memory-card-text'), el('p', skill.description, 'memory-card-text'),
        button('Tinjau skill', () => node.dispatchEvent(new CustomEvent('review-skill', { bubbles: true, detail: skill }))));
      node.hidden = false;
      return text.slice(0, block.start).replace(/\r?\n$/, '');
    } catch { return text; }
  } };
}

export function mountExtensions({ main, sidebar, composer, context, start, closeDrawer, notify, persist, pickFolder, pickPackage, popover, rightPanel, onPageChange }: MountExtensionsOptions) {
  const page = el('section', '', 'ext-page');
  const menu = el('div', '', 'popover-menu ext-menu');
  const editor = el('dialog', '', 'stasiun-dialog ext-editor');
  const textarea = composer.querySelector<HTMLTextAreaElement>('.composer-textarea');
  if (!textarea) throw new Error('Composer textarea tidak ditemukan.');
  const composerInput = textarea;
  main.append(page, editor, menu);
  const actionsMenu = popover ?? createPopover(main);
  const creationRoots = new WeakMap<Conversation, string>();
  // A modal dialog sits in the top layer, so its dropdowns must render inside it.
  function restoreMenu() {
    if (actionsMenu.panel?.parentNode === editor) actionsMenu.mountPoint.append(actionsMenu.panel);
  }
  function editorMenu(opts: { anchor: HTMLElement; x?: number; y?: number; items: PopoverMenuItem[] }) {
    if (actionsMenu.panel && actionsMenu.panel.parentNode !== editor) editor.append(actionsMenu.panel);
    return actionsMenu.openMenu(opts);
  }
  function positionMenu() {
    if (menu.hidden) return;
    const box = main.getBoundingClientRect();
    const anchor = composerInput.getBoundingClientRect();
    menu.style.left = Math.max(0, anchor.left - box.left) + 'px';
    menu.style.width = Math.min(380, anchor.width) + 'px';
    const above = anchor.top - box.top;
    const below = box.bottom - anchor.bottom;
    const openBelow = menu.classList.contains('is-suggest') && above < 180 && below > above;
    menu.style.top = openBelow ? Math.max(0, anchor.bottom - box.top + 4) + 'px' : '';
    menu.style.bottom = openBelow ? '' : Math.max(0, box.bottom - anchor.top + 4) + 'px';
    menu.style.maxHeight = Math.max(0, (openBelow ? below : above) - 8) + 'px';
  }
  if (typeof ResizeObserver === 'function') new ResizeObserver(positionMenu).observe(main);
  main.addEventListener('pointerdown', e => {
    if (e.target instanceof Node && !menu.contains(e.target) && !editor.open) {
      menu.hidden = true;
      if (page.hidden) generation++;
    }
  });
  composerInput.addEventListener('draft-change', () => {
    menu.hidden = true;
    if (page.hidden) generation++;
  });
  let generation = 0;
  let owner: Conversation | undefined;
  let restorePanel = false;
  let libraryRoot = '';
  function setLibraryOpen(open: boolean) {
    if (page.hidden === !open) return;
    page.hidden = !open;
    if (open) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
    onPageChange?.(open);
  }
  function close() {
    generation++;
    setLibraryOpen(false);
    menu.hidden = true;
    if (editor.open) editor.close();
    if (restorePanel) rightPanel?.setOpen(true, false);
    restorePanel = false;
  }
  page.hidden = menu.hidden = true;
  function confirmAction(message: string): Promise<boolean> {
    return new Promise(resolve => {
      const dialog = el('dialog', '', 'stasiun-dialog panel-confirm-dialog');
      const footer = el('div', '', 'dialog-footer');
      const deleting = message.startsWith('Hapus ');
      const title = deleting ? 'Hapus plugin' : 'Izinkan koneksi';
      dialog.setAttribute('aria-label', title);
      footer.append(button('Batal', () => dialog.close()),
        button(deleting ? 'Hapus' : 'Izinkan', () => dialog.close('yes'), deleting ? 'btn-primary is-danger' : 'btn-primary'));
      dialog.append(el('h2', title, 'dialog-title'), el('p', message, 'dialog-body'), footer);
      dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'yes'); };
      main.append(dialog);
      dialog.showModal();
    });
  }
  function guard<A extends unknown[]>(fn: (...args: A) => Promise<unknown> | unknown) {
    return async (...args: A) => {
      try { await fn(...args); } catch (e) { notify(asErrorMessage(e)); }
    };
  }
  const load = async (kind: ExtensionKind | '', chat = false, root?: string): Promise<ExtensionData> => {
    const { platform, repo, folder, conv, projects } = context();
    if (!platform || !repo) throw Error('Penyimpanan belum siap.');
    owner = conv;
    const home = await platform.fs.home();
    const scoped = new Map(projects.flatMap(project => project.internalPath ? [[project.internalPath, project] as const] : []));
    const projectRoots = new Set(scoped.keys());
    const activeRoot = projects.find(project => project.id === conv.projectId)?.internalPath;
    const paths = destinations(projects, activeRoot || folder, root === ALL ? '' : root, home);
    if (root === ALL) return loadAll(platform, repo, conv, paths, kind, folder, scoped);
    const selected = root ?? activeRoot ?? (paths.has(folder) ? folder : '');
    if (!paths.has(selected)) throw Error('Pilih folder proyek selain folder utama pengguna.');
    const result = await catalog(platform, repo, selected, chat ? conv.id : null, kind, scoped.get(selected) ?? null);
    const group = result.scopes.find(g => g.root === selected);
    if (!group) throw Error(result.errors[0] || 'Lokasi tidak tersedia.');
    return { platform, repo, conv, paths, kind, pickFolder, folder, group, projectRoots, ...result, items: result.items as ExtensionItem[] };
  };

  // Every location at once: Global plus each known project or folder, read-only merge of their catalogs.
  async function loadAll(
    platform: Platform,
    repo: ExtensionRepo,
    conv: Conversation,
    paths: Map<string, string>,
    kind: ExtensionKind | '',
    folder: string,
    scoped: ReadonlyMap<string, Project>,
  ): Promise<ExtensionData> {
    const roots = [...paths.keys()];
    const results = await Promise.all(roots.map(r => catalog(platform, repo, r, null, kind, scoped.get(r) ?? null)
      .catch(error => ({ items: [], scopes: [], errors: [asErrorMessage(error)] }))));
    const items: ExtensionItem[] = [];
    const scopes: ExtensionCatalogGroup[] = [];
    const errors: string[] = [];
    results.forEach((result, index) => {
      const r = roots[index];
      const label = r ? (paths.get(r) ?? r).replace(/^(Proyek|Folder) · /, '') + ' · ' : '';
      const resultItems = result.items as ExtensionItem[];
      if (!r) items.push(...resultItems.filter(i => i.scope === 'Bawaan'));
      items.push(...resultItems.filter(i => i.scope !== 'Bawaan' && (i.root ?? '') === r));
      scopes.push(...result.scopes.filter(g => g.root === r));
      errors.push(...result.errors.map(e => label + e));
    });
    const group = scopes.find(g => g.root === '');
    if (!group) throw Error(errors[0] || 'Lokasi tidak tersedia.');
    return { platform, repo, conv, paths, kind, pickFolder, folder, group, items, scopes, projectRoots: new Set(scoped.keys()), errors: [...new Set(errors)], all: true };
  }
  /** Storage group that owns a catalog item; built-ins fall back to the current group. */
  const groupOf = (data: ExtensionData, item: ExtensionItem | null | undefined, fallback: ExtensionCatalogGroup): ExtensionCatalogGroup =>
    data.scopes.find(g => item?.base && g.root === (item.root ?? '')) ?? fallback;

  /** Running views and agent relays of a connector end together with its permission. */
  const stopConnector = (data: ExtensionData, item: ExtensionItem, owner: string | null = null): Promise<void> =>
    endConnector(mcpHubFor(data.platform), item as unknown as McpItem, owner);

  function packageTarget(data: ExtensionData, scope: CatalogScope): InstallTarget {
    return { platform: data.platform, repo: data.repo, hub: mcpHubFor(data.platform), scope };
  }
  function packageActions(data: ExtensionData, group: CatalogScope) {
    const id = generation;
    const stillCurrent = () => generation === id && context().conv === data.conv && !page.hidden;
    const target = packageTarget(data, group);
    const choose = (expected?: McpItem) => pickPackage?.(group.root || data.folder, async file => {
      if (!stillCurrent()) return;
      const finish = async () => { if (stillCurrent()) await show('', false, expected || libraryRoot === ALL ? libraryRoot : group.root); };
      await reviewPackageFile(editor, target, { file, location: group.root, expected, stillCurrent, finish });
    });
    const finish = async () => { if (stillCurrent()) await show('', false, libraryRoot); };
    return { choose, edit: (item: McpItem) => editPackage(editor, target, item, { stillCurrent, finish, update: () => choose(item) }) };
  }

  function choosePackageLocation(data: ExtensionData, initialGroup: CatalogScope): void {
    const id = generation;
    const stillCurrent = () => generation === id && context().conv === data.conv && !page.hidden && editor.open;
    let group = initialGroup;
    const title = 'Pasang paket MCPB';
    const heading = el('header', '', 'ext-editor-head');
    heading.append(el('h2', title, 'ext-editor-title'));
    const form = el('div', '', 'dialog-form ext-form');
    const footer = el('div', '', 'dialog-footer ext-actions');
    const error = el('p', '', 'form-error');
    error.setAttribute('role', 'alert');
    const next = button('Pilih file…', () => {
      if (!stillCurrent()) return;
      const { choose } = packageActions(data, group);
      restoreMenu();
      editor.close();
      choose();
    }, 'btn-primary');
    next.disabled = !group.mcp;
    form.append(locationField({ ...data, kind: 'MCP' }, group, async root => {
      if (!stillCurrent()) return false;
      next.disabled = true;
      error.textContent = '';
      try {
        const selected = await load('MCP', false, root);
        if (!stillCurrent()) return false;
        if (!selected.group.mcp) throw Error(selected.errors[0] || 'MCP tidak tersedia.');
        group = selected.group;
        return true;
      } catch (cause) { error.textContent = asErrorMessage(cause); return false; }
      finally { next.disabled = !group.mcp; }
    }, editorMenu), error);
    footer.append(button('Batal', () => editor.close()), next);
    restoreMenu();
    editor.setAttribute('aria-label', title);
    editor.replaceChildren(heading, form, footer);
    editor.oncancel = null;
    editor.onclose = () => { restoreMenu(); if (!editor.open) editor.replaceChildren(); };
    editor.showModal();
  }

  /** Delete a user-owned skill or MCP server after confirmation. Resolves to false when cancelled. */
  async function removeItem(data: ExtensionData, group: ExtensionCatalogGroup, item: ExtensionItem): Promise<boolean> {
    if (item.scope === 'Bawaan') throw Error('Plugin bawaan tidak dapat dihapus.');
    if (!await confirmAction('Hapus ' + item.name + ' dari ' + (group.root || 'Global') + '?')) return false;
    if (item.kind === 'Skills') await group.skills.save(item.name, null, item.text);
    else if (item.bundle) await removePackage(packageTarget(data, group), item as unknown as McpItem);
    else {
      await stopConnector(data, item);
      await group.mcp.save(item.name, null);
      await data.repo.setSetting(item.authKey, {});
    }
    return true;
  }

  function edit(data: ExtensionData, kind: ExtensionKind, group: ExtensionCatalogGroup, item: ExtensionItem | null, draft?: SkillDraft) {
    data = { ...data, kind };
    const skill = kind === 'Skills';
    const locked = item?.scope === 'Bawaan';
    const form = el('div', '', 'dialog-form ext-form');
    const error = el('div', '', 'form-error');
    error.setAttribute('role', 'alert');
    const actions = el('div', '', 'dialog-footer ext-actions');
    const heading = el('header', '', 'ext-editor-head');
    restoreMenu();
    editor.replaceChildren(heading, form, error, actions);
    editor.oncancel = null;
    editor.onclose = () => { restoreMenu(); if (!editor.open) editor.replaceChildren(); };
    const title = locked ? 'Skill bawaan' : (draft?.review ? 'Tinjau ' : item ? 'Edit ' : 'Tambah ') + (skill ? 'skill' : 'server MCP');
    editor.setAttribute('aria-label', title);
    const dismiss = button('', () => editor.close(), 'dialog-close');
    dismiss.setAttribute('aria-label', 'Tutup');
    dismiss.append(createIcon('x', { size: 16 }));
    const headCopy = el('div', '', 'ext-editor-copy');
    headCopy.append(el('h2', title, 'ext-editor-title'), el('p', locked
      ? 'Skill bawaan StasiunAI hanya dapat dibaca.'
      : skill ? 'Instruksi yang dapat dipanggil agen saat tugasnya cocok.'
        : 'Hubungkan server MCP lewat HTTP agar alatnya tersedia di chat.', 'ext-editor-desc'));
    heading.append(headCopy, dismiss);
    const fields = el('div', '', 'dialog-form');
    form.append(fields);
    let pending = false;
    const run = (fn: () => Promise<unknown> | unknown) => async (event?: Event) => {
      if (pending || changing) return;
      pending = true;
      const trigger = typeof HTMLButtonElement !== 'undefined' && event?.currentTarget instanceof HTMLButtonElement
        ? event.currentTarget
        : null;
      if (trigger) setButtonBusy(trigger, true);
      error.textContent = '';
      try { await fn(); } catch (e) { error.textContent = asErrorMessage(e); }
      finally {
        if (trigger) setButtonBusy(trigger, false);
        pending = false;
      }
    };
    let refreshDraft = () => {};
    let changing = false;
    async function switchLocation(root: string): Promise<boolean> {
      if (pending || changing) return false;
      changing = true;
      try {
        const next = await load(kind, false, root);
        if (!editor.open || context().conv !== data.conv) return false;
        if (!skill && !next.group.mcp) throw Error(next.errors[0] || 'MCP tidak tersedia.');
        data = next;
        group = next.group;
        error.textContent = '';
        refreshDraft();
        return true;
      } catch (e) { error.textContent = asErrorMessage(e); return false; }
      finally { changing = false; }
    }
    if (!locked) fields.append(locationField(data, group, item ? null : switchLocation, editorMenu));
    const name = input(fields, skill ? 'Nama skill' : 'Nama server', item?.name ?? draft?.name ?? '');
    name.placeholder = skill ? 'contoh-skill' : 'nama-server';
    name.disabled = Boolean(item || (draft?.text && draft.review));
    const finish = async () => {
      editor.close();
      if (!page.hidden) await show('', false, libraryRoot === ALL ? ALL : group.root);
      else if (!menu.hidden) await show(kind, true);
      notify('Perubahan tersimpan di ' + (group.root || 'Global') + '.');
    };
    actions.append(button(locked ? 'Tutup' : 'Batal', () => editor.close()));
    if (skill) {
      const source = draft?.text ?? item?.text;
      const description = source ? null : input(form, 'Kapan skill ini digunakan?');
      if (description) description.placeholder = 'Misalnya, saat meninjau perubahan kode sebelum commit';
      const content = input(form, source ? 'SKILL.md' : 'Instruksi', source ?? '', 'area');
      content.placeholder = 'Tulis langkah yang perlu diikuti agen…';
      content.readOnly = locked;
      content.rows = source ? 14 : 8;
      content.spellcheck = false;
      const documentText = () => description
        ? ['---', 'name: ' + name.value, 'description: ' + description.value.trim(), '---', '', content.value].join('\n')
        : content.value;
      const preview = el('pre', '', 'ext-output form-input-mono');
      form.append(preview);
      let previous: ExtensionItem | undefined;
      const save = button('Simpan skill', run(async () => {
        const text = documentText();
        const parsed = parseSkill(text);
        if (parsed.name !== name.value || isBuiltinSkill(parsed.name)) throw Error('Nama harus sesuai metadata dan bukan nama bawaan.');
        await group.skills.save(name.value, text, previous?.text ?? null);
        await finish();
      }), 'btn-primary');
      function refresh() {
        previous = item ?? (draft?.review ? data.items.find(i => i.scope === group.scope && (i.root ?? '') === group.root && i.name === name.value) : undefined);
        save.textContent = previous ? 'Perbarui skill' : 'Simpan skill';
        preview.textContent = previous && previous.text !== content.value
          ? lineDiff(previous.text ?? '', content.value).diff.join('\n') : '';
      }
      if (source) name.oninput = () => { content.value = content.value.replace(/^name:.*$/m, 'name: ' + name.value); };
      refreshDraft = content.oninput = refresh;
      refresh();
      if (!locked) actions.append(save);
    } else {
      const url = input(form, 'URL HTTP', item?.target, 'url');
      url.placeholder = 'https://example.com/mcp';
      const authBox = el('details', '', 'ext-auth');
      const authTitle = el('summary', '', 'ext-auth-summary');
      authTitle.append(createIcon('chevron-right', { size: 14 }), el('span', 'Autentikasi dan parameter'), el('span', 'Opsional', 'ext-badge'));
      authBox.append(authTitle);
      const authFields = el('div', '', 'dialog-form');
      authBox.append(authFields);
      form.append(authBox);
      const bearer = input(authFields, 'Bearer token', '', 'password');
      const pairs = (title: string, entries?: Record<string, string>) => {
        const list = el('div');
        const rows = new Set<[HTMLInputElement, HTMLInputElement]>();
        function add(key = '', value = '') {
          const row = el('div', '', 'form-path-row');
          const k = input(row, 'Kunci', key);
          const v = input(row, 'Nilai', value, 'password');
          const pair: [HTMLInputElement, HTMLInputElement] = [k, v];
          rows.add(pair);
          const remove = button('', () => { rows.delete(pair); row.remove(); }, 'panel-icon-btn ext-pair-remove');
          remove.title = 'Hapus';
          remove.setAttribute('aria-label', 'Hapus ' + title.toLowerCase());
          remove.append(createIcon('trash', { size: 14 }));
          row.append(remove);
          list.append(row);
        }
        for (const [k, v] of Object.entries(entries ?? {})) add(k, v);
        const block = el('div', '', 'ext-pairs');
        const more = button('', () => add(), 'ext-pair-add');
        more.append(createIcon('plus', { size: 14 }), el('span', title));
        block.append(list, more);
        authFields.append(block);
        return () => Object.fromEntries([...rows].map(([k, v]) => [k.value.trim(), v.value]));
      };
      const auth = item?.auth ?? {};
      bearer.value = auth.bearer ?? '';
      authBox.open = Boolean(bearer.value || Object.keys(auth.headers ?? {}).length || Object.keys(auth.query ?? {}).length);
      const headers = pairs('Header', auth.headers);
      const query = pairs('Parameter URL', auth.query);
      const values = () => ({ bearer: bearer.value, headers: headers(), query: query() });
      const server = () => {
        if (item && url.value !== item.target && (bearer.value || Object.keys(headers()).length || Object.keys(query()).length)) {
          throw Error('Untuk mengganti alamat, hapus autentikasi lama dahulu atau buat MCP baru.');
        }
        return httpServer(name.value, url.value, values());
      };
      const tools = el('div');
      tools.setAttribute('role', 'status');
      authFields.append(el('span', 'Rahasia disimpan di SQLite lokal. Parameter URL dapat tercatat di log server.', 'ext-hint'));
      const toolsSection = el('section', '', 'ext-info-tools');
      const toolsHead = el('div', '', 'ext-section-head');
      toolsHead.append(el('h3', 'Daftar alat', 'ext-info-heading'));
      toolsSection.append(toolsHead, tools);
      form.append(toolsSection);
      if (item) void showCachedTools(data.repo, toolsKey(group.keyBase ?? group.base, item.name, item.target ?? ''), tools,
        'Pilih Tes koneksi untuk membaca alat dari server.');
      else renderTools(tools, { state: 'idle', message: 'Pilih Tes koneksi untuk memeriksa server dan melihat alatnya.' });
      actions.append(button('Tes koneksi', run(async () => {
        const cfg = server();
        const cwd = group.root || await data.platform.fs.home();
        await loadTools(data, cfg, cwd, tools, toolsKey(group.keyBase ?? group.base, cfg.name, cfg.target));
      })), button('Simpan MCP', run(async () => {
        const cfg = server(), g = group;
        if (!item && g.mcp.items.some((i: { name: string }) => i.name === cfg.name)) throw Error('Nama MCP sudah dipakai.');
        const key = JSON.stringify([g.keyBase ?? g.base, 'MCP', cfg.name, cfg.target]);
        if (item) await stopConnector(data, item);
        await data.repo.setSetting('ext.trust.' + key, false);
        await g.mcp.save(cfg.name, cfg.target);
        await data.repo.setSetting('ext.default.' + key, false);
        await data.repo.setSetting('ext.auth.' + key, values());
        if (item && item.target !== cfg.target) await data.repo.setSetting(item.authKey, {});
        await finish();
      }), 'btn-primary'));
    }
    if (item && !locked) actions.insertBefore(button('Hapus', run(async () => {
      if (await removeItem(data, group, item)) await finish();
    }), 'btn-secondary is-danger ext-delete'), actions.children[0]);
    editor.showModal();
  }

  async function show(kind: ExtensionKind | '', chat = false, root?: string) {
    const id = ++generation;
    const entering = !chat && page.hidden;
    if (entering) {
      if (rightPanel?.isOpen()) {
        restorePanel = true;
        rightPanel.setOpen(false, false);
      }
      menu.hidden = true;
      page.replaceChildren(librarySkeleton());
      setLibraryOpen(true);
    }
    let data: ExtensionData;
    try {
      data = await load(kind, chat, root);
    } catch (error) {
      if (generation !== id) return;
      if (entering) close();
      throw error;
    }
    if (generation !== id) return;
    const group = data.group;
    menu.hidden = !chat;
    setLibraryOpen(!chat);
    if (!chat) libraryRoot = root ?? group.root;
    async function setEnabled(rawItem: ExtensionLibraryItem, enabled: boolean) {
      const item = rawItem as ExtensionItem;
      const permission = item.bundle ? 'Izinkan paket ' + item.name + ' menjalankan kode lokal?' : 'Izinkan koneksi ke ' + item.target + '?';
      if (enabled && !item.trusted && !await confirmAction(permission)) return false;
      if (chat && !data.conv.persisted) await persist(data.conv);
      await item.toggle(enabled, chat ? data.conv.id : null);
      if (!enabled) await stopConnector(data, item, chat ? data.conv.id : null);
      return true;
    }
    function makeToggle(item: ExtensionLibraryItem) {
      const toggle = createUiSwitch({ checked: item.enabled, ariaLabel: 'Aktifkan ' + item.name });
      toggle.el.addEventListener('change', guard(async () => {
        toggle.disabled = true;
        try {
          if (!await setEnabled(item, toggle.checked)) toggle.checked = Boolean(item.enabled);
        } catch (error) {
          toggle.checked = Boolean(item.enabled);
          throw error;
        } finally {
          toggle.disabled = false;
        }
      }));
      return toggle.el;
    }
    if (!chat) {
      libraryPage(page, data, group, {
        openMenu: opts => actionsMenu.openMenu(opts),
        close, setEnabled: guard(setEnabled),
        switchScope: async next => {
          try { await show(kind, false, next); return true; }
          catch (e) { notify(asErrorMessage(e)); return false; }
        },
        start: guard(async () => {
          close();
          const conv = await start(group.root);
          if (conv) creationRoots.set(conv, group.root);
        }),
        edit: (editKind, rawItem, draft) => guard(async () => {
          const item = (rawItem as ExtensionItem | null | undefined) ?? null;
          if (item?.bundle) return packageActions(data, groupOf(data, item, group)).edit(item as unknown as McpItem);
          if (item && editKind === 'MCP') item.auth = asMcpAuth(await data.repo.getSetting(item.authKey, {}));
          if (context().conv === data.conv && !page.hidden) edit(data, editKind, groupOf(data, item, group), item, draft as SkillDraft | undefined);
        })(),
        installPackage: pickPackage ? () => choosePackageLocation(data, group) : undefined,
        updatePackage: pickPackage ? rawItem => {
          const item = rawItem as ExtensionItem;
          packageActions(data, groupOf(data, item, group)).choose(item as unknown as McpItem);
        } : undefined,
        remove: rawItem => guard(async () => {
          const item = rawItem as ExtensionItem;
          if (!await removeItem(data, groupOf(data, item, group), item)) return;
          notify(item.name + ' dihapus.');
          if (!page.hidden) await show(kind, false, libraryRoot);
        })(),
        info: rawItem => guard(async () => {
          const item = rawItem as ExtensionItem;
          const itemOwner = groupOf(data, item, group);
          await openMcpInfo(main, data, { ...item, keyBase: item.keyBase ?? itemOwner.keyBase ?? itemOwner.base ?? '', target: item.target ?? '' }, {
            cwd: itemOwner.root || await data.platform.fs.home(),
            resolveServer: item.bundle ? () => mcpServerOf(data.platform, data.repo, item as unknown as McpItem) : undefined,
            onEdit: guard(async () => {
              if (item.bundle) return packageActions(data, itemOwner).edit(item as unknown as McpItem);
              item.auth = asMcpAuth(await data.repo.getSetting(item.authKey, {}));
              if (context().conv === data.conv && !page.hidden) edit(data, 'MCP', itemOwner, item);
            }),
          });
        })(),
      });
      return;
    }
    if (!kind) return;
    menu.classList.remove('is-suggest');
    const search = renderChatMenu(menu, data, kind, {
      close, makeToggle,
      manage: guard(() => show('')),
      info: rawItem => guard(async () => {
        const item = rawItem as ExtensionItem;
        menu.hidden = true;
        await openMcpInfo(main, data, { ...item, keyBase: item.keyBase ?? group.keyBase ?? group.base ?? '', target: item.target ?? '' }, {
          cwd: group.root || await data.platform.fs.home(),
          resolveServer: item.bundle ? () => mcpServerOf(data.platform, data.repo, item as unknown as McpItem) : undefined,
        });
      })(),
    });
    menu.hidden = false;
    positionMenu();
    search.focus();
  }

  const nav = button('', guard(() => {
    closeDrawer();
    if (!page.hidden) return;
    return show('');
  }), 'sidebar-nav-btn');
  nav.title = 'Plugin';
  nav.setAttribute('aria-label', 'Plugin');
  const lead = el('span', '', 'sidebar-nav-lead');
  lead.append(createIcon('plug', { size: 16 }), el('span', 'Plugin'));
  nav.append(lead);
  sidebar.querySelector('.sidebar-actions')?.append(nav);
  main.addEventListener('review-skill', event => guard(async () => {
    const data = await load('Skills', false, creationRoots.get(context().conv));
    if (context().conv !== data.conv) return;
    const detail = (event as { detail?: unknown }).detail;
    const draft = detail && typeof detail === 'object' ? (detail as SkillDraft) : null;
    if (!draft?.name) return;
    const old = data.items.findLast(i => i.name === draft.name && i.base &&
      (!creationRoots.has(data.conv) || i.scope === data.group.scope));
    edit(data, 'Skills', data.scopes.find(g => g.scope === old?.scope) ?? data.group, null, { ...draft, review: true });
  })());
  composerInput.addEventListener('input', guard(async event => {
    const id = ++generation;
    menu.hidden = true;
    if ((event as { isComposing?: boolean }).isComposing) return;
    const end = composerInput.selectionStart;
    const value = composerInput.value;
    if (end !== composerInput.selectionEnd || /\S/.test(value.charAt(end))) return;
    const prefix = value.slice(0, end);
    const command = /^\/([a-z-]*)$/i.exec(prefix);
    const skill = /^(?:\$|\/skill[ \t]+)([a-z0-9_-]*)$/i.exec(prefix);
    if (!command && !skill) return;
    const pick = (text: string) => {
      if (composerInput.value !== value) return;
      composerInput.setRangeText(text + ' ', 0, end, 'end');
      composerInput.focus();
      composerInput.dispatchEvent(new Event('input', { bubbles: true }));
    };
    if (command) {
      const commands = [
        { name: 'btw', label: '/btw', description: t('composer.command.btw'), enabled: true },
        { name: 'skill', label: '/skill', description: t('composer.command.skill'), enabled: true },
      ];
      menu.hidden = !renderSkillSuggestions(menu, commands, command[1].toLowerCase(), name => pick('/' + name));
      positionMenu();
      return;
    }
    if (!skill) return;
    const data = await load('Skills', true);
    if (id !== generation || composerInput.selectionStart !== end || composerInput.selectionEnd !== end) return;
    const found = renderSkillSuggestions(menu, data.items, skill[1].toLowerCase(), name =>
      pick(prefix.startsWith('$') ? '$' + name : '/skill ' + name));
    menu.hidden = !found;
    positionMenu();
  }));
  composerInput.addEventListener('keydown', event => {
    const first = menu.firstElementChild as HTMLButtonElement | null;
    const isButton = first && (typeof HTMLButtonElement !== 'undefined'
      ? first instanceof HTMLButtonElement
      : (first as unknown as { tag?: string }).tag === 'button');
    if (event.isComposing || menu.hidden || !menu.classList.contains('is-suggest') || !isButton) return;
    if (event.key === 'Tab' || event.key === 'ArrowDown' ||
        (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'ArrowDown') first.focus();
      else first.click();
    }
  }, true);
  main.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !editor.open) close();
  });
  const sync = Object.assign(
    (conv: Conversation) => {
      if (owner && conv !== owner) { close(); owner = conv; }
    },
    {
      close,
      open: (kind: string) => guard(() => {
        const normalized: ExtensionKind | '' = kind === 'MCP' || kind === 'Skills' ? kind : '';
        return show(normalized, true);
      })(),
    },
  );
  return sync;
}
