// Types shared by the adapters, the store and the UI. Type-only: this file emits no runtime code.

export type AgentId = 'claude' | 'codex' | 'agy';

export type TodoStatus = 'pending' | 'in_progress' | 'completed';

/** Structured metadata of a step, used for summaries, inline diffs and checklists. */
export interface StepInfo {
  op: 'read' | 'edit' | 'create' | 'delete' | 'search' | 'command' | 'todo';
  path?: string;
  added?: number;
  removed?: number;
  /** Lines prefixed with '+', '-', ' ' or '@'. */
  diff?: string[];
  /** The remote snapshot carries only part of the recorded diff. */
  diffTruncated?: true;
  command?: string;
  /** Canonical link emitted by a completed, successful PR creation command. */
  createdPullRequest?: string;
  files?: {
    path: string;
    op: 'edit' | 'create' | 'delete';
    added?: number;
    removed?: number;
    /** Half-open range in the step's combined diff, before clipping. */
    diffRange?: [start: number, end: number];
  }[];
  todos?: { text: string, status: TodoStatus, taskId?: string }[];
  planSessionId?: string;
  /** Queued message this input step delivered. */
  inputId?: string;
  fallback?: boolean;
}

/** MCP call behind a step, as reported by the CLI. Adapters fill it only from structured fields. */
export interface McpCallRef {
  server: string;
  tool: string;
  args: Record<string, unknown>;
  /** Present only when the CLI sends the same ID to the server. */
  callId?: string;
}

/** What a chat keeps of one interactive view, so opening history never calls a tool. */
export interface AppSnapshot {
  server: string;
  connectorId?: string;
  tool: string;
  title: string;
  /** Hub session of the call. It ends with the app, the stored view does not. */
  session?: string;
  args?: Record<string, unknown>;
  result?: Record<string, unknown>;
  /** SHA-256 of the HTML kept in `~/.stasiunai/apps`. */
  html?: string;
  csp?: { connect: string[], resource: string[] };
  border?: boolean;
  /** Safe reason why the view could not be prepared; the text result stays visible. */
  error?: string;
}

/** Normalized event that every adapter emits, whatever the CLI protocol looks like. */
export type AgentEvent =
  | { type: 'session', sessionId: string, model?: string }
  | { type: 'text', delta: string, answerOffset?: number }
  | {
    type: 'step',
    kind: 'tool' | 'command' | 'file' | 'plan' | 'thinking' | 'input',
    title: string,
    detail: string,
    state: 'running' | 'done' | 'error',
    /** Adapter identity that later updates use to match the step. */
    key?: string,
    /** File registered after the assistant finished its reply. */
    output?: boolean,
    /** Work continues independently of the current turn. */
    background?: boolean,
    /** The process closed without reporting the task outcome. */
    backgroundInterrupted?: boolean,
    info?: StepInfo,
    /** Transient: used to find the executed call, never stored. */
    mcp?: McpCallRef,
    app?: AppSnapshot,
  }
  | {
    type: 'usage',
    inputTokens: number,
    outputTokens: number,
    cacheWriteTokens?: number,
    cacheReadTokens?: number,
    thinkingTokens?: number,
    contextTokens?: number,
    contextWindow?: number,
    usageScope?: 'turn' | 'session',
  }
  | {
    type: 'limit',
    agent: AgentId,
    resetsAt: string | null,
    utilization: number | null,
    status: string | null,
    windows?: object,
  }
  | { type: 'info', message: string }
  | { type: 'denied', tool: string, path?: string, write: boolean, key?: string }
  | { type: 'approval', id: string, tool: string, path?: string, detail?: string, write: boolean, sandboxExit?: SandboxExit }
  | { type: 'approval-resolved', id: string }
  | { type: 'error', code: string, message: string }
  | { type: 'done', status: 'success' | 'error' | 'stopped' }
  | { type: 'meta', meta?: object };

/** Marks a permission request whose command runs outside the OS sandbox once it is allowed. */
export interface SandboxExit {
  command: string;
  cwd?: string;
}

export type StepEvent = Extract<AgentEvent, { type: 'step' }>;

/** A step as kept in the chat history, in the order it first appeared. */
export type RecordedStep = Omit<StepEvent, 'type' | 'mcp'> & {
  id: string,
  /** Character offset in the assistant text when the step started. */
  textOffset?: number,
};
