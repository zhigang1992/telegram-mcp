import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { TelegramClient } from '@mtcute/bun';
import { handleToolCall, registerTools } from '../tools/index.js';

export const SERVER_NAME = 'telegram-mcp';
export const SERVER_VERSION = '1.2.1';

/** An MCP server exposing the Telegram tools, backed by the daemon's shared client. */
export function createMcpServer(client: TelegramClient, privatePaths: string[] = []): Server {
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: registerTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) =>
    handleToolCall(request.params.name, request.params.arguments || {}, client, { signal, privatePaths }),
  );
  return server;
}
