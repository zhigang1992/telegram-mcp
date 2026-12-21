import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { editRoutes } from './config-edit.js';
import { ConfigError, getConfigPath, parseRoutes, readRawConfig, resolveMcpEndpoint, type RouteConfig } from './config.js';
import { compileRoutes } from './forward/filters.js';
import { sendWebhook } from './forward/webhook.js';

const USAGE = `telegram-mcp webhook <command>

  add --name <name> --url <url> [options]
  list
  remove <name>
  enable <name>
  disable <name>
  test <name>                 Send a sample payload, marked as a test, to the route's URL

Options for add (flags marked * may be repeated):
  --chat <id|@name> *         Only these chats
  --exclude-chat <id|@name> *
  --chat-type <type> *        private, bot, group, supergroup, channel, gigagroup, monoforum
  --sender <id|@name> *       Only these senders
  --exclude-sender <id|@name> *
  --keyword <text> *          Text contains any of these
  --exclude-keyword <text> *
  --regex <pattern> *         Text matches any of these (or a keyword)
  --regex-flags <flags>       Default "i"
  --outgoing <mode>           Your own messages: exclude (default), include, only
  --media | --no-media        Only messages with / without media
  --include-service           Also joins, pins and other service messages
  --secret-file <path|->      HMAC secret from a file, or from stdin with "-"
  --secret <value>            HMAC secret (ends up in shell history)
  --header-file <path|->  *   "Name: value" lines from a file, or from stdin with "-"
  --header "Name: value"  *   Extra header (ends up in shell history)
  --disabled                  Save the route without enabling it
  --no-check                  Do not look up the chats through the running daemon

  --config <path>             Config file (default: $TELEGRAM_MCP_CONFIG or ~/.telegram-mcp/config.json)
`;

class UsageError extends Error {}

const LIST_FLAGS: Record<string, string> = {
  '--chat': 'chats',
  '--exclude-chat': 'excludeChats',
  '--chat-type': 'chatTypes',
  '--sender': 'senders',
  '--exclude-sender': 'excludeSenders',
  '--keyword': 'keywords',
  '--exclude-keyword': 'excludeKeywords',
  '--regex': 'regex',
};
const PEER_FILTERS = new Set(['chats', 'excludeChats', 'senders', 'excludeSenders']);
const VALUE_FLAGS = ['--name', '--url', '--regex-flags', '--outgoing', '--secret', '--secret-file'];
const REPEATED_VALUE_FLAGS = ['--header', '--header-file'];
const SWITCHES = ['--media', '--no-media', '--include-service', '--disabled', '--no-check'];

interface Parsed {
  command?: string;
  positional: string[];
  /** Flag -> values, in order. Switches have no values. */
  flags: Map<string, string[]>;
  config?: string;
  help: boolean;
}

function parse(argv: string[]): Parsed {
  const out: Parsed = { positional: [], flags: new Map(), help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      out.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      if (out.command === undefined) out.command = arg;
      else out.positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (SWITCHES.includes(flag)) {
      if (eq > 0) throw new UsageError(`${flag} takes no value`);
      out.flags.set(flag, []);
      continue;
    }
    const repeated = flag in LIST_FLAGS || REPEATED_VALUE_FLAGS.includes(flag);
    if (!repeated && !VALUE_FLAGS.includes(flag) && flag !== '--config') throw new UsageError(`unknown option ${flag}`);
    // The next argument is always the value, also when it starts with "-": chat ids are negative.
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined || value === '') throw new UsageError(`${flag} needs a value`);
    if (flag === '--config') {
      out.config = value;
      continue;
    }
    const prev = out.flags.get(flag);
    if (prev && !repeated) throw new UsageError(`${flag} was given twice`);
    out.flags.set(flag, [...(prev ?? []), value]);
  }
  return out;
}

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  readStdin: () => string;
}

const defaultIo: CliIo = {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  readStdin: () => fs.readFileSync(0, 'utf8'),
};

/** Runs a `telegram-mcp webhook ...` command and returns the exit code. */
export async function runWebhookCli(argv: string[], configArg?: string, io: CliIo = defaultIo): Promise<number> {
  try {
    const args = parse(argv);
    if (args.help || args.command === undefined || args.command === 'help') {
      io.out(USAGE);
      return args.help || args.command === 'help' ? 0 : 64;
    }
    const configPath = getConfigPath(args.config ?? configArg);
    if (args.command !== 'add' && args.flags.size > 0) {
      throw new UsageError(`${[...args.flags.keys()][0]} only works with "add"`);
    }
    const wantPositional = args.command === 'add' || args.command === 'list' ? 0 : 1;
    if (args.positional.length !== wantPositional) {
      throw new UsageError(wantPositional ? `usage: telegram-mcp webhook ${args.command} <name>` : `unexpected argument "${args.positional[0]}"`);
    }
    switch (args.command) {
      case 'add':
        return await add(args, configPath, io);
      case 'list':
        return list(configPath, io);
      case 'remove':
        return await remove(args.positional[0], configPath, io);
      case 'enable':
      case 'disable':
        return await setEnabled(args.positional[0], args.command === 'enable', configPath, io);
      case 'test':
        return await sendTest(args.positional[0], configPath, io);
      default:
        throw new UsageError(`unknown command "${args.command}"`);
    }
  } catch (e: any) {
    if (e instanceof UsageError) {
      io.err(`Error: ${e.message}\nRun "telegram-mcp webhook --help" for usage.`);
      return 64;
    }
    io.err(`Error: ${e instanceof ConfigError ? e.message : (e?.message ?? e)}`);
    return 1;
  }
}

function buildRoute(args: Parsed, io: CliIo): Record<string, any> {
  const one = (flag: string) => args.flags.get(flag)?.[0];
  const has = (flag: string) => args.flags.has(flag);
  const name = one('--name')?.trim();
  const url = one('--url');
  if (!name) throw new UsageError('--name is required');
  if (!url) throw new UsageError('--url is required');
  if (has('--media') && has('--no-media')) throw new UsageError('use either --media or --no-media');
  if (has('--secret') && has('--secret-file')) throw new UsageError('use either --secret or --secret-file');

  let stdinUsed = false;
  const readSource = (source: string) => {
    if (source !== '-') return fs.readFileSync(source, 'utf8');
    if (stdinUsed) throw new UsageError('only one option can read from stdin');
    stdinUsed = true;
    return io.readStdin();
  };

  const route: Record<string, any> = { name, url };
  if (has('--disabled')) route.enabled = false;

  const secretFile = one('--secret-file');
  const secret = secretFile !== undefined ? readSource(secretFile).trim() : one('--secret');
  if (secret === '') throw new ConfigError('the secret is empty');
  if (secret !== undefined) route.secret = secret;

  const headerLines = [
    ...(args.flags.get('--header') ?? []),
    ...(args.flags.get('--header-file') ?? []).flatMap((f) => readSource(f).split(/\r?\n/).filter((l) => l.trim() !== '')),
  ];
  if (headerLines.length > 0) {
    const headers: Record<string, string> = {};
    for (const line of headerLines) {
      const colon = line.indexOf(':');
      const key = line.slice(0, Math.max(0, colon)).trim();
      const value = line.slice(colon + 1).trim();
      try {
        if (!key) throw new Error();
        new Headers([[key, value]]);
      } catch {
        // Do not echo the line: it may hold a token.
        throw new ConfigError(`invalid header${key ? ` "${key}"` : ''}; expected "Name: value"`);
      }
      headers[key] = value;
    }
    route.headers = headers;
  }

  const filters: Record<string, any> = {};
  for (const [flag, key] of Object.entries(LIST_FLAGS)) {
    const values = args.flags.get(flag);
    if (!values) continue;
    filters[key] = PEER_FILTERS.has(key) ? values.map((v) => (/^-?\d+$/.test(v.trim()) ? Number(v) : v.trim())) : values;
  }
  if (has('--regex-flags')) filters.regexFlags = one('--regex-flags');
  if (has('--outgoing')) filters.outgoing = one('--outgoing');
  if (has('--media')) filters.hasMedia = true;
  if (has('--no-media')) filters.hasMedia = false;
  if (has('--include-service')) filters.includeService = true;
  route.filters = filters;

  parseRoutes([route]);
  return route;
}

async function add(args: Parsed, configPath: string, io: CliIo): Promise<number> {
  const route = buildRoute(args, io);
  const noDuplicate = (routes: any[]) => {
    if (routes.some((r) => r?.name === route.name)) throw new ConfigError(`a route named "${route.name}" already exists`);
  };
  noDuplicate(readRoutes(configPath)); // before asking Telegram; checked again under the lock

  const { chats = [], excludeChats = [] } = route.filters;
  const refs = [...chats, ...excludeChats];
  if (refs.length > 0 && !args.flags.has('--no-check')) {
    const res = await askDaemon(configPath, '/admin/resolve', { chats: refs });
    if (!res.reached) {
      io.err(`Note: chats not checked (${res.why}).`);
    } else {
      const found = res.body.chats as Array<{ ref: string; id?: number; title?: string; type?: string; error?: string }>;
      for (const c of found) io.out(c.error ? `  ${c.ref}: not found (${c.error})` : `  ${c.ref}: "${c.title}" (${c.type}, ${c.id})`);
      if (found.some((c) => c.error)) {
        throw new ConfigError('nothing saved, because not every chat was found. Fix the chat, or use --no-check to save anyway');
      }
    }
  }

  editRoutes(configPath, (routes) => {
    noDuplicate(routes);
    routes.push(route);
  });
  io.out(`Saved route "${route.name}".`);
  if (chats.length === 0) {
    io.out('Note: this route names no chats. Telegram does not push every channel/supergroup message; use --chat for those that matter.');
  }
  return applyToDaemon(configPath, io);
}

async function remove(name: string, configPath: string, io: CliIo): Promise<number> {
  editRoutes(configPath, (routes) => {
    routes.splice(indexOf(routes, name), 1);
  });
  io.out(`Removed route "${name}".`);
  return applyToDaemon(configPath, io);
}

async function setEnabled(name: string, enabled: boolean, configPath: string, io: CliIo): Promise<number> {
  const word = enabled ? 'enabled' : 'disabled';
  const changed = editRoutes(configPath, (routes) => {
    const r = routes[indexOf(routes, name)];
    if ((r.enabled ?? true) === enabled) return false;
    r.enabled = enabled;
  });
  io.out(changed ? `Route "${name}" is now ${word}.` : `Route "${name}" is already ${word}.`);
  return applyToDaemon(configPath, io);
}

function list(configPath: string, io: CliIo): number {
  const routes = parseRoutes(readRoutes(configPath));
  if (routes.length === 0) io.out('No routes.');
  for (const r of routes) {
    io.out(`${r.name}${r.enabled === false ? ' (disabled)' : ''}`);
    io.out(`  url:     ${maskUrl(r.url)}`);
    if (r.secret) io.out('  secret:  (set)');
    if (r.headers) io.out(`  headers: ${Object.keys(r.headers).map((h) => `${h}: (hidden)`).join(', ')}`);
    const filters = Object.entries(r.filters ?? {}).filter(([, v]) => v !== undefined);
    io.out(`  filters: ${filters.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ') || '(none: every incoming message)'}`);
  }
  return 0;
}

/** Credentials and query values in a URL are often secrets. */
function maskUrl(url: string): string {
  const u = new URL(url);
  const auth = u.username || u.password ? '***@' : '';
  const query = [...u.searchParams.keys()].map((k) => `${k}=***`).join('&');
  return `${u.protocol}//${auth}${u.host}${u.pathname}${query ? `?${query}` : ''}`;
}

async function sendTest(name: string, configPath: string, io: CliIo): Promise<number> {
  const routes = parseRoutes(readRoutes(configPath));
  const route: RouteConfig = routes[indexOf(routes, name)];
  const now = new Date();
  const job = {
    id: 0,
    uid: `test-${randomUUID()}`,
    route: name,
    messageKey: '0:0',
    source: 'update' as const,
    attempts: 0,
    nextAttemptAt: 0,
    createdAt: now.getTime(),
    lastError: null,
    status: 'pending' as const,
    payload: {
      key: '0:0',
      id: 0,
      date: now.toISOString(),
      editDate: null,
      text: `telegram-mcp test message for route "${name}". Not a real Telegram message.`,
      isOutgoing: false,
      isService: false,
      chat: { id: 0, type: 'private' as const, title: 'telegram-mcp test', username: null },
      sender: { id: 0, type: 'user' as const, displayName: 'telegram-mcp test', username: null, isBot: false },
      trusted: false,
      replyTo: null,
      threadId: null,
      isForwarded: false,
      groupedId: null,
      media: null,
      link: null,
    },
  };
  try {
    await sendWebhook(job, compileRoutes([route])[0], 15_000, { test: true });
  } catch (e: any) {
    throw new Error(`test delivery to "${name}" failed: ${e?.message ?? e}`);
  }
  io.out(`Test payload delivered to "${name}" (${maskUrl(route.url)}).`);
  return 0;
}

function readRoutes(configPath: string): any[] {
  if (!fs.existsSync(configPath)) throw new ConfigError(`${configPath} does not exist; create it first (see README)`);
  const { routes } = readRawConfig(configPath);
  parseRoutes(routes);
  return routes ?? [];
}

function indexOf(routes: Array<{ name: string }>, name: string): number {
  const i = routes.findIndex((r) => r.name === name);
  if (i < 0) throw new ConfigError(`no route named "${name}"${routes.length ? ` (routes: ${routes.map((r) => r.name).join(', ')})` : ''}`);
  return i;
}

/** Have the running daemon load the saved file, and report whether it did. */
async function applyToDaemon(configPath: string, io: CliIo): Promise<number> {
  const res = await askDaemon(configPath, '/admin/reload', {});
  if (!res.reached) {
    io.out(`Not confirmed by a daemon (${res.why}). The change applies when the daemon next starts.`);
    return 0;
  }
  const { ok, error, configPath: loaded } = res.body;
  if (loaded !== fs.realpathSync(configPath)) {
    io.err(`Error: saved to ${configPath}, but the running daemon uses ${loaded}. Check --config and TELEGRAM_MCP_HOME.`);
    return 1;
  }
  if (!ok) {
    io.err(`Error: saved, but the daemon rejected the config and keeps its previous one: ${error}`);
    return 1;
  }
  io.out('The running daemon has loaded it.');
  return 0;
}

type DaemonAnswer = { reached: true; body: any } | { reached: false; why: string };

async function askDaemon(configPath: string, endpoint: string, body: unknown): Promise<DaemonAnswer> {
  const { url, token } = resolveMcpEndpoint(configPath);
  if (!token) return { reached: false, why: 'the daemon has never run: no token found' };
  let res: Response;
  try {
    res = await fetch(new URL(endpoint, url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e: any) {
    if (e?.name === 'TimeoutError') return { reached: false, why: 'the daemon did not answer in time' };
    return { reached: false, why: `no daemon is running at ${new URL(url).host}` };
  }
  if (res.status === 404) return { reached: false, why: 'the running daemon is an older version; restart it after updating' };
  if (res.status === 401) return { reached: false, why: 'the running daemon uses a different token' };
  if (!res.ok) return { reached: false, why: `the daemon answered HTTP ${res.status}` };
  return { reached: true, body: await res.json() };
}
