/**
 * Tool-call authorization layer.
 *
 * Two hard boundaries between attacker-influenced content and Telegram actions:
 *
 * 1. `trustedUserIds` — content authored by these Telegram user ids is trusted;
 *    everything else (unknown users, bots, channels) is untrusted data. The
 *    `trusted` flag is stamped on forwarded webhook payloads and on tool results,
 *    so the agent can tell owner instructions apart from injected text.
 *
 * 2. `toolChats` — per-tool chat allowlist. When a tool has an entry, its chat
 *    target must match an entry or the call is refused before it runs; an empty
 *    entry refuses every target for that tool. Tools without an entry are
 *    unrestricted. Matching is by literal representation: numeric ids match
 *    numeric entries, usernames match username entries (leading "@" ignored,
 *    case-insensitive). There is no username↔id resolution, so a disallowed
 *    chat cannot be reached by switching representations unless both forms are
 *    listed — a numeric target only passes when the id itself is allowlisted.
 */

export interface AuthzConfig {
  /** Telegram user ids whose content is trusted. Everyone else is untrusted data. */
  trustedUserIds: number[];
  /** Per-tool chat allowlists. A tool with no entry is unrestricted; null = no enforcement. */
  toolChats: Record<string, Array<string | number>> | null;
}

/** Tools whose chat target `authz.toolChats` may restrict. */
export const CHAT_AUTHZ_TOOLS = [
  'messages_sendText',
  'messages_sendFile',
  'messages_getHistory',
  'messages_search',
  'messages_getRecent',
  'dialogs_getInfo',
  'call_request',
] as const;

export type ChatAuthzTool = (typeof CHAT_AUTHZ_TOOLS)[number];

/** True only for user senders whose id is in the trusted list. */
export function senderTrusted(sender: { id: number; type: string }, trustedUserIds: number[]): boolean {
  return sender.type === 'user' && trustedUserIds.includes(sender.id);
}

function canonicalNumeric(s: string): string {
  return s.replace(/^(-?)0+(?=\d)/, '$1');
}

/** Membership check for one chat reference (id or username) against an allowlist. */
export function chatRefAllowed(ref: string | number, allow: Array<string | number>): boolean {
  const s = String(ref).trim();
  if (/^-?\d+$/.test(s)) {
    const n = canonicalNumeric(s);
    return allow.some((a) => {
      const t = String(a).trim();
      return /^-?\d+$/.test(t) && canonicalNumeric(t) === n;
    });
  }
  const uname = s.replace(/^@/, '').toLowerCase();
  if (!uname) return false;
  return allow.some((a) => typeof a === 'string' && a.replace(/^@/, '').toLowerCase() === uname);
}

/**
 * Returns a refusal reason when the tool call targets a chat outside the
 * allowlist, or null when the call may proceed. Checked before the handler runs.
 */
export function checkToolChatAuthz(
  name: string,
  args: any,
  toolChats: Record<string, Array<string | number>> | null,
): string | null {
  if (!toolChats) return null;
  const allow = toolChats[name];
  if (!allow) return null; // no entry -> tool unrestricted
  if (allow.length === 0) return `tool "${name}" has an empty chat allowlist; every target is refused`;

  if (name === 'messages_getRecent') return null; // no chatId arg; dialogs are filtered inside the tool

  if (name === 'messages_search' && (args?.chatId === undefined || args?.chatId === null || args.chatId === '')) {
    return 'messages_search is restricted to specific chats; global search is refused - pass a chatId from the allowlist';
  }

  const ref = args?.chatId;
  if (ref === undefined || ref === null || ref === '') {
    return `tool "${name}" is restricted by a chat allowlist but no chatId was given`;
  }
  if (!chatRefAllowed(ref, allow)) {
    return `tool "${name}" is not allowed to target "${ref}" (allowlist: ${allow.map((a) => String(a)).join(', ')})`;
  }
  return null;
}
