import { createUiButton } from './primitives.js';
import { t } from '../core/i18n/index.js';
import { createIcon } from './icons.js';
import { createFileIcon } from './language-icons.js';

// Only collapse a trailing delivery list. Leave examples inside code fences intact.
interface SplitFiles {
  body: string;
  paths: string[];
}

function splitFiles(text: string): SplitFiles | null {
  const lines = text.trimEnd().split(/\r?\n/);
  const paths: string[] = [];
  while (lines.length) {
    const line = lines[lines.length - 1];
    if (line.trim()) {
      const match = /^Artefak:[ \t]+(`?)(\/[^\0`]+)\1[ \t]*$/i.exec(line);
      if (!match || match[2].trim().endsWith('/')) break;
      paths.push(match[2].trim());
    }
    lines.pop();
  }
  if (!paths.length) return null;
  let fence: string | undefined;
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!marker) continue;
    if (!fence) fence = marker[1];
    else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
  }
  if (fence) return null;
  return { body: lines.join('\n'), paths: paths.reverse() };
}

export interface AnswerFilesHandlers {
  onOpenChanges?: (path: string) => void;
  onOpenArtifact?: (path: string) => void;
  canOpenArtifact?: () => boolean;
  displayPath?: (path: string) => string;
}

export interface AnswerFiles {
  el: HTMLDetailsElement;
  update: (text: string) => string;
}

/**
 * Display reported paths as text only. The artifact registry handles validation separately.
 */
export function createAnswerFiles({ onOpenChanges, onOpenArtifact, canOpenArtifact, displayPath }: AnswerFilesHandlers = {}): AnswerFiles {
  const el = document.createElement('details');
  el.className = 'answer-files';
  let lastList: string | undefined;

  function update(text: string): string {
    const result = splitFiles(text);
    if (!result) return text;
    const { body, paths } = result;
    const openArtifact = canOpenArtifact?.() === false ? undefined : onOpenArtifact;
    const key = String(Boolean(openArtifact)) + paths.join('\n');
    if (key === lastList) return body;
    lastList = key;
    const summary = document.createElement('summary');
    const label = document.createElement('span');
    label.textContent = `${t('panel.static.7')} `;
    const count = document.createElement('span');
    count.className = 'answer-files-count';
    count.textContent = String(paths.length);
    const preview = document.createElement('span');
    preview.className = 'answer-files-preview';
    preview.textContent = paths.map(path => path.split('/').at(-1)).join(', ');
    summary.append(createIcon('file', { size: 16 }), label, count, preview,
      createIcon('chevron-right', { size: 14 }));
    el.replaceChildren(summary);
    const openFile: ((path: string) => void) | undefined = openArtifact ?? onOpenChanges;
    for (const path of paths) {
      const row: HTMLElement = openFile ? createUiButton({ variant: 'custom' }) : document.createElement('div');
      row.className = 'answer-file';
      const shown = displayPath?.(path) || path;
      row.title = path;
      if (openFile) {
        row.setAttribute('aria-label', openArtifact ? `Buka artefak · ${shown}` : `${t('panel.static.16')} · ${shown}`);
        row.addEventListener('click', () => openFile(path));
      }
      const value = document.createElement('code');
      const split = shown.lastIndexOf('/') + 1;
      const folder = document.createElement('span');
      folder.textContent = shown.slice(0, split);
      const name = document.createElement('span');
      name.textContent = shown.slice(split);
      value.append(folder, document.createElement('wbr'), name);
      row.append(createFileIcon(path), value);
      if (openFile) {
        const action = document.createElement('span');
        action.className = 'answer-file-open';
        action.textContent = t('answer.open');
        row.append(action);
      }
      el.append(row);
    }
    return body;
  }

  return { el, update };
}
