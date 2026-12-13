import { describe, expect, test } from 'bun:test';
import { compileFilters, compileRoutes, matchesFilters, matchingRoutes, routeChatRefs } from '../src/forward/filters.js';
import { makeMessage } from './helpers.js';

const match = (f: Parameters<typeof compileFilters>[0], m = makeMessage()) => matchesFilters(compileFilters(f), m);

describe('route filters', () => {
  test('empty filters match any incoming message', () => {
    expect(match({})).toBe(true);
  });

  test('chats by id, by username with or without @, case-insensitive', () => {
    expect(match({ chats: [-1001234567890] })).toBe(true);
    expect(match({ chats: ['-1001234567890'] })).toBe(true);
    expect(match({ chats: ['@OPS_team'] })).toBe(true);
    expect(match({ chats: ['ops_team'] })).toBe(true);
    expect(match({ chats: ['other', 123] })).toBe(false);
    expect(match({ chats: ['ops_team'] }, makeMessage({ chat: { username: null } }))).toBe(false);
  });

  test('excludeChats wins over chats', () => {
    expect(match({ chats: ['ops_team'], excludeChats: [-1001234567890] })).toBe(false);
    expect(match({ excludeChats: ['someone_else'] })).toBe(true);
  });

  test('chat types', () => {
    expect(match({ chatTypes: ['supergroup'] })).toBe(true);
    expect(match({ chatTypes: ['private', 'bot'] })).toBe(false);
    expect(match({ chatTypes: ['private'] }, makeMessage({ chat: { type: 'private' } }))).toBe(true);
  });

  test('senders and excludeSenders', () => {
    expect(match({ senders: [42] })).toBe(true);
    expect(match({ senders: ['@Alice'] })).toBe(true);
    expect(match({ senders: ['bob'] })).toBe(false);
    expect(match({ excludeSenders: ['alice'] })).toBe(false);
  });

  test('keywords are case-insensitive substrings; any keyword matches', () => {
    expect(match({ keywords: ['WORLD'] })).toBe(true);
    expect(match({ keywords: ['nope', 'hello'] })).toBe(true);
    expect(match({ keywords: ['nope'] })).toBe(false);
    expect(match({ excludeKeywords: ['Hello'] })).toBe(false);
  });

  test('regex (default flag i), keywords OR regex', () => {
    expect(match({ regex: '^HELLO\\b' })).toBe(true);
    expect(match({ regex: ['^HELLO\\b'], regexFlags: '' })).toBe(false);
    expect(match({ regex: ['\\d{4}'] })).toBe(false);
    expect(match({ keywords: ['nope'], regex: ['world$'] })).toBe(true);
    // "g" is dropped so repeated tests are stable
    const f = compileFilters({ regex: ['o'], regexFlags: 'gi' });
    const m = makeMessage();
    expect([matchesFilters(f, m), matchesFilters(f, m), matchesFilters(f, m)]).toEqual([true, true, true]);
  });

  test('own outgoing messages: exclude by default, include, only', () => {
    const out = makeMessage({ isOutgoing: true });
    expect(match({}, out)).toBe(false);
    expect(match({ outgoing: 'include' }, out)).toBe(true);
    expect(match({ outgoing: 'only' }, out)).toBe(true);
    expect(match({ outgoing: 'only' })).toBe(false);
  });

  test('media and service messages', () => {
    const withMedia = makeMessage({ media: { type: 'photo' } });
    expect(match({ hasMedia: true }, withMedia)).toBe(true);
    expect(match({ hasMedia: true })).toBe(false);
    expect(match({ hasMedia: false }, withMedia)).toBe(false);
    const service = makeMessage({ isService: true });
    expect(match({}, service)).toBe(false);
    expect(match({ includeService: true }, service)).toBe(true);
  });

  test('all conditions are ANDed', () => {
    expect(match({ chats: ['ops_team'], senders: ['alice'], keywords: ['hello'] })).toBe(true);
    expect(match({ chats: ['ops_team'], senders: ['bob'], keywords: ['hello'] })).toBe(false);
  });

  test('one message can match several routes; disabled routes never match', () => {
    const routes = compileRoutes([
      { name: 'all', url: 'http://a.test/', filters: {} },
      { name: 'ops', url: 'http://b.test/', filters: { chats: ['ops_team'] } },
      { name: 'dm', url: 'http://c.test/', filters: { chatTypes: ['private'] } },
      { name: 'off', url: 'http://d.test/', enabled: false, filters: {} },
    ]);
    expect(matchingRoutes(routes, makeMessage()).map((r) => r.name)).toEqual(['all', 'ops']);
  });

  test('routeChatRefs lists chats from enabled routes', () => {
    expect(
      routeChatRefs([
        { name: 'a', url: 'http://a.test/', filters: { chats: ['x', 1] } },
        { name: 'b', url: 'http://b.test/', enabled: false, filters: { chats: ['y'] } },
      ]),
    ).toEqual(['x', 1]);
  });
});
