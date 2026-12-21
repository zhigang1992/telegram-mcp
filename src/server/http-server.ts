import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { healthResponse, type HealthStatus } from '../health.js';
import { hostAllowed } from '../host-guard.js';
import type { LogFn } from '../logger.js';

interface Session {
  transport: WebStandardStreamableHTTPServerTransport;
  server: Server;
  lastSeen: number;
}

export interface HttpServerOptions {
  host: string;
  port: number;
  token: string;
  createServer: () => Server;
  status: () => unknown;
  health: () => HealthStatus;
  /**
   * Used by the `webhook` commands. There is deliberately no way to add or
   * change routes here or through MCP: that takes write access to the config
   * file, so an agent misled by a Telegram message cannot do it with a tool.
   */
  admin: {
    reload: () => unknown;
    resolveChats: (refs: string[]) => Promise<unknown>;
  };
  log: LogFn;
  /** Sessions idle longer than this are closed. Clients reconnect transparently. */
  sessionIdleMs?: number;
}

function tokenMatches(expected: string, header: string | null): boolean {
  if (!header) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function jsonRpcError(status: number, code: number, message: string) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Local Streamable HTTP MCP endpoint (POST/GET/DELETE /mcp). Every request
 * needs `Authorization: Bearer <token>`. Each MCP session gets its own Server
 * instance; all of them share the daemon's single Telegram client.
 */
export function startHttpServer(opts: HttpServerOptions) {
  const sessions = new Map<string, Session>();
  const idleMs = opts.sessionIdleMs ?? 24 * 60 * 60 * 1000;

  const closeSession = async (id: string) => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    await s.server.close().catch(() => {});
  };

  const gc = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, s] of sessions) if (s.lastSeen < cutoff) void closeSession(id);
  }, 60_000);

  const httpServer = Bun.serve({
    hostname: opts.host,
    port: opts.port,
    // Tool calls such as call_request or a media download can hold a request open for minutes.
    idleTimeout: 0,
    async fetch(req) {
      // reject Host headers that are not ours (DNS-rebinding surface).
      if (!hostAllowed(req.headers.get('host'), opts.host)) {
        return new Response('Forbidden', { status: 403 });
      }
      const url = new URL(req.url);
      if (url.pathname === '/health') {
        return healthResponse(opts.health());
      }
      if (!tokenMatches(opts.token, req.headers.get('authorization'))) {
        return jsonRpcError(401, -32001, 'Unauthorized');
      }
      if (url.pathname === '/status') {
        return Response.json(opts.status());
      }
      if (url.pathname === '/admin/reload' && req.method === 'POST') {
        return Response.json(opts.admin.reload());
      }
      if (url.pathname === '/admin/resolve' && req.method === 'POST') {
        const body: any = await req.json().catch(() => null);
        if (!Array.isArray(body?.chats)) return Response.json({ error: 'chats must be an array' }, { status: 400 });
        return Response.json({ chats: await opts.admin.resolveChats(body.chats.map(String)) });
      }
      if (url.pathname !== '/mcp') {
        return new Response('Not found', { status: 404 });
      }

      const sessionId = req.headers.get('mcp-session-id');
      if (sessionId) {
        const s = sessions.get(sessionId);
        if (!s) return jsonRpcError(404, -32001, 'Session not found');
        s.lastSeen = Date.now();
        return s.transport.handleRequest(req);
      }
      if (req.method !== 'POST') {
        return jsonRpcError(400, -32000, 'Bad Request: missing mcp-session-id');
      }

      const server = opts.createServer();
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, server, lastSeen: Date.now() });
          opts.log('info', `MCP session ${id} opened (${sessions.size} active)`);
        },
        onsessionclosed: (id) => {
          void closeSession(id);
          opts.log('info', `MCP session ${id} closed`);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      const res = await transport.handleRequest(req);
      if (!transport.sessionId) {
        // Not an initialize request; nothing to keep.
        void server.close().catch(() => {});
      }
      return res;
    },
  });

  return {
    url: `http://${opts.host}:${httpServer.port}/mcp`,
    sessionCount: () => sessions.size,
    async stop() {
      clearInterval(gc);
      for (const id of [...sessions.keys()]) await closeSession(id);
      httpServer.stop(true);
    },
  };
}
