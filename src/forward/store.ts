import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MessagePayload, MessageSource } from './types.js';

export interface DeliveryJob {
  id: number;
  uid: string;
  route: string;
  messageKey: string;
  source: MessageSource;
  payload: MessagePayload;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  lastError: string | null;
  status: 'pending' | 'dead';
}

interface DeliveryRow {
  id: number;
  uid: string;
  route: string;
  message_key: string;
  source: string;
  payload: string;
  attempts: number;
  next_attempt_at: number;
  created_at: number;
  last_error: string | null;
  status: string;
}

/**
 * Persistent state of the forwarder (SQLite, separate from the Telegram session):
 * - seen:        dedupe log of processed messages, keyed by "chatId:msgId"
 * - chat_cursor: highest message id processed per chat, for history catch-up
 * - history_cursor: per watched chat, the id up to which history was read; unlike
 *                chat_cursor, live updates do not move it, so it never skips a gap
 * - deliveries:  webhook retry queue; a row is deleted once delivered
 */
export class ForwardStore {
  readonly db: Database;
  /** The database predates history cursors (first start after an upgrade). */
  readonly upgradedHistoryCursors: boolean;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file, { create: true });
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    const hasTable = (name: string) =>
      this.db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== null;
    this.upgradedHistoryCursors = hasTable('chat_cursor') && !hasTable('history_cursor');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS history_cursor (
        chat_id TEXT PRIMARY KEY,
        last_msg_id INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seen (
        key TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS seen_at_idx ON seen(seen_at);
      CREATE TABLE IF NOT EXISTS chat_cursor (
        chat_id TEXT PRIMARY KEY,
        last_msg_id INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uid TEXT NOT NULL UNIQUE,
        route TEXT NOT NULL,
        message_key TEXT NOT NULL,
        source TEXT NOT NULL,
        payload TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_error TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        UNIQUE(route, message_key)
      );
      CREATE INDEX IF NOT EXISTS deliveries_due_idx ON deliveries(status, next_attempt_at);
    `);
  }

  close() {
    this.db.close();
  }

  hasSeen(key: string): boolean {
    return this.db.query('SELECT 1 FROM seen WHERE key = ?').get(key) !== null;
  }

  /**
   * Record a message and enqueue one delivery per matched route, atomically.
   * Returns false (and does nothing) if the message was already processed.
   */
  recordMessage(payload: MessagePayload, source: MessageSource, routes: string[], now = Date.now()): boolean {
    const tx = this.db.transaction(() => {
      const res = this.db.query('INSERT OR IGNORE INTO seen (key, seen_at) VALUES (?, ?)').run(payload.key, now);
      if (res.changes === 0) return false;
      this.db
        .query(
          `INSERT INTO chat_cursor (chat_id, last_msg_id, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(chat_id) DO UPDATE SET
             last_msg_id = MAX(last_msg_id, excluded.last_msg_id),
             updated_at = excluded.updated_at`,
        )
        .run(String(payload.chat.id), payload.id, now);
      const body = JSON.stringify(payload);
      const ins = this.db.query(
        `INSERT OR IGNORE INTO deliveries (uid, route, message_key, source, payload, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const route of routes) ins.run(randomUUID(), route, payload.key, source, body, now, now);
      return true;
    });
    return tx() as boolean;
  }

  getCursor(chatId: number | string): number | null {
    const row = this.db.query('SELECT last_msg_id FROM chat_cursor WHERE chat_id = ?').get(String(chatId)) as
      | { last_msg_id: number }
      | null;
    return row ? row.last_msg_id : null;
  }

  allCursors(): Map<string, number> {
    const rows = this.db.query('SELECT chat_id, last_msg_id FROM chat_cursor').all() as Array<{
      chat_id: string;
      last_msg_id: number;
    }>;
    return new Map(rows.map((r) => [r.chat_id, r.last_msg_id]));
  }

  getHistoryCursor(chatId: number): number | null {
    const row = this.db.query('SELECT last_msg_id FROM history_cursor WHERE chat_id = ?').get(String(chatId)) as
      | { last_msg_id: number }
      | null;
    return row ? row.last_msg_id : null;
  }

  setHistoryCursor(chatId: number, msgId: number) {
    this.db
      .query('INSERT OR REPLACE INTO history_cursor (chat_id, last_msg_id) VALUES (?, ?)')
      .run(String(chatId), msgId);
  }

  deleteHistoryCursor(chatId: number) {
    this.db.query('DELETE FROM history_cursor WHERE chat_id = ?').run(String(chatId));
  }

  /** Delete the history cursors of all other chats. */
  retainHistoryCursors(chatIds: number[]) {
    this.db
      .query('DELETE FROM history_cursor WHERE chat_id NOT IN (SELECT CAST(value AS TEXT) FROM json_each(?))')
      .run(JSON.stringify(chatIds));
  }

  dueDeliveries(now: number, limit: number, excludeIds: Iterable<number> = []): DeliveryJob[] {
    const ex = [...excludeIds];
    const exclusion = ex.length > 0 ? `AND id NOT IN (${ex.map(() => '?').join(',')})` : '';
    const rows = this.db
      .query(
        `SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ? ${exclusion}
         ORDER BY next_attempt_at, id LIMIT ?`,
      )
      .all(now, ...ex, limit) as DeliveryRow[];
    return rows.map(rowToJob);
  }

  nextDueAt(): number | null {
    const row = this.db.query(`SELECT MIN(next_attempt_at) AS t FROM deliveries WHERE status = 'pending'`).get() as {
      t: number | null;
    };
    return row.t;
  }

  markDelivered(id: number) {
    this.db.query('DELETE FROM deliveries WHERE id = ?').run(id);
  }

  markFailed(id: number, error: string, nextAttemptAt: number | null) {
    if (nextAttemptAt === null) {
      this.db
        .query(`UPDATE deliveries SET attempts = attempts + 1, last_error = ?, status = 'dead' WHERE id = ?`)
        .run(error, id);
    } else {
      this.db
        .query('UPDATE deliveries SET attempts = attempts + 1, last_error = ?, next_attempt_at = ? WHERE id = ?')
        .run(error, nextAttemptAt, id);
    }
  }

  getDelivery(id: number): DeliveryJob | null {
    const row = this.db.query('SELECT * FROM deliveries WHERE id = ?').get(id) as DeliveryRow | null;
    return row ? rowToJob(row) : null;
  }

  /** Put dead deliveries back into the queue. */
  requeueDead(now = Date.now()): number {
    return this.db
      .query(`UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = ? WHERE status = 'dead'`)
      .run(now).changes;
  }

  counts(): { pending: number; dead: number; seen: number } {
    const q = (sql: string) => (this.db.query(sql).get() as { n: number }).n;
    return {
      pending: q(`SELECT COUNT(*) AS n FROM deliveries WHERE status = 'pending'`),
      dead: q(`SELECT COUNT(*) AS n FROM deliveries WHERE status = 'dead'`),
      seen: q('SELECT COUNT(*) AS n FROM seen'),
    };
  }

  pruneSeen(olderThan: number): number {
    return this.db.query('DELETE FROM seen WHERE seen_at < ?').run(olderThan).changes;
  }
}

function rowToJob(r: DeliveryRow): DeliveryJob {
  return {
    id: r.id,
    uid: r.uid,
    route: r.route,
    messageKey: r.message_key,
    source: r.source as MessageSource,
    payload: JSON.parse(r.payload),
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    createdAt: r.created_at,
    lastError: r.last_error,
    status: r.status as 'pending' | 'dead',
  };
}
