// One repository inside the multi-repo commit or pull request review.

import type { CommitJob, CommitPlan, PullRequestJob, PullRequestPlan } from '../core/git-multi.js';
import { createUiElement, createUiSwitch, createUiTextarea, createUiTextField } from './primitives.js';

export interface ReviewRow<T> {
  el: HTMLElement;
  job: T;
  /** Included by the user and not finished yet. */
  pending: () => boolean;
  /** Copy the fields into the job. Returns false and shows why when something is missing. */
  commitFields: () => boolean;
  update: () => void;
  setLocked: (locked: boolean) => void;
  setNote: (text: string) => void;
}

const MAX_FILES = 50;

let nextFieldId = 0;

function field(labelText: string, input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const row = createUiElement('label', 'worktree-action-field');
  input.id = `repo-review-field-${nextFieldId += 1}`;
  row.htmlFor = input.id;
  input.value = value;
  row.append(createUiElement('span', 'worktree-action-label', labelText), input);
  return row;
}

function fileList(paths: string[]): HTMLElement {
  const list = createUiElement('ul', 'repo-review-files');
  for (const path of paths.slice(0, MAX_FILES)) list.append(createUiElement('li', '', path));
  if (paths.length > MAX_FILES) list.append(createUiElement('li', 'is-more', `dan ${paths.length - MAX_FILES} file lain`));
  return list;
}

function externalLink(url: string): HTMLElement {
  if (!/^https?:\/\//i.test(url)) return createUiElement('span', '', url);
  const link = createUiElement('a', 'repo-review-link', url);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

/** Parts shared by both kinds: include switch, branch line, optional new branch, files and result. */
function createRow<T extends CommitJob | PullRequestJob>(job: T, options: {
  /** Reason the repo cannot take part. */
  unavailable: string | null;
  included: boolean;
  filesLabel: string;
  files: string[];
  offerBranch: boolean;
  suggestedBranch: string;
  fields: HTMLElement[];
  inputs: Array<HTMLInputElement | HTMLTextAreaElement>;
  read: () => string | null;
  branchText: () => string;
  result: () => Node[];
}): ReviewRow<T> {
  const { plan } = job;
  const el = createUiElement('section', 'repo-review-row');
  el.dataset.repo = plan.repo.id;
  const head = createUiElement('div', 'repo-review-head');
  const include = createUiSwitch({
    checked: options.included && !options.unavailable,
    disabled: Boolean(options.unavailable),
    ariaLabel: `Sertakan ${plan.repo.name}`,
    onChange: () => update(),
  });
  const branchEl = createUiElement('span', 'repo-review-branch');
  const statusEl = createUiElement('span', 'repo-review-status');
  head.append(include.el, createUiElement('strong', 'repo-review-name', plan.repo.name), branchEl, statusEl);
  const pathEl = createUiElement('p', 'repo-review-path', plan.root);
  const details = createUiElement('div', 'repo-review-details');
  const branchInput = createUiTextField('text', 'panel-input');
  const branchField = field('Nama branch baru', branchInput, options.suggestedBranch);
  const branchSwitch = createUiSwitch({
    ariaLabel: `Buat branch baru di ${plan.repo.name}`,
    onChange: () => update(),
  });
  const branchChoice = createUiElement('div', 'repo-review-branch-choice');
  branchChoice.append(branchSwitch.el, createUiElement('span', '', 'Buat branch baru'));
  details.append(createUiElement('p', 'repo-review-files-label', options.filesLabel));
  if (options.files.length) details.append(fileList(options.files));
  if (options.offerBranch) details.append(branchChoice, branchField);
  details.append(...options.fields);
  const message = createUiElement('p', 'repo-review-message');
  message.setAttribute('role', 'status');
  const note = createUiElement('p', 'repo-review-message');
  note.hidden = true;
  el.append(head, pathEl, details, message, note);

  let locked = false;
  let problem = '';
  const needsBranch = () => options.offerBranch && plan.branch === initialBranch;
  const initialBranch = plan.branch;

  function update() {
    const done = job.status === 'done';
    branchEl.textContent = options.branchText();
    statusEl.textContent = { pending: '', running: 'Berjalan…', done: 'Berhasil', failed: 'Gagal' }[job.status];
    el.dataset.status = job.status;
    details.hidden = Boolean(options.unavailable) || !include.checked || done;
    branchChoice.hidden = !needsBranch();
    branchField.hidden = !needsBranch() || !branchSwitch.checked;
    const frozen = locked || done || Boolean(options.unavailable);
    include.disabled = frozen;
    branchSwitch.disabled = frozen;
    for (const input of [branchInput, ...options.inputs]) input.disabled = frozen;
    const error = problem || job.error;
    message.classList.toggle('is-error', Boolean(error) && !done);
    const text = error || options.unavailable || '';
    if (done) message.replaceChildren(...options.result());
    else message.textContent = text;
    message.hidden = !done && !text;
  }

  update();
  return {
    el,
    job,
    pending: () => !options.unavailable && include.checked && job.status !== 'done',
    commitFields() {
      const wantsBranch = needsBranch() && branchSwitch.checked;
      job.newBranch = wantsBranch ? branchInput.value.trim() : null;
      problem = wantsBranch && !job.newBranch ? 'Isi nama branch baru.' : options.read() ?? '';
      update();
      return !problem;
    },
    update,
    setLocked(next) {
      locked = next;
      update();
    },
    setNote(text) {
      note.textContent = text;
      note.hidden = !text;
    },
  };
}

export function createCommitRow(plan: CommitPlan, suggestedBranch: string, message: string): ReviewRow<CommitJob> {
  const job: CommitJob = { plan, message, newBranch: null, status: 'pending', error: null, commit: null, attempt: null };
  const input = createUiTextarea('panel-input');
  input.rows = 2;
  return createRow(job, {
    unavailable: plan.blocked ?? (plan.files.length ? null : 'Tidak ada perubahan.'),
    included: true,
    filesLabel: `${plan.files.length} file${plan.stagedOnly ? ' yang sudah di-stage (file lain tidak ikut)' : ''}`,
    files: plan.files.map(file => (file.origPath ? `${file.origPath} → ${file.path}` : file.path)),
    offerBranch: !plan.branch,
    suggestedBranch,
    fields: [field('Pesan commit', input, message)],
    inputs: [input],
    read: () => {
      job.message = input.value.trim();
      return job.message ? null : 'Isi pesan commit.';
    },
    branchText: () => (plan.branch ? `ke ${plan.branch}` : 'HEAD terlepas, tanpa branch'),
    result: () => [createUiElement('span', '', `Commit ${(job.commit ?? '').slice(0, 8)}${plan.branch ? ` di ${plan.branch}` : ''}`)],
  });
}

export function createPullRequestRow(plan: PullRequestPlan, suggestedBranch: string): ReviewRow<PullRequestJob> {
  const job: PullRequestJob = {
    plan, title: plan.title, body: '', base: plan.base, newBranch: null, status: 'pending', error: null, url: null, branch: null,
  };
  const title = createUiTextField('text', 'panel-input');
  const body = createUiTextarea('panel-input');
  body.rows = 3;
  const base = createUiTextField('text', 'panel-input');
  const row = createRow(job, {
    unavailable: plan.blocked ?? (plan.existingUrl ? 'Branch ini sudah punya PR.' : null),
    included: plan.files === null || plan.files.length > 0,
    filesLabel: plan.files
      ? `${plan.files.length} file berbeda dari ${plan.base}`
      : `Daftar file belum tersedia karena origin/${plan.base} belum di-fetch.`,
    files: plan.files ?? [],
    offerBranch: !plan.branch || plan.branch === plan.base,
    suggestedBranch,
    fields: [field('Judul PR', title, plan.title), field('Isi PR', body, ''), field('Branch tujuan', base, plan.base)],
    inputs: [title, body, base],
    read: () => {
      job.title = title.value.trim();
      job.body = body.value;
      job.base = base.value.trim();
      if (!job.title) return 'Isi judul PR.';
      if (!job.base) return 'Isi branch tujuan.';
      if (!(job.newBranch ?? plan.branch)) return 'HEAD terlepas. Aktifkan "Buat branch baru" untuk membuat PR.';
      if ((job.newBranch ?? plan.branch) === job.base) return 'Branch PR sama dengan branch tujuan. Aktifkan "Buat branch baru".';
      return null;
    },
    branchText: () => `${plan.branch ?? 'HEAD terlepas'} → ${job.base || plan.base}`,
    result: () => (job.url ? [externalLink(job.url)] : []),
  });
  if (plan.existingUrl) row.el.append(externalLink(plan.existingUrl));
  return row;
}
