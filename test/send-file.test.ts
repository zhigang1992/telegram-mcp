import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MemoryStorage, TelegramClient } from '@mtcute/bun';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadDaemonConfig, privatePaths } from '../src/config.js';
import { startHttpServer } from '../src/server/http-server.js';
import { createMcpServer } from '../src/server/mcp-server.js';
import { checkSendableFile, MAX_FILE_BYTES, MAX_PHOTO_BYTES } from '../src/tools/sendable-file.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'send-file-')));
const home = path.join(tmp, 'home');
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function write(rel: string, data: string | Buffer = 'content'): string {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
}

function link(target: string, rel: string): string {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.symlinkSync(target, p);
  return p;
}

describe('checkSendableFile', () => {
  let homedir: { mockRestore(): void };
  beforeAll(() => {
    homedir = spyOn(os, 'homedir').mockReturnValue(home);
  });
  afterAll(() => homedir.mockRestore());

  const check = (p: unknown, priv?: string[]) => () => checkSendableFile(p, MAX_FILE_BYTES, priv);

  test('accepts an ordinary file, also through a symlink, and keeps the given name', () => {
    const real = write('home/Desktop/report-1.pdf');
    expect(check(real)()).toEqual({ path: real, name: 'report-1.pdf', size: 7 });
    expect(check(link(real, 'home/latest.pdf'))()).toEqual({ path: real, name: 'latest.pdf', size: 7 });
    // Similar names that are not secrets.
    check(write('home/.sshfoo/environment.txt'))();
  });

  test('explains what is wrong with a path', () => {
    expect(check(undefined)).toThrow('must be an absolute path');
    expect(check('a.png')).toThrow('must be an absolute path');
    expect(check('~/a.png')).toThrow('must be an absolute path');
    expect(check(path.join(tmp, 'nope.png'))).toThrow('file not found');
    expect(check(tmp)).toThrow('is a directory');
    expect(check(write('empty.txt', ''))).toThrow('is empty');
    // /dev is refused by the blocklist  before the regular-file check runs.
    expect(check('/dev/null')).toThrow('refusing to send');
  });

  test('refuses /proc, /sys and /dev outright ', () => {
    expect(check('/dev/zero')).toThrow('refusing to send');
    if (process.platform === 'linux') {
      // /proc/self/environ carries API_HASH / TELEGRAM_MCP_TOKEN when env-borne.
      expect(check('/proc/self/environ')).toThrow('refusing to send');
    }
  });

  test('refuses hard links, which pass every path check ', () => {
    const real = write('home/Desktop/doc.txt');
    const hard = path.join(tmp, 'hardlink.txt');
    fs.linkSync(real, hard);
    expect(check(hard)).toThrow('multiple hard links');
    expect(check(real)).toThrow('multiple hard links');
  });

  test.each([
    'home/certs/server.pem',
    'home/vault.kdbx',
    'home/backup.p12',
    'home/secrets.json',
    'home/credentials.xml',
    'home/.bash_history',
    'home/.zsh_history',
    'home/Library/Application Support/Telegram Desktop/data.db',
  ])('refuses %s ', (rel) => {
    expect(check(write(rel))).toThrow('refusing to send');
  });

  test('refuses files over the limit', () => {
    const big = write('big.bin');
    fs.truncateSync(big, MAX_PHOTO_BYTES);
    expect(checkSendableFile(big, MAX_PHOTO_BYTES).size).toBe(MAX_PHOTO_BYTES);
    fs.truncateSync(big, MAX_PHOTO_BYTES + 1);
    expect(() => checkSendableFile(big, MAX_PHOTO_BYTES)).toThrow('too large');
    fs.truncateSync(big, MAX_FILE_BYTES + 1); // sparse
    expect(check(big)).toThrow('too large');
    fs.rmSync(big);
  });

  test.each([
    'home/.telegram-mcp/config.json',
    'home/.ssh/known_hosts',
    'home/.gnupg/pubring.kbx',
    'home/.aws/credentials',
    'home/.config/gh/hosts.yml',
    'home/.netrc',
    'home/Library/Keychains/x/data.db',
    'project/.env',
    'project/.env.local',
    'project/prod.env',
    'backup/login.keychain-db',
    'backup/id_ed25519',
  ])('refuses %s', (rel) => {
    const secret = write(rel);
    expect(check(secret)).toThrow('refusing to send');
    expect(check(path.join(tmp, 'project', '..', rel))).toThrow('refusing to send');
    expect(check(link(secret, `links/${rel.replaceAll('/', '_')}.txt`))).toThrow('refusing to send');
  });

  test('refuses a secret directory reached through a link, in either direction', () => {
    write('home/.ssh/config');
    expect(check(path.join(link(path.join(home, '.ssh'), 'links/dir'), 'config'))).toThrow('refusing to send');
    const dotfile = write('dotfiles/kube/config');
    link(path.dirname(dotfile), 'home/.kube');
    expect(check(path.join(home, '.kube/config'))).toThrow('refusing to send');
    expect(check(dotfile)).toThrow('refusing to send');
  });

  test("refuses the daemon's own files wherever the config puts them", () => {
    const cfg = write(
      'custom/settings.json',
      JSON.stringify({
        telegram: { apiId: 1, apiHash: 'h', storagePath: '../elsewhere/session' },
        mcp: { token: 't', tokenFile: 'tok' },
        dataDir: 'data',
        logFile: 'd.log',
      }),
    );
    const priv = privatePaths(loadDaemonConfig(cfg));
    const own = ['elsewhere/session', 'elsewhere/session-wal', 'custom/tok', 'custom/d.log', 'custom/data/forwarder.sqlite'];
    for (const p of [cfg, ...own.map((rel) => write(rel))]) expect(check(p, priv)).toThrow('refusing to send');
    check(write('elsewhere/picture.png'), priv)();
  });
});

describe('messages_sendFile', () => {
  // The real mtcute client and upload code; only the network call is replaced.
  const tg = new TelegramClient({ apiId: 1, apiHash: 'x', storage: new MemoryStorage(), disableUpdates: true });
  let calls: any[] = [];
  let failWith: Error | null = null;
  let hang: ((signal?: AbortSignal) => Promise<never>) | null = null;
  const base = (tg as any)._client ?? tg;
  const fakeCall = async (req: any, params?: { abortSignal?: AbortSignal }) => {
    calls.push(req);
    if (req._.startsWith('upload.')) return hang ? hang(params?.abortSignal) : true;
    if (req._ !== 'messages.sendMedia') throw new Error(`unexpected call ${req._}`);
    if (failWith) throw failWith;
    const self = { _: 'user', id: 1, self: true, firstName: 'Me', accessHash: undefined };
    const message = {
      _: 'message',
      id: 4711,
      out: true,
      peerId: { _: 'peerUser', userId: 1 },
      fromId: { _: 'peerUser', userId: 1 },
      date: 1_700_000_000,
      message: req.message,
    };
    return {
      _: 'updates',
      updates: [
        { _: 'updateMessageID', id: 4711, randomId: req.randomId },
        { _: 'updateNewMessage', message, pts: 1, ptsCount: 1 },
      ],
      users: [self],
      chats: [],
      date: 1_700_000_000,
      seq: 0,
    };
  };
  for (const c of new Set([tg, base])) Object.assign(c, { call: fakeCall, getPoolSize: async () => 1 });

  const http = startHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'tok',
    createServer: () => createMcpServer(tg, [path.join(tmp, 'private')]),
    status: () => ({}),
    health: () => ({ ok: true }),
    admin: { reload: () => ({}), resolveChats: async () => [] },
    log: () => {},
  });
  const direct = new Client({ name: 't', version: '0' });
  const relay = new Client({ name: 't', version: '0' });
  beforeAll(async () => {
    await tg.storage.self.store({ userId: 1, isBot: false, isPremium: false, usernames: [] });
    await direct.connect(
      new StreamableHTTPClientTransport(new URL(http.url), { requestInit: { headers: { Authorization: 'Bearer tok' } } }),
    );
    await relay.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(import.meta.dir, '..', 'src', 'main.ts')],
        env: { ...process.env, TELEGRAM_MCP_URL: http.url, TELEGRAM_MCP_TOKEN: 'tok', TELEGRAM_MCP_HOME: '/nonexistent' } as Record<string, string>,
        stderr: 'ignore',
      }),
    );
  });
  afterAll(async () => {
    await direct.close();
    await relay.close();
    await http.stop();
    await tg.destroy();
  });
  afterEach(() => {
    calls = [];
    failWith = null;
    hang = null;
  });

  const send = async (client: Client, args: Record<string, unknown>) => {
    const res: any = await client.callTool({ name: 'messages_sendFile', arguments: { chatId: 'me', ...args } });
    return { isError: res.isError, text: res.content[0].text as string };
  };
  const uploaded = () => Buffer.concat(calls.filter((c) => c._ === 'upload.saveFilePart').map((c) => Buffer.from(c.bytes)));

  for (const [name, client] of [['the daemon', direct], ['the stdio relay', relay]] as const) {
    test(`sends an image as an unchanged document through ${name}`, async () => {
      const res = await send(client, { filePath: write('shots/page.png', PNG), caption: 'the page', replyToMessageId: 12 });
      expect(res.isError).toBeUndefined();
      expect(JSON.parse(res.text)).toMatchObject({ success: true, message: { id: 4711, text: 'the page' } });
      const req = calls.at(-1);
      expect(req).toMatchObject({
        peer: { _: 'inputPeerSelf' },
        message: 'the page',
        replyTo: { replyToMsgId: 12 },
        media: {
          _: 'inputMediaUploadedDocument',
          forceFile: true,
          mimeType: 'image/png',
          attributes: [{ _: 'documentAttributeFilename', fileName: 'page.png' }],
        },
      });
      expect(req.media.file.name).toBe('page.png'); // not the local path
      expect(uploaded().equals(PNG)).toBe(true);
    });
  }

  test('sends a photo', async () => {
    const res = await send(direct, { filePath: write('shots/page.png', PNG), asPhoto: true });
    expect(JSON.parse(res.text).message.id).toBe(4711);
    expect(calls.at(-1)).toMatchObject({ message: '', media: { _: 'inputMediaUploadedPhoto', file: { name: 'page.png' } } });
    expect(uploaded().equals(PNG)).toBe(true);
  });

  test('uploads a file of several parts completely', async () => {
    const data = Buffer.alloc(700_000, 'abcdefg');
    await send(direct, { filePath: write('notes.txt', data) });
    expect(calls.at(-1).media).toMatchObject({ mimeType: 'text/plain', file: { parts: 6 } });
    const parts = calls.filter((c) => c._ === 'upload.saveFilePart').sort((a, b) => a.filePart - b.filePart);
    expect(Buffer.concat(parts.map((c) => Buffer.from(c.bytes))).equals(data)).toBe(true);
  });

  test('refused files never reach Telegram', async () => {
    const photo = write('huge.png');
    fs.truncateSync(photo, MAX_PHOTO_BYTES + 1);
    for (const [args, message] of [
      [{ filePath: write('private/session') }, 'refusing to send'],
      [{ filePath: write('project/.env') }, 'refusing to send'],
      [{ filePath: path.join(tmp, 'nope') }, 'file not found'],
      [{ filePath: photo, asPhoto: true }, 'too large'],
    ] as const) {
      const res = await send(relay, args);
      expect(res.isError).toBe(true);
      expect(res.text).toStartWith('Error sending file: ');
      expect(res.text).toContain(message);
    }
    expect(calls).toEqual([]);
  });

  test('suggests a document when Telegram rejects the photo', async () => {
    failWith = Object.assign(new Error('The photo dimensions are invalid'), { text: 'PHOTO_INVALID_DIMENSIONS' });
    const filePath = write('shots/long.png', PNG);
    expect((await send(direct, { filePath, asPhoto: true })).text).toBe(
      'Error sending file: The photo dimensions are invalid (try again without asPhoto)',
    );
  });

  test('a call cancelled during the upload, also through the relay, sends nothing', async () => {
    const cancel = new AbortController();
    const aborted = new Promise<void>((resolve) => {
      hang = (signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => {
            reject(signal.reason);
            resolve();
          });
          cancel.abort();
        });
    });
    const args = { chatId: 'me', filePath: write('shots/page.png', PNG) };
    const call = relay.callTool({ name: 'messages_sendFile', arguments: args }, undefined, { signal: cancel.signal });
    await expect(call).rejects.toThrow();
    await aborted;
    await Bun.sleep(50);
    expect(calls.map((c) => c._)).not.toContain('messages.sendMedia');
  });
});
