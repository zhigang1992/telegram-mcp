import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigError, loadDaemonConfig, parseRoutes, resolveMcpEndpoint } from '../src/config.js';
import { acquireSessionLock, isHolderAlive, LockHeldError, readLock } from '../src/lock.js';

const dirs: string[] = [];
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmcp-lock-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('session lock', () => {
  test('second holder is refused while the first is alive', () => {
    const p = path.join(tmp(), 'session.lock');
    const a = acquireSessionLock(p);
    expect(readLock(p)?.pid).toBe(process.pid);
    expect(isHolderAlive(readLock(p)!)).toBe(true);
    expect(() => acquireSessionLock(p)).toThrow(LockHeldError);
    a.release();
    expect(fs.existsSync(p)).toBe(false);
    acquireSessionLock(p).release();
  });

  test('stale lock from a dead process is replaced', () => {
    const p = path.join(tmp(), 'session.lock');
    fs.writeFileSync(p, JSON.stringify({ pid: 999_999_9, startedAt: 'x', command: 'old', psCommand: null }));
    const l = acquireSessionLock(p);
    expect(readLock(p)?.pid).toBe(process.pid);
    l.release();
  });

  test('a reused pid with a different command counts as stale', () => {
    expect(isHolderAlive({ pid: process.pid, startedAt: 'x', command: 'x', psCommand: 'definitely-not-this-process' })).toBe(false);
  });
});

describe('config', () => {
  test('loads, applies defaults, resolves relative paths and creates a token', () => {
    const d = tmp();
    const prevHome = process.env.TELEGRAM_MCP_HOME;
    process.env.TELEGRAM_MCP_HOME = d;
    try {
      const cfg = path.join(d, 'config.json');
      fs.writeFileSync(
        cfg,
        JSON.stringify({
          telegram: { apiId: 1, apiHash: 'h', storagePath: 'bot-data/session' },
          mcp: { port: 9999 },
          routes: [{ name: 'a', url: 'https://example.com/hook', filters: { chats: ['@x'], regex: 'foo' } }],
        }),
      );
      const c = loadDaemonConfig(cfg, { createToken: true });
      expect(c.telegram.storagePath).toBe(path.join(d, 'bot-data/session'));
      expect(c.mcp).toMatchObject({ host: '127.0.0.1', port: 9999 });
      expect(c.mcp.token).toMatch(/^[0-9a-f]{64}$/);
      expect(c.catchUp.enabled).toBe(true);
      expect(c.delivery.maxAttempts).toBe(0);
      expect(c.routes[0].filters?.regex).toEqual(['foo']);
      expect((fs.statSync(path.join(d, 'mcp-token')).mode & 0o777).toString(8)).toBe('600');
      // the stdio proxy finds the same endpoint and token without Telegram credentials
      expect(resolveMcpEndpoint(cfg)).toEqual({ url: 'http://127.0.0.1:9999/mcp', token: c.mcp.token });
    } finally {
      if (prevHome === undefined) delete process.env.TELEGRAM_MCP_HOME;
      else process.env.TELEGRAM_MCP_HOME = prevHome;
    }
  });

  test('rejects invalid routes with a useful message', () => {
    expect(() => parseRoutes([{ name: 'a', url: 'ftp://x' }])).toThrow(/valid http/);
    expect(() => parseRoutes([{ name: 'a', url: 'http://x' }, { name: 'a', url: 'http://y' }])).toThrow(/duplicate/);
    expect(() => parseRoutes([{ name: 'a', url: 'http://x', filters: { chatType: ['private'] } }])).toThrow(/not a known filter/);
    expect(() => parseRoutes([{ name: 'a', url: 'http://x', filters: { chatTypes: ['dm'] } }])).toThrow(ConfigError);
    expect(() => parseRoutes([{ name: 'a', url: 'http://x', filters: { regex: ['('] } }])).toThrow(/regex/);
    expect(() => parseRoutes([{ name: 'a', url: 'http://x', filters: { outgoing: 'yes' } }])).toThrow(/outgoing/);
  });
});
