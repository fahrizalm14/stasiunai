// Pre-warm an idle Antigravity (agy) CLI process while the user composes a message so Turn 1 skips CLI boot.

import { chatOutputFolder } from '../core/turn-artifacts.js';
import { prewarmAgentTurn } from './agents.js';
import type { HostPlatform } from '../core/agents/common.js';
import { canSend, selectedModel, type Conversation, type EffortLevel, type PermissionPreset, type Store } from './state.js';

const DEFAULT_DEBOUNCE_MS = 350;

export interface AgentPrewarmerDeps {
  store: Store;
  getPlatform: () => HostPlatform | null;
  prewarm?: typeof prewarmAgentTurn;
  outputFolder?: typeof chatOutputFolder;
  delayMs?: number;
}

export interface AgentPrewarmer {
  schedule: () => void;
  cancel: () => void;
}

interface PrewarmSnapshot {
  key: string;
  platform: HostPlatform;
  conv: Conversation;
  plan: boolean;
  opts: {
    cwd: string;
    model: string | undefined;
    modelVariants: Partial<Record<EffortLevel, string>> | undefined;
    effort: EffortLevel | undefined;
    permission: PermissionPreset;
    sessionId: string | undefined;
    protectWrites: boolean;
    remote?: true;
  };
}

export function createAgentPrewarmer({
  store,
  getPlatform,
  prewarm = prewarmAgentTurn,
  outputFolder = chatOutputFolder,
  delayMs = DEFAULT_DEBOUNCE_MS,
}: AgentPrewarmerDeps): AgentPrewarmer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastKey = '';

  function cancel(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function snapshot(): PrewarmSnapshot | null {
    const platform = getPlatform();
    const { state } = store;
    if (!platform || !canSend(state) || state.platformMode === 'demo' || state.platformMode === 'fake') return null;
    if (platform.sessions) return null;
    const conv = store.getActiveConversation();
    if (!conv || !conv.loaded || conv.running || conv.archived || conv.deleting) return null;
    // Local agy turns run via ACP (--include-default-customizations=false); only remote agy uses stream-json warm pool.
    if (conv.activeAgent !== 'agy' || conv.activePermission === 'ask' || !conv.remote) return null;
    if (!state.modelsByAgent.agy?.length) return null;
    const plan = ['read-only', 'read'].includes(conv.activePermission);
    // Unpersisted drafts in Auto mode do not have their final chat ID for artifactOutput yet.
    if (!plan && !conv.persisted && !conv.remote) return null;
    const selected = selectedModel(state, conv);
    const cwd = conv.cwd || '~';
    const protectWrites = Boolean(conv.worktree && cwd === conv.worktree.path);
    const model = selected?.variants?.[conv.activeEffort] ?? selected?.id;
    const effort = selected?.efforts.length ? conv.activeEffort : undefined;
    const sessionId = conv.sessions.agy;
    const remote = Boolean(conv.remote);
    const key = JSON.stringify([
      conv.id, cwd, model ?? '', effort ?? '', conv.activePermission, sessionId ?? '', remote, protectWrites, conv.persisted,
    ]);
    return {
      key, platform, conv, plan,
      opts: {
        cwd, model, modelVariants: selected?.variants, effort,
        permission: conv.activePermission, sessionId, protectWrites,
        ...(remote ? { remote: true } : {}),
      },
    };
  }

  async function run(expectedKey: string): Promise<void> {
    const current = snapshot();
    if (!current || current.key !== expectedKey) return;
    const { platform, conv, plan, opts } = current;
    let artifactOutput: string | undefined;
    if (!plan && conv.persisted && !opts.remote) {
      try { artifactOutput = await outputFolder(platform, conv.id); }
      catch { return; }
    }
    const still = snapshot();
    if (!still || still.key !== expectedKey) return;
    try {
      await prewarm(platform, 'agy', { ...opts, ...(artifactOutput ? { artifactOutput } : {}) }, false);
    } catch { /* Pre-warming is opportunistic; errors fall back to normal spawn on send. */ }
  }

  function schedule(): void {
    const next = snapshot();
    if (!next) {
      cancel();
      lastKey = '';
      return;
    }
    if (next.key === lastKey) return;
    lastKey = next.key;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      void run(next.key);
    }, delayMs);
    timer.unref?.();
  }

  return { schedule, cancel };
}
