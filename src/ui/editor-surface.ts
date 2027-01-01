import { createUiTextarea } from './primitives.js';
// Unified editing surface backed by lazy-loaded CodeMirror 5 with an immediate textarea fallback.

import type { CodeMirrorDoc, CodeMirrorEditor, CodeMirrorFactory } from './editor-assets.js';
import { loadCodeMirrorCore, loadCodeMirrorMode, modeForPath } from './editor-assets.js';
import type { EditorDecorations } from './editor-decorations.js';
import { createEditorDecorations, EDITOR_INDENT_UNIT } from './editor-decorations.js';

/** Compute 1-indexed line and column for a character offset in text. */
function cursorFromOffset(text: string, offset: number): { line: number, col: number } {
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

/** Clamp a 0-indexed CodeMirror cursor position inside the given text. */
function clampCursor(text: string, cursor: { line?: number, ch?: number } | null | undefined): { line: number, ch: number } {
  const lines = String(text ?? '').split('\n');
  const maxLine = Math.max(0, lines.length - 1);
  const line = Math.max(0, Math.min(cursor?.line ?? 0, maxLine));
  const ch = Math.max(0, Math.min(cursor?.ch ?? 0, lines[line]?.length ?? 0));
  return { line, ch };
}

/** Create the code editor surface inside container.
Uses a monospace textarea immediately and upgrades to CodeMirror 5 when assets load. */
export function createEditorSurface(container: HTMLElement, opts: {
  loadCoreImpl?: () => Promise<CodeMirrorFactory>,
  loadModeImpl?: (modeKey: string | null) => Promise<void>,
  onChange?: (value: string) => void,
  onSave?: () => void,
  onCursorChange?: (pos: { line: number, col: number }) => void,
  onFallbackChange?: (usingFallback: boolean) => void,
} = {}) {
  const doc = container.ownerDocument ?? document;
  const loadCore = opts.loadCoreImpl || loadCodeMirrorCore;
  const loadMode = opts.loadModeImpl || loadCodeMirrorMode;

  const root = doc.createElement('div');
  root.className = 'editor-surface';

  const cmHost = doc.createElement('div');
  cmHost.className = 'editor-cm-host';
  cmHost.hidden = true;

  const fallback = createUiTextarea('code-editor-fallback ui-field-embedded', doc);
  fallback.setAttribute('spellcheck', 'false');
  fallback.setAttribute('autocomplete', 'off');
  fallback.setAttribute('autocorrect', 'off');
  fallback.setAttribute('autocapitalize', 'off');
  fallback.setAttribute('aria-label', 'Editor kode');

  root.append(cmHost, fallback);
  container.replaceChildren(root);

  let cm: CodeMirrorEditor | null = null;
  let cmCtor: CodeMirrorFactory | null = null;
  let decorations: EditorDecorations | null = null;
  let cmFailed = false;
  let enginePromise: Promise<void> | null = null;
  let destroyed = false;
  let suppressChange = false;
  let currentPath = '';
  let currentReadOnly = false;
  let wordWrap = false;
  let lastModeKey = '';
  const tabStates: Map<string, { doc?: CodeMirrorDoc, scrollLeft: number, scrollTop: number, selectionStart: number, selectionEnd: number, cursor: { line: number, ch: number } }> = new Map();

  function saveCurrentState(path: string) {
    if (!path) return;
    const prev = tabStates.get(path);
    const scroll = cm?.getScrollInfo?.();
    const cursor = cm?.getCursor?.();
    const docObj = cm && typeof cmCtor?.Doc === 'function' && typeof cm.swapDoc === 'function'
      ? cm.getDoc?.()
      : prev?.doc;
    tabStates.set(path, {
      ...(docObj ? { doc: docObj } : {}),
      scrollLeft: cm ? (scroll?.left ?? prev?.scrollLeft ?? 0) : (fallback.scrollLeft ?? 0),
      scrollTop: cm ? (scroll?.top ?? prev?.scrollTop ?? 0) : (fallback.scrollTop ?? 0),
      selectionStart: fallback.selectionStart ?? 0,
      selectionEnd: fallback.selectionEnd ?? fallback.selectionStart ?? 0,
      cursor: cursor
        ? { line: cursor.line ?? 0, ch: cursor.ch ?? 0 }
        : prev?.cursor ?? (() => {
          const pos = cursorFromOffset(fallback.value, fallback.selectionStart);
          return { line: pos.line - 1, ch: pos.col - 1 };
        })(),
    });
  }

  function reportFallbackCursor() {
    opts.onCursorChange?.(cursorFromOffset(fallback.value, fallback.selectionStart));
  }

  function applyMode(path: string) {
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
        decorations?.schedule();
        lastModeKey = spec.key ?? '';
      })
      .catch(() => {
        if (!destroyed && cm && currentPath === targetPath && lastModeKey !== spec.key) {
          cm.setOption?.('mode', null);
        }
      });
  }

  function mountCodeMirror(CodeMirror: CodeMirrorFactory) {
    if (destroyed || cm) return;
    cmCtor = CodeMirror;
    const savedValue = fallback.value;
    const savedCursor = cursorFromOffset(savedValue, fallback.selectionStart);
    const savedScrollTop = fallback.scrollTop ?? 0;
    const savedScrollLeft = fallback.scrollLeft ?? 0;
    const hadFocus = doc.activeElement === fallback;

    cm = CodeMirror(cmHost, {
      value: savedValue,
      lineNumbers: true,
      styleActiveLine: true,
      matchBrackets: true,
      autoCloseBrackets: true,
      indentUnit: EDITOR_INDENT_UNIT,
      tabSize: EDITOR_INDENT_UNIT,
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
      if (cm) opts.onChange?.(cm.getValue());
    });
    cm.on?.('cursorActivity', () => {
      if (destroyed) return;
      const cursor = cm?.getCursor?.();
      if (cursor) opts.onCursorChange?.({ line: (cursor.line ?? 0) + 1, col: (cursor.ch ?? 0) + 1 });
    });
    decorations = createEditorDecorations(cm);

    cmHost.hidden = false;
    fallback.hidden = true;
    opts.onFallbackChange?.(false);

    if (currentPath && typeof cmCtor?.Doc === 'function' && typeof cm.swapDoc === 'function') {
      const existing = tabStates.get(currentPath);
      tabStates.set(currentPath, {
        doc: cm.getDoc?.(),
        scrollLeft: savedScrollLeft,
        scrollTop: savedScrollTop,
        selectionStart: fallback.selectionStart ?? 0,
        selectionEnd: fallback.selectionEnd ?? fallback.selectionStart ?? 0,
        cursor: existing?.cursor ?? { line: Math.max(0, savedCursor.line - 1), ch: Math.max(0, savedCursor.col - 1) },
      });
    }
    cm.setCursor?.({ line: Math.max(0, savedCursor.line - 1), ch: Math.max(0, savedCursor.col - 1) });
    cm.scrollTo?.(savedScrollLeft, savedScrollTop);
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

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      refresh();
    });
    resizeObserver.observe(root);
  }

  /** Load a document into the surface without triggering onChange.
Preserves per-tab document history, cursor, and scroll across switches and refreshes.
Returns a promise that settles once the engine/mode attempt finishes. */
  function setDocument({ content, path, readOnly = false }: { content: string, path: string, readOnly?: boolean }) {
    const switched = path !== currentPath;
    if (switched && currentPath) saveCurrentState(currentPath);
    const prevFallback = !switched
      ? {
        scrollLeft: fallback.scrollLeft ?? 0,
        scrollTop: fallback.scrollTop ?? 0,
        selectionStart: fallback.selectionStart ?? 0,
        selectionEnd: fallback.selectionEnd ?? fallback.selectionStart ?? 0,
      }
      : null;
    const prevCmScroll = !switched && cm ? cm.getScrollInfo?.() : null;
    const prevCmCursor = !switched && cm ? cm.getCursor?.() : null;

    currentPath = path;
    currentReadOnly = Boolean(readOnly);
    const text = String(content ?? '');
    const saved = switched ? tabStates.get(path) : null;
    let activeCursor = { line: 1, col: 1 };

    suppressChange = true;
    try {
      fallback.value = text;
      fallback.readOnly = currentReadOnly;
      const start = Math.max(0, Math.min(switched ? (saved?.selectionStart ?? 0) : (prevFallback?.selectionStart ?? 0), text.length));
      const end = Math.max(start, Math.min(switched ? (saved?.selectionEnd ?? start) : (prevFallback?.selectionEnd ?? start), text.length));
      fallback.setSelectionRange?.(start, end);
      fallback.scrollTop = switched ? (saved?.scrollTop ?? 0) : (prevFallback?.scrollTop ?? 0);
      fallback.scrollLeft = switched ? (saved?.scrollLeft ?? 0) : (prevFallback?.scrollLeft ?? 0);

      if (cm) {
        // Debounced, so it runs after the synchronous swap or setValue below.
        decorations?.schedule();
        if (switched) {
          if (typeof cmCtor?.Doc === 'function' && typeof cm.swapDoc === 'function') {
            let docObj = saved?.doc;
            if (!docObj) {
              docObj = cmCtor.Doc(text, null);
              tabStates.set(path, {
                doc: docObj,
                scrollLeft: saved?.scrollLeft ?? 0,
                scrollTop: saved?.scrollTop ?? 0,
                selectionStart: start,
                selectionEnd: end,
                cursor: saved?.cursor ?? { line: 0, ch: 0 },
              });
            }
            cm.swapDoc(docObj);
            if (docObj.getValue?.() !== text) docObj.setValue?.(text);
          } else {
            if (cm.getValue?.() !== text) cm.setValue?.(text);
            if (!saved) cm.clearHistory?.();
          }
          cm.setOption?.('readOnly', currentReadOnly);
          const nextCursor = saved ? clampCursor(text, saved.cursor) : { line: 0, ch: 0 };
          cm.setCursor?.(nextCursor);
          cm.scrollTo?.(saved?.scrollLeft ?? 0, saved?.scrollTop ?? 0);
          activeCursor = { line: nextCursor.line + 1, col: nextCursor.ch + 1 };
        } else {
          cm.setOption?.('readOnly', currentReadOnly);
          if (cm.getValue?.() !== text) cm.setValue?.(text);
          const nextCursor = clampCursor(text, prevCmCursor);
          cm.setCursor?.(nextCursor);
          if (prevCmScroll) cm.scrollTo?.(prevCmScroll.left ?? 0, prevCmScroll.top ?? 0);
          activeCursor = { line: nextCursor.line + 1, col: nextCursor.ch + 1 };
        }
      } else {
        activeCursor = cursorFromOffset(text, start);
      }
    } finally {
      suppressChange = false;
    }

    opts.onCursorChange?.(activeCursor);
    if (cm) return applyMode(path);
    return ensureEngine();
  }

  function dropDocument(path: string) {
    if (!path) return;
    tabStates.delete(path);
    if (currentPath === path) currentPath = '';
  }

  function renameDocument(oldPath: string, newPath: string) {
    if (!oldPath || !newPath || oldPath === newPath) return;
    const saved = tabStates.get(oldPath);
    if (saved) {
      tabStates.delete(oldPath);
      tabStates.set(newPath, saved);
    }
    if (currentPath === oldPath) currentPath = newPath;
  }

  function getValue() {
    return cm ? String(cm.getValue?.() ?? '') : fallback.value;
  }

  function setWordWrap(enabled: boolean) {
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
    if (cm) {
      cm.refresh?.();
      decorations?.refresh();
    }
  }

  function destroy() {
    destroyed = true;
    decorations?.destroy();
    decorations = null;
    tabStates.clear();
    resizeObserver?.disconnect();
    resizeObserver = null;
  }

  return {
    el: root,
    fallback,
    setDocument,
    dropDocument,
    renameDocument,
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
