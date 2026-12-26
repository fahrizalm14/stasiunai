// Document tabs for the workspace editor: open, save (binary-safe, conflict-checked),
// reload, external-change checks, and explicit Save As conversions.

import { documentKindForPath } from '../../core/documents/document-kinds.js';
import { readDocumentDigest, readDocumentFile, saveDocumentFile } from '../../core/documents/document-files.js';
import type { DocumentKind } from '../../core/documents/document-kinds.js';
import type { DocumentFileResult } from '../../core/documents/document-files.js';
import type { DocumentLibraries } from './doc-libs.js';
import { libsFor } from './doc-libs.js';
import { createGridEditor } from './grid-editor.js';
import { isTypingTarget, type DocumentToast } from './doc-ui.js';

type DocumentEditor = {
  el: HTMLElement, isDirty: () => boolean, canUndo: () => boolean, canRedo: () => boolean,
  undo: () => void, redo: () => void, saveBlockedReason: () => string|null,
  serialize: () => Promise<Uint8Array>, afterSave: (bytes?: Uint8Array) => void|Promise<void>,
  commitPending?: () => void, statusText?: () => string,
  saveAs?: { label: string, ext: string, run: () => Promise<Uint8Array> } | null,
  focus: () => void, destroy: () => void,
};
export type DocState = { kind: DocumentKind, editor: DocumentEditor|null, problem: string, baseDigest: string, scroll?: { left: number, top: number } };

type DocumentTab = { relPath: string, conflict: boolean, doc?: DocState };
type PromptText = (options: { title: string, label: string, initialValue?: string }) => Promise<string|null>;

/** Build the editor for a document kind. */
export async function createDocumentEditor({ kind, bytes, onChange, toast, pickImage, promptText, loadLibs = libsFor }: { kind: DocumentKind, bytes: Uint8Array, onChange: () => void, toast?: DocumentToast, pickImage?: () => Promise<Uint8Array|null>, promptText?: PromptText, loadLibs?: (kind: DocumentKind) => Promise<DocumentLibraries> }): Promise<DocumentEditor> {
  if (kind === 'csv' || kind === 'tsv') return createGridEditor({ bytes, kind, onChange, toast });
  const libs = await loadLibs(kind);
  if (!libs) throw new Error('Pustaka dokumen tidak tersedia.');
  if ((kind === 'xlsx' && 'JSZip' in libs) || (kind === 'xls' && 'XLSX' in libs)) return (await import('./sheet-editor.js')).createSheetEditor({ bytes, kind, libs, onChange, toast });
  if (kind === 'docx' && 'JSZip' in libs) return (await import('./docx-editor.js')).createDocxEditor({ bytes, libs, onChange, toast, pickImage });
  if (kind === 'pptx' && 'JSZip' in libs) return (await import('./pptx-editor.js')).createPptxEditor({ bytes, libs, onChange, toast, pickImage });
  if (kind === 'pdf' && 'pdfjs' in libs) return (await import('./pdf-editor.js')).createPdfEditor({ bytes, libs, onChange, toast, promptText });
  throw new Error('Jenis dokumen tidak dikenal.');
}

/** Commit an in-progress cell/paragraph edit (model hook first, then blur fallback). */
export function flushEdits(editor: DocumentEditor|null|undefined) {
  editor?.commitPending?.();
  if (typeof document === 'undefined') return;
  const focused = (document.activeElement as HTMLElement|null);
  if (editor?.el && focused && editor.el.contains(focused) && isTypingTarget(focused)) focused.blur?.();
}

export function createDocumentTabs(deps: {
  getPlatform: () => import('../../platform/contract.js').Platform | null,
  getCwd: () => string,
  onChange: (tab: DocumentTab) => void,
  toast?: DocumentToast,
  pickImage?: () => Promise<Uint8Array|null>,
  promptText?: PromptText,
  loadLibs?: (kind: DocumentKind) => Promise<DocumentLibraries>,
}) {
  async function buildEditor(tab: DocumentTab, data: DocumentFileResult) {
    if (!tab.doc) return;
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
    isDocument: (relPath: string) => Boolean(documentKindForPath(relPath)),

    /** Read the file and build its editor. Problems are shown in place of the editor. */
    async open(relPath: string) {
      const platform = deps.getPlatform();
      if (!platform) return null;
      const data = await readDocumentFile(platform, deps.getCwd(), relPath);
      const tab = {
        relPath: data.relPath, absPath: data.path, content: '', savedContent: '', baseDigest: '',
        unreadable: null, conflict: false, viewMode: 'code' as const,
        doc: ({ kind: data.kind, editor: null, problem: '', baseDigest: '' } as DocState),
      };
      await buildEditor(tab, data);
      return tab;
    },

    /**
     * Save a document tab. Returns { ok, conflict }. On any failure the editor (and its
     * unsaved edits) stays as it was.
     */
    async save(tab: DocumentTab, { force = false } = {}) {
      const editor = tab.doc?.editor;
      if (!tab.doc || !editor) return { ok: false, conflict: false };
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
    async reload(tab: DocumentTab) {
      const platform = deps.getPlatform();
      if (!platform) return;
      const data = await readDocumentFile(platform, deps.getCwd(), tab.relPath);
      await buildEditor(tab, data);
      tab.conflict = false;
    },

    /** React to a possible external change: check disk digest first, reload clean tabs
after a full read, flag conflicts for tabs with local edits. */
    async checkExternal(tab: DocumentTab): Promise<'unchanged'|'reloaded'|'conflict'> {
      const platform = deps.getPlatform();
      if (!platform || !tab.doc) return 'unchanged';
      const info = await readDocumentDigest(platform, deps.getCwd(), tab.relPath);
      if (!info.tooLarge && info.digest && info.digest === tab.doc.baseDigest) return 'unchanged';
      if (tab.doc.editor?.isDirty()) { tab.conflict = true; return 'conflict'; }
      const data = await readDocumentFile(platform, deps.getCwd(), tab.relPath);
      if (data.digest && data.digest === tab.doc.baseDigest) return 'unchanged';
      await buildEditor(tab, data);
      tab.conflict = false;
      return 'reloaded';
    },

    /** Explicit conversion to a new file next to the original (never overwrites). */
    async saveAs(tab: DocumentTab): Promise<string|null> {
      const editor = tab.doc?.editor;
      if (!editor?.saveAs) return null;
      flushEdits(editor);
      const base = (tab.relPath.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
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

    destroy(tab: DocumentTab|null|undefined) { tab?.doc?.editor?.destroy(); },
  };
}
