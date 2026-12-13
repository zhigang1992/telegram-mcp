import type { Message, TelegramClient } from '@mtcute/bun';
import type { Forwarder } from './forwarder.js';
import { normalizeMessage } from './normalize.js';
import type { ForwardStore } from './store.js';

/**
 * Fill gaps after downtime by reading chat history.
 *
 * mtcute's catch-up (getDifference) covers most of the downtime, but it can
 * give up on long gaps ("difference too long"). For the chats listed here we
 * also read history newer than the last message id we processed. The first
 * time a chat is seen there is no cursor; we only record the newest id so we
 * do not flood webhooks with old history.
 */
export async function backfillHistory(opts: {
  client: TelegramClient;
  store: ForwardStore;
  forwarder: Forwarder;
  chats: Array<string | number>;
  maxMessagesPerChat: number;
  /**
   * Cursors read before the client started. mtcute's own catch-up runs first and
   * moves the live cursors forward, which would hide a gap it could not fill.
   */
  cursorSnapshot: Map<string, number>;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
}) {
  const { client, store, forwarder, log } = opts;
  const unique = [...new Set(opts.chats.map((c) => String(c)))];
  for (const ref of unique) {
    try {
      const input = /^-?\d+$/.test(ref) ? Number(ref) : ref;
      const peer = await client.getPeer(input);
      const chatId = peer.id;
      const cursor = opts.cursorSnapshot.get(String(chatId)) ?? store.getCursor(chatId);
      if (cursor === null) {
        const latest = await client.getHistory(input, { limit: 1 });
        if (latest.length > 0) store.setCursor(chatId, latest[0].id);
        log('info', `history catch-up: ${ref} has no cursor yet; starting from message ${latest[0]?.id ?? 0}`);
        continue;
      }
      const collected: Message[] = [];
      for await (const msg of client.iterHistory(input, { minId: cursor, limit: opts.maxMessagesPerChat })) {
        if (msg.id <= cursor) break;
        collected.push(msg);
      }
      collected.sort((a, b) => a.id - b.id);
      let queued = 0;
      for (const msg of collected) {
        const res = forwarder.ingest(normalizeMessage(msg), 'history');
        if (!res.duplicate) queued++;
      }
      if (collected.length >= opts.maxMessagesPerChat) {
        log('warn', `history catch-up: ${ref} hit maxMessagesPerChat (${opts.maxMessagesPerChat}); older messages skipped`);
      }
      log('info', `history catch-up: ${ref}: ${collected.length} newer than ${cursor}, ${queued} new`);
    } catch (e: any) {
      log('warn', `history catch-up for ${ref} failed: ${e?.message ?? e}`);
    }
  }
}
