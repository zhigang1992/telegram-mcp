import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadDaemonConfig } from '../src/config.js';
import { type HealthStatus, HealthMonitor, startHealthListener } from '../src/health.js';

function setup(probe: () => Promise<unknown> = async () => {}) {
  let now = 0;
  const state = { probe };
  const monitor = new HealthMonitor({ probe: () => state.probe(), log: () => {}, now: () => now, graceMs: 60_000, probeTimeoutMs: 20 });
  return { monitor, state, advance: (ms: number) => void (now += ms) };
}
const rpcError = (code: number) => async () => {
  throw Object.assign(new Error('rpc'), { code });
};

describe('health monitor', () => {
  test('a short reconnect does not flap, a long one is an outage, and it recovers', () => {
    const { monitor, advance } = setup();
    monitor.onConnectionState('connecting');
    advance(59_000);
    monitor.onConnectionState('connecting'); // further attempts do not restart the clock
    expect(monitor.status()).toEqual({ ok: true });
    advance(1_000);
    expect(monitor.status()).toEqual({ ok: false, reason: 'disconnected' });
    monitor.onConnectionState('connected');
    expect(monitor.status()).toEqual({ ok: true });
  });

  test('a dead connection that still looks connected is found by the probe', async () => {
    const { monitor, state } = setup(() => new Promise(() => {})); // never answers
    monitor.onConnectionState('connected');
    await monitor.check();
    expect(monitor.status()).toEqual({ ok: true }); // one failure is tolerated
    await monitor.check();
    expect(monitor.status()).toEqual({ ok: false, reason: 'no_response' });
    state.probe = async () => {};
    await monitor.check();
    expect(monitor.status()).toEqual({ ok: true });
  });

  test('a logged-out session is reported at once; a flood wait is not an outage', async () => {
    const { monitor, state } = setup(rpcError(401));
    await monitor.check();
    expect(monitor.status()).toEqual({ ok: false, reason: 'unauthorized' });
    state.probe = rpcError(420);
    await monitor.check();
    await monitor.check();
    expect(monitor.status()).toEqual({ ok: true });
  });

  test('asking for the status never calls Telegram', () => {
    let calls = 0;
    const { monitor } = setup(async () => calls++);
    for (let i = 0; i < 10; i++) monitor.status();
    expect(calls).toBe(0);
  });

  test('probes in the background until stopped', async () => {
    let calls = 0;
    const monitor = new HealthMonitor({ probe: async () => calls++, log: () => {}, probeIntervalMs: 5 });
    monitor.start();
    for (let i = 0; i < 100 && calls < 2; i++) await Bun.sleep(5);
    monitor.stop();
    await Bun.sleep(10);
    const after = calls;
    await Bun.sleep(30);
    expect(after).toBeGreaterThanOrEqual(2);
    expect(calls).toBe(after);
  });
});

describe('health-only listener', () => {
  test('serves /health without a token and nothing else', async () => {
    let status: HealthStatus = { ok: true };
    const l = startHealthListener({ host: '127.0.0.1', port: 0, status: () => status, log: () => {} });
    const base = `http://127.0.0.1:${l.port()}`;
    try {
      const ok = await fetch(`${base}/health`);
      expect([ok.status, await ok.json()]).toEqual([200, { ok: true }]);
      status = { ok: false, reason: 'no_response' };
      const bad = await fetch(`${base}/health`);
      expect([bad.status, await bad.json()]).toEqual([503, { ok: false, reason: 'no_response' }]);
      for (const p of ['/', '/mcp', '/status', '/admin/reload']) expect((await fetch(base + p)).status).toBe(404);
      expect((await fetch(`${base}/health`, { method: 'POST' })).status).toBe(404);
    } finally {
      l.stop();
    }
  });

  test('keeps trying when the address is not available yet', async () => {
    const blocker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
    const l = startHealthListener({ host: '127.0.0.1', port: blocker.port!, status: () => ({ ok: true }), log: () => {}, retryMs: 10 });
    try {
      expect(l.port()).toBeNull();
      await blocker.stop(true);
      for (let i = 0; i < 100 && l.port() === null; i++) await Bun.sleep(10);
      expect(l.port()).not.toBeNull();
    } finally {
      l.stop();
    }
  });

  test('is off by default and needs host and port', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmcp-health-'));
    const cfg = path.join(d, 'config.json');
    const load = (extra: object) => {
      fs.writeFileSync(cfg, JSON.stringify({ telegram: { apiId: 1, apiHash: 'h', storagePath: 's' }, mcp: { token: 't' }, ...extra }));
      return loadDaemonConfig(cfg).health;
    };
    try {
      expect(load({})).toBeNull();
      expect(load({ health: { host: '192.168.1.2', port: 7788 } })).toEqual({ host: '192.168.1.2', port: 7788 });
      expect(() => load({ health: { port: 7788 } })).toThrow(/host and port/);
      expect(() => load({ health: { host: 'x', port: 70000 } })).toThrow(/valid port/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
