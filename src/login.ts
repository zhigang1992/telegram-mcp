import { TelegramClient, tl, User } from '@mtcute/bun';
import { normalizePhoneNumber } from '@mtcute/bun/utils.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigError, getConfigPath, loadDaemonConfig } from './config.js';
import { acquireSessionLock, LockHeldError, lockPathFor } from './lock.js';

/**
 * Masks a normalized (digits-only) phone number for logging: keeps the
 * country code and the last 4 digits, e.g. `+7921***4875`.
 */
export function maskPhone(digits: string): string {
  if (digits.length <= 8) {
    return `${digits.slice(0, 1)}${'*'.repeat(Math.max(digits.length - 2, 0))}${digits.slice(-1)}`;
  }
  return `+${digits.slice(0, 4)}${'*'.repeat(digits.length - 8)}${digits.slice(-4)}`;
}

/**
 * The subset of mtcute's `SentCode` we log about. Kept structural so the
 * logging helper is unit-testable without a live client.
 */
export interface SentCodeInfo {
  type: string;
  nextType: string;
  timeout: number;
  length: number;
  beginning?: string;
}

/**
 * Builds the human-readable lines describing a sent confirmation code,
 * following the mtcute sign-in guide: where it went, how long it lives,
 * how long to wait before a resend, and which delivery method a resend
 * would use (`nextType`). Pure so it can be tested.
 */
export function describeSentCode(sent: SentCodeInfo): string[] {
  const lines: string[] = [];
  const where =
    sent.type === 'app'
      ? 'the "Telegram" service chat inside your Telegram app (pinned at the top of your chat list)'
      : `your phone via ${sent.type}`;
  lines.push(
    `Confirmation code sent via ${sent.type} — check ${where}. It expires in ~5 minutes.`,
  );
  if (sent.length > 0) {
    lines.push(`Code length: ${sent.length} digits.`);
  }
  if (sent.beginning) {
    lines.push(`Message begins with: "${sent.beginning}"`);
  }
  if (sent.nextType && sent.nextType !== 'none') {
    lines.push(`If you request a new code, it will be sent via ${sent.nextType}.`);
  } else {
    lines.push('No other delivery method is available for a resend.');
  }
  if (sent.timeout > 0) {
    lines.push(
      `Wait ${sent.timeout}s before requesting a new code — repeated requests get rate-limited.`,
    );
  }
  lines.push('Type "resend" at the code prompt to request a new code manually.');
  return lines;
}

/**
 * True if the user's input at the code prompt asks for a resend.
 */
export function isResendInput(input: string): boolean {
  const s = input.trim().toLowerCase();
  return s === 'resend' || s === 'r';
}

/**
 * Whole seconds the user should still wait before a resend is safe,
 * given the server-requested `timeoutSec` and when the code was sent.
 * Returns 0 once the wait has elapsed (or if no wait was requested).
 * Pure so it can be tested.
 */
export function resendWaitSeconds(
  sentAtMs: number,
  timeoutSec: number,
  nowMs: number,
): number {
  if (timeoutSec <= 0) return 0;
  return Math.max(0, Math.ceil((sentAtMs + timeoutSec * 1000 - nowMs) / 1000));
}

/**
 * Interactive login. Creates (or checks) the session file the daemon uses.
 * Holds the session lock, so it refuses to run while the daemon is running.
 */
export async function runLogin(configArg?: string) {
  let config;
  try {
    config = loadDaemonConfig(getConfigPath(configArg), { createToken: true });
  } catch (e: any) {
    console.error(e instanceof ConfigError ? e.message : e);
    process.exit(78);
  }
  const storage = config.telegram.storagePath;
  let lock;
  try {
    lock = acquireSessionLock(lockPathFor(storage));
  } catch (e: any) {
    console.error(e instanceof LockHeldError ? `${e.message}\nStop the daemon before logging in.` : e);
    process.exit(75);
  }
  fs.mkdirSync(path.dirname(storage), { recursive: true });
  console.error(`Session file: ${storage}`);
  const client = new TelegramClient({ apiId: config.telegram.apiId, apiHash: config.telegram.apiHash, storage });
  try {
    const me = await interactiveSignIn(client);
    console.error(`Logged in as ${me.username ? `@${me.username}` : me.id}. You can now start the daemon.`);
  } finally {
    await client.destroy().catch(() => {});
    lock.release();
  }
  process.exit(0);
}

/**
 * Interactive sign-in built directly on mtcute's low-level auth methods
 * (sendCode / signIn / resendCode / checkPassword) rather than the
 * `start()` helper, because `start()` offers no way to resend a code.
 * Mirrors the manual sign-in flow in the mtcute guide.
 */
async function interactiveSignIn(client: TelegramClient) {
  // 1. Already signed in? (getMe is the cheapest auth-required call.)
  try {
    const me = await client.getMe();
    console.error(
      `Already signed in as ${me.username ? `@${me.username}` : me.id} (id ${me.id}). Nothing to do.`,
    );
    return me;
  } catch (e) {
    if (tl.RpcError.is(e, 'SESSION_PASSWORD_NEEDED')) {
      console.error('A session exists but 2FA password is required.');
      return promptPassword(client);
    }
    if (!tl.RpcError.is(e, 'AUTH_KEY_UNREGISTERED')) throw e;
    // Not signed in yet — continue below.
  }

  // 2. Phone number. Echo the exact number mtcute will send (masked) so
  //    number/format mismatches can be ruled out from the login output.
  const raw = await client.input('phone > ');
  const phone = normalizePhoneNumber(raw);
  console.error(`Login number (normalized, masked): ${maskPhone(phone)}`);

  // 3. Send the code.
  let sent = await sendCodeOrPassword(client, phone);
  if (sent instanceof User) {
    // Server returned the user directly (future auth token) — already in.
    return sent;
  }
  if (sent.type === 'email_required') {
    throw new Error('Email login setup is required to sign in');
  }
  for (const line of describeSentCode(sent)) console.error(line);
  let sentAt = Date.now();

  // 4. Code prompt loop with manual resend.
  for (;;) {
    const input = (await client.input('code (or "resend" for a new code) > ')).trim();

    if (isResendInput(input)) {
      const wait = resendWaitSeconds(sentAt, sent.timeout, Date.now());
      if (wait > 0) {
        console.error(
          `Telegram asked to wait ${sent.timeout}s before a new code — ${wait}s remaining. Resending now may trigger a rate limit (FLOOD_WAIT).`,
        );
        const ans = (await client.input('Resend anyway? [y/N] ')).trim().toLowerCase();
        if (ans !== 'y' && ans !== 'yes') continue;
      }
      console.error('Requesting a new code...');
      try {
        sent = await client.resendCode({ phone, phoneCodeHash: sent.phoneCodeHash });
      } catch (e) {
        if (tl.RpcError.is(e)) {
          console.error(`Telegram refused the resend: ${e.text}. Wait a few minutes before trying again.`);
          continue;
        }
        throw e;
      }
      if (sent.type === 'email_required') {
        throw new Error('Email login setup is required to sign in');
      }
      sentAt = Date.now();
      for (const line of describeSentCode(sent)) console.error(line);
      continue;
    }

    if (!input) {
      console.error('Enter the code, or type "resend" to request a new one.');
      continue;
    }

    try {
      return await client.signIn({ phone, phoneCodeHash: sent.phoneCodeHash, phoneCode: input });
    } catch (e) {
      if (tl.RpcError.is(e, 'SESSION_PASSWORD_NEEDED')) {
        console.error('2FA is enabled on this account.');
        return promptPassword(client);
      }
      if (tl.RpcError.is(e, 'PHONE_CODE_INVALID')) {
        console.error('Invalid code. Try again, or type "resend" for a new code.');
        continue;
      }
      if (tl.RpcError.is(e, 'PHONE_CODE_EXPIRED')) {
        console.error('That code has expired. Type "resend" to request a new one.');
        continue;
      }
      throw e;
    }
  }
}

/**
 * Calls sendCode, but if the server reports 2FA is required (no code sent),
 * falls through to the password prompt instead.
 */
async function sendCodeOrPassword(client: TelegramClient, phone: string) {
  try {
    return await client.sendCode({ phone });
  } catch (e) {
    if (tl.RpcError.is(e, 'SESSION_PASSWORD_NEEDED')) {
      console.error('2FA is enabled on this account.');
      return promptPassword(client);
    }
    throw e;
  }
}

/**
 * Prompts for the 2FA cloud password and checks it, retrying on a wrong one.
 */
async function promptPassword(client: TelegramClient) {
  for (;;) {
    const password = await client.input('2FA password > ');
    try {
      return await client.checkPassword(password);
    } catch (e) {
      if (tl.RpcError.is(e, 'PASSWORD_HASH_INVALID')) {
        console.error('Invalid password. Try again.');
        continue;
      }
      throw e;
    }
  }
}
