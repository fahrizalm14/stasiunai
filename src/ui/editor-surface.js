// Unified editing surface backed by lazy-loaded CodeMirror 5 with an immediate textarea fallback.

import { loadCodeMirrorCore, loadCodeMirrorMode, modeForPath } from './editor-assets.js';

/**
 * Compute 1-indexed line and column for a character offset in text.
 * @param {string} text
 * @param {number} offset
 * @returns {{ line: number, col: number }}
 */
function cursorFromOffset(text, offset) {
  const safeOffset = Math.max(0, Math.min(offset ?? 0, text.length));
  const before = text.slice(0, safeOffset);
  const lastNl = before.lastIndexOf('\n');
  if (lastNl === -1) return { line: 1, col: safeOffset + 1 };
  let line = 1;
  for (let i = 0; i < before.length; i += 1) {
    if (before.charCodeAt(i) === 10) line += 1;
  }
  return { line, col: safeOffset - lastNl };
}

/**
 * Create the code editor surface inside container.
 * Uses a monospace textarea immediately and upgrades to CodeMirror 5 when assets load.
 * @param {HTMLElement} container
 * @param {{
 *   loadCoreImpl?: () => Promise<any>,
 *   loadModeImpl?: (modeKey: string | null) => Promise<void>,
 *   onChange?: (value: string) => void,
 *   onSave?: () => void,
 *   onCursorChange?: (pos: { line: number, col: number }) => void,
 *   onFallbackChange?: (usingFallback: boolean) => void,
 * }} [opts]
 */
export function createEditorSurface(container, opts = {}) {
  const doc = container.ownerDocument ?? document;
  const loadCore = opts.loadCoreImpl || loadCodeMirrorCore;
  const loadMode = opts.loadModeImpl || loadCodeMirrorMode;

  const root = doc.createElement('div');
  root.className = 'editor-surface';

  const cmHost = doc.createElement('div');
  cmHost.className = 'editor-cm-host';
  cmHost.hidden = true;

  const fallback = doc.createElement('textarea');
  fallback.className = 'code-editor-fallback';
  fallback.setAttribute('spellcheck', 'false');
  fallback.setAttribute('autocomplete', 'off');
  fallback.setAttribute('autocorrect', 'off');
  fallback.setAttribute('autocapitalize', 'off');
  fallback.setAttribute('aria-label', 'Editor kode');

  root.append(cmHost, fallback);
  container.replaceChildren(root);

  /** @type {any} */
  let cm = null;
  let cmFailed = false;
  /** @type {Promise<void> | null} */
  let enginePromise = null;
  let destroyed = false;
  let suppressChange = false;
  let currentPath = '';
  let currentReadOnly = false;
  let wordWrap = false;
  let lastModeKey = '';

  function reportFallbackCursor() {
    opts.onCursorChange?.(cursorFromOffset(fallback.value, fallback.selectionStart));
  }

  function applyMode(path) {
    const spec = modeForPath(path);
    if (!cm) return Promise.resolve();
    const targetPath = path;
    if (!spec.key) {
      cm.setOption?.('mode', null);
      lastModeKey = '';
      return Promise.resolve();
    }
    return Promise.resolve(loadMode(spec.key))
      .then(() => {
        if (destroyed || !cm || currentPath !== targetPath) return;
        cm.setOption?.('mode', spec.mode);
        lastModeKey = spec.key;
      })
      .catch(() => {
        if (!destroyed && cm && currentPath === targetPath && lastModeKey !== spec.key) {
          cm.setOption?.('mode', null);
        }
      });
  }

  function mountCodeMirror(CodeMirror) {
    if (destroyed || cm) return;
    const savedValue = fallback.value;
    const savedCursor = cursorFromOffset(savedValue, fallback.selectionStart);
    const hadFocus = doc.activeElement === fallback;

    cm = CodeMirror(cmHost, {
      value: savedValue,
      lineNumbers: true,
      styleActiveLine: true,
      matchBrackets: true,
      autoCloseBrackets: true,
      indentUnit: 2,
      tabSize: 2,
      indentWithTabs: false,
      lineWrapping: wordWrap,
      readOnly: currentReadOnly,
      extraKeys: {
        'Cmd-S': () => opts.onSave?.(),
        'Ctrl-S': () => opts.onSave?.(),
        Tab: instance => {
          if (instance.somethingSelected?.()) instance.indentSelection?.('add');
          else instance.replaceSelection?.('  ', 'end');
        },
        'Shift-Tab': instance => instance.indentSelection?.('subtract'),
      },
    });

    cm.on?.('change', () => {
      if (suppressChange || destroyed) return;
      opts.onChange?.(cm.getValue());
    });
    cm.on?.('cursorActivity', () => {
      if (destroyed) return;
      const cursor = cm.getCursor?.();
      if (cursor) opts.onCursorChange?.({ line: (cursor.line ?? 0) + 1, col: (cursor.ch ?? 0) + 1 });
    });

    cmHost.hidden = false;
    fallback.hidden = true;
    opts.onFallbackChange?.(false);

    cm.setCursor?.({ line: Math.max(0, savedCursor.line - 1), ch: Math.max(0, savedCursor.col - 1) });
    if (hadFocus) cm.focus?.();
    if (currentPath) void applyMode(currentPath);
    cm.refresh?.();
  }

  function ensureEngine() {
    if (cm || cmFailed || destroyed) return enginePromise || Promise.resolve();
    if (enginePromise) return enginePromise;
    enginePromise = Promise.resolve()
      .then(() => loadCore())
      .then(CodeMirror => {
        if (destroyed) return;
        if (typeof CodeMirror !== 'function') throw new Error('CodeMirror unavailable');
        mountCodeMirror(CodeMirror);
      })
      .catch(() => {
        if (destroyed) return;
        cmFailed = true;
        cmHost.hidden = true;
        fallback.hidden = false;
        opts.onFallbackChange?.(true);
      })
      .finally(() => {
        enginePromise = null;
      });
    return enginePromise;
  }

  fallback.addEventListener('input', () => {
    if (suppressChange || destroyed) return;
    opts.onChange?.(fallback.value);
    reportFallbackCursor();
  });

  fallback.addEventListener('keyup', reportFallbackCursor);
  fallback.addEventListener('click', reportFallbackCursor);

  fallback.addEventListener('keydown', event => {
    if (event.isComposing) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key?.toLowerCase() === 's') {
      event.preventDefault();
      opts.onSave?.();
      return;
    }
    if (event.key === 'Tab' && !mod && !event.altKey) {
      event.preventDefault();
      const start = fallback.selectionStart ?? 0;
      const end = fallback.selectionEnd ?? start;
      const next = `${fallback.value.slice(0, start)}  ${fallback.value.slice(end)}`;
      fallback.value = next;
      fallback.setSelectionRange?.(start + 2, start + 2);
      opts.onChange?.(next);
      reportFallbackCursor();
    }
  });

  /** @type {ResizeObserver | null} */
  let resizeObserver = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      if (cm) cm.refresh?.();
    });
    resizeObserver.observe(root);
  }

  /**
   * Load a document into the surface without triggering onChange.
   * Returns a promise that settles once the engine/mode attempt finishes.
   * @param {{ content: string, path: string, readOnly?: boolean }} docOpts
   */
  function setDocument({ content, path, readOnly = false }) {
    const switched = path !== currentPath;
    currentPath = path;
    currentReadOnly = Boolean(readOnly);
    const text = String(content ?? '');

    suppressChange = true;
    try {
      fallback.value = text;
      fallback.readOnly = currentReadOnly;
      fallback.setSelectionRange?.(0, 0);
      if (cm) {
        cm.setOption?.('readOnly', currentReadOnly);
        if (cm.getValue?.() !== text) cm.setValue?.(text);
        if (switched) cm.clearHistory?.();
      }
    } finally {
      suppressChange = false;
    }

    opts.onCursorChange?.({ line: 1, col: 1 });
    if (cm) return applyMode(path);
    return ensureEngine();
  }

  function getValue() {
    return cm ? String(cm.getValue?.() ?? '') : fallback.value;
  }

  function setWordWrap(enabled) {
    wordWrap = Boolean(enabled);
    fallback.classList.toggle('is-wrapped', wordWrap);
    fallback.setAttribute('wrap', wordWrap ? 'soft' : 'off');
    if (cm) {
      cm.setOption?.('lineWrapping', wordWrap);
      cm.refresh?.();
    }
  }

  function focus() {
    if (cm) cm.focus?.();
    else fallback.focus?.();
  }

  function refresh() {
    if (cm) cm.refresh?.();
  }

  function destroy() {
    destroyed = true;
    resizeObserver?.disconnect();
    resizeObserver = null;
  }

  return {
    el: root,
    fallback,
    setDocument,
    getValue,
    setWordWrap,
    focus,
    refresh,
    ensureEngine,
    isUsingFallback: () => !cm,
    isCodeMirrorFailed: () => cmFailed,
    destroy,
  };
}
