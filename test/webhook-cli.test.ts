import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadDaemonConfig } from '../src/config.js';
import { startHttpServer } from '../src/server/http-server.js';
import { runWebhookCli } from '../src/webhook-cli.js';

const ENV = ['TELEGRAM_MCP_HOME', 'TELEGRAM_MCP_CONFIG', 'TELEGRAM_MCP_URL', 'TELEGRAM_MCP_TOKEN'];
const saved = new Map(ENV.map((k) => [k, process.env[k]]));
let dir: string;
let cfg: string;
let cleanup: Array<() => unknown>;

const base = {
  telegram: { apiId: 1, apiHash: 'h', storagePath: 's', futureOption: [1] },
  mcp: { port: 1, token: 'tok' }, // nothing listens on port 1
  somethingUnknown: { keep: true },
  routes: [{ name: 'old', url: 'https://old.test/hook', filters: { keywords: ['x'] } }],
};
const write = (c: object) => fs.writeFileSync(cfg, JSON.stringify(c), { mode: 0o600 });
const read = () => JSON.parse(fs.readFileSync(cfg, 'utf8'));

beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmcp-cli-'));
  process.env.TELEGRAM_MCP_HOME = dir;
  cfg = path.join(dir, 'config.json');
  write(base);
  cleanup = [];
});
afterEach(async () => {
  for (const f of cleanup) await f();
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function run(args: string[], stdin = '') {
  const lines: string[] = [];
  const push = (l: string) => void lines.push(l);
  const code = await runWebhookCli(args, undefined, { out: push, err: push, readStdin: () => stdin });
  return { code, output: lines.join('\n') };
}

/** A stand-in for the daemon's HTTP server that really loads the config file. */
function startDaemon(over: { configPath?: string; reload?: () => { ok: boolean; error?: string } } = {}) {
  const loaded: string[][] = [];
  const http = startHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'tok',
    createServer: () => {
      throw new Error('unused');
    },
    status: () => ({}),
    health: () => ({ ok: true }),
    admin: {
      reload: () => {
        const result = over.reload?.() ?? { ok: true };
        loaded.push(loadDaemonConfig(cfg).routes.map((r) => r.name));
        return { ...result, configPath: over.configPath ?? fs.realpathSync(cfg) };
      },
      resolveChats: async (refs) =>
        refs.map((ref) => (ref.includes('typo') ? { ref, error: 'USERNAME_NOT_OCCUPIED' } : { ref, id: -1001, title: 'Ops Team', type: 'supergroup' })),
    },
    log: () => {},
  });
  cleanup.push(() => http.stop());
  write({ ...base, mcp: { port: Number(new URL(http.url).port), token: 'tok' } });
  return { loaded };
}

const add = ['add', '--name', 'ops', '--url', 'https://new.test/hook'];

describe('webhook add', () => {
  test('maps every flag to its filter and keeps the rest of the file', async () => {
    const res = await run([
      ...add,
      ...['--chat', '@ops_team', '--chat', '-1001234567890', '--exclude-chat', '5', '--chat-type', 'supergroup', '--chat-type=channel'],
      ...['--sender', '42', '--exclude-sender', '@bot', '--keyword', 'alert', '--keyword', 'down', '--exclude-keyword', 'test'],
      ...['--regex', '^a=b$', '--regex-flags', 'im', '--outgoing', 'include', '--no-media', '--include-service', '--disabled'],
      ...['--secret-file', '-', '--header', 'X-A: 1:2'],
    ], 's3cret\n');
    expect(res.code).toBe(0);
    expect(read()).toEqual({
      ...base,
      routes: [
        ...base.routes,
        {
          name: 'ops',
          url: 'https://new.test/hook',
          enabled: false,
          secret: 's3cret',
          headers: { 'X-A': '1:2' },
          filters: {
            chats: ['@ops_team', -1001234567890],
            excludeChats: [5],
            chatTypes: ['supergroup', 'channel'],
            senders: [42],
            excludeSenders: ['@bot'],
            keywords: ['alert', 'down'],
            excludeKeywords: ['test'],
            regex: ['^a=b$'],
            regexFlags: 'im',
            outgoing: 'include',
            hasMedia: false,
            includeService: true,
          },
        },
      ],
    });
    expect(fs.statSync(cfg).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(res.output).toContain('applies when the daemon next starts');
    expect(res.output).not.toContain('s3cret');
  });

  test('invalid input leaves the file untouched', async () => {
    const before = fs.readFileSync(cfg, 'utf8');
    const cases: Array<[string[], RegExp]> = [
      [[...add, '--regex', '('], /regex/],
      [['add', '--name', 'old', '--url', 'https://x.test'], /already exists/],
      [['add', '--name', 'n', '--url', 'ftp://x.test'], /http/],
      [['add', '--name', 'n'], /--url is required/],
      [[...add, '--chat-type', 'dm'], /unknown type/],
      [[...add, '--outgoing', 'yes'], /outgoing/],
      [[...add, '--chats', '@a'], /unknown option --chats/],
      [[...add, '--chat'], /needs a value/],
      [[...add, '--media', '--no-media'], /either/],
      [[...add, '--secret-file', '-'], /secret is empty/],
      [[...add, '--secret-file', '-', '--header-file', '-'], /only one option/],
      [[...add, 'stray'], /unexpected argument/],
    ];
    for (const [args, message] of cases) {
      const res = await run(args, args.includes('--header-file') ? 'x' : '');
      expect(res.code).not.toBe(0);
      expect(res.output).toMatch(message);
      expect(fs.readFileSync(cfg, 'utf8')).toBe(before);
    }
    const bad = await run([...add, '--header', 'token-without-colon']);
    expect(bad.code).toBe(1);
    expect(bad.output).not.toContain('token-without-colon');
  });

  test('a config that is not valid JSON is reported, not replaced', async () => {
    fs.writeFileSync(cfg, '{ broken');
    expect((await run(add)).code).toBe(1);
    expect(fs.readFileSync(cfg, 'utf8')).toBe('{ broken');
  });

  test('with a running daemon: prints chat titles and confirms the route was loaded', async () => {
    const daemon = startDaemon();
    const res = await run([...add, '--chat', '@ops_team']);
    expect(res.output).toContain('@ops_team: "Ops Team" (supergroup, -1001)');
    expect(res.output).toContain('The running daemon has loaded it.');
    expect(res.code).toBe(0);
    expect(daemon.loaded).toEqual([['old', 'ops']]);
  });

  test('a chat Telegram does not know is refused unless --no-check is given', async () => {
    const daemon = startDaemon();
    const res = await run([...add, '--chat', '@typo']);
    expect(res.code).toBe(1);
    expect(res.output).toContain('@typo: not found');
    expect(read().routes).toHaveLength(1);
    expect(daemon.loaded).toEqual([]);
    expect((await run([...add, '--chat', '@typo', '--no-check'])).code).toBe(0);
    expect(read().routes).toHaveLength(2);
  });

  test('fails if the daemon rejects the config or uses another file', async () => {
    startDaemon({ reload: () => ({ ok: false, error: 'bad telegram section' }) });
    const rejected = await run(add);
    expect([rejected.code, rejected.output]).toEqual([1, expect.stringContaining('bad telegram section')]);
    startDaemon({ configPath: '/elsewhere/config.json' });
    const other = await run(add);
    expect([other.code, other.output]).toEqual([1, expect.stringContaining('/elsewhere/config.json')]);
  });

  test('concurrent commands from separate processes all survive', async () => {
    const main = path.join(import.meta.dir, '..', 'src', 'main.ts');
    const codes = await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        const p = Bun.spawn([process.execPath, main, 'webhook', 'add', '--name', `r${i}`, '--url', 'https://c.test/'], {
          env: { ...process.env },
          stdout: 'ignore',
          stderr: 'ignore',
        });
        return p.exited;
      }),
    );
    expect(codes).toEqual(Array(8).fill(0));
    expect(read().routes.map((r: any) => r.name).sort()).toEqual(['old', ...Array.from({ length: 8 }, (_, i) => `r${i}`)]);
  }, 30_000);

  test('a symlinked config stays a symlink', async () => {
    const real = path.join(dir, 'real.json');
    fs.renameSync(cfg, real);
    fs.symlinkSync(real, cfg);
    expect((await run(add)).code).toBe(0);
    expect(fs.lstatSync(cfg).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8')).routes).toHaveLength(2);
  });
});

describe('webhook list, remove, enable, disable', () => {
  test('list hides secrets, header values and URL credentials', async () => {
    write({
      ...base,
      routes: [{ name: 'a', url: 'https://u:pw@x.test/p?token=qqq', secret: 'sss', headers: { Authorization: 'Bearer hhh' }, enabled: false }],
    });
    const { code, output } = await run(['list']);
    expect(code).toBe(0);
    expect(output).toContain('a (disabled)');
    expect(output).toContain('https://***@x.test/p?token=***');
    expect(output).toContain('Authorization: (hidden)');
    for (const s of ['pw', 'qqq', 'sss', 'hhh']) expect(output).not.toContain(s);
  });

  test('disable, enable and remove change only the named route', async () => {
    expect((await run(['disable', 'old'])).code).toBe(0);
    expect(read().routes[0]).toEqual({ ...base.routes[0], enabled: false });
    expect((await run(['disable', 'old'])).output).toContain('already disabled');
    await run(['enable', 'old']);
    expect(read().routes[0].enabled).toBe(true);
    const missing = await run(['remove', 'nope']);
    expect([missing.code, missing.output]).toEqual([1, expect.stringContaining('routes: old')]);
    expect((await run(['remove', 'old'])).code).toBe(0);
    expect(read()).toEqual({ ...base, routes: [] });
  });

  test('usage errors', async () => {
    expect((await run([])).code).toBe(64);
    expect((await run(['--help'])).code).toBe(0);
    expect((await run(['frobnicate', 'x'])).code).toBe(64);
    expect((await run(['remove'])).code).toBe(64);
    expect((await run(['remove', 'old', '--chat', 'x'])).code).toBe(64);
  });
});

describe('webhook test', () => {
  test('sends a marked, signed sample, also for a non-ASCII route name, and reports failures', async () => {
    const got: Array<{ headers: Headers; body: any }> = [];
    let status = 200;
    const hook = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        got.push({ headers: req.headers, body: await req.json() });
        return new Response('', { status });
      },
    });
    cleanup.push(() => hook.stop(true));
    write({ ...base, routes: [{ name: '运维', url: `http://127.0.0.1:${hook.port}/h`, secret: 's' }] });
    expect((await run(['test', '运维'])).code).toBe(0);
    expect(got[0].body).toMatchObject({ event: 'webhook.test', test: true, route: '运维' });
    expect(got[0].body.message.text).toContain('Not a real Telegram message');
    expect(got[0].headers.get('x-telegram-mcp-signature')).toStartWith('sha256=');
    expect(decodeURIComponent(got[0].headers.get('x-telegram-mcp-route')!)).toBe('运维');
    status = 500;
    const bad = await run(['test', '运维']);
    expect([bad.code, bad.output]).toEqual([1, expect.stringContaining('HTTP 500')]);
  });
});
