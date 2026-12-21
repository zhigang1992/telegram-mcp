import type { MessagePayload } from '../src/forward/types.js';

type Overrides = Omit<Partial<MessagePayload>, 'chat' | 'sender'> & {
  chat?: Partial<MessagePayload['chat']>;
  sender?: Partial<MessagePayload['sender']>;
};

export function makeMessage(over: Overrides = {}): MessagePayload {
  const chat = { id: -1001234567890, type: 'supergroup' as const, title: 'Ops', username: 'ops_team', ...over.chat };
  const sender = { id: 42, type: 'user' as const, displayName: 'Alice', username: 'alice', isBot: false, ...over.sender };
  const id = over.id ?? 100;
  return {
    id,
    date: '2026-12-13T00:00:00.000Z',
    editDate: null,
    text: 'hello world',
    isOutgoing: false,
    isService: false,
    trusted: false,
    replyTo: null,
    threadId: null,
    isForwarded: false,
    groupedId: null,
    media: null,
    link: null,
    ...over,
    chat,
    sender,
    key: over.key ?? `${chat.id}:${id}`,
  };
}
