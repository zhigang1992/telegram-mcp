import type { TelegramClient } from '@mtcute/bun';
import { hostAllowed } from './host-guard.js';
import type { LogFn } from './logger.js';

export type HealthReason = 'unauthorized' | 'disconnected' | 'no_response';
export type HealthStatus = { ok: true } | { ok: false; reason: HealthReason };

export interface HealthMonitorOptions {
  /** A cheap authenticated Telegram call. */
  probe: (signal: AbortSignal) => Promise<unknown>;
  log: LogFn;
  now?: () => number;
  probeIntervalMs?: number;
  /** Delay before probing again after a failure. */
  retryIntervalMs?: number;
  probeTimeoutMs?: number;
  /** How long a reconnect may take before it counts as an outage. */
  graceMs?: number;
}

/**
 * Knows whether the Telegram connection is usable, without any Telegram call
 * per health request. Two sources:
 * - mtcute's connection state, which reports drops at once. Reconnects shorter
 *   than `graceMs` are ignored.
 * - A periodic authenticated call, which catches what the state misses: a
 *   connection that looks open but is dead, or a session that was logged out.
 *   Two failures in a row count.
 */
export class HealthMonitor {
  private downSince: number | null = null;
  private failures = 0;
  private unauthorized = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private lastLogged = 'ok';

  constructor(private readonly opts: HealthMonitorOptions) {}

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  onConnectionState(state: string) {
    if (state === 'connected' || state === 'updating') this.downSince = null;
    else this.downSince ??= this.now();
  }

  status(): HealthStatus {
    if (this.unauthorized) return { ok: false, reason: 'unauthorized' };
    if (this.downSince !== null && this.now() - this.downSince >= (this.opts.graceMs ?? 60_000)) {
      return { ok: false, reason: 'disconnected' };
    }
    if (this.failures >= 2) return { ok: false, reason: 'no_response' };
    return { ok: true };
  }

  /** Run one probe and record the result. */
  async check(): Promise<void> {
    const timeoutMs = this.opts.probeTimeoutMs ?? 15_000;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('timeout'));
          abort.abort();
        }, timeoutMs);
      });
      await Promise.race([this.opts.probe(abort.signal), timeout]);
      this.healthy();
    } catch (e: any) {
      if (e?.code === 401) this.unauthorized = true;
      // A flood wait is an answer to an authenticated request, so the connection works.
      else if (e?.code === 420) this.healthy();
      else this.failures++;
    } finally {
      clearTimeout(timer);
    }
    this.logChange();
  }

  private healthy() {
    this.failures = 0;
    this.unauthorized = false;
    this.downSince = null;
  }

  private logChange() {
    const s = this.status();
    const text = s.ok ? 'ok' : s.reason;
    if (text === this.lastLogged || this.stopped) return;
    this.lastLogged = text;
    this.opts.log(s.ok ? 'info' : 'warn', `Telegram connection health: ${text}`);
  }

  start() {
    const loop = async () => {
      await this.check();
      if (this.stopped) return;
      const bad = this.failures > 0 || this.unauthorized;
      this.timer = setTimeout(loop, bad ? (this.opts.retryIntervalMs ?? 15_000) : (this.opts.probeIntervalMs ?? 60_000));
    };
    this.timer = setTimeout(loop, this.opts.probeIntervalMs ?? 60_000);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

export function monitorClient(client: TelegramClient, log: LogFn): HealthMonitor {
  const monitor = new HealthMonitor({
    log,
    probe: (abortSignal) => client.call({ _: 'updates.getState' }, { abortSignal }),
  });
  client.onConnectionState.add((state) => monitor.onConnectionState(state));
  return monitor;
}

export function healthResponse(status: HealthStatus): Response {
  return Response.json(status, { status: status.ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * Health-only listener that may be bound to a LAN address: serves GET /health
 * and nothing else. If the address is not available yet (no network at boot),
 * it keeps trying instead of stopping the daemon.
 */
export function startHealthListener(opts: {
  host: string;
  port: number;
  status: () => HealthStatus;
  log: LogFn;
  retryMs?: number;
}) {
  let server: ReturnType<typeof Bun.serve> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let warned = false;
  const listen = () => {
    timer = null;
    try {
      server = Bun.serve({
        hostname: opts.host,
        port: opts.port,
        fetch(req) {
          // reject Host headers that are not ours (DNS-rebinding surface).
          if (!hostAllowed(req.headers.get('host'), opts.host)) return new Response('Forbidden', { status: 403 });
          const isRead = req.method === 'GET' || req.method === 'HEAD';
          if (!isRead || new URL(req.url).pathname !== '/health') return new Response('Not found', { status: 404 });
          return healthResponse(opts.status());
        },
      });
      opts.log('info', `health endpoint listening on http://${opts.host}:${server.port}/health`);
    } catch (e: any) {
      if (!warned) opts.log('warn', `cannot listen on ${opts.host}:${opts.port} for health checks, retrying: ${e?.message ?? e}`);
      warned = true;
      timer = setTimeout(listen, opts.retryMs ?? 30_000);
    }
  };
  listen();
  return {
    port: () => server?.port ?? null,
    stop() {
      if (timer) clearTimeout(timer);
      server?.stop(true);
    },
  };
}
