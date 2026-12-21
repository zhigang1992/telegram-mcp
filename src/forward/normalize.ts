import type { Message, Peer } from '@mtcute/bun';
import type { ChatKind } from '../config.js';
import { senderTrusted } from '../authz.js';
import type { MediaSummary, MessagePayload } from './types.js';

export function chatKind(peer: Peer): ChatKind {
  if (peer.type === 'user') return peer.isBot ? 'bot' : 'private';
  return peer.chatType;
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

const MEDIA_FIELDS = [
  'fileName',
  'mimeType',
  'fileSize',
  'duration',
  'width',
  'height',
  'emoji',
  'title',
  'performer',
  'question',
  'latitude',
  'longitude',
  'phoneNumber',
  'firstName',
  'lastName',
  'address',
  'url',
  'value',
] as const;

export function summarizeMedia(media: unknown): MediaSummary | null {
  if (!media || typeof media !== 'object') return null;
  const m = media as Record<string, unknown>;
  const out: Record<string, unknown> = { type: String(safe(() => m.type, 'unknown')) };
  for (const key of MEDIA_FIELDS) {
    const v: unknown = safe<unknown>(() => m[key], undefined);
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[key] = v;
    // Polls expose `question` as TextWithEntities in some versions.
    else if (typeof v === 'object' && v && typeof (v as any).text === 'string') out[key] = (v as any).text;
  }
  return out as MediaSummary;
}

export function normalizeMessage(msg: Message, trustedUserIds: number[] = []): MessagePayload {
  const chat = msg.chat;
  const sender = msg.sender;
  const reply = safe(() => msg.replyToMessage, null);
  const replyTo = reply
    ? {
        messageId: safe(() => reply.id, null),
        threadId: safe(() => reply.threadId, null),
        isForumTopic: safe(() => reply.isForumTopic, false),
        quoteText: safe(() => (reply.isQuote ? reply.quoteText : null), null),
      }
    : null;
  const isTopic = safe(() => msg.isTopicMessage, false);
  const threadId = replyTo ? (replyTo.threadId ?? (isTopic ? replyTo.messageId : null)) : null;

  return {
    key: `${chat.id}:${msg.id}`,
    id: msg.id,
    date: msg.date.toISOString(),
    editDate: safe(() => msg.editDate?.toISOString() ?? null, null),
    text: safe(() => msg.text, ''),
    isOutgoing: msg.isOutgoing,
    isService: safe(() => msg.isService, false),
    chat: {
      id: chat.id,
      type: chatKind(chat),
      title: safe(() => chat.displayName, ''),
      username: safe(() => chat.username, null),
    },
    sender: {
      id: sender.id,
      type: sender.type,
      displayName: safe(() => sender.displayName, ''),
      username: safe(() => sender.username, null),
      isBot: sender.type === 'user' ? safe(() => sender.isBot, false) : false,
    },
    trusted: senderTrusted(sender, trustedUserIds),
    replyTo,
    threadId,
    isForwarded: safe(() => msg.forward !== null, false),
    groupedId: safe(() => msg.groupedIdUnique, null),
    media: summarizeMedia(safe(() => msg.media, null)),
    link: safe(() => msg.link, null),
  };
}
