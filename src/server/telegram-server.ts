import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ErrorCode,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { TelegramClient } from '@mtcute/bun';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as env from '../env.js';
import { registerTools, handleToolCall, setupMessageListener } from '../tools/index.js';

export class TelegramServer {
  private server: Server;
  private telegramClient: TelegramClient | null = null;
  private telegramReady: Promise<void> = Promise.resolve();

  constructor() {
    this.server = new Server(
      {
        name: 'telegram-mcp',
        version: '1.0.4',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupHandlers();
    this.setupErrorHandling();
  }

  private setupHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: registerTools(),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        await this.telegramReady;
      } catch (error) {
        throw new McpError(
          ErrorCode.InternalError,
          `Telegram client failed to start: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (!this.telegramClient) {
        throw new McpError(
          ErrorCode.InternalError,
          'Telegram client not initialized'
        );
      }

      return handleToolCall(request.params.name, request.params.arguments || {}, this.telegramClient);
    });
  }

  private setupErrorHandling() {
    process.on('SIGINT', async () => {
      await this.cleanup();
      process.exit(0);
    });

    process.on('SIGTERM', async () => {
      await this.cleanup();
      process.exit(0);
    });
  }

  private async cleanup() {
    if (this.telegramClient) {
      try {
        await this.telegramClient.disconnect();
      } catch (error) {
        console.error('Error while disconnecting from Telegram:', error);
      }
    }
    await this.server.close();
  }

  async start() {
    if (env.STORAGE_PATH === 'bot-data/session' && !fs.existsSync('bot-data')) {
      fs.mkdirSync('bot-data', { recursive: true });
    }
    const absoluteStoragePath = path.resolve(env.STORAGE_PATH);
    this.telegramClient = new TelegramClient({
      apiId: env.API_ID,
      apiHash: env.API_HASH,
      storage: env.STORAGE_PATH,
    });

    // A terminal on stdin means a person is running the server by hand,
    // usually to log in. Without one, stdin carries the MCP protocol: an
    // interactive login prompt there would read JSON-RPC messages as a phone
    // number and print to stdout, so refuse to prompt and report why instead.
    if (process.stdin.isTTY) {
      console.error(`\n=== Telegram MCP Setup ===`);
      console.error(`Storage path: ${absoluteStoragePath}`);
      console.error(`\nIf this is your first run, you'll need to authenticate with your phone number.`);
      console.error(`After authentication, use the storage path above in your MCP configuration.\n`);
      await this.connectTelegram(absoluteStoragePath, {});
      await this.server.connect(new StdioServerTransport());
      console.error('Telegram MCP server started');
      return;
    }

    const notLoggedIn = (): never => {
      throw new Error(
        `The Telegram session at ${absoluteStoragePath} is not logged in. ` +
          `Log in by running this server in a terminal with the same TELEGRAM_STORAGE_PATH, then restart the MCP client.`
      );
    };
    this.telegramReady = this.connectTelegram(absoluteStoragePath, {
      phone: notLoggedIn,
      code: notLoggedIn,
      password: notLoggedIn,
    });
    // Tool calls wait on telegramReady and return its error, so the client sees
    // the reason instead of a closed connection.
    this.telegramReady.catch(() => {});
    await this.server.connect(new StdioServerTransport());
    console.error('Telegram MCP server started');
  }

  private async connectTelegram(
    absoluteStoragePath: string,
    params: Parameters<TelegramClient['start']>[0]
  ) {
    try {
      const user = await this.telegramClient!.start(params);
      setupMessageListener(this.telegramClient!);
      console.error(`\nConnected to Telegram as ${user.username || user.id}`);
      console.error(`Storage path: ${absoluteStoragePath}`);
      console.error(`\nReady to accept MCP requests.`);
    } catch (error) {
      console.error('Failed to start Telegram client:', error);
      throw error;
    }
  }
}
