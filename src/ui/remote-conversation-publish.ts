import type { Conversation, Store } from './state.js';

interface RemoteConversationPublishing {
  getRemoteState: () => { enabled: boolean; used: boolean };
  isLocalHostActive: () => boolean;
  getWatchedIds: () => ReadonlySet<string> | undefined;
  refreshProjectGit: () => void;
  syncLocalWorkspace: () => void;
  publishConversation: (conv: Conversation) => void;
  syncCheckpoints: () => void;
}

export function bindRemoteConversationPublishing(store: Store, remote: RemoteConversationPublishing): () => void {
  // A background chat that just finished still needs to publish its final snapshot.
  let publishedRunning = new Set<string>();
  let publishTimer: ReturnType<typeof setTimeout> | null = null;
  let quotaTimer: ReturnType<typeof setTimeout> | null = null;

  /** A refresh reports every agent separately; phones only need the combined result. */
  function scheduleQuotaPublish() {
    const { enabled, used } = remote.getRemoteState();
    if ((!enabled && !used) || !remote.isLocalHostActive() || quotaTimer !== null) return;
    quotaTimer = setTimeout(() => {
      quotaTimer = null;
      if (store.state.storageReady && remote.isLocalHostActive()) remote.syncLocalWorkspace();
    }, 400);
  }

  function scheduleRemoteConversationPublish() {
    const { enabled, used } = remote.getRemoteState();
    if ((!enabled && !used) || publishTimer !== null) return;
    publishTimer = setTimeout(() => {
      publishTimer = null;
      if (!store.state.storageReady) return;
      const activeId = store.getActiveConversation().id;
      const watched = remote.getWatchedIds();
      const running = new Set<string>();
      for (const conv of store.state.conversations) {
        if (conv.running) running.add(conv.id);
        if (conv.id === activeId || conv.running || publishedRunning.has(conv.id) || watched?.has(conv.id)) {
          remote.publishConversation(conv);
        }
      }
      publishedRunning = running;
      remote.syncCheckpoints();
    }, 180);
  }

  const unsubscribe = store.subscribe(update => {
    if (!store.state.storageReady) return;
    if (update?.scope === 'quota') {
      scheduleQuotaPublish();
      return;
    }
    if (!update && !remote.isLocalHostActive()) return;
    scheduleRemoteConversationPublish();
    if (!update) remote.refreshProjectGit();
    if (!update || update.approvalsChanged) remote.syncLocalWorkspace();
  });

  return () => {
    unsubscribe();
    if (publishTimer !== null) clearTimeout(publishTimer);
    if (quotaTimer !== null) clearTimeout(quotaTimer);
  };
}
