import type { AgentStep, ChatMessage, Conversation } from '../../src/ui/state.js';
import type { MessageRecord } from '../../src/core/store/records.js';
import type { RecordedStep } from '../../src/core/types.js';

/** Fields accepted by {@link chatMessage}: every ChatMessage field, with createdAt optional. */
export type ChatMessageFields = Omit<ChatMessage, 'createdAt'> & { createdAt?: number };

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
export function agentStep(fields: Omit<AgentStep, 'state'> & { state?: AgentStep['state'] }): AgentStep {
  return fields as AgentStep;
}

/**
 * Builds a stored message row for mapStoredMessage. src gap: MessageRecord requires
 * conversation and session columns that a rendering test does not use.
 */
export function storedRow(fields: Partial<MessageRecord>): MessageRecord {
  return fields as MessageRecord;
}

/**
 * Builds a conversation for store-free rendering tests. src gap: Conversation requires
 * many persistence fields that these tests do not read; createConversation would add defaults.
 */
export function conversationFixture(fields: Partial<Conversation>): Conversation {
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
