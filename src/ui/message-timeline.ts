import { t } from '../core/i18n/index.js';
import { createAnswerFiles } from './answer-files.js';
import { createMarkdownView } from './markdown.js';
import { displayPath, changedFiles } from './step-summary.js';
import { createTodoCard } from './step-views.js';
import { splitByActivity } from './step-activity.js';
import { createStepGroup, isNoise, stepTitle, type StepGroup, type StepHandlers, type StepRow } from './step-group.js';
import { createWorkBlock, type WorkBlockOptions } from './work-block.js';
import type { AgentStep } from './state.js';
import type { MarkdownView } from './markdown.js';
import type { AnswerFiles } from './answer-files.js';
import { glideFrom } from './motion.js';
import { normalizeTodos, readPlanBlocks } from '../core/plans.js';
import { pendingQuestionRanges, questionRanges } from '../core/questions.js';
import { chatActionRanges } from '../core/chat-actions.js';
import { artifactReportLines } from '../core/turn-artifacts.js';

/** Narrows an optional offset to a usable character index. */
function isOffset(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function isDeliveredFile(step: AgentStep): boolean {
  return step.kind === 'file' && Boolean(step.output || ['Gambar dihasilkan', 'Artefak dihasilkan'].includes(step.title));
}

export function createMessageTimeline(handlers: StepHandlers = {}, options: WorkBlockOptions = {}) {
  const el = document.createElement('div');
  el.className = 'message-timeline';
  // Keyed by the step that precedes the text; null is the text before the first step.
  const textViews = new Map<string | symbol | null, MarkdownView>();
  const stepGroups = new Map<string, StepGroup>();
  const stepRows = new Map<string, StepRow>();
  const answerKey = Symbol('answer');
  let files: AnswerFiles | undefined;
  let todoCard: ReturnType<typeof createTodoCard> | undefined;
  const work = createWorkBlock(options);
  let inlineGroup: StepGroup | undefined;
  /** Narration shown beside the block, and the last text under it, as of the previous update. */
  let visibleNarration: HTMLElement | undefined;
  let lastText: HTMLElement | undefined;
  work.el.addEventListener('toggle', () => inlineGroup?.inline(true, work.el.open));

  /**
   * @param live Turn still running.
   * @param answerOffset Explicit final-answer boundary when the CLI provides one.
   * @param hideQuestion The question block is shown as an answer card instead.
   */
  function update(
    text: string,
    steps: AgentStep[],
    live = false,
    answerOffset?: number,
    hideQuestion = false,
    deliveries: string[] | null = null,
  ): void {
    const lastTodo = steps.findLast(step => step.info?.op === 'todo' && Array.isArray(step.info.todos));
    // While streaming, question blocks stay hidden: unfinished ones, and finished ones that will become
    // the dock question once the turn settles. Otherwise the block flashes as markdown and shifts layout.
    const ranges: [number, number][] = [
      ...readPlanBlocks(text, 0, live, normalizeTodos(lastTodo?.info?.todos)).ranges,
      ...(live ? chatActionRanges(text) : []),
      ...(hideQuestion || live ? questionRanges(text) : []),
      ...(live ? pendingQuestionRanges(text) : []),
      ...(deliveries?.length ? artifactReportLines(text).filter(item => deliveries.includes(item.path))
        .map(({ start, end }): [number, number] => [start, end]) : []),
    ]
      .sort((a, b) => a[0] - b[0]);
    const finalStart = isOffset(answerOffset) ? Math.max(0, Math.min(text.length, answerOffset)) : null;
    const keys = new Set<string>();
    const nodes: HTMLElement[] = [];
    const activeText = new Set<HTMLElement>();
    let offset = 0;
    let precedingStep: string | symbol | null = null;
    let groupSteps: AgentStep[] = [];
    let latestNarration = '';
    let latestNarrationView: MarkdownView | undefined;
    let showFiles = false;

    function visibleText(start: number, end: number): string {
      let visible = '';
      for (const [first, last] of ranges) {
        if (last <= start) continue;
        if (first >= end) break;
        visible += text.slice(start, Math.max(start, first));
        start = Math.min(end, last);
      }
      return visible + text.slice(start, end);
    }

    function flushGroup(): void {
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

    function addText(end: number): void {
      let segment = visibleText(offset, end);
      if (deliveries === null && precedingStep === answerKey && !live && /^Artefak:[ \t]+/im.test(segment)) {
        files ??= createAnswerFiles({
          onOpenArtifact: handlers.onOpenArtifact,
          canOpenArtifact: handlers.canOpenArtifact,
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
      const end = isOffset(step.textOffset)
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
    const groups = [...keys].flatMap(id => {
      const group = stepGroups.get(id);
      return group ? [group] : [];
    });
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

    const todos = lastTodo?.info?.todos;
    if (todos?.length) {
      todoCard ??= createTodoCard();
      todoCard.update(todos, live);
      top.push(todoCard.el);
    } else if (todoCard) {
      todoCard.el.remove();
      todoCard = undefined;
    }
    top.push(...nodes);
    if (showFiles && files) top.push(files.el);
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
      (focused as HTMLElement).focus?.({ preventScroll: true });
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
    revealWork(stepId?: string | number): HTMLElement | undefined {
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
