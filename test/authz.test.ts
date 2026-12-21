import { describe, expect, test } from 'bun:test';
import { chatRefAllowed, checkToolChatAuthz, senderTrusted, CHAT_AUTHZ_TOOLS, type ChatAuthzTool } from '../src/authz.js';
import { ConfigError, parseAuthz } from '../src/config.js';
import { handleToolCall } from '../src/tools/index.js';

describe('senderTrusted', () => {
  test('user in the trusted list is trusted', () => {
    expect(senderTrusted({ id: 111111111, type: 'user' }, [111111111])).toBe(true);
  });
  test('user not in the list is untrusted', () => {
    expect(senderTrusted({ id: 42, type: 'user' }, [111111111])).toBe(false);
  });
  test('non-user senders are never trusted, even with a matching id', () => {
    expect(senderTrusted({ id: 111111111, type: 'chat' }, [111111111])).toBe(false);
  });
  test('empty list trusts nobody', () => {
    expect(senderTrusted({ id: 1, type: 'user' }, [])).toBe(false);
  });
});

describe('chatRefAllowed', () => {
  test('numeric ids match numeric and string entries', () => {
    expect(chatRefAllowed(111111111, [111111111])).toBe(true);
    expect(chatRefAllowed('111111111', [111111111, '-100123'])).toBe(true);
    expect(chatRefAllowed('-1001234567890', [-1001234567890])).toBe(true);
  });
  test('numeric id does not match a username entry', () => {
    expect(chatRefAllowed(111111111, ['@alice'])).toBe(false);
  });
  test('usernames match case-insensitively, leading @ ignored', () => {
    expect(chatRefAllowed('@Alice', ['alice'])).toBe(true);
    expect(chatRefAllowed('alice', ['@Alice'])).toBe(true);
    expect(chatRefAllowed('bob', ['alice'])).toBe(false);
  });
  test('leading zeros normalize', () => {
    expect(chatRefAllowed('0123', [123])).toBe(true);
  });
});

describe('checkToolChatAuthz', () => {
  const toolChats = {
    messages_sendText: [111111111],
    messages_sendFile: [111111111],
    messages_search: [111111111, -1001234567890],
    messages_getRecent: [] as Array<string | number>,
    dialogs_getInfo: ['@alice'],
  };

  test('no toolChats config -> everything allowed', () => {
    expect(checkToolChatAuthz('messages_sendText', { chatId: '999' }, null)).toBeNull();
  });
  test('tool without an entry is unrestricted', () => {
    expect(checkToolChatAuthz('dialogs_list', {}, toolChats)).toBeNull();
    expect(checkToolChatAuthz('messages_getHistory', { chatId: '999' }, toolChats)).toBeNull();
  });
  test('empty allowlist refuses the tool entirely', () => {
    expect(checkToolChatAuthz('messages_getRecent', {}, toolChats)).toMatch(/empty chat allowlist/);
  });
  test('allowed and refused targets', () => {
    expect(checkToolChatAuthz('messages_sendText', { chatId: '111111111' }, toolChats)).toBeNull();
    expect(checkToolChatAuthz('messages_sendText', { chatId: 111111111 }, toolChats)).toBeNull();
    const denied = checkToolChatAuthz('messages_sendText', { chatId: '42' }, toolChats);
    expect(denied).toMatch(/not allowed to target "42"/);
  });
  test('username-restricted tool', () => {
    expect(checkToolChatAuthz('dialogs_getInfo', { chatId: '@Alice' }, toolChats)).toBeNull();
    expect(checkToolChatAuthz('dialogs_getInfo', { chatId: '111111111' }, toolChats)).toMatch(/not allowed/);
  });
  test('global search refused when the tool is allowlisted', () => {
    expect(checkToolChatAuthz('messages_search', { query: 'x' }, toolChats)).toMatch(/global search is refused/);
    expect(checkToolChatAuthz('messages_search', { query: 'x', chatId: '-1001234567890' }, toolChats)).toBeNull();
    expect(checkToolChatAuthz('messages_search', { query: 'x', chatId: '999' }, toolChats)).toMatch(/not allowed/);
  });
  test('getRecent passes the pre-check (filtered inside the tool)', () => {
    expect(checkToolChatAuthz('messages_getRecent', { limit: 5 }, { messages_getRecent: [1, 2] })).toBeNull();
  });
  test('missing chatId on a restricted tool is refused', () => {
    expect(checkToolChatAuthz('messages_sendFile', { filePath: '/tmp/x' }, toolChats)).toMatch(/no chatId was given/);
  });
});

describe('handleToolCall enforcement', () => {
  const fakeClient = {} as any; // must not be touched when the call is refused
  const authz = { trustedUserIds: [111111111], toolChats: { messages_sendText: [111111111] } };

  test('refuses a cross-chat send before any network call', async () => {
    const res: any = await handleToolCall('messages_sendText', { chatId: '42', text: 'hi' }, fakeClient, { authz });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not allowed to target "42"/);
  });
  test('allows a target inside the allowlist (fails later on the fake client, not on authz)', async () => {
    const res: any = await handleToolCall('messages_sendText', { chatId: '111111111', text: 'hi' }, fakeClient, { authz });
    expect(res.content[0].text).not.toMatch(/not allowed to target/);
  });
  test('no authz config -> no enforcement', async () => {
    const res: any = await handleToolCall('messages_sendText', { chatId: '42', text: 'hi' }, fakeClient, {});
    expect(res.content[0].text).not.toMatch(/not allowed to target/);
  });
});

describe('parseAuthz', () => {
  test('absent section -> empty defaults', () => {
    expect(parseAuthz(undefined)).toEqual({ trustedUserIds: [], toolChats: null });
    expect(parseAuthz(null)).toEqual({ trustedUserIds: [], toolChats: null });
  });
  test('parses ids and allowlists', () => {
    const a = parseAuthz({
      trustedUserIds: [111111111],
      toolChats: { messages_sendText: [111111111, '@alice'], messages_getRecent: [] },
    });
    expect(a.trustedUserIds).toEqual([111111111]);
    expect(a.toolChats).toEqual({ messages_sendText: [111111111, '@alice'], messages_getRecent: [] });
  });
  test('unknown field is rejected (typo protection)', () => {
    expect(() => parseAuthz({ trustedUserIdz: [1] })).toThrow(ConfigError);
  });
  test('unknown tool name is rejected (typo would silently disable enforcement)', () => {
    expect(() => parseAuthz({ toolChats: { messages_sendtext: [1] } })).toThrow(/not a known tool/);
    expect(() => parseAuthz({ toolChats: { sendMessage: [1] } })).toThrow(/not a known tool/);
  });
  test('non-integer or non-positive trusted ids are rejected', () => {
    expect(() => parseAuthz({ trustedUserIds: [1.5] })).toThrow(ConfigError);
    expect(() => parseAuthz({ trustedUserIds: [-1] })).toThrow(ConfigError);
    expect(() => parseAuthz({ trustedUserIds: ['111111111'] })).toThrow(ConfigError);
  });
  test('every chat-targeting tool is listed in CHAT_AUTHZ_TOOLS', () => {
    const tools: ChatAuthzTool[] = ['messages_sendText', 'messages_sendFile', 'messages_getHistory', 'messages_search', 'messages_getRecent', 'dialogs_getInfo', 'call_request'];
    for (const t of tools) {
      expect(CHAT_AUTHZ_TOOLS).toContain(t);
    }
  });
});
