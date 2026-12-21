import { describe, expect, test } from 'bun:test';
import { hostAllowed } from '../src/host-guard.js';
import { startHealthListener } from '../src/health.js';

describe('host-guard ', () => {
  test('configured host is accepted', () => {
    expect(hostAllowed('127.0.0.1:8420', '127.0.0.1')).toBe(true);
    expect(hostAllowed('192.168.1.47:9931', '192.168.1.47')).toBe(true);
    expect(hostAllowed('[::1]:8420', '::1')).toBe(true);
  });

  test('loopback Hosts are always accepted', () => {
    expect(hostAllowed('localhost:8420', '127.0.0.1')).toBe(true);
    expect(hostAllowed('127.0.0.5:1', '192.168.1.47')).toBe(true);
    expect(hostAllowed('[::1]:8420', '192.168.1.47')).toBe(true);
  });

  test('foreign Hosts (DNS-rebinding) are rejected', () => {
    expect(hostAllowed('evil.example.com', '127.0.0.1')).toBe(false);
    expect(hostAllowed('evil.example.com:8420', '192.168.1.47')).toBe(false);
    expect(hostAllowed(null, '127.0.0.1')).toBe(false);
    expect(hostAllowed('not a host', '127.0.0.1')).toBe(false);
  });

  test('wildcard binds accept the machine\u0027s own interface addresses', () => {
    // 127.0.0.1 is always a local interface address.
    expect(hostAllowed('127.0.0.1:8420', '0.0.0.0')).toBe(true);
    expect(hostAllowed('evil.example.com', '0.0.0.0')).toBe(false);
    expect(hostAllowed('example.com', '::')).toBe(false);
  });

  test('a live listener answers 403 to a rebinding Host header', async () => {
    const l = startHealthListener({ host: '127.0.0.1', port: 0, status: () => ({ ok: true }), log: () => {} });
    try {
      const base = `http://127.0.0.1:${l.port()}`;
      const ok = await fetch(`${base}/health`);
      expect(ok.status).toBe(200);
      const rebinding = await fetch(`${base}/health`, { headers: { host: 'evil.example.com' } });
      expect(rebinding.status).toBe(403);
    } finally {
      l.stop();
    }
  });
});
