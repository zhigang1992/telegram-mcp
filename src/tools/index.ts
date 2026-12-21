import type { TelegramClient } from '@mtcute/bun';
import { checkToolChatAuthz, type AuthzConfig } from '../authz.js';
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
  /** Authorization layer (trusted senders + per-tool chat allowlists). Absent = unrestricted. */
  authz?: AuthzConfig | null;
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
  // Chain-1 authz: refuse targets outside the per-tool chat allowlist before
  // any handler (and any network call) runs.
  if (context.authz?.toolChats) {
    const denial = checkToolChatAuthz(name, args, context.authz.toolChats);
    if (denial) {
      return {
        content: [{ type: 'text', text: `Error: ${denial}` }],
        isError: true,
      };
    }
  }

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
