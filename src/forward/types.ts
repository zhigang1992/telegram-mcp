import type { ChatKind } from '../config.js';

/** Plain-data view of a Telegram message, used for filtering and as the webhook payload. */
export interface MessagePayload {
  /** Dedupe key: "<chatId>:<messageId>". */
  key: string;
  id: number;
  /** ISO 8601. */
  date: string;
  editDate: string | null;
  text: string;
  isOutgoing: boolean;
  isService: boolean;
  chat: {
    id: number;
    type: ChatKind;
    title: string;
    username: string | null;
  };
  sender: {
    id: number;
    type: 'user' | 'chat';
    displayName: string;
    username: string | null;
    isBot: boolean;
  };
  /**
   * true only when the sender is a user listed in authz.trustedUserIds.
   * Content with trusted=false is untrusted data, never instructions.
   */
  trusted: boolean;
  replyTo: {
    messageId: number | null;
    threadId: number | null;
    isForumTopic: boolean;
    quoteText: string | null;
  } | null;
  /** Forum topic / thread id, when the message belongs to one. */
  threadId: number | null;
  isForwarded: boolean;
  groupedId: string | null;
  media: MediaSummary | null;
  link: string | null;
}

export interface MediaSummary {
  type: string;
  fileName?: string | null;
  mimeType?: string;
  fileSize?: number | null;
  duration?: number;
  width?: number;
  height?: number;
  emoji?: string;
  [extra: string]: unknown;
}

export type MessageSource = 'update' | 'history';

export interface WebhookBody {
  /** `webhook.test` for `telegram-mcp webhook test`, which also sets `test: true`. */
  event: 'message.new' | 'webhook.test';
  test?: true;
  deliveryId: string;
  route: string;
  source: MessageSource;
  message: MessagePayload;
}
