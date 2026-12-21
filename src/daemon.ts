import { TelegramClient } from '@mtcute/bun';
import { Dispatcher } from '@mtcute/dispatcher';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { configHash } from './config-edit.js';
import { ConfigError, type DaemonConfig, getConfigPath, hardenPrivatePaths, loadDaemonConfig, privatePaths } from './config.js';
import { type CompiledRoute, compileRoutes, watchTargets } from './forward/filters.js';
import { Forwarder } from './forward/forwarder.js';
import { chatKind, normalizeMessage } from './forward/normalize.js';
import { DeliveryQueue } from './forward/queue.js';
import { ForwardStore } from './forward/store.js';
import { ChatWatcher, telegramWatchClient } from './forward/watcher.js';
import { sendWebhook } from './forward/webhook.js';
import { monitorClient, startHealthListener } from './health.js';
import { acquireSessionLock, LockHeldError, lockPathFor } from './lock.js';
import { createLogger } from './logger.js';
import { startHttpServer } from './server/http-server.js';
import { cleanupStaleMediaDirs } from './tools/media-temp.js';
import { createMcpServer, SERVER_VERSION } from './server/mcp-server.js';

/** Exit code when another process holds the session (launchd retries later). */
export const EXIT_LOCKED = 75;

/**
 * The long-running service: sole owner of the Telegram session. Serves MCP over
 * local HTTP, forwards new messages to webhooks, and keeps the delivery queue.
 */
export async function runDaemon(configArg?: string) {
  const configPath = getConfigPath(configArg);
  let config: DaemonConfig;
  /** Content of the config file at the last load attempt. */
  let seenHash: string | null = null;
  try {
    seenHash = fs.existsSync(configPath) ? configHash(configPath) : null;
    config = loadDaemonConfig(configPath, { createToken: true });
  } catch (e: any) {
    console.error(`telegram-mcp daemon: ${e instanceof ConfigError ? e.message : e?.stack ?? e}`);
    process.exit(78); // EX_CONFIG
  }
  const log = createLogger(config.logFile);
  log('info', `telegram-mcp daemon ${SERVER_VERSION} starting (pid ${process.pid}, config ${configPath})`);

  // drop stale temp media dirs (age-based) left by earlier runs. Best effort.
  try {
    const removed = cleanupStaleMediaDirs();
    if (removed > 0) log('info', `cleaned ${removed} stale tg-media-* temp dir(s)`);
  } catch (e: any) {
    log('warn', `stale media cleanup failed: ${e?.message ?? e}`);
  }

  let lock;
  try {
    lock = acquireSessionLock(lockPathFor(config.telegram.storagePath));
  } catch (e: any) {
    log('error', e instanceof LockHeldError ? e.message : `cannot lock session: ${e?.message ?? e}`);
    process.exit(EXIT_LOCKED);
  }
  process.on('exit', () => lock.release());

  if (!fs.existsSync(config.telegram.storagePath)) {
    log('error', `session file ${config.telegram.storagePath} does not exist; run "telegram-mcp login" first`);
    lock.release();
    process.exit(78);
  }

  // Routes and delivery settings are reloadable; everything else needs a restart.
  let routes: CompiledRoute[] = compileRoutes(config.routes);
  const routeByName = () => new Map(routes.map((r) => [r.name, r]));
  let routeMap = routeByName();

  const store = new ForwardStore(path.join(config.dataDir, 'forwarder.sqlite'));
  // session, sqlite queue, config, token and log must not be group/world-readable.
  hardenPrivatePaths(config, (msg) => log('warn', msg));
  const queue = new DeliveryQueue({
    store,
    resolveRoute: (name) => routeMap.get(name),
    send: (job, route) => sendWebhook(job, route, config.delivery.timeoutMs),
    policy: () => config.delivery,
    log,
  });
  const forwarder = new Forwarder(store, queue, () => routes, log);
  // Read before the client starts: mtcute's catch-up moves these past gaps it could not fill.
  const initialCursors = store.upgradedHistoryCursors ? store.allCursors() : undefined;

  const client = new TelegramClient({
    apiId: config.telegram.apiId,
    apiHash: config.telegram.apiHash,
    storage: config.telegram.storagePath,
    updates: { catchUp: config.catchUp.enabled },
  });

  const watcher = new ChatWatcher({
    client: telegramWatchClient(client, log, () => config.authz.trustedUserIds),
    store,
    forwarder,
    settings: () => ({ ...config.watch, maxMessagesPerChat: config.catchUp.maxMessagesPerChat }),
    initialCursors,
    log,
  });

  const health = monitorClient(client, log);

  const dp = Dispatcher.for(client);
  dp.onNewMessage((msg) => {
    try {
      forwarder.ingest(normalizeMessage(msg, config.authz.trustedUserIds), 'update');
    } catch (e: any) {
      log('error', `failed to process message ${msg.chat.id}:${msg.id}: ${e?.stack ?? e}`);
    }
  });

  const notLoggedIn = () => {
    throw new Error('the session is not logged in; run "telegram-mcp login" in a terminal first');
  };
  let me;
  try {
    me = await client.start({ phone: notLoggedIn, code: notLoggedIn, password: notLoggedIn });
  } catch (e: any) {
    log('error', `failed to start Telegram client: ${e?.message ?? e}`);
    await client.destroy().catch(() => {});
    lock.release();
    process.exit(1);
  }
  log('info', `connected to Telegram as ${me.username ? `@${me.username}` : me.id}`);

  queue.start();
  health.start();

  let http: ReturnType<typeof startHttpServer> | undefined;
  try {
    http = startHttpServer({
      host: config.mcp.host,
      port: config.mcp.port,
      token: config.mcp.token,
      createServer: () => createMcpServer(client, privatePaths(config), config.authz),
      log,
      health: () => health.status(),
      admin: {
        reload: () => ({
          ...reload('webhook command'),
          configPath: fs.existsSync(configPath) ? fs.realpathSync(configPath) : configPath,
        }),
        async resolveChats(refs) {
          const out: unknown[] = [];
          for (const ref of refs) {
            try {
              const peer = await client.getPeer(/^-?\d+$/.test(ref) ? Number(ref) : ref);
              out.push({ ref, id: peer.id, title: peer.displayName, type: chatKind(peer) });
            } catch (e: any) {
              out.push({ ref, error: String(e?.message ?? e) });
            }
          }
          return out;
        },
      },
      status: () => ({
        version: SERVER_VERSION,
        pid: process.pid,
        user: { id: me.id, username: me.username },
        health: health.status(),
        sessions: http?.sessionCount() ?? 0,
        routes: routes.map((r) => ({ name: r.name, enabled: r.enabled, url: r.url })),
        watching: watcher.status(),
        queue: store.counts(),
      }),
    });
  } catch (e: any) {
    log('error', `cannot listen on ${config.mcp.host}:${config.mcp.port}: ${e?.message ?? e}`);
    await client.destroy().catch(() => {});
    lock.release();
    process.exit(1);
  }
  const httpServer = http!;
  log('info', `MCP endpoint listening on ${httpServer.url}`);
  const healthListener = config.health ? startHealthListener({ ...config.health, status: () => health.status(), log }) : null;

  watcher.update(watchTargets(config));
  watcher.start();

  // Prune the dedupe log once a day.
  const prune = () => {
    const removed = store.pruneSeen(Date.now() - config.dedupe.retentionDays * 86_400_000);
    if (removed > 0) log('info', `pruned ${removed} old dedupe entries`);
  };
  prune();
  const pruneTimer = setInterval(prune, 86_400_000);

  // Config reload: on SIGHUP, when the file changes, or when a `webhook` command asks for it.
  // A function declaration, because the HTTP server above already refers to it.
  function reload(why: string): { ok: boolean; error?: string } {
    try {
      seenHash = configHash(configPath); // before loading, so a change made meanwhile is loaded again
      const next = loadDaemonConfig(configPath);
      if (
        next.telegram.storagePath !== config.telegram.storagePath ||
        next.telegram.apiId !== config.telegram.apiId ||
        next.mcp.host !== config.mcp.host ||
        next.mcp.port !== config.mcp.port ||
        next.mcp.token !== config.mcp.token ||
        next.dataDir !== config.dataDir ||
        next.health?.host !== config.health?.host ||
        next.health?.port !== config.health?.port
      ) {
        log('warn', 'telegram/mcp/health/dataDir settings changed; restart the daemon to apply them');
      }
      config = { ...config, routes: next.routes, delivery: next.delivery, dedupe: next.dedupe, catchUp: next.catchUp, watch: next.watch };
      routes = compileRoutes(next.routes);
      routeMap = routeByName();
      // Chats added now start from now; only a restart resumes.
      watcher.update(watchTargets(config).map((t) => ({ ...t, resume: false })));
      log('info', `config reloaded (${why}): ${routes.length} route(s): ${routes.map((r) => r.name).join(', ') || '-'}`);
      queue.kick();
      return { ok: true };
    } catch (e: any) {
      log('error', `config reload failed (${why}), keeping previous config: ${e?.message ?? e}`);
      return { ok: false, error: String(e?.message ?? e) };
    }
  }
  process.on('SIGHUP', () => reload('SIGHUP'));
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    // Watch the directory: editors often replace the file instead of writing it in place.
    fs.watch(path.dirname(configPath), (_event, file) => {
      if (file && file.toString() !== path.basename(configPath)) return;
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        // Already loaded, e.g. on request of the command that wrote it.
        try {
          if (configHash(configPath) === seenHash) return;
        } catch {
          // unreadable: let reload() report it
        }
        reload('file changed');
      }, 500);
    });
  } catch (e: any) {
    log('warn', `cannot watch ${configPath} (${e?.message ?? e}); use SIGHUP to reload`);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', `${signal} received, shutting down`);
    clearInterval(pruneTimer);
    watcher.stop();
    health.stop();
    healthListener?.stop();
    await httpServer.stop().catch(() => {});
    await queue.stop().catch(() => {});
    await client.destroy().catch(() => {});
    store.close();
    lock.release();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
