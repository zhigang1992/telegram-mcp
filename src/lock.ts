import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface LockInfo {
  pid: number;
  startedAt: string;
  command: string;
  /** What `ps` reported for this pid when the lock was taken, used to detect pid reuse. */
  psCommand: string | null;
}

export class LockHeldError extends Error {
  constructor(
    readonly lockPath: string,
    readonly holder: LockInfo,
  ) {
    super(
      `${lockPath} is held by pid ${holder.pid} (${holder.command}, since ${holder.startedAt}). ` +
        'Only one telegram-mcp process may use a Telegram session at a time.',
    );
  }
}

export interface SessionLock {
  path: string;
  release(): void;
}

export function lockPathFor(storagePath: string): string {
  return `${storagePath}.lock`;
}

function psCommand(pid: number): string | null {
  try {
    const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
    if (r.status !== 0) return null;
    const out = r.stdout.trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** Is the process recorded in the lock still the one that took it? */
export function isHolderAlive(info: LockInfo): boolean {
  if (!Number.isInteger(info.pid) || info.pid <= 0) return false;
  if (!pidAlive(info.pid)) return false;
  if (info.psCommand) {
    const now = psCommand(info.pid);
    // `ps` unavailable: trust the pid check. Different command: the pid was reused.
    if (now !== null && now !== info.psCommand) return false;
  }
  return true;
}

export function readLock(lockPath: string): LockInfo | null {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockInfo;
  } catch {
    return null;
  }
}

/**
 * Take an exclusive lock on a Telegram session. The lock file is created with
 * O_EXCL; a lock left behind by a dead process is replaced.
 */
export function acquireSessionLock(lockPath: string, isAlive: (info: LockInfo) => boolean = isHolderAlive): SessionLock {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const info: LockInfo = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    command: process.argv.join(' '),
    psCommand: psCommand(process.pid),
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify(info));
      fs.closeSync(fd);
      let released = false;
      return {
        path: lockPath,
        release() {
          if (released) return;
          released = true;
          const cur = readLock(lockPath);
          if (cur && cur.pid === info.pid && cur.startedAt === info.startedAt) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // already gone
            }
          }
        },
      };
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      const holder = readLock(lockPath);
      if (holder && isAlive(holder)) throw new LockHeldError(lockPath, holder);
      // Stale (dead holder or unreadable file): remove and retry.
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // someone else removed it first
      }
    }
  }
  const holder = readLock(lockPath);
  if (holder) throw new LockHeldError(lockPath, holder);
  throw new Error(`could not acquire ${lockPath}`);
}
