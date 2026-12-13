import { describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import * as path from 'node:path';
import { startHttpServer } from '../src/server/http-server.js';

function fakeServer(tag: string) {
  return () => {
    const s = new Server({ name: 'fake', version: '0' }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }],
    }));
    s.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: tag }] }));
    return s;
  };
}

const start = (port: number, tag: string) =>
  startHttpServer({
    host: '127.0.0.1',
    port,
    token: 'tok',
    createServer: fakeServer(tag),
    status: () => ({}),
    health: () => ({ ok: true }),
    admin: { reload: () => ({}), resolveChats: async () => [] },
    log: () => {},
  });

describe('stdio proxy', () => {
  test('forwards to the daemon and reconnects after a daemon restart', async () => {
    let daemon = start(0, 'first');
    const port = Number(new URL(daemon.url).port);

    const client = new Client({ name: 't', version: '0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(import.meta.dir, '..', 'src', 'main.ts')],
        env: { ...process.env, TELEGRAM_MCP_URL: daemon.url, TELEGRAM_MCP_TOKEN: 'tok', TELEGRAM_MCP_HOME: '/nonexistent' } as Record<string, string>,
        stderr: 'ignore',
      }),
    );
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['echo']);
      expect(((await client.callTool({ name: 'echo', arguments: {} })).content as any)[0].text).toBe('first');

      // Daemon restarts: old MCP session ids are gone.
      await daemon.stop();
      daemon = start(port, 'second');
      expect(((await client.callTool({ name: 'echo', arguments: {} })).content as any)[0].text).toBe('second');

      // Daemon down: the tool call returns an error result instead of hanging.
      await daemon.stop();
      const down = await client.callTool({ name: 'echo', arguments: {} });
      expect(down.isError).toBe(true);
    } finally {
      await client.close();
      await daemon.stop().catch(() => {});
    }
  }, 20_000);
});
