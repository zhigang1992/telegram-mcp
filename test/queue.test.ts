import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { compileRoutes, type CompiledRoute } from '../src/forward/filters.js';
import { computeBackoff, DeliveryQueue } from '../src/forward/queue.js';
import { ForwardStore, type DeliveryJob } from '../src/forward/store.js';
import { WebhookError } from '../src/forward/webhook.js';
import { makeMessage } from './helpers.js';

const policy = { baseDelayMs: 1_000, maxDelayMs: 60_000, maxAttempts: 0, concurrency: 2, pollIntervalMs: 10 };
const routes = compileRoutes([
  { name: 'a', url: 'http://a.test/', filters: {} },
  { name: 'b', url: 'http://b.test/', filters: {} },
]);
const byName = new Map(routes.map((r) => [r.name, r]));

function setup(send: (job: DeliveryJob, route: CompiledRoute) => Promise<void>, over: Partial<typeof policy> = {}, store = new ForwardStore(':memory:')) {
  let now = 1_000_000;
  const queue = new DeliveryQueue({
    store,
    resolveRoute: (n) => byName.get(n),
    send,
    policy: () => ({ ...policy, ...over }),
    now: () => now,
    random: () => 0.5, // no jitter
  });
  return { store, queue, advance: (ms: number) => (now += ms), now: () => now };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('backoff', () => {
  test('doubles per attempt and is capped', () => {
    const p = { baseDelayMs: 1000, maxDelayMs: 10_000, maxAttempts: 0 };
    const r = () => 0.5;
    expect([1, 2, 3, 4, 5, 10].map((a) => computeBackoff(a, p, r))).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000]);
  });
  test('jitter stays within ±20%', () => {
    const p = { baseDelayMs: 1000, maxDelayMs: 10_000, maxAttempts: 0 };
    expect(computeBackoff(1, p, () => 0)).toBe(800);
    expect(computeBackoff(1, p, () => 1)).toBe(1200);
  });
});

describe('delivery queue', () => {
  test('delivers every matched route and removes delivered jobs', async () => {
    const sent: string[] = [];
    const { store, queue } = setup(async (job) => {
      sent.push(`${job.route}:${job.messageKey}`);
    });
    store.recordMessage(makeMessage(), 'update', ['a', 'b'], 1_000_000);
    expect(await queue.runOnce()).toBe(2);
    expect(sent.sort()).toEqual(['a:-1001234567890:100', 'b:-1001234567890:100']);
    expect(store.counts().pending).toBe(0);
  });

  test('failures are retried with backoff until the webhook recovers', async () => {
    let up = false;
    const attempts: number[] = [];
    const { store, queue, advance } = setup(async (job) => {
      attempts.push(job.attempts);
      if (!up) throw new WebhookError('HTTP 503', 503);
    });
    store.recordMessage(makeMessage(), 'update', ['a'], 1_000_000);

    expect(await queue.runOnce()).toBe(1); // attempt 1 fails -> retry in 1000ms
    expect(await queue.runOnce()).toBe(0); // not due yet
    advance(999);
    expect(await queue.runOnce()).toBe(0);
    advance(1);
    expect(await queue.runOnce()).toBe(1); // attempt 2 fails -> retry in 2000ms
    advance(1999);
    expect(await queue.runOnce()).toBe(0);
    advance(1);
    up = true;
    expect(await queue.runOnce()).toBe(1);
    expect(attempts).toEqual([0, 1, 2]);
    expect(store.counts()).toMatchObject({ pending: 0, dead: 0 });
  });

  test('Retry-After extends the delay', async () => {
    const { store, queue, advance } = setup(async () => {
      throw new WebhookError('HTTP 429', 429, 30_000);
    });
    store.recordMessage(makeMessage(), 'update', ['a'], 1_000_000);
    await queue.runOnce();
    advance(29_999);
    expect(await queue.runOnce()).toBe(0);
    advance(1);
    expect(await queue.runOnce()).toBe(1);
  });

  test('maxAttempts > 0 marks the job dead; requeueDead brings it back', async () => {
    const { store, queue, advance } = setup(
      async () => {
        throw new Error('boom');
      },
      { maxAttempts: 2 },
    );
    store.recordMessage(makeMessage(), 'update', ['a'], 1_000_000);
    await queue.runOnce();
    advance(1_000);
    await queue.runOnce();
    expect(store.counts()).toMatchObject({ pending: 0, dead: 1 });
    advance(100_000);
    expect(await queue.runOnce()).toBe(0);
    expect(store.requeueDead(1_100_000)).toBe(1);
    expect(store.counts().pending).toBe(1);
  });

  test('a job for a removed route is kept as dead, not lost', async () => {
    const { store, queue } = setup(async () => {});
    store.recordMessage(makeMessage(), 'update', ['gone'], 1_000_000);
    await queue.runOnce();
    expect(store.counts()).toMatchObject({ pending: 0, dead: 1 });
  });

  test('pending jobs survive a restart and are delivered afterwards', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmcp-queue-'));
    dirs.push(d);
    const file = path.join(d, 'q.sqlite');

    const s1 = new ForwardStore(file);
    const first = setup(async () => {
      throw new WebhookError('request failed: ECONNREFUSED', null);
    }, {}, s1);
    s1.recordMessage(makeMessage({ id: 1 }), 'update', ['a'], 1_000_000);
    s1.recordMessage(makeMessage({ id: 2 }), 'update', ['a'], 1_000_000);
    await first.queue.runOnce();
    s1.close();

    const delivered: number[] = [];
    const s2 = new ForwardStore(file);
    const second = setup(async (job) => {
      delivered.push(job.payload.id);
    }, {}, s2);
    second.advance(10_000);
    expect(await second.queue.runOnce()).toBe(2);
    expect(delivered.sort()).toEqual([1, 2]);
    expect(s2.counts().pending).toBe(0);
    s2.close();
  });

  test('background worker drains newly enqueued jobs after kick()', async () => {
    const sent: number[] = [];
    const store = new ForwardStore(':memory:');
    const queue = new DeliveryQueue({
      store,
      resolveRoute: (n) => byName.get(n),
      send: async (job) => {
        sent.push(job.payload.id);
      },
      policy: () => policy,
    });
    queue.start();
    store.recordMessage(makeMessage({ id: 3 }), 'update', ['a']);
    queue.kick();
    for (let i = 0; i < 50 && sent.length === 0; i++) await Bun.sleep(10);
    await queue.stop();
    expect(sent).toEqual([3]);
  });
});
