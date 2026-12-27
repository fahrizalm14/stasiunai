import type { McpItem } from '../core/extensions.js';
import { connectorKey } from '../core/mcp-store.js';
import { configurePackage, discardPackage, installedVersion, installPackage, stagePackage, type InstallTarget } from '../core/mcpb/install.js';
import { type BundleManifest, type ConfigValue, type ConfigValues, resolveConfig } from '../core/mcpb/manifest.js';
import { installedManifest } from '../core/mcpb/start.js';
import { field, isRecord } from '../core/untrusted.js';
import { button, el, input } from './extension-library.js';
import { createUiSwitch } from './primitives.js';
import { setButtonBusy } from './spinner.js';

function configuration(body: HTMLElement, manifest: BundleManifest, current: unknown): () => ConfigValues {
  const fields = manifest.fields.map(spec => {
    const value = field(current, spec.key);
    const stored = spec.sensitive && value !== undefined;
    const initial = value ?? (spec.sensitive ? undefined : spec.fallback);
    const section = el('div', '', 'form-field');
    body.append(section);
    let read: () => ConfigValue | undefined;
    if (spec.type === 'boolean') {
      const control = createUiSwitch({ checked: initial === true, ariaLabel: spec.title });
      section.append(el('span', spec.title, 'form-label'), control.el);
      read = () => control.checked;
    } else {
      const title = spec.title + (spec.required ? ' (wajib)' : '');
      const text = Array.isArray(initial) ? initial.join('\n') : typeof initial === 'string' || typeof initial === 'number' ? String(initial) : '';
      const control = input(section, title, stored ? '' : text,
        spec.sensitive ? 'password' : spec.multiple ? 'area' : spec.type === 'number' ? 'number' : 'text');
      if (spec.sensitive) {
        control.setAttribute('autocomplete', 'off');
        if (stored) control.placeholder = 'Biarkan kosong untuk memakai nilai tersimpan';
      } else if (spec.multiple) control.placeholder = 'Satu path per baris';
      read = () => {
        if (!control.value) return stored ? value as ConfigValue : undefined;
        if (spec.multiple) return control.value.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
        return spec.type === 'number' ? Number(control.value) : control.value;
      };
    }
    if (spec.description) section.append(el('span', spec.description, 'ext-hint'));
    return [spec.key, read] as const;
  });
  if (manifest.fields.some(spec => spec.sensitive)) {
    body.append(el('p', 'Nilai rahasia disimpan di SQLite lokal dan diberikan kepada proses paket.', 'ext-hint'));
  }
  return () => {
    const values = Object.fromEntries(fields.map(([key, read]) => [key, read()]).filter(([, value]) => value !== undefined)) as ConfigValues;
    resolveConfig(manifest, values);
    return values;
  };
}

interface PackageReview {
  title: string;
  action: string;
  location: string;
  source: string;
  manifest: BundleManifest;
  current?: unknown;
  previous?: string;
  problem?: string | null;
  save: (values: ConfigValues) => Promise<void>;
  finish: () => Promise<void>;
  discard?: () => Promise<void>;
  update?: () => void;
}

function review(dialog: HTMLDialogElement, opts: PackageReview): void {
  const { manifest } = opts;
  const title = el('h2', opts.title, 'ext-editor-title');
  const body = el('div', '', 'dialog-form ext-form');
  const facts = el('dl', '', 'ext-facts');
  const runtime = 'runtime' in manifest.command ? manifest.command.runtime === 'node' ? 'Node.js' : 'Python'
    : manifest.type === 'uv' ? 'uv' : 'Program bawaan paket';
  for (const [label, value] of [
    ['Paket', manifest.title || manifest.name], ['Versi', opts.previous ? opts.previous + ' → ' + manifest.version : manifest.version],
    ['Sumber lokal', opts.source], ['Lokasi', opts.location || 'Global'], ['Runtime', runtime], ['Berkas utama', manifest.entryPoint],
  ]) facts.append(el('dt', label), el('dd', value));
  body.append(facts);
  if (manifest.description) body.append(el('p', manifest.description, 'ext-editor-desc'));
  body.append(el('p', 'Paket menjalankan kode lokal dengan izin akun Anda, termasuk akses ke file dan jaringan. Lanjutkan hanya jika Anda mempercayai sumbernya.', 'ext-hint'));
  const values = configuration(body, manifest, opts.current);
  const error = el('p', opts.problem ?? '', 'form-error');
  error.setAttribute('role', 'alert');
  body.append(error);
  let busy = false;
  const cancel = button('Batal', () => dialog.close());
  const save = button(opts.action, async () => {
    if (busy) return;
    error.textContent = '';
    let config: ConfigValues;
    try { config = values(); }
    catch (cause) { error.textContent = cause instanceof Error ? cause.message : String(cause); return; }
    busy = cancel.disabled = true;
    setButtonBusy(save, true);
    try {
      await opts.save(config);
      dialog.close();
      await opts.finish();
    } catch (cause) { error.textContent = cause instanceof Error ? cause.message : String(cause); }
    finally {
      busy = cancel.disabled = false;
      setButtonBusy(save, false);
      // An install attempt consumes the staged files. Choose the file again to retry.
      if (opts.discard) save.disabled = true;
    }
  }, 'btn-primary');
  save.disabled = Boolean(opts.problem);
  const footer = el('div', '', 'dialog-footer ext-actions');
  if (opts.update) {
    const update = opts.update;
    footer.append(button('Pilih versi baru…', () => { if (!busy) { dialog.close(); update(); } }));
  }
  footer.append(cancel, save);
  dialog.setAttribute('aria-label', opts.title);
  const heading = el('header', '', 'ext-editor-head');
  heading.append(title);
  dialog.replaceChildren(heading, body, footer);
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.onclose = () => {
    if (!busy) void opts.discard?.();
    if (!dialog.open) {
      dialog.replaceChildren();
      dialog.oncancel = null;
    }
  };
  dialog.showModal();
}

export async function reviewPackageFile(
  dialog: HTMLDialogElement,
  target: InstallTarget,
  opts: { file: string; location: string; stillCurrent: () => boolean; finish: () => Promise<void>; expected?: McpItem },
): Promise<void> {
  const { platform, repo, scope } = target;
  const staged = await stagePackage(platform, scope.base, opts.file);
  const discard = () => discardPackage(platform, staged);
  try {
    if (opts.expected && staged.name !== opts.expected.name) throw new Error('Pilih versi baru dari paket ' + opts.expected.name + '.');
    const previous = await installedVersion(platform, scope.base, staged.name);
    const stored = previous && await repo.getSetting('ext.auth.' + connectorKey(scope.keyBase, staged.name, 'mcpb:' + staged.name), null);
    if (!opts.stillCurrent()) { await discard(); return; }
    review(dialog, {
      title: previous ? 'Tinjau pembaruan MCPB' : 'Tinjau paket MCPB',
      action: previous ? 'Izinkan dan perbarui' : 'Izinkan dan pasang',
      location: opts.location, source: staged.source, manifest: staged.manifest,
      current: field(stored, 'config'), previous: previous?.version, problem: staged.problem,
      save: config => installPackage(target, staged, config, previous?.dir ?? null),
      finish: opts.finish, discard,
    });
  } catch (error) { await discard(); throw error; }
}

export async function editPackage(
  dialog: HTMLDialogElement,
  target: InstallTarget,
  item: McpItem,
  opts: { stillCurrent: () => boolean; finish: () => Promise<void>; update: () => void },
): Promise<void> {
  if (!item.bundle) return;
  const [{ manifest }, stored] = await Promise.all([
    installedManifest(target.platform, item.base, item.name, item.bundle),
    target.repo.getSetting(item.authKey, null),
  ]);
  if (!opts.stillCurrent()) return;
  review(dialog, {
    title: 'Konfigurasi paket MCPB', action: 'Uji dan simpan', location: item.root, source: item.bundle.source,
    manifest, current: isRecord(stored) ? stored.config : undefined,
    save: config => configurePackage(target, item, config), finish: opts.finish, update: opts.update,
  });
}
