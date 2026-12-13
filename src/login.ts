import { TelegramClient } from '@mtcute/bun';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigError, getConfigPath, loadDaemonConfig } from './config.js';
import { acquireSessionLock, LockHeldError, lockPathFor } from './lock.js';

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
    const me = await client.start();
    console.error(`Logged in as ${me.username ? `@${me.username}` : me.id}. You can now start the daemon.`);
  } finally {
    await client.destroy().catch(() => {});
    lock.release();
  }
  process.exit(0);
}
