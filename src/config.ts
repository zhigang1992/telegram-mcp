import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CHAT_AUTHZ_TOOLS, type AuthzConfig } from './authz.js';

/**
 * Configuration for the telegram-mcp daemon and the stdio proxy.
 *
 * Everything lives under one home directory (TELEGRAM_MCP_HOME, default
 * ~/.telegram-mcp). The config file is JSON (default <home>/config.json).
 */

export type ChatKind =
  | 'private'
  | 'bot'
  | 'group'
  | 'supergroup'
  | 'channel'
  | 'gigagroup'
  | 'monoforum'
  | 'community';

export const CHAT_KINDS: readonly ChatKind[] = [
  'private',
  'bot',
  'group',
  'supergroup',
  'channel',
  'gigagroup',
  'monoforum',
  'community',
];

export type OutgoingMode = 'exclude' | 'include' | 'only';

export interface RouteFiltersConfig {
  /** Chat ids (marked, e.g. -1001234567890) or usernames (with or without @). Any match. */
  chats?: Array<string | number>;
  excludeChats?: Array<string | number>;
  /** Chat kinds. Any match. */
  chatTypes?: ChatKind[];
  /** Sender ids or usernames. Any match. */
  senders?: Array<string | number>;
  excludeSenders?: Array<string | number>;
  /** Case-insensitive substrings of the message text. Any match. */
  keywords?: string[];
  /** Case-insensitive substrings; a message containing any of them is dropped. */
  excludeKeywords?: string[];
  /** Regular expressions tested against the text. Any match. */
  regex?: string | string[];
  /** Flags used for every `regex` entry. Default "i". */
  regexFlags?: string;
  /** What to do with messages you sent yourself. Default "exclude". */
  outgoing?: OutgoingMode;
  /** true: only messages with media; false: only messages without media. */
  hasMedia?: boolean;
  /** Forward service messages (joins, pins, ...). Default false. */
  includeService?: boolean;
}

export interface RouteConfig {
  name: string;
  url: string;
  enabled?: boolean;
  /** HMAC-SHA256 secret. When set, deliveries carry X-Telegram-MCP-Signature. */
  secret?: string;
  headers?: Record<string, string>;
  filters?: RouteFiltersConfig;
}

export interface DaemonConfig {
  home: string;
  configPath: string;
  telegram: {
    apiId: number;
    apiHash: string;
    storagePath: string;
  };
  mcp: {
    host: string;
    port: number;
    token: string;
    tokenFile: string;
  };
  /** Extra listener that serves only /health, without a token. Null = off. */
  health: { host: string; port: number } | null;
  dataDir: string;
  logFile: string;
  catchUp: {
    enabled: boolean;
    /** Chats whose history is fetched on start to fill gaps. */
    historyChats: Array<string | number>;
    /** Also fetch history for every chat named in route `chats` filters. */
    includeRouteChats: boolean;
    maxMessagesPerChat: number;
  };
  /** How chats named in routes and catchUp.historyChats are watched while running. */
  watch: {
    pollIntervalMs: number;
    /** Channels/supergroups kept open in mtcute. Telegram allows at most 10. */
    maxOpenChats: number;
  };
  delivery: {
    timeoutMs: number;
    /** 0 = retry forever. */
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
    concurrency: number;
    pollIntervalMs: number;
  };
  dedupe: {
    retentionDays: number;
  };
  routes: RouteConfig[];
  /** Tool-call authorization layer. */
  authz: AuthzConfig;
}

export class ConfigError extends Error {}

export function getHome(): string {
  const h = process.env.TELEGRAM_MCP_HOME;
  return path.resolve(h && h.length > 0 ? expandHome(h) : path.join(os.homedir(), '.telegram-mcp'));
}

export function getConfigPath(explicit?: string): string {
  const p = explicit || process.env.TELEGRAM_MCP_CONFIG;
  return p ? path.resolve(expandHome(p)) : path.join(getHome(), 'config.json');
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function readRawConfig(configPath: string): Record<string, any> {
  if (!fs.existsSync(configPath)) return {};
  const text = fs.readFileSync(configPath, 'utf8');
  try {
    const parsed = JSON.parse(text);
    if (!isObject(parsed)) throw new ConfigError('config root must be an object');
    return parsed;
  } catch (e: any) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${configPath}: invalid JSON: ${e.message}`);
  }
}

const DEFAULT_PORT = 7787;
const DEFAULT_HOST = '127.0.0.1';

/** Endpoint information the stdio proxy needs. Does not require Telegram credentials. */
export function resolveMcpEndpoint(configPath = getConfigPath()): { url: string; token: string | null } {
  const envUrl = process.env.TELEGRAM_MCP_URL;
  const envToken = process.env.TELEGRAM_MCP_TOKEN;
  let raw: Record<string, any> = {};
  try {
    raw = readRawConfig(configPath);
  } catch {
    raw = {};
  }
  const mcp = isObject(raw.mcp) ? raw.mcp : {};
  const host = typeof mcp.host === 'string' ? mcp.host : DEFAULT_HOST;
  const port = typeof mcp.port === 'number' ? mcp.port : DEFAULT_PORT;
  const url = envUrl || `http://${host.includes(':') ? `[${host}]` : host}:${port}/mcp`;
  let token: string | null = envToken || (typeof mcp.token === 'string' ? mcp.token : null);
  if (!token) {
    const tokenFile = tokenFilePath(mcp, path.dirname(configPath));
    if (fs.existsSync(tokenFile)) token = fs.readFileSync(tokenFile, 'utf8').trim() || null;
  }
  assertLoopbackHttpUrl(url);
  return { url, token };
}

function tokenFilePath(mcp: Record<string, any>, baseDir: string): string {
  if (typeof mcp.tokenFile === 'string') return path.resolve(baseDir, expandHome(mcp.tokenFile));
  return path.join(getHome(), 'mcp-token');
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(h)) return true;
  return /^127(\.\d{1,3}){3}$/.test(h); // 127.0.0.0/8
}

/**
 * stdio proxy sends the Bearer token to whatever URL resolveMcpEndpoint
 * returns. Plaintext http is only acceptable for loopback destinations; anything
 * remote must use https so the token does not cross the wire in cleartext.
 */
export function assertLoopbackHttpUrl(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ConfigError(`invalid MCP endpoint URL: ${url}`);
  }
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) {
    throw new ConfigError(
      `refusing to send the MCP token over plaintext http to non-loopback host "${u.hostname}"; use https:// or a loopback address`,
    );
  }
}

/** Everything of the daemon's that holds secrets or messages, wherever the config puts it. */
export function privatePaths(config: DaemonConfig): string[] {
  const session = config.telegram.storagePath;
  return [
    config.home,
    config.configPath,
    config.mcp.tokenFile,
    ...['', '-wal', '-shm', '-journal'].map((suffix) => session + suffix),
    ...['', '-wal', '-shm', '-journal'].map((suffix) => path.join(config.dataDir, 'forwarder.sqlite') + suffix),
    config.logFile,
  ];
}

/**
 * tighten permissions on everything that holds secrets or
 * messages. Files become 0600, directories 0700. Missing paths are skipped
 * (they may not exist yet); failures warn but never abort the daemon.
 */
export function hardenPrivatePaths(config: DaemonConfig, warn: (msg: string) => void = () => {}): void {
  const dirs = new Set([config.home, config.dataDir]);
  for (const p of privatePaths(config)) {
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      continue; // not created yet
    }
    try {
      if (st.isDirectory() || dirs.has(p)) {
        fs.chmodSync(p, 0o700);
        continue;
      }
      if ((st.mode & 0o077) !== 0) warn(`${p} was group/world-readable (mode ${(st.mode & 0o777).toString(8)}); tightening to 0600`);
      fs.chmodSync(p, 0o600);
    } catch (e: any) {
      warn(`cannot tighten ${p}: ${e?.message ?? e}`);
    }
  }
}

/** Full daemon configuration (validated). Throws ConfigError on problems. */
export function loadDaemonConfig(configPath = getConfigPath(), opts: { createToken?: boolean } = {}): DaemonConfig {
  const home = getHome();
  const raw = readRawConfig(configPath);
  const baseDir = path.dirname(configPath);
  const resolvePath = (p: string) => path.resolve(baseDir, expandHome(p));

  const tg = isObject(raw.telegram) ? raw.telegram : {};
  const apiIdRaw = tg.apiId ?? process.env.API_ID;
  const apiId = typeof apiIdRaw === 'number' ? apiIdRaw : Number.parseInt(String(apiIdRaw ?? ''), 10);
  const apiHash = (tg.apiHash ?? process.env.API_HASH) as string | undefined;
  const storageRaw = (tg.storagePath ?? process.env.TELEGRAM_STORAGE_PATH) as string | undefined;
  if (!Number.isFinite(apiId) || !apiHash) {
    throw new ConfigError('telegram.apiId and telegram.apiHash are required (in config or API_ID/API_HASH env)');
  }
  if (!storageRaw) {
    throw new ConfigError(
      'telegram.storagePath is required (in config or TELEGRAM_STORAGE_PATH env); point it at your existing session file',
    );
  }

  const mcp = isObject(raw.mcp) ? raw.mcp : {};
  const host = optString(mcp.host, 'mcp.host') ?? DEFAULT_HOST;
  const port = optNumber(mcp.port, 'mcp.port') ?? DEFAULT_PORT;
  let token = optString(mcp.token, 'mcp.token') ?? process.env.TELEGRAM_MCP_TOKEN ?? '';
  if (!token) {
    const tokenFile = tokenFilePath(mcp, baseDir);
    if (fs.existsSync(tokenFile)) {
      token = fs.readFileSync(tokenFile, 'utf8').trim();
    }
    if (!token && opts.createToken) {
      token = randomBytes(32).toString('hex');
      fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
      fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    }
  }
  if (!token) throw new ConfigError('no MCP token configured (mcp.token, mcp.tokenFile or TELEGRAM_MCP_TOKEN)');

  let health: DaemonConfig['health'] = null;
  if (raw.health !== undefined && raw.health !== null) {
    if (!isObject(raw.health)) throw new ConfigError('health must be an object');
    const healthHost = optString(raw.health.host, 'health.host');
    const healthPort = optNumber(raw.health.port, 'health.port');
    if (!healthHost || !healthPort) throw new ConfigError('health needs both host and port');
    if (!Number.isInteger(healthPort) || healthPort > 65535) throw new ConfigError('health.port is not a valid port');
    health = { host: healthHost, port: healthPort };
  }

  const catchUp = isObject(raw.catchUp) ? raw.catchUp : {};
  const watch = isObject(raw.watch) ? raw.watch : {};
  const pollIntervalMs = optNumber(watch.pollIntervalMs, 'watch.pollIntervalMs') ?? 60_000;
  if (pollIntervalMs < 10_000) throw new ConfigError('watch.pollIntervalMs must be at least 10000');
  const maxOpenChats = optNumber(watch.maxOpenChats, 'watch.maxOpenChats') ?? 5;
  if (maxOpenChats > 10) throw new ConfigError('watch.maxOpenChats must be at most 10 (Telegram limit)');
  const delivery = isObject(raw.delivery) ? raw.delivery : {};
  const dedupe = isObject(raw.dedupe) ? raw.dedupe : {};

  const routes = parseRoutes(raw.routes);
  const authz = parseAuthz(raw.authz);

  return {
    home,
    configPath,
    telegram: { apiId, apiHash, storagePath: resolvePath(storageRaw) },
    mcp: { host, port, token, tokenFile: tokenFilePath(mcp, baseDir) },
    health,
    dataDir: resolvePath(optString(raw.dataDir, 'dataDir') ?? home),
    logFile: resolvePath(optString(raw.logFile, 'logFile') ?? path.join(home, 'logs', 'daemon.log')),
    catchUp: {
      enabled: optBool(catchUp.enabled, 'catchUp.enabled') ?? true,
      historyChats: optIdList(catchUp.historyChats, 'catchUp.historyChats') ?? [],
      includeRouteChats: optBool(catchUp.includeRouteChats, 'catchUp.includeRouteChats') ?? true,
      maxMessagesPerChat: optNumber(catchUp.maxMessagesPerChat, 'catchUp.maxMessagesPerChat') ?? 500,
    },
    watch: { pollIntervalMs, maxOpenChats },
    delivery: {
      timeoutMs: optNumber(delivery.timeoutMs, 'delivery.timeoutMs') ?? 15_000,
      maxAttempts: optNumber(delivery.maxAttempts, 'delivery.maxAttempts') ?? 0,
      baseDelayMs: optNumber(delivery.baseDelayMs, 'delivery.baseDelayMs') ?? 2_000,
      maxDelayMs: optNumber(delivery.maxDelayMs, 'delivery.maxDelayMs') ?? 30 * 60_000,
      concurrency: Math.max(1, optNumber(delivery.concurrency, 'delivery.concurrency') ?? 4),
      pollIntervalMs: optNumber(delivery.pollIntervalMs, 'delivery.pollIntervalMs') ?? 1_000,
    },
    dedupe: {
      retentionDays: optNumber(dedupe.retentionDays, 'dedupe.retentionDays') ?? 30,
    },
    routes,
    authz,
  };
}

/**
 * The optional `authz` section: trusted sender ids plus per-tool chat allowlists.
 * Unknown keys are rejected — a typo in a tool name would otherwise silently
 * disable enforcement for that tool.
 */
export function parseAuthz(value: unknown): AuthzConfig {
  if (value === undefined || value === null) return { trustedUserIds: [], toolChats: null };
  if (!isObject(value)) throw new ConfigError('authz must be an object');
  for (const k of Object.keys(value)) {
    if (k !== 'trustedUserIds' && k !== 'toolChats') throw new ConfigError(`authz.${k} is not a known field`);
  }

  let trustedUserIds: number[] = [];
  if (value.trustedUserIds !== undefined) {
    const t = value.trustedUserIds;
    if (!Array.isArray(t) || t.some((x) => typeof x !== 'number' || !Number.isInteger(x) || x <= 0)) {
      throw new ConfigError('authz.trustedUserIds must be an array of positive integers');
    }
    trustedUserIds = t as number[];
  }

  let toolChats: Record<string, Array<string | number>> | null = null;
  if (value.toolChats !== undefined && value.toolChats !== null) {
    if (!isObject(value.toolChats)) throw new ConfigError('authz.toolChats must be an object');
    toolChats = {};
    for (const [tool, list] of Object.entries(value.toolChats)) {
      if (!(CHAT_AUTHZ_TOOLS as readonly string[]).includes(tool)) {
        throw new ConfigError(`authz.toolChats.${tool} is not a known tool (known: ${CHAT_AUTHZ_TOOLS.join(', ')})`);
      }
      const parsed = optIdList(list, `authz.toolChats.${tool}`);
      if (!parsed) throw new ConfigError(`authz.toolChats.${tool} must be an array of ids or usernames`);
      toolChats[tool] = parsed;
    }
  }

  return { trustedUserIds, toolChats };
}

export function parseRoutes(value: unknown): RouteConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ConfigError('routes must be an array');
  const names = new Set<string>();
  return value.map((r, i) => {
    const where = `routes[${i}]`;
    if (!isObject(r)) throw new ConfigError(`${where} must be an object`);
    const name = optString(r.name, `${where}.name`);
    if (!name) throw new ConfigError(`${where}.name is required`);
    if (names.has(name)) throw new ConfigError(`duplicate route name "${name}"`);
    names.add(name);
    const url = optString(r.url, `${where}.url`);
    if (!url) throw new ConfigError(`${where}.url is required`);
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http(s)');
    } catch {
      throw new ConfigError(`${where}.url is not a valid http(s) URL`);
    }
    let headers: Record<string, string> | undefined;
    if (r.headers !== undefined) {
      if (!isObject(r.headers)) throw new ConfigError(`${where}.headers must be an object`);
      headers = {};
      for (const [k, v] of Object.entries(r.headers)) {
        if (typeof v !== 'string') throw new ConfigError(`${where}.headers.${k} must be a string`);
        headers[k] = v;
      }
    }
    const filters = r.filters === undefined ? {} : r.filters;
    if (!isObject(filters)) throw new ConfigError(`${where}.filters must be an object`);
    return {
      name,
      url,
      enabled: optBool(r.enabled, `${where}.enabled`) ?? true,
      secret: optString(r.secret, `${where}.secret`),
      headers,
      filters: parseFilters(filters, `${where}.filters`),
    };
  });
}

function parseFilters(f: Record<string, any>, where: string): RouteFiltersConfig {
  const known = new Set([
    'chats',
    'excludeChats',
    'chatTypes',
    'senders',
    'excludeSenders',
    'keywords',
    'excludeKeywords',
    'regex',
    'regexFlags',
    'outgoing',
    'hasMedia',
    'includeService',
  ]);
  for (const k of Object.keys(f)) {
    if (!known.has(k)) throw new ConfigError(`${where}.${k} is not a known filter`);
  }
  const chatTypes = optStringList(f.chatTypes, `${where}.chatTypes`);
  if (chatTypes) {
    for (const t of chatTypes) {
      if (!CHAT_KINDS.includes(t as ChatKind)) {
        throw new ConfigError(`${where}.chatTypes: unknown type "${t}" (allowed: ${CHAT_KINDS.join(', ')})`);
      }
    }
  }
  const outgoing = optString(f.outgoing, `${where}.outgoing`);
  if (outgoing && !['exclude', 'include', 'only'].includes(outgoing)) {
    throw new ConfigError(`${where}.outgoing must be "exclude", "include" or "only"`);
  }
  const regex = f.regex === undefined ? undefined : typeof f.regex === 'string' ? [f.regex] : optStringList(f.regex, `${where}.regex`);
  const regexFlags = optString(f.regexFlags, `${where}.regexFlags`);
  for (const r of regex ?? []) {
    try {
      new RegExp(r, regexFlags ?? 'i');
    } catch (e: any) {
      throw new ConfigError(`${where}.regex: ${e.message}`);
    }
  }
  return {
    chats: optIdList(f.chats, `${where}.chats`),
    excludeChats: optIdList(f.excludeChats, `${where}.excludeChats`),
    chatTypes: chatTypes as ChatKind[] | undefined,
    senders: optIdList(f.senders, `${where}.senders`),
    excludeSenders: optIdList(f.excludeSenders, `${where}.excludeSenders`),
    keywords: optStringList(f.keywords, `${where}.keywords`),
    excludeKeywords: optStringList(f.excludeKeywords, `${where}.excludeKeywords`),
    regex,
    regexFlags,
    outgoing: outgoing as OutgoingMode | undefined,
    hasMedia: optBool(f.hasMedia, `${where}.hasMedia`),
    includeService: optBool(f.includeService, `${where}.includeService`),
  };
}

function isObject(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function optString(v: unknown, where: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ConfigError(`${where} must be a string`);
  return v;
}
function optNumber(v: unknown, where: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new ConfigError(`${where} must be a non-negative number`);
  return v;
}
function optBool(v: unknown, where: string): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new ConfigError(`${where} must be true or false`);
  return v;
}
function optStringList(v: unknown, where: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ConfigError(`${where} must be an array of strings`);
  return v as string[];
}
function optIdList(v: unknown, where: string): Array<string | number> | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' && typeof x !== 'number')) {
    throw new ConfigError(`${where} must be an array of ids or usernames`);
  }
  return v as Array<string | number>;
}
