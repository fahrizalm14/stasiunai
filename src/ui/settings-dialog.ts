// Settings dialog: two-pane desktop settings modal using reusable custom UI primitives.

import { createExtractModeField } from './memory-setting.js';
import { createContextSettings, type ContextSettingsHandlers } from './context-setting.js';
import { AGENTS, EFFORTS, PERMISSIONS } from './agents.js';
import { normalizePermission } from './state.js';
import { createStorageSettings, type StorageSettingsHandlers } from './settings-storage.js';
import { createRemoteSettings, type RemoteSettingsHandlers } from './settings-remote.js';
import { createDiagnosticsSettings, type DiagnosticsSettingsHandlers } from './settings-diagnostics.js';
import { manageDialog } from './dialog-lifecycle.js';
import { setButtonBusy } from './spinner.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiInput, createUiSegmented, createUiSelect } from './primitives.js';
import { createCodeAppearanceFields, type CodeAppearanceSettingsHandlers } from './settings-code-appearance.js';
import { settingsSection } from './settings-section.js';
import { LOCALES, getLocale, onLocaleChange, t } from '../core/i18n/index.js';
import type { Locale } from '../core/i18n/index.js';
import type { ModelInfo } from './agents.js';
import type { IconName } from './primitives.js';
import type { AgentId, EffortLevel, GlobalDefaults, PermissionPreset } from './state.js';

export interface SettingsDialogHandlers extends CodeAppearanceSettingsHandlers {
  getModelsByAgent?: () => Record<string, ModelInfo[]>;
  onSaveDefaults?: (defaults: GlobalDefaults) => Promise<void>;
  getTheme?: () => string;
  onSetTheme?: (theme: string) => void;
  getLocale?: () => Locale;
  onSetLocale?: (locale: Locale) => void;
  getExtractMode?: () => Promise<string>;
  onSetExtractMode?: (mode: string) => Promise<void>;
  storage?: StorageSettingsHandlers;
  remote?: RemoteSettingsHandlers;
  diagnostics?: DiagnosticsSettingsHandlers;
  context?: ContextSettingsHandlers;
}

function isAgentId(value: string): value is AgentId {
  return AGENTS.some(agent => agent.id === value);
}

function isEffortLevel(value: string): value is EffortLevel {
  return EFFORTS.some(effort => effort.id === value);
}

function isPermissionPreset(value: string): value is PermissionPreset {
  return PERMISSIONS.some(perm => perm.id === value);
}

function isLocale(value: string): value is Locale {
  return LOCALES.some(locale => locale === value);
}

/**
 * Create an accessible in-page two-pane Settings dialog for global defaults (never uses alert/confirm).
 */
export function createSettingsDialog(mountPoint: HTMLElement, handlers: SettingsDialogHandlers = {}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog stasiun-form-dialog settings-dialog';

  const layout = document.createElement('div');
  layout.className = 'settings-shell';

  // Left navigation rail.
  const nav = document.createElement('aside');
  nav.className = 'settings-nav';

  const title = document.createElement('h2');
  title.className = 'settings-nav-title';
  title.textContent = 'Settings';

  const navList = document.createElement('nav');
  navList.className = 'settings-nav-list';
  navList.setAttribute('aria-label', 'Kategori pengaturan');

  const navDefs: Array<{ id: string; label: string; icon: IconName; el: HTMLElement | null }> = [
    { id: 'general', label: 'Umum', icon: 'monitor', el: null },
    { id: 'defaults', label: 'Default chat', icon: 'layers', el: null },
    { id: 'memory', label: 'Memori', icon: 'sparkle', el: null },
    { id: 'storage', label: 'Penyimpanan', icon: 'folder', el: null },
    { id: 'remote', label: 'Remote', icon: 'globe', el: null },
    { id: 'diagnostics', label: 'Diagnostik', icon: 'alert-circle', el: null },
  ];

  const navButtons = new Map<string, HTMLButtonElement>();
  let activeNavId = 'general';
  // Disk usage is measured only when its page is opened.
  const storage = handlers.storage ? createStorageSettings(handlers.storage) : null;
  const remote = handlers.remote ? createRemoteSettings(handlers.remote) : null;
  // Usable even when the store failed to open, which is when it is needed most.
  const diagnostics = handlers.diagnostics ? createDiagnosticsSettings(handlers.diagnostics) : null;

  let paneHeadingRef: HTMLElement | null = null;
  let paneBodyRef: HTMLElement | null = null;

  function setActiveNav(id: string): void {
    const valid = navDefs.find(d => d.id === id && !navButtons.get(d.id)?.hidden) || navDefs[0];
    activeNavId = valid.id;
    for (const def of navDefs) {
      const btn = navButtons.get(def.id);
      const active = def.id === activeNavId;
      if (btn) {
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-current', active ? 'page' : 'false');
      }
      if (def.el) def.el.hidden = !active;
    }
    if (paneHeadingRef) paneHeadingRef.textContent = valid.label;
    if (paneBodyRef) paneBodyRef.scrollTop = 0;
    if (activeNavId === 'storage') void storage?.show();
    if (activeNavId === 'remote') void remote?.show();
    if (activeNavId === 'diagnostics') void diagnostics?.show();
  }

  for (const def of navDefs) {
    const btn = createUiButton({ variant: 'custom', className: 'settings-nav-item' });
    btn.dataset.section = def.id;
    btn.appendChild(createIcon(def.icon, { size: 15, className: 'settings-nav-icon' }));
    const labelSpan = document.createElement('span');
    labelSpan.textContent = def.label;
    btn.appendChild(labelSpan);
    btn.addEventListener('click', () => setActiveNav(def.id));
    navButtons.set(def.id, btn);
    navList.appendChild(btn);
  }
  nav.append(title, navList);

  // Right content pane.
  const pane = document.createElement('div');
  pane.className = 'settings-pane';

  const paneHeader = document.createElement('div');
  paneHeader.className = 'dialog-header settings-pane-header';

  const paneHeading = document.createElement('span');
  paneHeading.className = 'settings-pane-heading';
  paneHeading.textContent = 'Umum';
  paneHeadingRef = paneHeading;

  const closeBtn = createUiButton({
    variant: 'icon',
    icon: 'x',
    iconSize: 16,
    ariaLabel: 'Tutup',
    className: 'dialog-close',
    onClick: () => close(),
  });
  paneHeader.append(paneHeading, closeBtn);

  const paneBody = document.createElement('div');
  paneBody.className = 'settings-pane-body';
  paneBodyRef = paneBody;

  // Appearance applies immediately and works without persistent storage.
  const themeField = document.createElement('div');
  themeField.className = 'form-field theme-field settings-row';
  const themeMeta = makeRowMeta('stasiun-theme-label', 'Tema', 'Pilih tampilan sistem, terang, atau gelap.');
  const themeControl = createUiSegmented({
    labelledBy: themeMeta.label.id,
    value: handlers.getTheme?.() ?? '',
    itemClassName: 'theme-segment-btn',
    items: [
      { value: '', label: 'Sistem', icon: 'monitor' },
      { value: 'light', label: 'Terang', icon: 'sun' },
      { value: 'dark', label: 'Gelap', icon: 'moon' },
    ],
    onChange(nextTheme) {
      handlers.onSetTheme?.(nextTheme);
      syncTheme();
    },
  });
  themeField.append(themeMeta.wrap, themeControl.el);
  function syncTheme() {
    themeControl.value = handlers.getTheme?.() ?? '';
  }

  // Language applies immediately. Only this row and the dialog title are translated so far.
  const languageField = document.createElement('div');
  languageField.className = 'form-field language-field settings-row';
  const languageMeta = makeRowMeta('stasiun-language-label', '', 'Bahasa antarmuka utama.');
  const languageControl = createUiSegmented({
    labelledBy: languageMeta.label.id,
    value: handlers.getLocale?.() ?? getLocale(),
    itemClassName: 'theme-segment-btn',
    items: LOCALES.map(locale => ({
      value: locale,
      label: t(`settings.language.${locale}`),
      dataset: { locale },
    })),
    onChange(nextLocale: string) {
      if (isLocale(nextLocale)) handlers.onSetLocale?.(nextLocale);
      syncLanguage();
    },
  });
  languageField.append(languageMeta.wrap, languageControl.el);
  function syncLanguage() {
    const current = handlers.getLocale?.() ?? getLocale();
    title.textContent = t('settings.title');
    languageMeta.label.textContent = t('settings.language');
    languageControl.value = current;
    for (const locale of LOCALES) {
      languageControl.setItemLabel(locale, t(`settings.language.${locale}`));
    }
  }
  syncLanguage();
  onLocaleChange(() => syncLanguage());

  // Fallback view when persistent storage is unavailable (fake/demo or store failed).
  const unavailableBox = document.createElement('div');
  unavailableBox.className = 'settings-unavailable';
  const unavailableText = document.createElement('p');
  unavailableText.className = 'dialog-body';
  unavailableText.textContent = 'Pengaturan default global membutuhkan app terpasang atau mode bridge. Untuk saat ini Anda dapat memilih agen, model, reasoning, preset izin, dan folder kerja langsung dari kotak pesan.';
  const unavailableFooter = document.createElement('div');
  unavailableFooter.className = 'dialog-footer settings-footer';
  const okBtn = createUiButton({
    label: 'Tutup',
    variant: 'primary',
    className: 'btn-primary',
    onClick: () => close(),
  });
  unavailableFooter.appendChild(okBtn);
  unavailableBox.append(unavailableText, unavailableFooter);

  // Global defaults form (when store is ready).
  const form = document.createElement('form');
  form.className = 'dialog-form';
  form.noValidate = true;

  function makeField(id: string, labelText: string, control: HTMLElement): HTMLDivElement {
    const field = document.createElement('div');
    field.className = 'form-field';
    const label = document.createElement('label');
    label.className = 'form-label';
    label.htmlFor = id;
    label.textContent = labelText;
    field.append(label, control);
    return field;
  }

  const agentSelect = createUiSelect({
    id: 'set-agent',
    options: AGENTS.map(agent => ({ value: agent.id, label: agent.label, icon: 'bot' })),
    value: 'claude',
  });

  const modelInput = createUiInput({
    id: 'set-model',
    placeholder: 'Opsional (kosongkan untuk bawaan CLI)',
    clearable: true,
    getSuggestions: () => {
      const byAgent = handlers.getModelsByAgent?.() || {};
      const list = byAgent[agentSelect.value] || [];
      return list.map(m => ({ value: m.id, label: m.label || m.id }));
    },
  });

  const effortSelect = createUiSelect({
    id: 'set-effort',
    options: EFFORTS.map(effort => ({ value: effort.id, label: effort.label })),
    value: 'medium',
  });

  const permSelect = createUiSelect({
    id: 'set-perm',
    options: PERMISSIONS.map(perm => ({ value: perm.id, label: perm.settingsLabel ?? perm.label })),
    value: 'edit',
  });

  const cwdInput = createUiInput({
    id: 'set-cwd',
    placeholder: '~',
    mono: true,
    icon: 'folder',
    clearable: true,
    spellcheck: false,
  });

  const errorEl = document.createElement('p');
  errorEl.className = 'form-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const formFooter = document.createElement('div');
  formFooter.className = 'dialog-footer settings-footer';

  const cancelBtn = createUiButton({
    label: 'Batal',
    variant: 'secondary',
    className: 'btn-secondary',
    onClick: () => close(),
  });

  const saveBtn = createUiButton({
    label: 'Simpan',
    variant: 'primary',
    type: 'submit',
    className: 'btn-primary',
  });

  formFooter.append(cancelBtn, saveBtn);

  const defaultsGrid = document.createElement('div');
  defaultsGrid.className = 'settings-grid';
  const cwdField = makeField('set-cwd', 'Folder kerja default', cwdInput.el);
  cwdField.classList.add('is-wide');
  defaultsGrid.append(
    makeField('set-agent', 'Agen', agentSelect.el),
    makeField('set-model', 'Model (opsional)', modelInput.el),
    makeField('set-effort', 'Reasoning', effortSelect.el),
    makeField('set-perm', 'Preset izin', permSelect.el),
    cwdField,
  );

  const defaultsSection = settingsSection('Default chat baru', 'Dipakai saat chat baru dibuat. Proyek dapat menimpanya.', defaultsGrid);
  defaultsSection.id = 'settings-section-defaults';
  form.append(defaultsSection, errorEl, formFooter);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saveBtn.disabled) return;
    if (!handlers.onSaveDefaults) {
      close();
      return;
    }
    errorEl.hidden = true;
    setButtonBusy(saveBtn, true, 'Menyimpan…');
    const next: GlobalDefaults = {
      agent: isAgentId(agentSelect.value) ? agentSelect.value : 'claude',
      effort: isEffortLevel(effortSelect.value) ? effortSelect.value : 'medium',
      permission: isPermissionPreset(permSelect.value) ? permSelect.value : 'edit',
      cwd: cwdInput.value.trim() || '~',
    };
    const modelVal = modelInput.value.trim();
    if (modelVal) next.model = modelVal;

    try {
      await handlers.onSaveDefaults(next);
      setButtonBusy(saveBtn, false);
      close();
    } catch (error) {
      errorEl.textContent = error instanceof Error ? error.message : 'Gagal menyimpan pengaturan.';
      errorEl.hidden = false;
    } finally {
      setButtonBusy(saveBtn, false);
    }
  });

  const lifecycle = manageDialog(dialog, title, saveBtn, 'stasiun-gate-title');
  const { close } = lifecycle;
  const autoExtract = createExtractModeField(handlers);
  const codeAppearance = createCodeAppearanceFields(handlers);
  const appearance = settingsSection('Tampilan & bahasa', 'Preferensi tampilan berlaku langsung tanpa perlu disimpan.', languageField, themeField, ...codeAppearance.rows);
  appearance.id = 'settings-section-general';
  const memory = settingsSection('Penyimpanan memori', 'Atur bagaimana StasiunAI menyarankan dan menyimpan memori lintas sesi.', autoExtract.el);
  memory.id = 'settings-section-memory';

  const generalPage = document.createElement('div');
  generalPage.className = 'settings-page';
  generalPage.append(appearance, unavailableBox);

  form.classList.add('settings-page', 'settings-page-form');

  const memoryPage = document.createElement('div');
  memoryPage.className = 'settings-page';
  const context = handlers.context ? createContextSettings(handlers.context) : null;
  memoryPage.append(memory);
  if (context) memoryPage.append(context.el);

  navDefs[0].el = generalPage;
  navDefs[1].el = form;
  navDefs[2].el = memoryPage;

  paneBody.append(generalPage, form, memoryPage);
  if (storage) {
    navDefs[3].el = storage.el;
    paneBody.append(storage.el);
  }
  if (remote) {
    navDefs[4].el = remote.el;
    paneBody.append(remote.el);
  }
  if (diagnostics) {
    navDefs[5].el = diagnostics.el;
    paneBody.append(diagnostics.el);
  }
  pane.append(paneHeader, paneBody);
  layout.append(nav, pane);
  dialog.append(layout);

  setActiveNav('general');
  mountPoint.appendChild(dialog);

  return {
    open({ storageReady = false, defaults = null, tab }: { storageReady?: boolean; defaults?: GlobalDefaults | null; tab?: string } = {}) {
      if (dialog.open) {
        if (tab) setActiveNav(tab);
        return;
      }
      syncTheme();
      syncLanguage();
      const extractSync = autoExtract.sync(storageReady);
      memory.hidden = autoExtract.el.hidden;
      const memoryBtn = navButtons.get('memory');
      if (memoryBtn) memoryBtn.hidden = memory.hidden;
      const defaultsBtn = navButtons.get('defaults');
      if (defaultsBtn) defaultsBtn.hidden = !storageReady;
      void extractSync;
      if (context) void context.sync(storageReady);
      const storageBtn = navButtons.get('storage');
      if (storageBtn) storageBtn.hidden = !storageReady || !storage;
      const remoteBtn = navButtons.get('remote');
      if (remoteBtn) remoteBtn.hidden = !remote;
      const diagnosticsBtn = navButtons.get('diagnostics');
      if (diagnosticsBtn) diagnosticsBtn.hidden = !diagnostics;
      unavailableBox.hidden = storageReady;
      errorEl.hidden = true;
      errorEl.textContent = '';

      if (storageReady) {
        agentSelect.value = defaults?.agent || 'claude';
        modelInput.value = defaults?.model || '';
        effortSelect.value = defaults?.effort || 'medium';
        permSelect.value = normalizePermission(defaults?.permission);
        cwdInput.value = defaults?.cwd || '~';
        setActiveNav(tab || 'defaults');
      } else {
        setActiveNav(tab || 'general');
      }

      const initialFocus = tab === 'remote' || tab === 'diagnostics' ? closeBtn : storageReady ? agentSelect.trigger : okBtn;
      lifecycle.open(initialFocus);
    },
    /** Redraw the Remote page if it is on screen; returns whether it is. */
    refreshRemote(): boolean {
      if (!remote || !dialog.open || activeNavId !== 'remote') return false;
      remote.refresh();
      return true;
    },
    close,
  };
}

/**
 * Label + subtle description pair for horizontal settings rows.
 */
function makeRowMeta(id: string, text: string, desc: string) {
  const wrap = document.createElement('div');
  wrap.className = 'settings-row-meta';
  const label = document.createElement('span');
  label.className = 'form-label';
  label.id = id;
  label.textContent = text;
  wrap.appendChild(label);
  if (desc) {
    const descEl = document.createElement('span');
    descEl.className = 'settings-row-desc';
    descEl.textContent = desc;
    wrap.appendChild(descEl);
  }
  return { wrap, label };
}
