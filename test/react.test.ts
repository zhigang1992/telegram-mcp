import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MemoryStorage, TelegramClient } from '@mtcute/bun';
import { startHttpServer } from '../src/server/http-server.js';
import { createMcpServer } from '../src/server/mcp-server.js';

describe('messages_react', () => {
  // The real mtcute client; only the network call is replaced.
  const tg = new TelegramClient({ apiId: 1, apiHash: 'x', storage: new MemoryStorage(), disableUpdates: true });
  let calls: any[] = [];
  let failWith: Error | null = null;
  let groupReactions: any = null;
  const base = (tg as any)._client ?? tg;
  const self = { _: 'user', id: 1, self: true, firstName: 'Me', accessHash: undefined };
  const fakeCall = async (req: any) => {
    calls.push(req);
    switch (req._) {
      case 'messages.sendReaction': {
        if (failWith) throw failWith;
        const emoji = req.reaction[0];
        const message = {
          _: 'message',
          id: req.msgId,
          out: true,
          peerId: { _: 'peerUser', userId: 1 },
          fromId: { _: 'peerUser', userId: 1 },
          date: 1_700_000_000,
          message: 'hi',
          reactions:
            emoji._ === 'reactionEmoji'
              ? {
                  _: 'messageReactions',
                  results: [{ _: 'reactionCount', reaction: emoji, count: 1, chosenOrder: 0 }],
                }
              : undefined,
        };
        return {
          _: 'updates',
          updates: [{ _: 'updateEditMessage', message, pts: 1, ptsCount: 1 }],
          users: [self],
          chats: [],
          date: 1_700_000_000,
          seq: 0,
        };
      }
      case 'messages.getAvailableReactions':
        return {
          _: 'messages.availableReactions',
          hash: 1,
          reactions: [
            { _: 'availableReaction', reaction: '👍' },
            { _: 'availableReaction', reaction: '❤' },
            { _: 'availableReaction', reaction: '🥱', inactive: true },
            { _: 'availableReaction', reaction: '💎', premium: true },
          ],
        };
      case 'messages.getFullChat':
        return {
          _: 'messages.chatFull',
          fullChat: { _: 'chatFull', id: 123, availableReactions: groupReactions },
          chats: [],
          users: [],
        };
      default:
        throw new Error(`unexpected call ${req._}`);
    }
  };
  for (const c of new Set([tg, base])) Object.assign(c, { call: fakeCall, getPoolSize: async () => 1 });

  const http = startHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'tok',
    createServer: () => createMcpServer(tg, []),
    status: () => ({}),
    health: () => ({ ok: true }),
    admin: { reload: () => ({}), resolveChats: async () => [] },
    log: () => {},
  });
  const client = new Client({ name: 't', version: '0' });
  beforeAll(async () => {
    await tg.storage.self.store({ userId: 1, isBot: false, isPremium: false, usernames: [] });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(http.url), { requestInit: { headers: { Authorization: 'Bearer tok' } } }),
    );
  });
  afterAll(async () => {
    await client.close();
    await http.stop();
    await tg.destroy();
  });
  afterEach(() => {
    calls = [];
    failWith = null;
    groupReactions = null;
  });

  const react = async (args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: 'messages_react', arguments: { chatId: 'me', messageId: 42, ...args } });
    return { isError: res.isError, text: res.content[0].text as string };
  };
  const invalid = () => Object.assign(new Error('The specified reaction is invalid'), { text: 'REACTION_INVALID' });

  test('is listed with the other tools', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'messages_react');
    expect(tool?.inputSchema.required).toEqual(['chatId', 'messageId']);
  });

  test('reacts with a Unicode emoji', async () => {
    const res = await react({ emoji: ' 👍 ' });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.text)).toEqual({
      success: true,
      chatId: 'me',
      messageId: 42,
      reaction: '👍',
      reactions: [{ emoji: '👍', count: 1, mine: true }],
    });
    expect(calls).toMatchObject([
      { _: 'messages.sendReaction', peer: { _: 'inputPeerSelf' }, msgId: 42, reaction: [{ _: 'reactionEmoji', emoticon: '👍' }] },
    ]);
  });

  test('removes the reaction when emoji is empty or omitted', async () => {
    for (const args of [{}, { emoji: '' }]) {
      const res = await react(args);
      expect(res.isError).toBeUndefined();
      expect(JSON.parse(res.text)).toMatchObject({ success: true, reaction: null });
    }
    expect(calls.map((c) => c.reaction)).toEqual([[{ _: 'reactionEmpty' }], [{ _: 'reactionEmpty' }]]);
  });

  test('lists the standard reactions when a private chat rejects the emoji', async () => {
    failWith = invalid();
    const res = await react({ emoji: '🦄' });
    expect(res.isError).toBe(true);
    expect(res.text).toBe('Error reacting to message: The specified reaction is invalid (allowed here: 👍 ❤)');
  });

  test('lists the reactions a group allows', async () => {
    failWith = invalid();
    groupReactions = {
      _: 'chatReactionsSome',
      reactions: [
        { _: 'reactionEmoji', emoticon: '🔥' },
        { _: 'reactionCustomEmoji', documentId: 5 },
        { _: 'reactionEmoji', emoticon: '🎉' },
      ],
    };
    const res = await react({ chatId: '-123', emoji: '🦄' });
    expect(res.text).toEndWith('(allowed here: 🔥 🎉)');
    expect(calls.map((c) => c._)).toEqual(['messages.sendReaction', 'messages.getFullChat']);

    groupReactions = { _: 'chatReactionsNone' };
    expect((await react({ chatId: '-123', emoji: '🦄' })).text).toEndWith('(reactions are turned off in this chat)');
  });

  test('passes other errors through without a list', async () => {
    failWith = Object.assign(new Error('The message ID is invalid'), { text: 'MESSAGE_ID_INVALID' });
    const res = await react({ emoji: '👍' });
    expect(res).toEqual({ isError: true, text: 'Error reacting to message: The message ID is invalid' });
    expect(calls).toHaveLength(1);
  });
});
