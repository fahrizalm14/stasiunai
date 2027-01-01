import type { AgentEvent, StepEvent, StepInfo } from '../types.js';
import type { CliRecord } from './cli-data.js';

export type UsageEvent = Extract<AgentEvent, { type: 'usage' }>;
export type DoneEvent = Extract<AgentEvent, { type: 'done' }>;
export type ControlReply = (id: string, allow: boolean, message?: string) => boolean | void;

export interface ClaudeTool {
  kind: StepEvent['kind'];
  name: string;
  input?: CliRecord;
  planTodo: boolean;
  silent: boolean;
  complete: boolean;
  background?: boolean;
  title?: unknown;
  transcript?: string;
  snapshots?: Set<string>;
}

export interface StreamState {
  sessionId?: string;
  resumedSessionId?: string;
  readOnly?: boolean;
  interactive?: boolean;
  backgroundOnly?: boolean;
  pendingInput?: { text: string; id: string }[];
  sawText?: boolean;
  // Claude stream-json
  controlInputs?: Map<string, unknown>;
  respondControl?: ControlReply | null;
  /** Prompts that sandboxed Auto answers itself. */
  allowsControl?: (tool: string, request: CliRecord) => boolean;
  deniedTools?: Set<string>;
  planTasks?: Map<string, NonNullable<StepInfo['todos']>[number]>;
  thinkingCount?: number;
  thinkingKeys?: string[];
  tools?: Map<string, ClaudeTool>;
  backgroundTools?: Map<string, ClaudeTool>;
  backgroundTaskKeys?: Map<string, string>;
  messageId?: string;
  assistantSnapshots?: Set<string>;
  textMessages?: Map<string | undefined, { partials: Map<number, string>; nextSnapshot: number }>;
  promptReplayed?: boolean;
  awaitingPromptEcho?: string;
  textBreak?: boolean;
  followupStarted?: boolean;
  completedPlanTools?: Set<string | undefined>;
  // Codex exec
  messages?: Map<string, string>;
  messageOffsets?: Map<string, number>;
  endsWithNewline?: boolean;
  textLength?: number;
  hasAnswerOffset?: boolean;
  backgroundAgents?: Map<string, StepEvent>;
  activeCommands?: Map<string, StepEvent>;
  lastError?: string;
  // Antigravity stream-json
  parentConversation?: string | null;
  awaitingUserInput?: boolean;
  observedAgyInputs?: Set<number>;
  seenUserInputs?: Set<number>;
  subagentSteps?: Map<string, StepEvent & { key: string }>;
  subagentLabels?: Map<string, string>;
  subagentBase?: Map<string, string>;
  subagentText?: Map<string, string>;
  responses?: Map<string | number, string>;
  backgroundCommands?: Set<number>;
  needsTextBreak?: boolean;
  usageByStep?: Map<string | number, UsageEvent>;
  latestResponseStep?: string | number;
}

export type ParseLine = (line: string, state: StreamState) => AgentEvent[];
