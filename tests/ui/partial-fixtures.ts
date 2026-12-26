import type { AgentStep, ChatMessage, Conversation } from '../../src/ui/state.js';
import type { MessageRecord } from '../../src/core/store/records.js';
import type { RecordedStep } from '../../src/core/types.js';

/**
 * Fields accepted by {@link chatMessage}. Every field is optional because the fixtures
 * omit id, createdAt, and steps when a test does not read them. Steps are checked loosely
 * for the same reason; see {@link agentStep}.
 */
export type ChatMessageFields = Omit<Partial<ChatMessage>, 'steps'> & { steps?: Partial<AgentStep>[] };

/**
 * Builds a ChatMessage from fixture fields.
 *
 * ChatMessage declares `createdAt` as required, but the original fixtures omit it and the
 * renderer treats a missing value as "no timestamp". Filling in a default (such as 0) would
 * change `??` fallbacks in message-node.ts and ordering in persist.ts, so the value is kept
 * as given. Recorded as a src type gap in the PR.
 */
export function chatMessage(fields: ChatMessageFields): ChatMessage {
  return fields as ChatMessage;
}

/** A stored step whose `state` may be omitted, as in older rows; the fixture keeps the omitted value at runtime. */
export type RecordedStepFields = Omit<RecordedStep, 'state'> & { state?: RecordedStep['state'] };

/**
 * Builds a recorded step fixture. src gap: `RecordedStep.state` is required by the type,
 * but stored rows from older sessions can lack it and the UI handles that case.
 */
export function recordedStep(fields: RecordedStepFields): RecordedStep {
  return fields as RecordedStep;
}

/**
 * Builds a live step for a ChatMessage. src gap: `AgentStep.state` is required by the type,
 * but tests omit it when the step's state is irrelevant; the omitted value is kept at runtime.
 */
export function agentStep(fields: Partial<AgentStep>): AgentStep {
  return fields as AgentStep;
}

/**
 * Builds a stored message row for mapStoredMessage. src gap: MessageRecord requires
 * conversation and session columns that a rendering test does not use.
 */
export function storedRow(fields: Partial<MessageRecord>): MessageRecord {
  return fields as MessageRecord;
}

/** Conversation fields for fixtures; messages are checked loosely, as in {@link chatMessage}. */
export type ConversationFields = Omit<Partial<Conversation>, 'messages'> & { messages?: ChatMessageFields[] };

/**
 * Builds a conversation for store-free rendering tests. src gap: Conversation requires
 * many persistence fields that these tests do not read; createConversation would add defaults.
 */
export function conversationFixture(fields: ConversationFields): Conversation {
  return fields as Conversation;
}

/** Usage counters the footer renders; src gap: ChatMessage.usage omits the cache and thinking fields. */
export type UsageFields = NonNullable<ChatMessage['usage']> & {
  contextTokens?: number;
  contextWindow?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  thinkingTokens?: number;
};

export function usageFixture(fields: UsageFields): NonNullable<ChatMessage['usage']> {
  return fields as NonNullable<ChatMessage['usage']>;
}

/** Every nested field optional; functions keep their signature. */
export type DeepPartial<T> = T extends (...args: never[]) => unknown ? T
  : T extends readonly (infer Item)[] ? DeepPartial<Item>[]
    : T extends Map<unknown, unknown> | Set<unknown> | Promise<unknown> ? T
      : T extends object ? { [Key in keyof T]?: DeepPartial<T[Key]> } : T;

/**
 * Views a fixture that sets only the fields a test reads as the full type. The fields given are still
 * checked against `T`; the value is returned unchanged, so omitted fields stay `undefined` at runtime.
 */
export function partial<T>(fields: DeepPartial<T>): T {
  return fields as T;
}
