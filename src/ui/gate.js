import { createCliManager } from './cli-manager.js';
// Install/Open desktop app gate, desktop permission banner, and Settings dialog.

import { createExtractModeField } from './memory-setting.js';
import { createBrandMarkSvg } from './icon.js';
import { AGENTS, EFFORTS, PERMISSIONS } from './agents.js';
import { normalizePermission } from './state.js';
import { manageDialog } from './dialog-lifecycle.js';
import { setButtonBusy } from './spinner.js';
import { LOCALES, getLocale, onLocaleChange, t } from '../core/i18n/index.js';

/**
 * Render the standalone Install / Open App gate screen (per docs/reference/desktop-api.md).
 * @param {HTMLElement} root
 * @param {{
 *   installState: 'available'|'installed'|'unavailable',
 *   onInstall: () => Promise<void>,
 *   onOpen: () => Promise<void>,
 * }} opts
 */
export function renderInstallGate(root, opts) {
  const screen = document.createElement('main');
  screen.className = 'gate-screen';

  const card = document.createElement('section');
  card.className = 'gate-card';

  const logoWrap = document.createElement('div');
  logoWrap.className = 'gate-logo';
  logoWrap.appendChild(createBrandMarkSvg(48));

  const heading = document.createElement('h1');
  heading.className = 'gate-title';
  heading.textContent = 'StasiunAI';

  const desc = document.createElement('p');
  desc.className = 'gate-desc';

  card.append(logoWrap, heading, desc);

  const statusNote = document.createElement('p');
  statusNote.className = 'gate-status';
  statusNote.hidden = true;

  if (opts.installState === 'available') {
    desc.textContent = 'Install StasiunAI as a desktop app to run local CLI agents on your Mac.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-primary';
    btn.textContent = 'Install as app';
    btn.addEventListener('click', async () => {
      setButtonBusy(btn, true, 'Memasang…');
      statusNote.hidden = true;
      try {
        await opts.onInstall();
      } catch (err) {
        statusNote.textContent = err instanceof Error ? err.message : 'Failed to start installation.';
        statusNote.hidden = false;
        setButtonBusy(btn, false);
      }
    });
    card.append(btn, statusNote);
  } else if (opts.installState === 'installed') {
    desc.textContent = 'StasiunAI is already installed on your Mac. Open the app to start chatting.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-primary';
    btn.textContent = 'Open app';
    btn.addEventListener('click', async () => {
      setButtonBusy(btn, true, 'Membuka…');
      statusNote.hidden = true;
      try {
        await opts.onOpen();
      } catch (err) {
        statusNote.textContent = err instanceof Error ? err.message : 'Gagal membuka aplikasi.';
        statusNote.hidden = false;
      } finally {
        setButtonBusy(btn, false);
      }
    });
    // Claude desktop may still report "installed" after the app was deleted in Finder.
    const reinstallBtn = document.createElement('button');
    reinstallBtn.type = 'button';
    reinstallBtn.className = 'btn-secondary';
    reinstallBtn.textContent = 'Reinstall';
    reinstallBtn.title = 'Pakai ini bila app sudah dihapus tetapi masih dianggap terpasang';
    reinstallBtn.addEventListener('click', async () => {
      setButtonBusy(reinstallBtn, true, 'Installing…');
      statusNote.hidden = true;
      try {
        await opts.onInstall();
      } catch (err) {
        statusNote.textContent = err instanceof Error ? err.message : 'Failed to reinstall.';
        statusNote.hidden = false;
      } finally {
        setButtonBusy(reinstallBtn, false);
      }
    });
    const actions = document.createElement('div');
    actions.className = 'gate-actions';
    actions.append(btn, reinstallBtn);
    card.append(actions, statusNote);
  } else {
    desc.textContent = 'This only runs as a desktop app; install from the Claude desktop app.';
  }

  screen.appendChild(card);
  root.replaceChildren(screen);
}

/**
 * Create the in-app permission banner (only shown in desktop mode when accessState !== 'granted').
 * Permission requests happen strictly from the user's button click.
 * @param {HTMLElement} container
 * @param {{ onRequestAccess: () => Promise<void> }} handlers
 */
export function createPermissionBanner(container, handlers) {
  container.className = 'permission-banner';
  container.hidden = true;

  const text = document.createElement('span');
  text.className = 'permission-text';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-permission';
  btn.addEventListener('click', async () => {
    setButtonBusy(btn, true, t('permission.requesting'));
    try {
      await handlers.onRequestAccess();
    } catch {
      text.textContent = t('permission.request_failed');
    } finally {
      setButtonBusy(btn, false);
    }
  });

  container.append(text, btn);

  /** Last arguments passed to render, so a language switch can redraw the banner. */
  let last = null;
  onLocaleChange(() => { if (last) render(...last); });

  /**
   * @param {'loading'|'desktop'|'bridge'|'fake'|'demo'|'install'|'unavailable'} platformMode
   * @param {'unknown'|'granted'|'prompt'|'denied'|'unavailable'} accessState
   */
  function render(platformMode, accessState) {
    last = [platformMode, accessState];
    if (platformMode !== 'desktop' || accessState === 'granted' || accessState === 'unknown') {
      container.hidden = true;
      return;
    }

    container.hidden = false;
    if (accessState === 'denied') {
      text.textContent = t('permission.denied');
      btn.textContent = t('permission.manage');
      btn.hidden = false;
    } else if (accessState === 'unavailable') {
      text.textContent = t('permission.unavailable');
      btn.hidden = true;
    } else {
      text.textContent = t('permission.prompt');
      btn.textContent = t('permission.allow');
      btn.hidden = false;
    }
  }

  return { render };
}

/**
 * Create an accessible in-page Settings dialog for global defaults (never uses alert/confirm).
 * @param {HTMLElement} mountPoint
 * @param {{
 *   getModelsByAgent?: () => Record<string, import('./agents.js').ModelInfo[]>,
 *   onSaveDefaults?: (defaults: import('./state.js').GlobalDefaults) => Promise<void>,
 *   getCliContext?: () => any,
 *   getTheme?: () => string,
 *   onSetTheme?: (theme: string) => void,
 *   getLocale?: () => import('../core/i18n/index.js').Locale,
 *   onSetLocale?: (locale: import('../core/i18n/index.js').Locale) => void,
 *   getExtractMode?: () => Promise<string>,
 *   onSetExtractMode?: (mode: string) => Promise<void>,
 * }} [handlers]
 */
export function createSettingsDialog(mountPoint, handlers = {}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog stasiun-form-dialog';

  const header = document.createElement('div');
  header.className = 'dialog-header';

  const title = document.createElement('h2');
  title.className = 'dialog-title';
  title.textContent = 'Settings';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'dialog-close';
  closeBtn.setAttribute('aria-label', 'Tutup');
  closeBtn.textContent = '✕';
  closeBtn.addEventListener('click', () => close());

  header.append(title, closeBtn);

  // Appearance applies immediately and works without persistent storage.
  const themeField = document.createElement('div');
  themeField.className = 'form-field theme-field';
  const themeLabel = document.createElement('span');
  themeLabel.className = 'form-label';
  themeLabel.id = 'stasiun-theme-label';
  themeLabel.textContent = 'Tema';
  const themeGroup = document.createElement('div');
  themeGroup.className = 'theme-segment';
  themeGroup.setAttribute('role', 'group');
  themeGroup.setAttribute('aria-labelledby', themeLabel.id);
  /** @type {HTMLButtonElement[]} */
  const themeButtons = [['', 'Sistem'], ['light', 'Terang'], ['dark', 'Gelap']].map(([value, text]) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theme-segment-btn';
    btn.dataset.theme = value;
    btn.textContent = text;
    btn.addEventListener('click', () => {
      handlers.onSetTheme?.(value);
      syncTheme();
    });
    return btn;
  });
  themeGroup.append(...themeButtons);
  themeField.append(themeLabel, themeGroup);
  function syncTheme() {
    const current = handlers.getTheme?.() ?? '';
    for (const btn of themeButtons) btn.setAttribute('aria-pressed', String(btn.dataset.theme === current));
  }

  // Language applies immediately. Only this row and the dialog title are translated so far.
  const languageField = document.createElement('div');
  languageField.className = 'form-field language-field';
  const languageLabel = document.createElement('span');
  languageLabel.className = 'form-label';
  languageLabel.id = 'stasiun-language-label';
  const languageGroup = document.createElement('div');
  languageGroup.className = 'theme-segment';
  languageGroup.setAttribute('role', 'group');
  languageGroup.setAttribute('aria-labelledby', languageLabel.id);
  /** @type {HTMLButtonElement[]} */
  const languageButtons = LOCALES.map(locale => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theme-segment-btn';
    btn.dataset.locale = locale;
    btn.addEventListener('click', () => {
      handlers.onSetLocale?.(locale);
      syncLanguage();
    });
    return btn;
  });
  languageGroup.append(...languageButtons);
  languageField.append(languageLabel, languageGroup);
  function syncLanguage() {
    const current = handlers.getLocale?.() ?? getLocale();
    title.textContent = t('settings.title');
    languageLabel.textContent = t('settings.language');
    for (const btn of languageButtons) {
      btn.textContent = t(`settings.language.${btn.dataset.locale}`);
      btn.setAttribute('aria-pressed', String(btn.dataset.locale === current));
    }
  }
  syncLanguage();
  onLocaleChange(() => syncLanguage());

  // Fallback view when persistent storage is unavailable (fake/demo or store failed).
  const unavailableBox = document.createElement('div');
  const unavailableText = document.createElement('p');
  unavailableText.className = 'dialog-body';
  unavailableText.textContent = 'Pengaturan default global membutuhkan app terpasang atau mode bridge. Untuk saat ini Anda dapat memilih agen, model, reasoning, preset izin, dan folder kerja langsung dari kotak pesan.';
  const unavailableFooter = document.createElement('div');
  unavailableFooter.className = 'dialog-footer';
  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.className = 'btn-primary';
  okBtn.textContent = 'Tutup';
  okBtn.addEventListener('click', () => close());
  unavailableFooter.appendChild(okBtn);
  unavailableBox.append(unavailableText, unavailableFooter);

  // Global defaults form (when store is ready).
  const form = document.createElement('form');
  form.className = 'dialog-form';
  form.noValidate = true;

  /** @param {string} id @param {string} labelText @param {HTMLElement} control */
  function makeField(id, labelText, control) {
    const field = document.createElement('div');
    field.className = 'form-field';
    const label = document.createElement('label');
    label.className = 'form-label';
    label.htmlFor = id;
    label.textContent = labelText;
    control.id = id;
    field.append(label, control);
    return field;
  }

  const agentSelect = document.createElement('select');
  agentSelect.className = 'form-select';
  for (const agent of AGENTS) {
    const opt = document.createElement('option');
    opt.value = agent.id;
    opt.textContent = agent.label;
    agentSelect.appendChild(opt);
  }

  const modelListId = 'stasiun-settings-model-list';
  const modelDatalist = document.createElement('datalist');
  modelDatalist.id = modelListId;

  const modelInput = document.createElement('input');
  modelInput.type = 'text';
  modelInput.className = 'form-input';
  modelInput.placeholder = 'Opsional (kosongkan untuk bawaan CLI)';
  modelInput.setAttribute('list', modelListId);

  const effortSelect = document.createElement('select');
  effortSelect.className = 'form-select';
  for (const effort of EFFORTS) {
    const opt = document.createElement('option');
    opt.value = effort.id;
    opt.textContent = effort.label;
    effortSelect.appendChild(opt);
  }

  const permSelect = document.createElement('select');
  permSelect.className = 'form-select';
  for (const perm of PERMISSIONS) {
    const opt = document.createElement('option');
    opt.value = perm.id;
    opt.textContent = perm.settingsLabel ?? perm.label;
    permSelect.appendChild(opt);
  }

  const cwdInput = document.createElement('input');
  cwdInput.type = 'text';
  cwdInput.className = 'form-input form-input-mono';
  cwdInput.placeholder = '~';
  cwdInput.spellcheck = false;

  const errorEl = document.createElement('p');
  errorEl.className = 'form-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;

  const formFooter = document.createElement('div');
  formFooter.className = 'dialog-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary';
  cancelBtn.textContent = 'Batal';
  cancelBtn.addEventListener('click', () => close());

  const saveBtn = document.createElement('button');
  saveBtn.type = 'submit';
  saveBtn.className = 'btn-primary';
  saveBtn.textContent = 'Simpan';

  formFooter.append(cancelBtn, saveBtn);

  form.append(
    makeField('set-agent', 'Agen default', agentSelect),
    makeField('set-model', 'Model default (opsional)', modelInput),
    modelDatalist,
    makeField('set-effort', 'Reasoning default', effortSelect),
    makeField('set-perm', 'Preset izin default', permSelect),
    makeField('set-cwd', 'Folder kerja default', cwdInput),
    errorEl,
    formFooter,
  );

  const noModels = [];
  /** @type {{id: string, label?: string}[] | undefined} */
  let renderedModels;

  function syncModelsDatalist() {
    const byAgent = handlers.getModelsByAgent?.() || {};
    const list = byAgent[agentSelect.value] || noModels;
    if (list === renderedModels) return;
    renderedModels = list;
    const frag = document.createDocumentFragment();
    for (const model of list) {
      const opt = document.createElement('option');
      opt.value = model.id;
      opt.label = model.label || model.id;
      frag.appendChild(opt);
    }
    modelDatalist.replaceChildren(frag);
  }

  agentSelect.addEventListener('change', syncModelsDatalist);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saveBtn.disabled) return;
    if (!handlers.onSaveDefaults) {
      close();
      return;
    }
    errorEl.hidden = true;
    setButtonBusy(saveBtn, true, 'Menyimpan…');
    /** @type {import('./state.js').GlobalDefaults} */
    const next = {
      agent: /** @type {any} */ (agentSelect.value || 'claude'),
      effort: /** @type {any} */ (effortSelect.value || 'medium'),
      permission: /** @type {any} */ (permSelect.value || 'edit'),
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
  const manager = document.createElement('div');
  dialog.append(header, languageField, themeField, autoExtract.el, manager, unavailableBox, form);
  dialog.addEventListener('close', () => manager.replaceChildren());

  mountPoint.appendChild(dialog);

  return {
    /** @param {{ storageReady?: boolean, defaults?: import('./state.js').GlobalDefaults | null }} [opts] */
    open({ storageReady = false, defaults = null } = {}) {
      if (dialog.open) return;
      syncTheme();
      syncLanguage();
      void autoExtract.sync(storageReady);
      unavailableBox.hidden = storageReady;
      form.hidden = !storageReady;
      errorEl.hidden = true;
      errorEl.textContent = '';

      if (storageReady && handlers.getCliContext) {
        const context = handlers.getCliContext();
        if (context.platform) manager.replaceChildren(createCliManager(context));
      }
      if (storageReady) {
        agentSelect.value = defaults?.agent || 'claude';
        modelInput.value = defaults?.model || '';
        effortSelect.value = defaults?.effort || 'medium';
        permSelect.value = normalizePermission(defaults?.permission);
        cwdInput.value = defaults?.cwd || '~';
        syncModelsDatalist();
      }

      lifecycle.open(storageReady ? agentSelect : okBtn);
    },
    close,
  };
}
