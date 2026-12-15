const conversationType = 'application/x-stasiunai-conversation';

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

    /** @param {HTMLElement} element @param {() => {id: string} | null} getProject @param {() => void} expand */
    bindTarget(element, getProject, expand) {
      if (!move) return;
      const canDrop = (project, data) => source && !source.archived && project &&
        source.projectId !== project.id && data?.types.includes(conversationType);

      element.addEventListener('dragover', event => {
        if (!canDrop(getProject(), event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (highlighted === element) return;
        clearTarget();
        highlighted = element;
        element.classList.add('is-drop-target');
      });
      element.addEventListener('dragleave', event => {
        if (highlighted === element && !element.contains(event.relatedTarget)) clearTarget();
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
