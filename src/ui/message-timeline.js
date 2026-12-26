import { t } from '../core/i18n/index.js';
import { createAnswerFiles } from './answer-files.js';
import { createMarkdownView } from './markdown.js';
import { displayPath, changedFiles } from './step-summary.js';
import { createTodoCard } from './step-views.js';
import { splitByActivity } from './step-activity.js';
import { createStepGroup, isNoise, stepTitle } from './step-group.js';
import { createWorkBlock } from './work-block.js';
import { glideFrom } from './motion.js';
import { readPlanBlocks } from '../core/plans.js';
import { pendingQuestionRanges, questionRanges } from '../core/questions.js';
import { chatActionRanges } from '../core/chat-actions.js';
import { artifactReportLines } from '../core/turn-artifacts.js';

function isDeliveredFile(step) {
  return step.kind === 'file' && (step.output || ['Gambar dihasilkan', 'Artefak dihasilkan'].includes(step.title));
}

/** @param {{ artifactForStep?: (step: object) => string, onOpenArtifact?: (path: string) => void, onOpenChanges?: (path: string) => void,
 *   onOpenLocalLink?: (href: string) => void, displayPath?: (path: string) => string }} [handlers] */
export function createMessageTimeline(handlers = {}, options = {}) {
  const el = document.createElement('div');
  el.className = 'message-timeline';
  const textViews = new Map();
  const stepGroups = new Map();
  const stepRows = new Map();
  const answerKey = Symbol('answer');
  let files;
  /** @type {ReturnType<typeof createTodoCard> | undefined} */
  let todoCard;
  const work = createWorkBlock(options);
  let inlineGroup;
  /** Narration shown beside the block, and the last text under it, as of the previous update. */
  let visibleNarration;
  let lastText;
  work.el.addEventListener('toggle', () => inlineGroup?.inline(true, work.el.open));

  /**
   * @param {string} text
   * @param {import('./state.js').AgentStep[]} steps
   * @param {boolean} [live] Turn still running.
   * @param {number} [answerOffset] Explicit final-answer boundary when the CLI provides one.
   * @param {boolean} [hideQuestion] The question block is shown as an answer card instead.
   */
  function update(text, steps, live = false, answerOffset, hideQuestion = false, deliveries = null) {
    const lastTodo = steps.findLast(step => step.info?.op === 'todo' && Array.isArray(step.info.todos));
    // While streaming, question blocks stay hidden: unfinished ones, and finished ones that will become
    // the dock question once the turn settles. Otherwise the block flashes as markdown and shifts layout.
    const ranges = [
      ...readPlanBlocks(text, 0, live).ranges,
      ...(live ? chatActionRanges(text) : []),
      ...(hideQuestion || live ? questionRanges(text) : []),
      ...(live ? pendingQuestionRanges(text) : []),
      ...(deliveries?.length ? artifactReportLines(text).filter(item => deliveries.includes(item.path))
        .map(({ start, end }) => [start, end]) : []),
    ]
      .sort((a, b) => a[0] - b[0]);
    const finalStart = Number.isSafeInteger(answerOffset) ? Math.max(0, Math.min(text.length, answerOffset)) : null;
    const keys = new Set();
    const nodes = [];
    const activeText = new Set();
    let offset = 0;
    let precedingStep = null;
    let groupSteps = [];
    let latestNarration = '';
    let latestNarrationView;
    let showFiles = false;

    function visibleText(start, end) {
      let visible = '';
      for (const [first, last] of ranges) {
        if (last <= start) continue;
        if (first >= end) break;
        visible += text.slice(start, Math.max(start, first));
        start = Math.min(end, last);
      }
      return visible + text.slice(start, end);
    }

    function flushGroup() {
      if (!groupSteps.length) return;
      const runs = splitByActivity(groupSteps);
      // A list that outgrows the plain form splits under the reader: its visible rows stay visible.
      const wasShown = runs.map(([first]) => work.el.open && !stepGroups.has(first.id)
        && [...stepGroups.values()].some(group => group.shows(first.id)));
      runs.forEach((run, index) => {
        const id = run[0].id;
        let group = stepGroups.get(id);
        if (!group) {
          group = createStepGroup(handlers, stepRows);
          stepGroups.set(id, group);
        }
        group.update(run, runs.length > 1);
        if (wasShown[index]) group.keepOpen();
        keys.add(id);
        nodes.push(group.el);
      });
      groupSteps = [];
    }

    function addText(end) {
      let segment = visibleText(offset, end);
      if (deliveries === null && precedingStep === answerKey && !live && /^Artefak:[ \t]+/im.test(segment)) {
        files ??= createAnswerFiles({
          onOpenArtifact: handlers.onOpenArtifact,
          onOpenChanges: handlers.onOpenChanges,
          displayPath: handlers.displayPath,
        });
        const body = files.update(segment);
        if (body !== segment) {
          const showPath = handlers.displayPath ?? displayPath;
          const changedKeys = new Set(changedFiles(steps).flatMap(file => [file.path, showPath(file.path)]));
          const reported = artifactReportLines(segment)
            .map(item => item.path)
            .filter(path => !changedKeys.has(path) && !changedKeys.has(showPath(path)));
          if (reported.length) {
            files.update(reported.map(path => `Artefak: ${path}`).join('\n'));
            showFiles = true;
          } else {
            showFiles = false;
          }
          segment = body;
        }
      }
      offset = end;
      if (!segment.trim()) return;
      flushGroup();
      let view = textViews.get(precedingStep);
      if (!view) {
        view = createMarkdownView({ onOpenLink: handlers.onOpenLocalLink });
        textViews.set(precedingStep, view);
      }
      view.update(segment, live && precedingStep === answerKey);
      activeText.add(view.host);
      latestNarration = segment;
      latestNarrationView = view;
      nodes.push(view.host);
    }

    const focused = document.activeElement;
    const workSteps = steps.filter(step => step.info?.op !== 'todo' && !isNoise(step)
      && !(step.output && deliveries?.includes(step.detail)));
    for (const step of workSteps) {
      const end = Number.isSafeInteger(step.textOffset)
        ? Math.max(offset, Math.min(finalStart ?? text.length, step.textOffset))
        : offset;
      if (!isDeliveredFile(step)) addText(end);
      precedingStep = step.id;
      groupSteps.push(step);
    }
    if (finalStart !== null) addText(finalStart);
    flushGroup();
    const process = nodes.splice(0);
    const narration = latestNarration;
    // While the turn runs, the newest narration stays visible beside the closed Work Block
    // instead of disappearing into it; it joins the block once the turn settles.
    const kept = live && latestNarrationView ? process.indexOf(latestNarrationView.host) : -1;
    if (kept >= 0) nodes.push(...process.splice(kept, 1));
    // Keep the answer in its own view even when it starts at the last step's offset.
    precedingStep = answerKey;
    addText(text.length);
    const keptHost = kept >= 0 ? nodes[0] : undefined;
    // The block arriving above the text pushes it down, and an older narration folding into the
    // block pulls it up; let the text glide both ways.
    const blockArrives = process.length > 0 && !el.contains(work.el);
    const narrationFolds = visibleNarration && visibleNarration !== keptHost;
    const shiftedFrom = (blockArrives || narrationFolds) && lastText?.isConnected
      ? lastText.getBoundingClientRect().top : null;
    visibleNarration = keptHost;
    lastText = nodes.at(-1);

    const top = [];
    const groups = [...keys].map(id => stepGroups.get(id));
    inlineGroup = groups.length === 1 ? groups[0] : undefined;
    for (const group of groups) group.inline(group === inlineGroup, work.el.open);
    if (process.length) {
      const running = workSteps.findLast(step => step.state === 'running');
      const activity = running ? stepTitle(running, handlers) : narration.trim().split('\n').at(-1) ?? '';
      const background = Boolean(!live && running?.background);
      work.update(workSteps, background ? `${t('chat.ui.18')} · ${activity}` : activity, live, background);
      process.forEach((node, index) => {
        const current = work.body.children[index];
        if (current !== node) work.body.insertBefore(node, current ?? null);
      });
      top.push(work.el);
    } else if (el.contains(work.el)) {
      work.cleanup();
      work.el.remove();
    }

    if (lastTodo?.info.todos.length) {
      todoCard ??= createTodoCard();
      todoCard.update(lastTodo.info.todos, live);
      top.push(todoCard.el);
    } else if (todoCard) {
      todoCard.el.remove();
      todoCard = undefined;
    }
    top.push(...nodes);
    if (showFiles) top.push(files.el);
    else if (files?.el.isConnected) files.el.remove();
    top.forEach((node, index) => {
      const current = el.children[index];
      if (current !== node) el.insertBefore(node, current ?? null);
    });
    for (const [id, group] of stepGroups) {
      if (keys.has(id)) continue;
      group.el.remove();
      stepGroups.delete(id);
    }
    if (stepRows.size > workSteps.length) {
      const ids = new Set(workSteps.map(step => step.id));
      for (const id of stepRows.keys()) if (!ids.has(id)) stepRows.delete(id);
    }
    // Moving a row to its new group drops the focus; the chat relies on it to hold the scroll position.
    if (focused && focused !== document.activeElement && work.el.contains(focused)) {
      /** @type {HTMLElement} */ (focused).focus?.({ preventScroll: true });
    }
    for (const [id, view] of textViews) {
      if (activeText.has(view.host)) continue;
      view.cleanup();
      view.host.remove();
      textViews.delete(id);
    }
    if (shiftedFrom !== null && lastText) glideFrom(lastText, shiftedFrom);
  }

  return {
    el,
    update,
    revealWork(stepId) {
      if (!el.contains(work.el)) return;
      work.el.open = true;
      if (stepId !== undefined && stepId !== '') {
        for (const group of stepGroups.values()) {
          const row = group.reveal(String(stepId));
          if (row) return row;
        }
      }
      inlineGroup?.inline(true, true);
      return work.el;
    },
    cleanup() {
      for (const view of textViews.values()) view.cleanup();
      work.cleanup();
    },
  };
}
