// Pure privacy-preserving Web Push payload parsing and notification URL validation.
// Only chat title, status label, and validated chat ID are ever shown or navigated to.

export const SAFE_CHAT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
export const OPEN_CHAT_MESSAGE_TYPE = 'stasiunai:open-chat';

const MAX_TITLE_LENGTH = 120;
const MAX_STATUS_LENGTH = 60;
const MAX_EVENT_ID_LENGTH = 128;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;

export interface ParsedPushNotification {
  title: string;
  body: string;
  tag: string;
  conversationId: string | null;
  url: string;
}

export function isSafeChatId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_CHAT_ID.test(value);
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

export function notificationChatUrl(conversationId: string | null): string {
  return conversationId && isSafeChatId(conversationId)
    ? `/?chat=${encodeURIComponent(conversationId)}`
    : '/';
}

/** Build a safe notification from an untrusted push payload (never includes answers, commands, or filenames). */
export function parsePushPayload(raw: unknown): ParsedPushNotification {
  const data = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
  const conversationId = isSafeChatId(data.conversationId) ? data.conversationId : null;
  const chatTitle = cleanText(data.title, MAX_TITLE_LENGTH);
  const status = cleanText(data.status, MAX_STATUS_LENGTH);
  const eventId = isSafeChatId(data.eventId) && data.eventId.length <= MAX_EVENT_ID_LENGTH ? data.eventId : '';

  const body = chatTitle && status
    ? `${chatTitle}: ${status}`
    : chatTitle || status || 'Ada pembaruan dari agen.';
  const tag = eventId
    ? `event:${eventId}`
    : conversationId
      ? `chat:${conversationId}:${status || 'update'}`
      : `stasiunai:${status || 'update'}`;

  return {
    title: 'StasiunAI',
    body,
    tag,
    conversationId,
    url: notificationChatUrl(conversationId),
  };
}

/** Resolve a same-origin navigation target from notification data, preventing off-origin redirects. */
export function sameOriginNotificationUrl(rawUrl: unknown, conversationId: unknown, origin: string): string {
  if (isSafeChatId(conversationId)) {
    return new URL(notificationChatUrl(conversationId), origin).href;
  }
  if (typeof rawUrl === 'string' && rawUrl) {
    try {
      const parsed = new URL(rawUrl, origin);
      if (parsed.origin === origin) {
        const chat = parsed.searchParams.get('chat');
        return new URL(notificationChatUrl(isSafeChatId(chat) ? chat : null), origin).href;
      }
    } catch {
      // Fall back to the app root for malformed URLs.
    }
  }
  return new URL('/', origin).href;
}
