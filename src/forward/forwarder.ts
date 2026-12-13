import type { CompiledRoute } from './filters.js';
import { matchingRoutes } from './filters.js';
import type { DeliveryQueue } from './queue.js';
import type { ForwardStore } from './store.js';
import type { MessagePayload, MessageSource } from './types.js';

export interface IngestResult {
  duplicate: boolean;
  routes: string[];
}

/**
 * Entry point for every message the daemon sees (live updates, mtcute
 * catch-up, history backfill). Dedupes by chatId:msgId, matches routes and
 * enqueues one delivery per matched route.
 */
export class Forwarder {
  constructor(
    private readonly store: ForwardStore,
    private readonly queue: Pick<DeliveryQueue, 'kick'> | null,
    private readonly getRoutes: () => CompiledRoute[],
    private readonly log?: (level: 'info' | 'warn' | 'error', msg: string) => void,
  ) {}

  ingest(payload: MessagePayload, source: MessageSource): IngestResult {
    if (this.store.hasSeen(payload.key)) return { duplicate: true, routes: [] };
    const routes = matchingRoutes(this.getRoutes(), payload).map((r) => r.name);
    const fresh = this.store.recordMessage(payload, source, routes);
    if (!fresh) return { duplicate: true, routes: [] };
    if (routes.length > 0) {
      this.log?.('info', `message ${payload.key} (${source}) -> ${routes.join(', ')}`);
      this.queue?.kick();
    }
    return { duplicate: false, routes };
  }
}
