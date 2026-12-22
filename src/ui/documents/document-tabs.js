// Document tabs for the workspace editor: open, save (binary-safe, conflict-checked),
// reload, external-change checks, and explicit Save As conversions.

import { documentKindForPath } from '../../core/documents/document-kinds.js';
import { readDocumentDigest, readDocumentFile, saveDocumentFile } from '../../core/documents/document-files.js';
import { libsFor } from './doc-libs.js';
import { createGridEditor } from './grid-editor.js';
import { isTypingTarget } from './doc-ui.js';

/**
 * @typedef {{
 *   el: HTMLElement, isDirty: () => boolean, canUndo: () => boolean, canRedo: () => boolean,
 *   undo: () => void, redo: () => void, saveBlockedReason: () => string|null,
 *   serialize: () => Promise<Uint8Array>, afterSave: (bytes?: Uint8Array) => void|Promise<void>,
 *   commitPending?: () => void, statusText?: () => string,
 *   saveAs?: { label: string, ext: string, run: () => Promise<Uint8Array> } | null,
 *   focus: () => void, destroy: () => void,
 * }} DocumentEditor
 * @typedef {{ kind: import('../../core/documents/document-kinds.js').DocumentKind, editor: DocumentEditor|null, problem: string, baseDigest: string, scroll?: { left: number, top: number } }} DocState
 */

/**
 * Build the editor for a document kind.
 * @param {{ kind: string, bytes: Uint8Array, onChange: () => void, toast?: Function, pickImage?: Function, promptText?: Function, loadLibs?: (kind: string) => Promise<any> }} opts
 * @returns {Promise<DocumentEditor>}
 */
export async function createDocumentEditor({ kind, bytes, onChange, toast, pickImage, promptText, loadLibs = libsFor }) {
  if (kind === 'csv' || kind === 'tsv') return createGridEditor({ bytes, kind, onChange, toast });
  const libs = await loadLibs(kind);
  if (kind === 'xlsx' || kind === 'xls') return (await import('./sheet-editor.js')).createSheetEditor({ bytes, kind, libs, onChange, toast });
  if (kind === 'docx') return (await import('./docx-editor.js')).createDocxEditor({ bytes, libs, onChange, toast, pickImage });
  if (kind === 'pptx') return (await import('./pptx-editor.js')).createPptxEditor({ bytes, libs, onChange, toast, pickImage });
  if (kind === 'pdf') return (await import('./pdf-editor.js')).createPdfEditor({ bytes, libs, onChange, toast, promptText });
  throw new Error('Jenis dokumen tidak dikenal.');
}

/** Commit an in-progress cell/paragraph edit (model hook first, then blur fallback). */
export function flushEdits(editor) {
  editor?.commitPending?.();
  if (typeof document === 'undefined') return;
  const focused = /** @type {HTMLElement|null} */ (document.activeElement);
  if (editor?.el && focused && editor.el.contains(focused) && isTypingTarget(focused)) focused.blur?.();
}

/**
 * @param {{
 *   getPlatform: () => import('../../platform/contract.js').Platform | null,
 *   getCwd: () => string,
 *   onChange: (tab: any) => void,
 *   toast?: (message: string, opts?: any) => void,
 *   pickImage?: () => Promise<Uint8Array|null>,
 *   promptText?: (o: { title: string, label: string, initialValue?: string }) => Promise<string|null>,
 *   loadLibs?: (kind: string) => Promise<any>,
 * }} deps
 */
export function createDocumentTabs(deps) {
  async function buildEditor(tab, data) {
    tab.doc.problem = data.problem || '';
    tab.doc.baseDigest = data.digest;
    tab.doc.editor?.destroy();
    tab.doc.editor = null;
    if (data.problem) return;
    try {
      tab.doc.editor = await createDocumentEditor({
        kind: tab.doc.kind, bytes: data.bytes, onChange: () => deps.onChange(tab),
        toast: deps.toast, pickImage: deps.pickImage, promptText: deps.promptText, loadLibs: deps.loadLibs,
      });
    } catch (error) {
      tab.doc.problem = error instanceof Error && error.message ? error.message : 'Dokumen tidak dapat dibuka.';
    }
  }

  return {
    isDocument: relPath => Boolean(documentKindForPath(relPath)),

    /** Read the file and build its editor. Problems are shown in place of the editor. */
    async open(relPath) {
      const platform = deps.getPlatform();
      if (!platform) return null;
      const data = await readDocumentFile(platform, deps.getCwd(), relPath);
      const tab = {
        relPath: data.relPath, absPath: data.path, content: '', savedContent: '', baseDigest: '',
        unreadable: null, conflict: false, viewMode: 'code',
        doc: /** @type {DocState} */ ({ kind: data.kind, editor: null, problem: '', baseDigest: '' }),
      };
      await buildEditor(tab, data);
      return tab;
    },

    /**
     * Save a document tab. Returns { ok, conflict }. On any failure the editor (and its
     * unsaved edits) stays as it was.
     */
    async save(tab, { force = false } = {}) {
      const editor = tab.doc.editor;
      if (!editor) return { ok: false, conflict: false };
      const blocked = editor.saveBlockedReason();
      if (blocked) throw new Error(blocked);
      flushEdits(editor);
      const platform = deps.getPlatform();
      if (!platform) return { ok: false, conflict: false };
      const bytes = await editor.serialize();
      const res = await saveDocumentFile(platform, deps.getCwd(), tab.relPath, bytes, { baseDigest: tab.doc.baseDigest, force });
      if (res.conflict) { tab.conflict = true; return { ok: false, conflict: true }; }
      tab.doc.baseDigest = res.digest || '';
      tab.conflict = false;
      await editor.afterSave(bytes);
      return { ok: true, conflict: false };
    },

    /** Discard local state and read the file again. */
    async reload(tab) {
      const platform = deps.getPlatform();
      if (!platform) return;
      const data = await readDocumentFile(platform, deps.getCwd(), tab.relPath);
      await buildEditor(tab, data);
      tab.conflict = false;
    },

    /**
     * React to a possible external change: check disk digest first, reload clean tabs
     * after a full read, flag conflicts for tabs with local edits.
     * @returns {Promise<'unchanged'|'reloaded'|'conflict'>}
     */
    async checkExternal(tab) {
      const platform = deps.getPlatform();
      if (!platform) return 'unchanged';
      const info = await readDocumentDigest(platform, deps.getCwd(), tab.relPath);
      if (!info.tooLarge && info.digest && info.digest === tab.doc.baseDigest) return 'unchanged';
      if (tab.doc.editor?.isDirty()) { tab.conflict = true; return 'conflict'; }
      const data = await readDocumentFile(platform, deps.getCwd(), tab.relPath);
      if (data.digest && data.digest === tab.doc.baseDigest) return 'unchanged';
      await buildEditor(tab, data);
      tab.conflict = false;
      return 'reloaded';
    },

    /**
     * Explicit conversion to a new file next to the original (never overwrites).
     * @returns {Promise<string|null>} new relative path
     */
    async saveAs(tab) {
      const editor = tab.doc.editor;
      if (!editor?.saveAs) return null;
      flushEdits(editor);
      const base = tab.relPath.split('/').pop().replace(/\.[^.]+$/, '');
      const name = await deps.promptText?.({ title: editor.saveAs.label, label: 'Nama file baru', initialValue: `${base}.${editor.saveAs.ext}` });
      if (!name) return null;
      const clean = name.trim();
      if (!clean.toLowerCase().endsWith(`.${editor.saveAs.ext}`)) throw new Error(`Nama file harus berakhiran .${editor.saveAs.ext}.`);
      const dir = tab.relPath.includes('/') ? tab.relPath.slice(0, tab.relPath.lastIndexOf('/') + 1) : '';
      const platform = deps.getPlatform();
      if (!platform) return null;
      const bytes = await editor.saveAs.run();
      const res = await saveDocumentFile(platform, deps.getCwd(), `${dir}${clean}`, bytes, { createOnly: true });
      return res.relPath || null;
    },

    destroy(tab) { tab?.doc?.editor?.destroy(); },
  };
}
