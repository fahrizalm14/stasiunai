import type { Conversation } from './state.js';

const conversationType = 'application/x-stasiunai-conversation';

/** Whether a drag carries our conversation type; Safari exposes `types` as a DOMStringList. */
function hasConversationType(data: DataTransfer | null): boolean {
  const types = data?.types as (readonly string[] & { contains?: (value: string) => boolean }) | undefined;
  if (!types) return false;
  if (typeof types.includes === 'function') return types.includes(conversationType);
  if (typeof types.contains === 'function') return types.contains(conversationType);
  return false;
}

export function createSidebarDrag(move?: (id: string, projectId: string) => void | Promise<void>) {
  let source: Conversation | null = null;
  let highlighted: HTMLElement | null = null;

  function clearTarget(): void {
    highlighted?.classList.remove('is-drop-target');
    highlighted = null;
  }

  return {
    bindSource(element: HTMLElement, getConversation: () => Conversation | null): void {
      if (!move) return;
      element.draggable = true;
      element.addEventListener('dragstart', event => {
        source = getConversation();
        if (!source || !event.dataTransfer) {
          source = null;
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(conversationType, source.id);
      });
      element.addEventListener('dragend', () => {
        source = null;
        clearTarget();
      });
    },

    /**
     * Every element bound here accepts the drop and shares one highlight, so a project group can
     * listen on its header row and on its chat list without acting twice.
     * @param element Drop area (project header row or its chat list).
     * @param highlight Element that receives the drop-target class.
     */
    bindTarget(
      element: HTMLElement,
      getProject: () => { id: string } | null,
      expand: () => void,
      highlight: HTMLElement = element,
    ): void {
      if (!move) return;
      const canDrop = (project: { id: string } | null, data: DataTransfer | null): project is { id: string } =>
        Boolean(source && !source.archived && project && source.projectId !== project.id && hasConversationType(data));

      element.addEventListener('dragover', event => {
        if (!canDrop(getProject(), event.dataTransfer) || !event.dataTransfer) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (highlighted === highlight) return;
        clearTarget();
        highlighted = highlight;
        highlight.classList.add('is-drop-target');
      });
      element.addEventListener('dragleave', event => {
        const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
        if (highlighted === highlight && !element.contains(related)) clearTarget();
      });
      element.addEventListener('drop', event => {
        const project = getProject();
        clearTarget();
        if (!source || !canDrop(project, event.dataTransfer)) return;
        event.preventDefault();
        const active = source;
        if (!active.pinned) expand();
        void move(active.id, project.id);
        source = null;
      });
    },
  };
}
