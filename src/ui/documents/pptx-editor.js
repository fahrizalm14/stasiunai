// PowerPoint (.pptx) editor: slide navigation, editable text paragraphs, picture
// replacement, and a keyboard-driven presentation mode.

import { openPptx } from '../../core/documents/pptx-model.js';
import { el, notice, separator, toolButton, toolbar } from './doc-ui.js';

const EMU_PER_PX = 9525;
const STAGE_WIDTH = 720;

/**
 * @param {{ bytes: Uint8Array, libs: any, onChange: () => void, toast?: (m: string, o?: any) => void, pickImage?: () => Promise<Uint8Array|null> }} opts
 */
export async function createPptxEditor({ bytes, libs, onChange, toast, pickImage }) {
  let renderToken = 0;
  const model = await openPptx(bytes, { JSZip: libs.JSZip, xml: libs.xml, onChange: () => { void render(); onChange(); } });
  let index = 0;
  /** @type {{ type: 'text'|'image', id: string } | null} */
  let active = null;
  let presenting = null;

  const root = el('div', 'doc-editor doc-pptx-editor');
  for (const w of model.warnings) root.appendChild(notice(w, 'info'));
  const prevBtn = toolButton({ label: 'Slide sebelumnya', icon: 'chevron-left', onClick: () => go(index - 1) });
  const counter = el('span', 'doc-counter');
  counter.setAttribute('aria-live', 'polite');
  const nextBtn = toolButton({ label: 'Slide berikutnya', icon: 'chevron-right', onClick: () => go(index + 1) });
  const replaceBtn = toolButton({ label: 'Ganti gambar', icon: 'image', showLabel: true, onClick: async () => {
    if (active?.type !== 'image' || !pickImage) return;
    try { const data = await pickImage(); if (data) await model.replaceImage(index, active.id, data); }
    catch (error) { toast?.(error.message, { tone: 'error' }); }
  } });
  const presentBtn = toolButton({ label: 'Presentasi', icon: 'play', showLabel: true, onClick: () => startPresentation() });
  root.appendChild(toolbar('Alat presentasi', prevBtn, counter, nextBtn, separator(), replaceBtn, separator(), presentBtn));

  const body = el('div', 'doc-pptx-body');
  const thumbs = el('nav', 'doc-slide-list');
  thumbs.setAttribute('aria-label', 'Daftar slide');
  const stageWrap = el('div', 'doc-slide-scroll');
  const stage = el('div', 'doc-slide');
  stageWrap.appendChild(stage);
  body.append(thumbs, stageWrap);
  root.appendChild(body);

  const scaleFor = width => width / (model.size.cx / EMU_PER_PX);

  /**
   * Draw one slide into a container at a given pixel width.
   * @param {HTMLElement} host
   * @param {number} width
   * @param {boolean} editable
   */
  async function drawSlide(host, width, editable) {
    const { shapes } = await model.slide(index);
    const scale = scaleFor(width);
    host.style.width = `${width}px`;
    host.style.height = `${(model.size.cy / EMU_PER_PX) * scale}px`;
    const nodes = shapes.map(shape => {
      const box = el('div', `doc-shape is-${shape.kind}`);
      box.style.left = `${(shape.x / EMU_PER_PX) * scale}px`;
      box.style.top = `${(shape.y / EMU_PER_PX) * scale}px`;
      box.style.width = `${(shape.w / EMU_PER_PX) * scale}px`;
      if (shape.h) box.style.height = `${(shape.h / EMU_PER_PX) * scale}px`;
      if (shape.kind === 'image') {
        if (shape.src) {
          const img = /** @type {HTMLImageElement} */ (el('img'));
          img.src = shape.src;
          img.alt = shape.name;
          box.appendChild(img);
        }
        if (editable) {
          box.tabIndex = 0;
          box.setAttribute('role', 'button');
          box.setAttribute('aria-label', `Gambar ${shape.name}. Pilih lalu tekan Ganti gambar.`);
          box.addEventListener('focus', () => { active = { type: 'image', id: shape.id }; sync(); });
        }
      } else if (shape.kind === 'other') {
        box.appendChild(el('span', 'doc-shape-label', shape.label));
      } else {
        for (const para of shape.paragraphs) box.appendChild(paragraphEl(para, scale, editable));
      }
      return box;
    });
    host.replaceChildren(...nodes);
  }

  function paragraphEl(para, scale, editable) {
    const p = el('p', 'doc-slide-para', para.text);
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
    const commit = () => {
      const text = p.innerText.replace(/\n$/, '');
      if (text === para.text) return;
      try { model.setParagraphText(index, para.id, text); } catch (error) { toast?.(error.message, { tone: 'error' }); }
    };
    p.addEventListener('focus', () => { active = { type: 'text', id: para.id }; sync(); });
    p.addEventListener('blur', commit);
    p.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); p.removeEventListener('blur', commit); p.textContent = para.text; p.blur(); }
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

  async function render() {
    const token = ++renderToken;
    if (!model.slideCount) { stage.replaceChildren(el('p', 'doc-other', 'Presentasi ini tidak memiliki slide.')); sync(); return; }
    const host = el('div', 'doc-slide-inner');
    await drawSlide(host, STAGE_WIDTH, true);
    if (token !== renderToken) return;
    stage.replaceChildren(host);
    active = null;
    renderThumbs();
    sync();
    if (presenting) await presenting.draw();
  }

  function go(next) {
    if (next < 0 || next >= model.slideCount) return;
    /** @type {HTMLElement|null} */ (document.activeElement)?.blur?.();
    index = next;
    void render();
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
    const draw = async () => {
      const width = Math.min(window.innerWidth, window.innerHeight * (model.size.cx / model.size.cy));
      await drawSlide(slideHost, width, false);
      hint.textContent = `${index + 1} / ${model.slideCount} · Esc keluar`;
    };
    const stop = () => {
      overlay.remove();
      presenting = null;
      if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => {});
      window.removeEventListener('resize', draw);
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
    window.addEventListener('resize', draw);
    presenting = { draw, stop };
    void overlay.requestFullscreen?.().catch(() => {});
    void draw();
    overlay.focus();
  }

  await render();

  return {
    el: root,
    isDirty: () => model.isDirty(),
    canUndo: () => model.history.canUndo(),
    canRedo: () => model.history.canRedo(),
    undo: () => model.history.undo(),
    redo: () => model.history.redo(),
    saveBlockedReason: () => null,
    serialize: () => model.save(),
    afterSave: () => model.markSaved(),
    focus: () => /** @type {HTMLElement|null} */ (stage.querySelector('[tabindex="0"]'))?.focus(),
    destroy() { renderToken += 1; presenting?.stop(); },
    model,
  };
}
