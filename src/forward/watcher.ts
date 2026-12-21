import type { TelegramClient } from '@mtcute/bun';
import type { LogFn } from '../logger.js';
import type { Forwarder } from './forwarder.js';
import { normalizeMessage } from './normalize.js';
import type { ForwardStore } from './store.js';
import type { MessagePayload } from './types.js';

/** The few Telegram operations the watcher needs; faked in tests. */
export interface WatchClient {
  resolve(ref: string): Promise<{ id: number; isChannel: boolean }>;
  /** Messages with id > minId, newest first, at most `limit`. */
  history(chatId: number, opts: { minId: number; limit: number }): Promise<MessagePayload[]>;
  open(chatId: number): Promise<void>;
  close(chatId: number): Promise<void>;
}

export interface WatchTarget {
  /** Chat id or username, as written in the config. */
  ref: string | number;
  /** Deliver what was missed while the daemon was down. */
  resume: boolean;
}

export interface WatchSettings {
  pollIntervalMs: number;
  maxOpenChats: number;
  maxMessagesPerChat: number;
}

export interface ChatWatcherOptions {
  client: WatchClient;
  store: ForwardStore;
  forwarder: Pick<Forwarder, 'ingest'>;
  settings: () => WatchSettings;
  log: LogFn;
  /** Starting points for chats without a history cursor (first start after an upgrade). */
  initialCursors?: Map<string, number>;
  /** Pause between two chats, so many chats do not turn into a burst of requests. */
  requestGapMs?: number;
  now?: () => number;
}

interface RefState {
  ref: string;
  resume: boolean;
  /** When the chat was added; messages sent after this are delivered even if resolving it took a while. */
  since: number;
  chatId: number | null;
  nextAt: number;
  failures: number;
}

interface ChatState {
  id: number;
  isChannel: boolean;
  resume: boolean;
  since: number;
  /** The history cursor belongs to this run and can be trusted. */
  started: boolean;
  opened: boolean;
  nextAt: number;
  failures: number;
}

const MAX_RETRY_MS = 10 * 60_000;
const BASELINE_LIMIT = 100;

/**
 * Makes messages of named chats arrive reliably.
 *
 * Telegram may send few or no updates for some channels and supergroups, even
 * to members (https://core.telegram.org/api/updates#subscribing-to-updates-of-channelssupergroups).
 * Nothing reaches mtcute then, so it sees no gap to fill. Two remedies:
 *
 * - The first `maxOpenChats` channels are "opened": mtcute then polls
 *   getChannelDifference at the pace the server asks for.
 * - Every watched chat's history is read every `pollIntervalMs`, from a cursor
 *   that only history reads advance. (The highest id seen live is no use here:
 *   one live message after a gap would hide the gap.)
 *
 * The forwarder's dedupe makes the overlap harmless. All requests are made one
 * at a time; a flood wait pauses all requests of the same kind.
 */
export class ChatWatcher {
  private refs = new Map<string, RefState>();
  private chats = new Map<number, ChatState>();
  /** Telegram's flood waits are per method, so e.g. a long wait for resolving names must not stop polling. */
  private pausedUntil = { resolve: 0, poll: 0, open: 0 };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ticking = false;
  private running = false;
  private stopped = false;
  private staleCursorsPruned = false;

  constructor(private readonly opts: ChatWatcherOptions) {}

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /** Set the chats to watch. Call again after a config reload. */
  update(targets: WatchTarget[]) {
    const wanted = new Map<string, WatchTarget>();
    for (const t of targets) {
      const ref = String(t.ref).trim();
      const prev = wanted.get(ref);
      wanted.set(ref, { ref, resume: t.resume || (prev?.resume ?? false) });
    }
    for (const ref of [...this.refs.keys()]) {
      if (wanted.has(ref)) continue;
      const { chatId } = this.refs.get(ref)!;
      this.refs.delete(ref);
      if (chatId !== null && ![...this.refs.values()].some((r) => r.chatId === chatId)) this.release(chatId);
    }
    const now = this.now();
    for (const [ref, t] of wanted) {
      if (this.refs.has(ref)) continue;
      this.refs.set(ref, { ref, resume: t.resume, since: now, chatId: null, nextAt: now, failures: 0 });
    }
    if (this.running) this.schedule(0);
  }

  start() {
    this.running = true;
    this.pruneStaleCursors();
    this.schedule(0);
  }

  /** The Telegram client is destroyed right after this, so chats are not closed one by one. */
  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  status() {
    return [...this.refs.values()].map((r) => {
      const chat = r.chatId === null ? undefined : this.chats.get(r.chatId);
      return { ref: r.ref, chatId: r.chatId, state: !chat?.started ? 'starting' : chat.opened ? 'open' : 'polling' };
    });
  }

  /** Do one due piece of work. Returns false if nothing was due. */
  async tick(): Promise<boolean> {
    if (this.stopped) return false;
    const next = this.nextJob();
    if (!next || next.at > this.now()) return false;
    const { job } = next;
    try {
      if ('ref' in job) await this.resolve(job);
      else await this.poll(job);
      job.failures = 0;
    } catch (e: any) {
      if (this.stopped) return false;
      const name = 'ref' in job ? job.ref : job.id;
      const flood = floodWaitMs(e);
      if (flood !== null) {
        const kind = 'ref' in job ? 'resolve' : 'poll';
        this.pausedUntil[kind] = this.now() + flood;
        this.opts.log('warn', `watching ${name}: Telegram asked to wait ${Math.ceil(flood / 1000)}s; "${kind}" requests paused`);
      } else {
        job.failures++;
        const { pollIntervalMs } = this.opts.settings();
        const delay = Math.max(pollIntervalMs, Math.min(MAX_RETRY_MS, pollIntervalMs * 2 ** (job.failures - 1)));
        job.nextAt = this.now() + delay;
        this.opts.log('warn', `watching ${name} failed: ${e?.message ?? e}; retry in ${Math.round(delay / 1000)}s`);
      }
    }
    this.pruneStaleCursors();
    return true;
  }

  /** The earliest job and when it may run. A resolved chat goes before names still to be resolved. */
  private nextJob(): { job: RefState | ChatState; at: number } | null {
    let best: { job: RefState | ChatState; at: number } | null = null;
    const consider = (job: RefState | ChatState, pausedUntil: number) => {
      const at = Math.max(job.nextAt, pausedUntil);
      if (!best || at < best.at) best = { job, at };
    };
    for (const c of this.chats.values()) consider(c, this.pausedUntil.poll);
    for (const r of this.refs.values()) if (r.chatId === null) consider(r, this.pausedUntil.resolve);
    return best;
  }

  private async resolve(r: RefState) {
    const { id, isChannel } = await this.opts.client.resolve(r.ref);
    if (this.stopped || this.refs.get(r.ref) !== r) return;
    r.chatId = id;
    // The same chat may be named twice, e.g. by id and by username.
    if (this.chats.has(id)) return;
    this.chats.set(id, {
      id,
      isChannel,
      resume: r.resume,
      since: r.since,
      started: false,
      opened: false,
      nextAt: r.nextAt,
      failures: 0,
    });
  }

  private async poll(chat: ChatState) {
    const { client, store, log } = this.opts;
    const settings = this.opts.settings();
    const gone = () => this.stopped || this.chats.get(chat.id) !== chat;

    await this.syncOpen(chat, settings.maxOpenChats);
    if (gone()) return;

    let cursor: number | null = null;
    if (chat.started || chat.resume) cursor = store.getHistoryCursor(chat.id);
    if (cursor === null && chat.resume) cursor = this.opts.initialCursors?.get(String(chat.id)) ?? null;

    const limit = cursor === null ? BASELINE_LIMIT : settings.maxMessagesPerChat;
    let messages = await client.history(chat.id, { minId: cursor ?? 0, limit });
    if (gone()) return;
    const newest = messages.reduce((max, m) => Math.max(max, m.id), cursor ?? 0);

    if (cursor === null) {
      // No starting point: do not replay old history, only what was sent since the chat was added.
      const since = Math.floor(chat.since / 1000) * 1000; // Telegram dates have second precision
      messages = messages.filter((m) => Date.parse(m.date) >= since);
      log('info', `watching ${chat.id} from message ${newest}`);
    } else if (messages.length >= limit) {
      log('warn', `${chat.id}: ${limit} or more messages since ${cursor} (catchUp.maxMessagesPerChat); older ones skipped`);
    }

    let recovered = 0;
    let missedLive = false;
    for (const m of [...messages].sort((a, b) => a.id - b.id)) {
      if (this.opts.forwarder.ingest(m, 'history').duplicate) continue;
      recovered++;
      // mtcute does not dispatch messages this client sent itself, so those say nothing about updates.
      if (!m.isOutgoing) missedLive = true;
    }
    // Only after every message is stored, so a crash in between repeats the read.
    store.setHistoryCursor(chat.id, newest);
    if (recovered > 0) log('info', `${chat.id}: ${recovered} message(s) found in history that no update announced`);

    const wasStarted = chat.started;
    chat.started = true;
    chat.nextAt = this.now() + settings.pollIntervalMs;

    if (wasStarted && chat.opened && missedLive) {
      // mtcute stops polling an open chat after a failed request; reopening restarts it.
      chat.opened = false;
      await client.close(chat.id);
      if (gone()) return;
      await this.syncOpen(chat, settings.maxOpenChats);
    }
  }

  private async syncOpen(chat: ChatState, max: number) {
    if (!chat.isChannel || this.now() < this.pausedUntil.open) return;
    const { client, log } = this.opts;
    const open = [...this.chats.values()].filter((c) => c.opened).length;
    try {
      if (chat.opened && open > max) {
        chat.opened = false;
        await client.close(chat.id);
      } else if (!chat.opened && open < max) {
        await client.open(chat.id);
        if (this.stopped) return;
        if (this.chats.get(chat.id) === chat) chat.opened = true;
        else await client.close(chat.id);
      }
    } catch (e: any) {
      const flood = floodWaitMs(e);
      if (flood !== null) this.pausedUntil.open = this.now() + flood;
      log('warn', `cannot open ${chat.id}, relying on history polling: ${e?.message ?? e}`);
    }
  }

  private release(id: number) {
    const chat = this.chats.get(id);
    if (!chat) return;
    this.chats.delete(id);
    // If the chat is added again later, it starts fresh instead of replaying the time in between.
    this.opts.store.deleteHistoryCursor(id);
    this.opts.log('info', `no longer watching ${id}`);
    if (chat.opened) {
      this.opts.client.close(id).catch((e: any) => this.opts.log('warn', `cannot close ${id}: ${e?.message ?? e}`));
    }
  }

  /** Once per run: forget cursors of chats that left the config while the daemon was down. */
  private pruneStaleCursors() {
    if (this.staleCursorsPruned || this.stopped) return;
    if ([...this.refs.values()].some((r) => r.chatId === null)) return;
    this.staleCursorsPruned = true;
    this.opts.store.retainHistoryCursors([...this.chats.keys()]);
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), ms);
  }

  private async run() {
    if (this.ticking) return; // the running tick schedules the next one
    this.ticking = true;
    try {
      await this.tick();
    } catch (e: any) {
      this.opts.log('error', `chat watcher error: ${e?.stack ?? e}`);
    } finally {
      this.ticking = false;
    }
    const next = this.nextJob();
    if (!next) return; // update() restarts the loop
    const gap = this.opts.requestGapMs ?? 2_000;
    this.schedule(Math.max(gap, next.at - this.now()));
  }
}

/** Wait requested by a Telegram FLOOD_WAIT error in ms, or null for any other error. */
export function floodWaitMs(e: any): number | null {
  const text = `${e?.text ?? ''} ${e?.message ?? ''}`;
  if (!/FLOOD/.test(text)) return null;
  const seconds = typeof e?.seconds === 'number' ? e.seconds : Number(/WAIT_(\d+)/.exec(text)?.[1] ?? 60);
  return Math.max(1, seconds) * 1000;
}

export function telegramWatchClient(
  client: TelegramClient,
  log: LogFn,
  /** Live trusted-sender list (config can change on reload). */
  trustedUserIds: () => number[] = () => [],
): WatchClient {
  return {
    async resolve(ref) {
      const peer = await client.getPeer(/^-?\d+$/.test(ref) ? Number(ref) : ref);
      return { id: peer.id, isChannel: peer.type === 'chat' && peer.chatType !== 'group' };
    },
    async history(chatId, { minId, limit }) {
      const out: MessagePayload[] = [];
      for await (const msg of client.iterHistory(chatId, { minId, limit })) {
        if (msg.id <= minId) break;
        try {
          out.push(normalizeMessage(msg, trustedUserIds()));
        } catch (e: any) {
          log('error', `failed to process message ${chatId}:${msg.id}: ${e?.stack ?? e}`);
        }
      }
      return out;
    },
    open: (chatId) => client.openChat(chatId),
    close: (chatId) => client.closeChat(chatId),
  };
}
