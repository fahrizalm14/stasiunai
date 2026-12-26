const conversationType = 'application/x-stasiunai-conversation';

/** Whether a drag carries our conversation type; Safari exposes `types` as a DOMStringList. */
function hasConversationType(data) {
  const types = data?.types;
  if (!types) return false;
  if (typeof types.includes === 'function') return types.includes(conversationType);
  if (typeof types.contains === 'function') return types.contains(conversationType);
  return false;
}

/** @param {((id: string, projectId: string) => void | Promise<void>) | undefined} move */
export function createSidebarDrag(move) {
  /** @type {import('./state.js').Conversation | null} */
  let source = null;
  /** @type {HTMLElement | null} */
  let highlighted = null;

  function clearTarget() {
    highlighted?.classList.remove('is-drop-target');
    highlighted = null;
  }

  return {
    /** @param {HTMLElement} element @param {() => import('./state.js').Conversation | null} getConversation */
    bindSource(element, getConversation) {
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
     * @param {HTMLElement} element Drop area (project header row or its chat list).
     * @param {() => {id: string} | null} getProject
     * @param {() => void} expand
     * @param {HTMLElement} [highlight] Element that receives the drop-target class.
     */
    bindTarget(element, getProject, expand, highlight = element) {
      if (!move) return;
      const canDrop = (project, data) => source && !source.archived && project &&
        source.projectId !== project.id && hasConversationType(data);

      element.addEventListener('dragover', event => {
        if (!canDrop(getProject(), event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (highlighted === highlight) return;
        clearTarget();
        highlighted = highlight;
        highlight.classList.add('is-drop-target');
      });
      element.addEventListener('dragleave', event => {
        if (highlighted === highlight && !element.contains(/** @type {Node} */ (event.relatedTarget))) clearTarget();
      });
      element.addEventListener('drop', event => {
        const project = getProject();
        clearTarget();
        if (!canDrop(project, event.dataTransfer)) return;
        event.preventDefault();
        if (!source.pinned) expand();
        void move(source.id, project.id);
        source = null;
      });
    },
  };
}
