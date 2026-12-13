import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadDaemonConfig } from '../src/config.js';
import { compileRoutes, watchTargets } from '../src/forward/filters.js';
import { Forwarder } from '../src/forward/forwarder.js';
import { ForwardStore } from '../src/forward/store.js';
import type { MessagePayload } from '../src/forward/types.js';
import { ChatWatcher, floodWaitMs, type WatchClient, type WatchTarget } from '../src/forward/watcher.js';
import { makeMessage } from './helpers.js';

const T0 = Date.parse('2026-12-13T10:00:00.000Z');
const OPS = -1001;

/** Fake Telegram: chats by name with their server-side history. */
function setup(over: { store?: ForwardStore; maxOpenChats?: number; maxMessagesPerChat?: number; initialCursors?: Map<string, number> } = {}) {
  let now = T0;
  const names = new Map<string, { id: number; isChannel: boolean }>([['@ops', { id: OPS, isChannel: true }]]);
  const history = new Map<number, MessagePayload[]>();
  const calls: string[] = [];
  const fail: Partial<Record<keyof WatchClient, Error>> = {};
  const call = (op: keyof WatchClient, arg: unknown) => {
    calls.push(`${op} ${arg}`);
    if (fail[op]) throw fail[op];
  };
  const client: WatchClient = {
    async resolve(ref) {
      call('resolve', ref);
      const hit = names.get(ref) ?? [...names.values()].find((c) => String(c.id) === ref);
      if (!hit) throw new Error('not found');
      return hit;
    },
    async history(id, { minId, limit }) {
      call('history', id);
      return (history.get(id) ?? []).filter((m) => m.id > minId).sort((a, b) => b.id - a.id).slice(0, limit);
    },
    async open(id) {
      call('open', id);
    },
    async close(id) {
      call('close', id);
    },
  };
  const store = over.store ?? new ForwardStore(':memory:');
  const routes = compileRoutes([{ name: 'r', url: 'http://a.test/', filters: { outgoing: 'include' } }]);
  const forwarder = new Forwarder(store, null, () => routes);
  const watcher = new ChatWatcher({
    client,
    store,
    forwarder,
    settings: () => ({ pollIntervalMs: 60_000, maxOpenChats: over.maxOpenChats ?? 5, maxMessagesPerChat: over.maxMessagesPerChat ?? 500 }),
    initialCursors: over.initialCursors,
    log: () => {},
    now: () => now,
  });
  return {
    watcher,
    store,
    forwarder,
    names,
    calls,
    fail,
    /** A message appears on the server; `live` also pushes it as an update. */
    post(id: number, o: { chat?: number; live?: boolean; isOutgoing?: boolean } = {}) {
      const chat = o.chat ?? OPS;
      const m = makeMessage({ id, chat: { id: chat }, date: new Date(now).toISOString(), isOutgoing: o.isOutgoing ?? false });
      history.set(chat, [...(history.get(chat) ?? []), m]);
      if (o.live) forwarder.ingest(m, 'update');
    },
    advance: (ms: number) => void (now += ms),
    async drain() {
      for (let i = 0; i < 1000; i++) if (!(await watcher.tick())) return;
      throw new Error('watcher never became idle');
    },
    async nextPoll() {
      now += 60_000;
      await this.drain();
    },
    delivered: () => store.dueDeliveries(Number.MAX_SAFE_INTEGER, 1000).map((j) => j.payload.id).sort((a, b) => a - b),
    count: (prefix: string) => calls.filter((c) => c.startsWith(prefix)).length,
  };
}

const ops = (resume = true): WatchTarget => ({ ref: '@ops', resume });

describe('chat watcher', () => {
  test('a new chat starts from now: old history is not delivered, later messages are', async () => {
    const t = setup();
    t.post(1);
    t.advance(5_000);
    t.watcher.update([ops()]);
    t.advance(3_000);
    t.post(2); // sent after the chat was added, before its first poll
    await t.drain();
    expect(t.delivered()).toEqual([2]);
    t.post(3);
    await t.nextPoll();
    expect(t.delivered()).toEqual([2, 3]);
  });

  test('finds a message Telegram never pushed, even when a later one arrived live', async () => {
    const t = setup();
    t.post(10);
    t.advance(5_000);
    t.watcher.update([ops()]);
    await t.drain();
    t.post(11); // not pushed
    t.post(12, { live: true });
    expect(t.delivered()).toEqual([12]);
    await t.nextPoll();
    expect(t.delivered()).toEqual([11, 12]);
    await t.nextPoll();
    expect(t.delivered()).toEqual([11, 12]); // no double delivery
  });

  test('a restart resumes where history reading stopped, despite newer live messages', async () => {
    const store = new ForwardStore(':memory:');
    const a = setup({ store });
    a.watcher.update([ops()]);
    await a.drain();
    a.watcher.stop();

    const b = setup({ store });
    b.post(5);
    b.post(6, { live: true });
    b.advance(3_600_000);
    b.watcher.update([ops()]);
    await b.drain();
    expect(b.delivered()).toEqual([5, 6]);
  });

  test('without resume a restart skips what was sent while down', async () => {
    const store = new ForwardStore(':memory:');
    store.setHistoryCursor(OPS, 4);
    const t = setup({ store });
    t.post(5);
    t.advance(5_000);
    t.watcher.update([ops(false)]);
    await t.drain();
    expect(t.delivered()).toEqual([]);
    t.post(6);
    await t.nextPoll();
    expect(t.delivered()).toEqual([6]);
  });

  test('first start after an upgrade continues from the old cursor', async () => {
    const t = setup({ initialCursors: new Map([[String(OPS), 4]]) });
    t.post(4);
    t.post(5);
    t.advance(5_000);
    t.watcher.update([ops()]);
    await t.drain();
    expect(t.delivered()).toEqual([5]);
  });

  test('a failed read keeps the cursor and is retried', async () => {
    const t = setup();
    t.watcher.update([ops()]);
    await t.drain();
    t.post(1);
    t.fail.history = new Error('network');
    await t.nextPoll();
    expect(t.delivered()).toEqual([]);
    t.fail.history = undefined;
    await t.nextPoll();
    expect(t.delivered()).toEqual([1]);
  });

  test('removed chats are released, and start fresh when added again', async () => {
    const t = setup();
    t.watcher.update([ops()]);
    await t.drain();
    expect(t.count('open')).toBe(1);
    t.watcher.update([]);
    expect(t.calls.at(-1)).toBe(`close ${OPS}`);
    expect(t.store.getHistoryCursor(OPS)).toBeNull();
    const before = t.calls.length;
    t.post(1);
    await t.nextPoll();
    expect(t.calls.length).toBe(before);
    t.advance(5_000);
    t.watcher.update([ops(false)]);
    await t.drain();
    expect(t.delivered()).toEqual([]);
  });

  test('an unchanged chat is untouched by a reload', async () => {
    const t = setup();
    t.watcher.update([ops()]);
    await t.drain();
    const before = t.calls.length;
    t.watcher.update([ops(false)]);
    await t.drain();
    expect(t.calls.length).toBe(before);
  });

  test('a chat named by id and username is watched once, until both are gone', async () => {
    const t = setup();
    t.watcher.update([ops(), { ref: OPS, resume: true }]);
    await t.drain();
    expect(t.count('history')).toBe(1);
    t.watcher.update([{ ref: OPS, resume: true }]);
    expect(t.count('close')).toBe(0);
    t.watcher.update([]);
    expect(t.count('close')).toBe(1);
  });

  test('opens channels only, up to the limit; the rest are polled; a freed slot is reused', async () => {
    const t = setup({ maxOpenChats: 2 });
    t.names.clear();
    for (let i = 1; i <= 4; i++) t.names.set(`c${i}`, { id: -100 - i, isChannel: i !== 1 }); // c1 is a basic group
    const all = [1, 2, 3, 4].map((i) => ({ ref: `c${i}`, resume: true }));
    t.watcher.update(all);
    await t.drain();
    expect(t.calls.filter((c) => c.startsWith('open'))).toEqual(['open -102', 'open -103']);
    expect(t.watcher.status().map((s) => s.state)).toEqual(['polling', 'open', 'open', 'polling']);
    expect(t.count('history')).toBe(4);
    t.watcher.update(all.filter((x) => x.ref !== 'c2'));
    await t.nextPoll();
    expect(t.calls).toContain('open -104');
  });

  test('reopens a chat whose updates stalled, but not because of own messages', async () => {
    const t = setup();
    t.watcher.update([ops()]);
    await t.drain();
    t.post(1, { isOutgoing: true });
    await t.nextPoll();
    expect(t.count('open')).toBe(1);
    t.post(2);
    await t.nextPoll();
    expect(t.count('close')).toBe(1);
    expect(t.count('open')).toBe(2);
  });

  test('a flood wait pauses polling of every chat for the requested time', async () => {
    const t = setup();
    t.names.set('@two', { id: -1002, isChannel: false });
    t.watcher.update([ops(), { ref: '@two', resume: true }]);
    await t.drain();
    t.fail.history = new Error('FLOOD_WAIT_300');
    const before = t.count('history');
    await t.nextPoll();
    expect(t.count('history')).toBe(before + 1);
    t.fail.history = undefined;
    t.advance(299_000);
    await t.drain();
    expect(t.count('history')).toBe(before + 1);
    t.advance(1_000);
    await t.drain();
    expect(t.count('history')).toBe(before + 3);
  });

  test('a flood wait for opening chats or resolving names does not stop polling', async () => {
    const t = setup();
    t.fail.open = new Error('FLOOD_WAIT_3600');
    t.watcher.update([ops()]);
    await t.drain();
    t.fail.resolve = new Error('FLOOD_WAIT_3600');
    t.watcher.update([ops(), { ref: '@later', resume: false }]);
    t.post(1);
    await t.nextPoll();
    expect(t.delivered()).toEqual([1]);
    expect(t.count('open')).toBe(1);
    expect(t.count('resolve')).toBe(2);
  });

  test('an unknown chat is retried and does not block the others', async () => {
    const t = setup();
    t.watcher.update([{ ref: '@typo', resume: true }, ops()]);
    await t.drain();
    expect(t.watcher.status().map((s) => s.state)).toEqual(['starting', 'open']);
    t.names.set('@typo', { id: -1009, isChannel: false });
    t.post(1, { chat: -1009 });
    await t.nextPoll();
    expect(t.delivered()).toEqual([1]);
  });

  test('cursors of chats that left the config while down are forgotten', async () => {
    const t = setup();
    t.store.setHistoryCursor(-1077, 9);
    t.store.setHistoryCursor(OPS, 3);
    t.watcher.update([ops()]);
    await t.drain();
    expect(t.store.getHistoryCursor(-1077)).toBeNull();
    expect(t.store.getHistoryCursor(OPS)).toBe(3);
  });

  test('the background loop polls on its own and stops', async () => {
    const t = setup();
    t.watcher.start();
    t.watcher.update([ops()]);
    for (let i = 0; i < 100 && t.count('resolve') === 0; i++) await Bun.sleep(5);
    t.watcher.stop();
    expect(t.count('resolve')).toBe(1);
  });
});

describe('watch helpers', () => {
  test('floodWaitMs', () => {
    expect(floodWaitMs({ text: 'FLOOD_WAIT_%d', seconds: 12 })).toBe(12_000);
    expect(floodWaitMs(new Error('FLOOD_WAIT_7'))).toBe(7_000);
    expect(floodWaitMs(new Error('CHANNEL_PRIVATE'))).toBeNull();
  });

  test('watchTargets: route chats are always watched, catchUp only decides about downtime', () => {
    const routes = [
      { name: 'a', url: 'http://a.test/', filters: { chats: ['@x'] } },
      { name: 'b', url: 'http://b.test/', enabled: false, filters: { chats: ['@off'] } },
    ];
    const catchUp = { enabled: true, historyChats: [1], includeRouteChats: false, maxMessagesPerChat: 500 };
    expect(watchTargets({ routes, catchUp })).toEqual([{ ref: 1, resume: true }, { ref: '@x', resume: false }]);
    expect(watchTargets({ routes, catchUp: { ...catchUp, enabled: false } }).every((t) => !t.resume)).toBe(true);
  });

  test('a database from before history cursors is recognised once', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmcp-watch-'));
    try {
      const file = path.join(d, 'f.sqlite');
      const old = new Database(file, { create: true });
      old.exec('CREATE TABLE chat_cursor (chat_id TEXT PRIMARY KEY, last_msg_id INTEGER NOT NULL, updated_at INTEGER NOT NULL)');
      old.close();
      const upgraded = new ForwardStore(file);
      expect(upgraded.upgradedHistoryCursors).toBe(true);
      upgraded.close();
      const again = new ForwardStore(file);
      expect(again.upgradedHistoryCursors).toBe(false);
      again.close();
      expect(new ForwardStore(':memory:').upgradedHistoryCursors).toBe(false);

      const cfg = path.join(d, 'config.json');
      const write = (watch: object) =>
        fs.writeFileSync(cfg, JSON.stringify({ telegram: { apiId: 1, apiHash: 'h', storagePath: 's' }, mcp: { token: 't' }, watch }));
      write({});
      expect(loadDaemonConfig(cfg).watch).toEqual({ pollIntervalMs: 60_000, maxOpenChats: 5 });
      write({ maxOpenChats: 11 });
      expect(() => loadDaemonConfig(cfg)).toThrow(/maxOpenChats/);
      write({ pollIntervalMs: 100 });
      expect(() => loadDaemonConfig(cfg)).toThrow(/pollIntervalMs/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
