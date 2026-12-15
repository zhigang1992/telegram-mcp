import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { resolveMcpEndpoint } from './config.js';
import { SERVER_NAME, SERVER_VERSION } from './server/mcp-server.js';
import { registerTools } from './tools/index.js';

/** Generous, because call_request rings for up to 60 s and media downloads can take minutes. */
const CALL_TIMEOUT_MS = 330_000;

/**
 * Thin stdio MCP server that forwards every request to the daemon's HTTP
 * endpoint. It never opens a Telegram connection itself. It connects lazily
 * and reconnects when the daemon restarts.
 */
export async function runStdioProxy() {
  const log = (msg: string) => process.stderr.write(`[telegram-mcp stdio] ${msg}\n`);
  let upstream: Client | null = null;
  let connecting: Promise<Client> | null = null;

  const connect = async (): Promise<Client> => {
    // Re-read each time so a token rotated by the daemon is picked up.
    const { url, token } = resolveMcpEndpoint();
    if (!token) {
      throw new Error(
        'no daemon token found. Start the daemon ("telegram-mcp daemon") or set TELEGRAM_MCP_TOKEN / TELEGRAM_MCP_URL.',
      );
    }
    const client = new Client({ name: 'telegram-mcp-stdio-proxy', version: SERVER_VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
    } catch (e: any) {
      await client.close().catch(() => {});
      throw new Error(`telegram-mcp daemon is not reachable at ${url}: ${e?.message ?? e}`);
    }
    client.onclose = () => {
      if (upstream === client) upstream = null;
    };
    return client;
  };

  const getUpstream = async () => {
    if (upstream) return upstream;
    if (!connecting) {
      connecting = connect().finally(() => {
        connecting = null;
      });
    }
    upstream = await connecting;
    return upstream;
  };

  const reset = async () => {
    const c = upstream;
    upstream = null;
    await c?.close().catch(() => {});
  };

  /** Retry once when the daemon forgot our session (restart) or was briefly down. */
  const withUpstream = async <T>(fn: (c: Client) => Promise<T>): Promise<T> => {
    try {
      return await fn(await getUpstream());
    } catch (e: any) {
      const sessionLost = e instanceof StreamableHTTPError && (e.code === 404 || e.code === 400);
      const refused = /ECONNREFUSED|Unable to connect|ConnectionRefused/i.test(String(e?.message ?? e) + String(e?.code ?? ''));
      if (!sessionLost && !refused) throw e;
      log(`daemon session lost (${e?.message ?? e}); reconnecting`);
      await reset();
      return await fn(await getUpstream());
    }
  };

  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });

  // Requests still running; on stdin EOF we answer them before exiting.
  let inFlight = 0;
  let stdinClosed = false;
  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    inFlight++;
    try {
      return await fn();
    } finally {
      inFlight--;
      if (stdinClosed && inFlight === 0) setTimeout(() => void shutdown(), 50);
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, () => track(async () => {
    try {
      return await withUpstream((c) => c.listTools());
    } catch (e: any) {
      // Tool definitions are static; list them even if the daemon is down so clients can start.
      log(`listTools from daemon failed, using local definitions: ${e?.message ?? e}`);
      return { tools: registerTools() };
    }
  }));

  server.setRequestHandler(CallToolRequestSchema, (request, { signal }) => track(async () => {
    try {
      return await withUpstream((c) =>
        c.callTool(request.params, undefined, { signal, timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true }),
      );
    } catch (e: any) {
      return {
        content: [{ type: 'text', text: `Error: ${e?.message ?? e}` }],
        isError: true,
      };
    }
  }));

  const shutdown = async () => {
    await reset();
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  const onEof = () => {
    stdinClosed = true;
    // Give the transport a moment to dispatch requests that were already read.
    setTimeout(() => {
      if (inFlight === 0) void shutdown();
    }, 200);
  };
  process.stdin.on('end', onEof);
  process.stdin.on('close', onEof);

  await server.connect(new StdioServerTransport());
  log(`ready; forwarding to ${resolveMcpEndpoint().url}`);
}
