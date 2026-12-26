// PowerPoint (.pptx) editor: slide navigation, in-place editable text paragraphs,
// picture replacement, focus preservation, and keyboard-driven presentation mode.

import type { SlideParagraph } from '../../core/documents/pptx-model.js';
import type { OoxmlLibraries } from './doc-libs.js';
import type { DocumentToast } from './doc-ui.js';

import { openPptx } from '../../core/documents/pptx-model.js';
import { el, notice, separator, toolButton, toolbar } from './doc-ui.js';

const EMU_PER_PX = 9525;
const STAGE_WIDTH = 720;

function readParaText(node: HTMLElement) {
  return String(node.innerText ?? node.textContent ?? '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
}

export async function createPptxEditor({ bytes, libs, onChange, toast, pickImage }: { bytes: Uint8Array, libs: OoxmlLibraries, onChange: () => void, toast?: DocumentToast, pickImage?: () => Promise<Uint8Array|null> }) {
  let renderToken = 0;
  let suppressRender = false;
  let pendingDirty = false;
  let lastReportedDirty = false;
  let activeEdit: { node: HTMLElement, commit: () => void } | null = null;
  let selectedImgBox: HTMLElement|null = null;
  let destroyed = false;

  const emitChange = () => {
    lastReportedDirty = model.isDirty() || pendingDirty;
    onChange();
  };
  const setPendingDirty = (next: boolean) => {
    pendingDirty = Boolean(next);
    const nowDirty = model.isDirty() || pendingDirty;
    if (nowDirty !== lastReportedDirty) emitChange();
  };

  const model = await openPptx(bytes, {
    JSZip: libs.JSZip,
    xml: libs.xml,
    onChange: () => {
      if (!suppressRender) {
        if (model.lastChangedSlide >= 0 && model.lastChangedSlide < model.slideCount) {
          index = model.lastChangedSlide;
        }
        void render();
      }
      emitChange();
    },
  });
  let index = 0;
  type Selection = { type: 'text'|'image', id: string, key: string };
  let active: Selection|null = null;
  let presenting: { draw: () => Promise<void>, stop: () => void }|null = null;
  let resizeFrame = 0;

  const commitPending = () => {
    activeEdit?.commit();
  };

  const root = el('div', 'doc-editor doc-pptx-editor');
  for (const w of model.warnings) root.appendChild(notice(w, 'info'));
  const prevBtn = toolButton({ label: 'Slide sebelumnya', icon: 'chevron-left', onClick: () => go(index - 1) });
  const counter = el('span', 'doc-counter');
  counter.setAttribute('aria-live', 'polite');
  const nextBtn = toolButton({ label: 'Slide berikutnya', icon: 'chevron-right', onClick: () => go(index + 1) });
  const replaceBtn = toolButton({ label: 'Ganti gambar', icon: 'image', showLabel: true, onClick: async () => {
    commitPending();
    if (active?.type !== 'image' || !pickImage) return;
    try { const data = await pickImage(); if (data) await model.replaceImage(index, active.id, data); }
    catch (error) { toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' }); }
  } });
  const presentBtn = toolButton({ label: 'Presentasi', icon: 'play', showLabel: true, onClick: () => { commitPending(); startPresentation(); } });
  root.appendChild(toolbar('Alat presentasi', prevBtn, counter, nextBtn, separator(), replaceBtn, separator(), presentBtn));

  const body = el('div', 'doc-pptx-body');
  const thumbs = el('nav', 'doc-slide-list');
  thumbs.setAttribute('aria-label', 'Daftar slide');
  const stageWrap = el('div', 'doc-slide-scroll');
  const stage = el('div', 'doc-slide');
  stageWrap.appendChild(stage);
  body.append(thumbs, stageWrap);
  root.appendChild(body);

  const stageWidth = () => {
    const cw = stageWrap.clientWidth || 0;
    return cw > 0 ? Math.min(STAGE_WIDTH, Math.max(320, cw - 32)) : STAGE_WIDTH;
  };
  const scaleFor = (width: number) => width / (model.size.cx / EMU_PER_PX);

  function clearImgSelection() {
    selectedImgBox?.classList.remove('is-selected');
    selectedImgBox = null;
  }

  /** Draw one slide into a container at a given pixel width. */
  async function drawSlide(host: HTMLElement, width: number, editable: boolean, selectedKey: string = '') {
    const { shapes } = await model.slide(index);
    if (destroyed || typeof document === 'undefined') return { focusEl: null, restoredActive: null, restoredImg: null };
    const scale = scaleFor(width);
    host.style.width = `${width}px`;
    host.style.height = `${(model.size.cy / EMU_PER_PX) * scale}px`;
    const selection: { focusEl: HTMLElement|null, restoredActive: Selection|null, restoredImg: HTMLElement|null } = {
      focusEl: null, restoredActive: null, restoredImg: null,
    };
    const nodes = shapes.map((shape, si) => {
      const box = el('div', `doc-shape is-${shape.kind}`);
      box.style.left = `${(shape.x / EMU_PER_PX) * scale}px`;
      box.style.top = `${(shape.y / EMU_PER_PX) * scale}px`;
      box.style.width = `${(shape.w / EMU_PER_PX) * scale}px`;
      if (shape.h) box.style.height = `${(shape.h / EMU_PER_PX) * scale}px`;
      if (shape.kind === 'image') {
        const key = `img:${si}`;
        box.dataset.targetKey = key;
        if (shape.src) {
          const img = (el('img') as HTMLImageElement);
          img.src = shape.src;
          img.alt = shape.name;
          box.appendChild(img);
        }
        if (editable) {
          box.tabIndex = 0;
          box.setAttribute('role', 'button');
          box.setAttribute('aria-label', `Gambar ${shape.name}. Pilih lalu tekan Ganti gambar.`);
          const select = () => {
            clearImgSelection();
            box.classList.add('is-selected');
            selectedImgBox = box;
            active = { type: 'image', id: shape.id, key };
            sync();
          };
          box.addEventListener('focus', select);
          box.addEventListener('click', () => { box.focus(); select(); });
          if (selectedKey === key) {
            box.classList.add('is-selected');
            selection.restoredImg = box;
            selection.restoredActive = { type: 'image', id: shape.id, key };
            selection.focusEl = box;
          }
        }
      } else if (shape.kind === 'other') {
        box.appendChild(el('span', 'doc-shape-label', shape.label));
      } else {
        shape.paragraphs.forEach((para, pi) => {
          const key = `p:${si}:${pi}`;
          const pEl = paragraphEl(para, scale, editable, key);
          if (editable && selectedKey === key) {
            selection.restoredActive = { type: 'text', id: para.id, key };
            selection.focusEl = pEl;
          }
          box.appendChild(pEl);
        });
      }
      return box;
    });
    host.replaceChildren(...nodes);
    return selection;
  }

  function paragraphEl(para: SlideParagraph, scale: number, editable: boolean, key: string) {
    const p = el('p', 'doc-slide-para', para.text);
    p.dataset.targetKey = key;
    p.style.fontSize = `${para.sizePt * (96 / 72) * scale}px`;
    if (para.bold) p.style.fontWeight = '700';
    if (para.italic) p.style.fontStyle = 'italic';
    const align = { ctr: 'center', r: 'right', just: 'justify' }[para.align];
    if (align) p.style.textAlign = align;
    if (!editable) return p;
    if (!para.editable) { p.title = para.lock; p.classList.add('is-locked'); return p; }
    p.contentEditable = 'plaintext-only';
    if (p.contentEditable !== 'plaintext-only') p.contentEditable = 'true';
    p.tabIndex = 0;
    p.setAttribute('role', 'textbox');
    p.setAttribute('aria-label', para.text ? `Teks slide: ${para.text.slice(0, 40)}` : 'Teks slide kosong');
    let cancelling = false;
    const commit = () => {
      if (cancelling) return;
      const text = readParaText(p);
      if (activeEdit?.node === p) activeEdit = null;
      pendingDirty = false;
      if (text === para.text) {
        emitChange();
        return;
      }
      suppressRender = true;
      try {
        model.setParagraphText(index, para.id, text);
        para.text = text;
        p.setAttribute('aria-label', text ? `Teks slide: ${text.slice(0, 40)}` : 'Teks slide kosong');
      } catch (error) {
        toast?.(error instanceof Error ? error.message : String(error), { tone: 'error' });
      } finally {
        suppressRender = false;
      }
      emitChange();
    };
    p.addEventListener('focus', () => {
      clearImgSelection();
      active = { type: 'text', id: para.id, key };
      activeEdit = { node: p, commit };
      sync();
    });
    p.addEventListener('input', () => {
      activeEdit = { node: p, commit };
      setPendingDirty(readParaText(p) !== para.text);
    });
    p.addEventListener('blur', commit);
    p.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelling = true;
        if (activeEdit?.node === p) activeEdit = null;
        p.textContent = para.text;
        setPendingDirty(false);
        p.blur?.();
        cancelling = false;
      }
    });
    return p;
  }

  function renderThumbs() {
    const items = [];
    for (let i = 0; i < model.slideCount; i += 1) {
      const btn = toolButton({ label: `Slide ${i + 1}`, onClick: () => go(i) });
      btn.classList.add('doc-slide-thumb');
      if (i === index) btn.setAttribute('aria-current', 'true');
      items.push(btn);
    }
    thumbs.replaceChildren(...items);
  }

  function sync() {
    counter.textContent = model.slideCount ? `Slide ${index + 1} / ${model.slideCount}` : 'Tidak ada slide';
    prevBtn.disabled = index <= 0;
    nextBtn.disabled = index >= model.slideCount - 1;
    replaceBtn.disabled = active?.type !== 'image' || !pickImage;
    presentBtn.disabled = model.slideCount === 0;
  }

  let renderedSlideIndex = -1;
  async function render() {
    if (destroyed || typeof document === 'undefined') return;
    const token = ++renderToken;
    if (!model.slideCount) {
      stage.replaceChildren(el('p', 'doc-other', 'Presentasi ini tidak memiliki slide.'));
      sync();
      return;
    }
    const hadFocusInStage = Boolean(document.activeElement && stage.contains(document.activeElement));
    const keepKey = renderedSlideIndex === index ? (active?.key || '') : '';
    const host = el('div', 'doc-slide-inner');
    const result = await drawSlide(host, stageWidth(), true, keepKey);
    if (token !== renderToken || destroyed || typeof document === 'undefined') return;
    activeEdit = null;
    selectedImgBox = result.restoredImg;
    active = result.restoredActive;
    renderedSlideIndex = index;
    stage.replaceChildren(host);
    renderThumbs();
    sync();
    if (hadFocusInStage && result.focusEl) result.focusEl.focus();
    if (presenting) await presenting.draw();
  }

  function go(next: number) {
    if (next < 0 || next >= model.slideCount) return;
    commitPending();
    index = next;
    void render();
  }

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      if (destroyed || activeEdit) return;
      if (typeof window.requestAnimationFrame === 'function') {
        if (resizeFrame) return;
        resizeFrame = window.requestAnimationFrame(() => { resizeFrame = 0; if (!destroyed && !activeEdit) void render(); });
      } else {
        void render();
      }
    });
    resizeObserver.observe(stageWrap);
  }

  function startPresentation() {
    if (!model.slideCount) return;
    const overlay = el('div', 'doc-present');
    overlay.tabIndex = -1;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Mode presentasi. Panah untuk berpindah slide, Esc untuk keluar.');
    const slideHost = el('div', 'doc-slide-inner is-presenting');
    const hint = el('div', 'doc-present-hint');
    overlay.append(slideHost, hint);
    document.body.appendChild(overlay);
    let presentToken = 0;
    let presentResizeFrame = 0;
    let enteredFullscreen = false;
    let closed = false;
    const draw = async () => {
      const token = ++presentToken;
      const width = Math.min(window.innerWidth, window.innerHeight * (model.size.cx / model.size.cy));
      await drawSlide(slideHost, width, false);
      if (token !== presentToken || closed) return;
      hint.textContent = `${index + 1} / ${model.slideCount} · Esc keluar`;
    };
    const onResize = () => {
      if (presentResizeFrame || typeof window.requestAnimationFrame !== 'function') return;
      presentResizeFrame = window.requestAnimationFrame(() => { presentResizeFrame = 0; void draw(); });
    };
    const onFullscreenChange = () => {
      if (document.fullscreenElement === overlay) enteredFullscreen = true;
      else if (enteredFullscreen && !document.fullscreenElement) stop();
    };
    const stop = () => {
      if (closed) return;
      closed = true;
      presentToken += 1;
      overlay.remove();
      presenting = null;
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('resize', onResize);
      if (document.fullscreenElement === overlay) void document.exitFullscreen?.().catch(() => {});
      presentBtn.focus();
    };
    overlay.addEventListener('keydown', event => {
      const forward = ['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'].includes(event.key);
      const back = ['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'].includes(event.key);
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); stop(); return; }
      if (event.key === 'Home') { event.preventDefault(); go(0); return; }
      if (event.key === 'End') { event.preventDefault(); go(model.slideCount - 1); return; }
      if (forward || back) { event.preventDefault(); go(index + (forward ? 1 : -1)); }
    });
    overlay.addEventListener('click', () => go(index + 1));
    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('resize', onResize);
    presenting = { draw, stop };
    void overlay.requestFullscreen?.().catch(() => {});
    void draw();
    overlay.focus();
  }

  await render();

  return {
    el: root,
    isDirty: () => model.isDirty() || pendingDirty,
    canUndo: () => model.history.canUndo(),
    canRedo: () => model.history.canRedo(),
    undo: () => { commitPending(); model.history.undo(); },
    redo: () => { commitPending(); model.history.redo(); },
    commitPending,
    saveBlockedReason: () => null,
    serialize: () => model.save(),
    afterSave: () => model.markSaved(),
    statusText: () => (model.slideCount ? `Slide ${index + 1} / ${model.slideCount}` : ''),
    focus: () => (stage.querySelector('[tabindex="0"]') as HTMLElement|null)?.focus(),
    destroy() {
      destroyed = true;
      renderToken += 1;
      resizeObserver?.disconnect();
      resizeObserver = null;
      presenting?.stop();
    },
    model,
  };
}
