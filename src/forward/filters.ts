import type { ChatKind, DaemonConfig, OutgoingMode, RouteConfig, RouteFiltersConfig } from '../config.js';
import type { MessagePayload } from './types.js';
import type { WatchTarget } from './watcher.js';

/** Peer reference normalised for matching: numeric ids as strings, usernames lowercase without "@". */
interface PeerRefs {
  ids: Set<string>;
  usernames: Set<string>;
}

export interface CompiledFilters {
  chats: PeerRefs | null;
  excludeChats: PeerRefs | null;
  chatTypes: Set<ChatKind> | null;
  senders: PeerRefs | null;
  excludeSenders: PeerRefs | null;
  keywords: string[] | null;
  excludeKeywords: string[] | null;
  regex: RegExp[] | null;
  outgoing: OutgoingMode;
  hasMedia: boolean | null;
  includeService: boolean;
}

export interface CompiledRoute {
  name: string;
  url: string;
  enabled: boolean;
  secret?: string;
  headers?: Record<string, string>;
  filters: CompiledFilters;
}

function compileRefs(list: Array<string | number> | undefined): PeerRefs | null {
  if (!list || list.length === 0) return null;
  const refs: PeerRefs = { ids: new Set(), usernames: new Set() };
  for (const item of list) {
    const s = String(item).trim();
    if (/^-?\d+$/.test(s)) refs.ids.add(s);
    else refs.usernames.add(s.replace(/^@/, '').toLowerCase());
  }
  return refs;
}

function nonEmpty<T>(list: T[] | undefined): T[] | null {
  return list && list.length > 0 ? list : null;
}

function toList(v: string | string[] | undefined): string[] | undefined {
  return v === undefined ? undefined : Array.isArray(v) ? v : [v];
}

export function compileFilters(f: RouteFiltersConfig = {}): CompiledFilters {
  return {
    chats: compileRefs(f.chats),
    excludeChats: compileRefs(f.excludeChats),
    chatTypes: f.chatTypes && f.chatTypes.length > 0 ? new Set(f.chatTypes) : null,
    senders: compileRefs(f.senders),
    excludeSenders: compileRefs(f.excludeSenders),
    keywords: nonEmpty(f.keywords?.map((k) => k.toLowerCase())),
    excludeKeywords: nonEmpty(f.excludeKeywords?.map((k) => k.toLowerCase())),
    // "g"/"y" make RegExp.test stateful, so they are dropped.
    regex: nonEmpty(toList(f.regex)?.map((r) => new RegExp(r, (f.regexFlags ?? 'i').replace(/[gy]/g, '')))),
    outgoing: f.outgoing ?? 'exclude',
    hasMedia: f.hasMedia ?? null,
    includeService: f.includeService ?? false,
  };
}

export function compileRoutes(routes: RouteConfig[]): CompiledRoute[] {
  return routes.map((r) => ({
    name: r.name,
    url: r.url,
    enabled: r.enabled !== false,
    secret: r.secret,
    headers: r.headers,
    filters: compileFilters(r.filters),
  }));
}

function peerMatches(refs: PeerRefs, peer: { id: number; username: string | null }): boolean {
  if (refs.ids.has(String(peer.id))) return true;
  return peer.username !== null && refs.usernames.has(peer.username.toLowerCase());
}

/** All configured conditions must hold; within one list, any entry may match. */
export function matchesFilters(f: CompiledFilters, m: MessagePayload): boolean {
  if (m.isService && !f.includeService) return false;

  if (f.outgoing === 'exclude' && m.isOutgoing) return false;
  if (f.outgoing === 'only' && !m.isOutgoing) return false;

  if (f.chats && !peerMatches(f.chats, m.chat)) return false;
  if (f.excludeChats && peerMatches(f.excludeChats, m.chat)) return false;
  if (f.chatTypes && !f.chatTypes.has(m.chat.type)) return false;
  if (f.senders && !peerMatches(f.senders, m.sender)) return false;
  if (f.excludeSenders && peerMatches(f.excludeSenders, m.sender)) return false;

  if (f.hasMedia !== null && (m.media !== null) !== f.hasMedia) return false;

  const text = m.text ?? '';
  const lower = text.toLowerCase();
  if (f.excludeKeywords && f.excludeKeywords.some((k) => lower.includes(k))) return false;

  // keywords and regex together form one "text" condition: either kind may match.
  if (f.keywords || f.regex) {
    const kw = f.keywords ? f.keywords.some((k) => lower.includes(k)) : false;
    const re = f.regex ? f.regex.some((r) => r.test(text)) : false;
    if (!kw && !re) return false;
  }
  return true;
}

export function matchingRoutes(routes: CompiledRoute[], m: MessagePayload): CompiledRoute[] {
  return routes.filter((r) => r.enabled && matchesFilters(r.filters, m));
}

/** Chats named in the filters of enabled routes. */
export function routeChatRefs(routes: RouteConfig[]): Array<string | number> {
  const out: Array<string | number> = [];
  for (const r of routes) {
    if (r.enabled === false) continue;
    for (const c of r.filters?.chats ?? []) out.push(c);
  }
  return out;
}

/** Every chat the daemon watches actively, and whether it catches up on messages missed while down. */
export function watchTargets(config: Pick<DaemonConfig, 'routes' | 'catchUp'>): WatchTarget[] {
  const { enabled, historyChats, includeRouteChats } = config.catchUp;
  return [
    ...historyChats.map((ref) => ({ ref, resume: enabled })),
    ...routeChatRefs(config.routes).map((ref) => ({ ref, resume: enabled && includeRouteChats })),
  ];
}
