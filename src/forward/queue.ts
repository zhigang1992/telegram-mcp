import type { CompiledRoute } from './filters.js';
import type { DeliveryJob, ForwardStore } from './store.js';
import { WebhookError } from './webhook.js';

export interface RetryPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
  /** 0 = retry forever. */
  maxAttempts: number;
}

/** Exponential backoff with ±20% jitter. `attempt` is the number of failed attempts so far (>= 1). */
export function computeBackoff(attempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const exp = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(policy.maxDelayMs, exp);
  return Math.round(capped * (0.8 + 0.4 * random()));
}

export interface QueueOptions {
  store: ForwardStore;
  resolveRoute: (name: string) => CompiledRoute | undefined;
  send: (job: DeliveryJob, route: CompiledRoute) => Promise<void>;
  policy: () => RetryPolicy & { concurrency: number; pollIntervalMs: number };
  now?: () => number;
  random?: () => number;
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

/**
 * Persistent webhook delivery queue. Jobs live in SQLite until delivered, so a
 * webhook outage or a daemon restart never drops a message (at-least-once).
 */
export class DeliveryQueue {
  private inFlight = new Set<number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = true;
  private pass: Promise<void> | null = null;
  private kicked = false;

  constructor(private readonly opts: QueueOptions) {}

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** Deliver every job that is due now. Resolves when they have all settled. */
  async runOnce(): Promise<number> {
    const p = this.opts.policy();
    const jobs = this.opts.store.dueDeliveries(this.now(), Math.max(p.concurrency * 4, 16), this.inFlight);
    let done = 0;
    const queue = [...jobs];
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        await this.deliver(job);
        done++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(p.concurrency, queue.length) }, worker));
    return done;
  }

  private async deliver(job: DeliveryJob) {
    const { store, log } = this.opts;
    const route = this.opts.resolveRoute(job.route);
    if (!route) {
      // Route removed from config: keep the job (dead) so it can be inspected or requeued.
      store.markFailed(job.id, `route "${job.route}" is no longer configured`, null);
      log?.('warn', `delivery ${job.uid}: route "${job.route}" no longer exists; marked dead`);
      return;
    }
    this.inFlight.add(job.id);
    try {
      await this.opts.send(job, route);
      store.markDelivered(job.id);
      log?.('info', `delivered ${job.messageKey} to route "${job.route}" (attempt ${job.attempts + 1})`);
    } catch (e: any) {
      const attempts = job.attempts + 1;
      const policy = this.opts.policy();
      const msg = String(e?.message ?? e);
      if (policy.maxAttempts > 0 && attempts >= policy.maxAttempts) {
        store.markFailed(job.id, msg, null);
        log?.('error', `delivery ${job.messageKey} -> "${job.route}" gave up after ${attempts} attempts: ${msg}`);
      } else {
        let delay = computeBackoff(attempts, policy, this.opts.random);
        if (e instanceof WebhookError && e.retryAfterMs !== null) {
          delay = Math.min(policy.maxDelayMs, Math.max(delay, e.retryAfterMs));
        }
        store.markFailed(job.id, msg, this.now() + delay);
        log?.('warn', `delivery ${job.messageKey} -> "${job.route}" failed (attempt ${attempts}): ${msg}; retry in ${delay}ms`);
      }
    } finally {
      this.inFlight.delete(job.id);
    }
  }

  start() {
    this.stopped = false;
    this.schedule(0);
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pass) await this.pass;
  }

  /** Wake the worker (e.g. after new jobs were enqueued). */
  kick() {
    if (this.stopped) return;
    if (this.running) this.kicked = true;
    else this.schedule(0);
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private async tick() {
    if (this.running || this.stopped) return;
    this.running = true;
    this.pass = (async () => {
      try {
        while (!this.stopped && (await this.runOnce()) > 0) {
          // keep draining while there is due work
        }
      } catch (e: any) {
        this.opts.log?.('error', `delivery queue error: ${e?.message ?? e}`);
      }
    })();
    await this.pass;
    this.pass = null;
    this.running = false;
    if (this.kicked) {
      this.kicked = false;
      this.schedule(0);
      return;
    }
    const { pollIntervalMs } = this.opts.policy();
    const next = this.opts.store.nextDueAt();
    const wait = next === null ? pollIntervalMs * 30 : Math.max(0, Math.min(next - this.now(), pollIntervalMs * 30));
    this.schedule(Math.max(wait, pollIntervalMs));
  }
}
