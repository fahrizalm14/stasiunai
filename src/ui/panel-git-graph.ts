import { panelLabel } from './panel-language.js';
import { t } from '../core/i18n/index.js';
// Git Graph tab: commit history with lane graph, plus a detail section for the selected commit.
// Every value from git is written with textContent, never innerHTML. Loading is read-only.

import { commitDetail, graphLog, type CommitDetail, type GraphCommit, type GraphLogResult } from '../core/git-log.js';
import type { Platform } from '../platform/contract.js';
import { createIcon } from './icons.js';
import { layoutGraph, type GraphLayout, type GraphRow, type GraphSegment } from './git-graph-layout.js';

interface GitGraphConversation {
  id?: string;
  cwd?: string;
}

const ROW_H = 26;
const LANE_W = 12;
const PAD_X = 8;
const NODE_R = 4;
const SVG_NS = 'http://www.w3.org/2000/svg';

// Lane colors come from the design tokens so both themes stay consistent.
const LANE_TOKENS = ['--accent', '--success', '--warning', '--danger', '--agent-claude', '--agent-codex', '--agent-agy', '--syntax-title'];

const laneX = (lane: number): number => PAD_X + lane * LANE_W + LANE_W / 2;
const laneColor = (lane: number): string => `var(${LANE_TOKENS[lane % LANE_TOKENS.length]})`;

function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
}

function svgEl(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
}

/** Ref decorations ("HEAD -> main", "origin/main", "tag: v1") as small pills. */
function refPills(refs: string[]): DocumentFragment {
  const frag = document.createDocumentFragment();
  for (const ref of refs) {
    const isHead = ref.startsWith('HEAD');
    const name = ref.replace(/^HEAD -> /, '').replace(/^tag: /, '');
    if (name === 'HEAD') {
      const head = document.createElement('span');
      head.className = 'git-graph-pill is-head';
      head.textContent = 'HEAD';
      frag.append(head);
      continue;
    }
    const pill = document.createElement('span');
    const kind = ref.startsWith('tag:') ? 'is-tag' : ref.includes('/') ? 'is-remote' : 'is-branch';
    pill.className = `git-graph-pill ${kind}${isHead ? ' is-head' : ''}`;
    pill.textContent = name;
    frag.append(pill);
  }
  return frag;
}

/** One commit row: its own SVG strip (so lines always meet the row edges), hash, refs, and subject. */
function buildRow(row: GraphRow<GraphCommit>, width: number, onSelect: (hash: string) => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'git-graph-row';
  button.dataset.hash = row.commit.hash;

  const svg = svgEl('svg', { width: String(width), height: String(ROW_H), class: 'git-graph-lane', 'aria-hidden': 'true' });
  for (const seg of row.through) svg.append(line(seg));
  for (const cv of row.curves) svg.append(curve(cv));
  svg.append(svgEl('circle', {
    cx: String(laneX(row.col)), cy: String(ROW_H / 2), r: String(NODE_R), class: 'git-graph-node',
    style: `fill: ${laneColor(row.col)}`,
  }));
  button.append(svg);

  const hash = document.createElement('span');
  hash.className = 'git-graph-hash';
  hash.textContent = row.commit.short;
  button.append(hash);

  const refs = document.createElement('span');
  refs.className = 'git-graph-refs';
  refs.append(refPills(row.commit.refs));
  button.append(refs);

  const subject = document.createElement('span');
  subject.className = 'git-graph-subject';
  subject.textContent = row.commit.subject;
  button.append(subject);

  button.addEventListener('click', () => onSelect(row.commit.hash));
  return button;
}

function line(seg: GraphSegment): SVGElement {
  return svgEl('line', {
    x1: String(laneX(seg.from[0])), y1: String(seg.from[1] * ROW_H),
    x2: String(laneX(seg.to[0])), y2: String(seg.to[1] * ROW_H),
    class: 'git-graph-line', style: `stroke: ${laneColor(seg.lane)}`,
  });
}

function curve(seg: GraphSegment): SVGElement {
  const x1 = laneX(seg.from[0]);
  const y1 = seg.from[1] * ROW_H;
  const x2 = laneX(seg.to[0]);
  const y2 = seg.to[1] * ROW_H;
  const ym = (y1 + y2) / 2;
  return svgEl('path', {
    d: `M ${x1} ${y1} C ${x1} ${ym}, ${x2} ${ym}, ${x2} ${y2}`,
    class: 'git-graph-line', style: `stroke: ${laneColor(seg.lane)}`,
  });
}

/** Status letter to the badge class already used by the Changes tab. */
const STATUS: Record<string, { cls: string; label: string }> = {
  A: { cls: 'is-added', label: 'A' },
  D: { cls: 'is-deleted', label: 'D' },
  M: { cls: 'is-modified', label: 'M' },
  R: { cls: 'is-modified', label: 'R' },
  C: { cls: 'is-modified', label: 'C' },
};

/**
 * Create the Git Graph tab view.
 */
export function createGitGraphTab(
  container: HTMLElement,
  { getPlatform }: { getPlatform: () => Platform | null },
) {
  container.className = 'panel-tab-view panel-git-graph';

  const toolbar = document.createElement('div');
  toolbar.className = 'panel-toolbar';
  const toolbarGroup = document.createElement('div');
  toolbarGroup.className = 'panel-toolbar-group';
  const toolbarTitle = document.createElement('span');
  toolbarTitle.className = 'panel-toolbar-title';
  toolbarTitle.textContent = 'Git Graph';
  const count = document.createElement('span');
  count.className = 'panel-toolbar-note git-graph-count';
  toolbarGroup.append(toolbarTitle, count);
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.className = 'panel-icon-btn';
  panelLabel(reload, 'title', 'panel.static.2');
  panelLabel(reload, 'aria-label', 'panel.static.3');
  reload.append(createIcon('refresh', { size: 14 }));
  toolbar.append(toolbarGroup, reload);

  const status = document.createElement('div');
  status.className = 'panel-empty';
  status.hidden = true;

  const list = document.createElement('div');
  list.className = 'git-graph-list';
  list.setAttribute('role', 'list');

  const detail = document.createElement('section');
  detail.className = 'git-graph-detail';
  panelLabel(detail, 'aria-label', 'panel.static.4');
  detail.hidden = true;

  container.replaceChildren(toolbar, status, list, detail);

  const state: {
    key: string;
    conv: GitGraphConversation | null;
    data: GraphLogResult | null;
    layout: GraphLayout<GraphCommit> | null;
    selected: string | null;
  } = { key: '', conv: null, data: null, layout: null, selected: null };
  let loadToken = 0;
  let detailToken = 0;

  function setStatus(text: string, isError = false) {
    status.textContent = text;
    status.classList.toggle('is-error', isError);
    status.hidden = !text;
  }

  function keyOf(conv: GitGraphConversation | null): string {
    return `${conv?.id || ''}|${conv?.cwd || '~'}`;
  }

  /** Load (or reload) the commit list for the conversation's folder. */
  async function load() {
    const token = ++loadToken;
    const { conv } = state;
    const platform = getPlatform();
    list.replaceChildren();
    detail.hidden = true;
    state.selected = null;
    count.textContent = '';
    reload.disabled = true;
    if (!platform || platform.kind === 'fake') {
      setStatus('Git Graph tersedia di app desktop atau mode bridge.');
      reload.disabled = false;
      return;
    }
    setStatus(t('panel.remaining.2'));
    try {
      const data = await graphLog(platform, conv?.cwd || '~');
      if (token !== loadToken) return;
      state.data = data;
      state.layout = data.repo && data.commits.length ? layoutGraph(data.commits) : null;
      render();
    } catch (error) {
      if (token !== loadToken) return;
      state.data = null;
      state.layout = null;
      setStatus((error instanceof Error && error.message) || t('graph.load_failed'), true);
    } finally {
      if (token === loadToken) reload.disabled = false;
    }
  }

  function render() {
    const { data, layout } = state;
    list.replaceChildren();
    if (!data) return;
    if (!data.repo) {
      count.textContent = '';
      setStatus(t('graph.not_repo'));
      return;
    }
    if (!layout) {
      count.textContent = '';
      setStatus('Repo ini belum punya commit.');
      return;
    }
    setStatus('');
    const width = PAD_X * 2 + layout.maxCols * LANE_W;
    count.textContent = data.truncated
      ? `${data.commits.length} commit terbaru`
      : `${data.commits.length} commit`;
    for (const row of layout.rows) {
      const el = buildRow(row, width, select);
      el.setAttribute('role', 'listitem');
      el.classList.toggle('is-selected', row.commit.hash === state.selected);
      list.append(el);
    }
  }

  function select(hash: string) {
    state.selected = hash;
    for (const el of list.querySelectorAll('.git-graph-row')) {
      el.classList.toggle('is-selected', (el as HTMLElement).dataset?.hash === hash);
    }
    void loadDetail(hash);
  }

  async function loadDetail(hash: string) {
    const token = ++detailToken;
    const { conv } = state;
    const platform = getPlatform();
    if (!platform || platform.kind === 'fake') return;
    detail.hidden = false;
    detail.replaceChildren(detailStatus(t('panel.remaining.3')));
    try {
      const info = await commitDetail(platform, conv?.cwd || '~', hash);
      if (token !== detailToken) return;
      renderDetail(info);
    } catch (error) {
      if (token !== detailToken) return;
      detail.replaceChildren(detailStatus((error instanceof Error && error.message) || 'Detail commit gagal dimuat.', true));
    }
  }

  function detailStatus(text: string, isError = false): HTMLParagraphElement {
    const p = document.createElement('p');
    p.className = `git-graph-detail-status${isError ? ' is-error' : ''}`;
    p.textContent = text;
    return p;
  }

  function renderDetail(info: CommitDetail) {
    const head = document.createElement('header');
    head.className = 'git-graph-detail-head';
    const hash = document.createElement('code');
    hash.className = 'git-graph-detail-hash';
    hash.textContent = info.hash;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'panel-icon-btn git-graph-detail-close';
    panelLabel(close, 'title', 'panel.static.5');
    panelLabel(close, 'aria-label', 'panel.static.6');
    close.append(createIcon('x', { size: 14 }));
    close.addEventListener('click', () => {
      detailToken++;
      state.selected = null;
      for (const el of list.querySelectorAll('.git-graph-row.is-selected')) el.classList.remove('is-selected');
      detail.hidden = true;
    });
    head.append(hash, close);

    const title = document.createElement('h3');
    title.className = 'git-graph-detail-title';
    title.textContent = info.subject;

    const meta = document.createElement('p');
    meta.className = 'git-graph-detail-meta';
    meta.textContent = [info.author, formatDate(info.date)].filter(Boolean).join(' · ');

    const refs = document.createElement('div');
    refs.className = 'git-graph-detail-refs';
    refs.append(refPills(info.refs));

    const parents = document.createElement('div');
    parents.className = 'git-graph-detail-parents';
    if (info.parents.length) {
      const label = document.createElement('span');
      label.textContent = info.parents.length > 1 ? 'Induk (merge):' : 'Induk:';
      parents.append(label);
      for (const parent of info.parents) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'git-graph-parent';
        btn.textContent = parent.slice(0, 7);
        btn.addEventListener('click', () => {
          state.selected = parent;
          void loadDetail(parent);
        });
        parents.append(btn);
      }
    }

    const body = document.createElement('pre');
    body.className = 'git-graph-message';
    body.textContent = info.message;

    const filesTitle = document.createElement('div');
    filesTitle.className = 'git-graph-files-title';
    filesTitle.textContent = `${info.files.length} file berubah${info.filesTruncated ? ' (ditampilkan sebagian)' : ''}`;

    const files = document.createElement('ul');
    files.className = 'git-graph-files';
    for (const file of info.files) {
      const item = document.createElement('li');
      const statusInfo = STATUS[file.status] || { cls: 'is-modified', label: file.status };
      const badge = document.createElement('span');
      badge.className = `change-status ${statusInfo.cls}`;
      badge.textContent = statusInfo.label;
      const path = document.createElement('span');
      path.className = 'git-graph-file-path';
      path.textContent = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
      path.title = path.textContent;
      item.append(badge, path);
      files.append(item);
    }

    detail.replaceChildren(head, title, meta, refs, parents, body, filesTitle, files);
    detail.hidden = false;
  }

  reload.addEventListener('click', () => { void load(); });

  return {
    /** Load when the conversation or its folder changes; otherwise keep the current list. */
    render(conv: GitGraphConversation | null) {
      state.conv = conv;
      const key = keyOf(conv);
      if (key === state.key) return;
      state.key = key;
      state.selected = null;
      void load();
    },
    /** Force a reload, for example after a turn finishes or when the tab is shown again. */
    refresh() {
      void load();
    },
  };
}
