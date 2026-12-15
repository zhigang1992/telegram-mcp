import type { TelegramClient } from '@mtcute/bun';
import { messageTools, handleMessageTools } from './message-tools.js';
import { dialogTools, handleDialogTools } from './dialog-tools.js';
import { callTools, handleCallTools } from './call-tools.js';
import { statusTools, handleStatusTools } from './status-tools.js';

export type ToolInfo = {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
  };
};

export type ToolContext = {
  /** Aborted when the client cancels the call, for example because it timed out. */
  signal?: AbortSignal;
  /** Files and directories that must never be sent. */
  privatePaths?: string[];
};

export function registerTools(): ToolInfo[] {
  return [
    ...messageTools,
    ...dialogTools,
    ...callTools,
    ...statusTools,
  ];
}

export async function handleToolCall(
  name: string,
  args: any,
  client: TelegramClient,
  context: ToolContext = {}
) {
  // Route to appropriate handler based on tool name prefix
  if (name.startsWith('messages_')) {
    return handleMessageTools(name, args, client, context);
  } else if (name.startsWith('dialogs_')) {
    return handleDialogTools(name, args, client);
  } else if (name === 'call_request') {
    return handleCallTools(name, args, client);
  } else if (name.startsWith('status_')) {
    return handleStatusTools(name, args, client);
  }

  throw new Error(`Unknown tool: ${name}`);
}
