import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigError, parseRoutes, readRawConfig } from './config.js';

/** Identifies the exact content of a config file. */
export function configHash(configPath: string): string {
  return createHash('sha256').update(fs.readFileSync(configPath)).digest('hex');
}

/**
 * Change `routes` in the config file. The result is validated first, then
 * replaces the file atomically with mode 600; on any error the file is left
 * alone. Everything else in the file is kept. Concurrent edits wait for each
 * other. `edit` changes the array in place and returns false if there is
 * nothing to save.
 */
export function editRoutes(configPath: string, edit: (routes: any[]) => boolean | void, lockTimeoutMs = 10_000): boolean {
  if (!fs.existsSync(configPath)) throw new ConfigError(`${configPath} does not exist; create it first (see README)`);
  const file = fs.realpathSync(configPath); // keep a symlinked config a symlink
  return withFileLock(`${file}.lock`, lockTimeoutMs, () => {
    const raw = readRawConfig(file);
    parseRoutes(raw.routes); // do not build on a broken list
    const routes = raw.routes ?? [];
    if (edit(routes) === false) return false;
    parseRoutes(routes);
    raw.routes = routes;
    writeAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
    return true;
  });
}

/**
 * SQLite's file lock: the OS drops it when the process dies, so unlike a pid
 * file it never goes stale.
 */
function withFileLock<T>(lockPath: string, timeoutMs: number, fn: () => T): T {
  const db = new Database(lockPath, { create: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${timeoutMs}`);
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch (e: any) {
      throw new ConfigError(`another command is changing the config (${lockPath}): ${e?.message ?? e}`);
    }
    return fn();
  } finally {
    db.close();
  }
}

function writeAtomic(file: string, text: string) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
