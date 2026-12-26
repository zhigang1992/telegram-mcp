import { afterAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { HealthStatus } from '../src/health.js';
import { startHttpServer } from '../src/server/http-server.js';
import { registerTools } from '../src/tools/index.js';

function fakeServer() {
  const s = new Server({ name: 'fake', version: '0' }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }],
  }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: JSON.stringify(req.params.arguments) }],
  }));
  return s;
}

let healthNow: HealthStatus = { ok: true };
const http = startHttpServer({
  host: '127.0.0.1',
  port: 0,
  token: 'secret-token',
  createServer: fakeServer,
  status: () => ({ ok: true }),
  health: () => healthNow,
  admin: { reload: () => ({ ok: true }), resolveChats: async (refs) => refs },
  log: () => {},
});
afterAll(() => http.stop());

async function connect(token: string) {
  const client = new Client({ name: 't', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(http.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}

describe('daemon MCP HTTP endpoint', () => {
  test('serves tools over Streamable HTTP with a bearer token', async () => {
    const c = await connect('secret-token');
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual(['echo']);
    const res = await c.callTool({ name: 'echo', arguments: { a: 1 } });
    expect((res.content as any)[0].text).toBe('{"a":1}');
    expect(http.sessionCount()).toBe(1);
    await c.close();
  });

  test('offers exactly these Telegram tools', () => {
    expect(registerTools().map((t) => t.name).sort()).toEqual([
      'call_request',
      'dialogs_getInfo',
      'dialogs_list',
      'messages_getHistory',
      'messages_getRecent',
      'messages_react',
      'messages_search',
      'messages_sendFile',
      'messages_sendText',
      'status_getCurrent',
      'status_listAvailable',
      'status_listCollectibles',
      'status_setEmoji',
    ]);
  });

  test('/health needs no token and reports an outage as 503', async () => {
    const url = http.url.replace('/mcp', '/health');
    expect((await fetch(url)).status).toBe(200);
    healthNow = { ok: false, reason: 'disconnected' };
    const res = await fetch(url);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, reason: 'disconnected' });
    healthNow = { ok: true };
  });

  test('admin endpoints need the token; routes cannot be changed through them', async () => {
    for (const p of ['/admin/reload', '/admin/resolve']) {
      expect((await fetch(http.url.replace('/mcp', p), { method: 'POST' })).status).toBe(401);
    }
    const headers = { Authorization: 'Bearer secret-token' };
    expect((await fetch(http.url.replace('/mcp', '/admin/webhook'), { method: 'POST', headers })).status).toBe(404);
    expect(registerTools().filter((t) => /webhook|route/i.test(t.name))).toEqual([]);
  });

  test('rejects a wrong token', async () => {
    await expect(connect('wrong')).rejects.toThrow();
    const r = await fetch(http.url.replace('/mcp', '/status'));
    expect(r.status).toBe(401);
  });

  test('unknown session id gets 404 (client reconnects)', async () => {
    const r = await fetch(http.url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-token',
        'mcp-session-id': 'nope',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(r.status).toBe(404);
  });
});
