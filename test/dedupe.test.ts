import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { compileRoutes } from '../src/forward/filters.js';
import { Forwarder } from '../src/forward/forwarder.js';
import { ForwardStore } from '../src/forward/store.js';
import { makeMessage } from './helpers.js';

const routes = compileRoutes([
  { name: 'a', url: 'http://a.test/', filters: {} },
  { name: 'b', url: 'http://b.test/', filters: { keywords: ['urgent'] } },
]);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpDb() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmcp-test-'));
  dirs.push(d);
  return path.join(d, 'forwarder.sqlite');
}

describe('dedupe by chatId:msgId', () => {
  test('the same message is processed once, whatever the source', () => {
    const store = new ForwardStore(':memory:');
    let kicks = 0;
    const fw = new Forwarder(store, { kick: () => kicks++ }, () => routes);
    const m = makeMessage({ text: 'urgent: disk full' });
    expect(fw.ingest(m, 'update')).toEqual({ duplicate: false, routes: ['a', 'b'] });
    expect(fw.ingest(m, 'history')).toEqual({ duplicate: true, routes: [] });
    expect(fw.ingest({ ...m }, 'update').duplicate).toBe(true);
    expect(store.counts().pending).toBe(2);
    expect(kicks).toBe(1);
  });

  test('same message id in another chat is a different message', () => {
    const store = new ForwardStore(':memory:');
    const fw = new Forwarder(store, null, () => routes);
    expect(fw.ingest(makeMessage({ id: 5 }), 'update').duplicate).toBe(false);
    expect(fw.ingest(makeMessage({ id: 5, chat: { id: 777 } }), 'update').duplicate).toBe(false);
  });

  test('unmatched messages are still recorded (and advance the chat cursor)', () => {
    const store = new ForwardStore(':memory:');
    const fw = new Forwarder(store, null, () => []);
    expect(fw.ingest(makeMessage({ id: 9 }), 'update')).toEqual({ duplicate: false, routes: [] });
    expect(fw.ingest(makeMessage({ id: 7 }), 'update').duplicate).toBe(false);
    expect(store.getCursor(-1001234567890)).toBe(9);
    expect(fw.ingest(makeMessage({ id: 9 }), 'history').duplicate).toBe(true);
  });

  test('dedupe state survives a restart', () => {
    const file = tmpDb();
    const s1 = new ForwardStore(file);
    new Forwarder(s1, null, () => routes).ingest(makeMessage(), 'update');
    s1.close();
    const s2 = new ForwardStore(file);
    expect(new Forwarder(s2, null, () => routes).ingest(makeMessage(), 'history').duplicate).toBe(true);
    expect(s2.counts().pending).toBe(1);
    expect(s2.allCursors().get('-1001234567890')).toBe(100);
    s2.close();
  });

  test('pruning forgets old entries only', () => {
    const store = new ForwardStore(':memory:');
    store.recordMessage(makeMessage({ id: 1 }), 'update', [], 1_000);
    store.recordMessage(makeMessage({ id: 2 }), 'update', [], 5_000);
    expect(store.pruneSeen(2_000)).toBe(1);
    expect(store.hasSeen('-1001234567890:1')).toBe(false);
    expect(store.hasSeen('-1001234567890:2')).toBe(true);
  });
});
